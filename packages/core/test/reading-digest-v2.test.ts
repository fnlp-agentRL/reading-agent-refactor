import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { normalizeResearchNotes, hasReaderFailure, digestManifest, isCurrentResearchDigest, reportResearchNotes, DIGEST_EXTRACTION_VERSION, parseResearchOutput } from "../src/reading/digest-v2.js";
import { selectReadingArtifactContent } from "../src/reading/artifact-reader.js";
import { readCandidatesWithPolicy } from "../src/reading/orchestrator.js";
import { createDefaultReadingAgentBackend } from "../src/reading/default-backend.js";
import { InMemoryDigestArtifactStore } from "../src/reading/in-memory-digest-artifact-store.js";
import type { ReadingAgentBackend, ReadingPaperDigest } from "../src/reading/types.js";

const base: ReadingPaperDigest = { candidateId: "paper", paperId: "p1", title: "Research paper", sourceMode: "arxiv", abstract: "profile", contribution: "", method: "", experiments: "", limitations: "", keyTerms: [], updatedAt: new Date().toISOString() };
const rich = () => ({ overview: { paper_type: ["method", "empirical"], research_question: "Why does it work?", core_findings: ["Only under controlled assumptions"], reading_summary: "A rich paper with a controlled ablation" }, sections: {
  "ablation/entropy": { title: "Entropy ablation", kind: "experiment", summary: "Settings, baselines, results and exceptions", content: "Full protocol: teacher T, student S, compute held constant. The formula and negative result are both preserved.", evidence_ids: ["E001"] }
}, evidence: { E001: { claim: "Gain under equal compute", conditions: { teacher: "T", student: "S", dataset: "D", budget: "100 steps" }, result: { metric: "accuracy", baseline: 50, value: 55 }, locators: [{ table: "Table 2", section: "4.2" }], limitations: ["Not tested with another teacher"], attribution: "author_reported", extra_analysis: { uncertainty: "single run" } } }, keyTerms: ["entropy", "ablation"] });

describe("research digest v2", () => {
  it("preserves rich evidence, unknown fields and arrays instead of deleting them", () => {
    const input = { ...rich(), contribution: ["first", "second"], limitations: [{ caveat: "small sample" }], extra_note: { counterexample: "a failure" } };
    const digest = normalizeResearchNotes(input, base, { text: "Full paper", raw: JSON.stringify(input) });
    expect(digest.contribution).toContain("second");
    expect(digest.limitations).toContain("small sample");
    expect(digest.sections?.additional_extraction?.content).toContain("a failure");
    expect(digest.evidence?.E001).toMatchObject({ conditions: { budget: "100 steps" }, extra_analysis: { uncertainty: "single run" } });
    expect(digest.raw_extraction).toBe(JSON.stringify(input));
    expect(isCurrentResearchDigest(digest)).toBe(true);
  });

  it("recovers complete sections and evidence records from interrupted JSON without inventing a tail", () => {
    const input = rich();
    const raw = JSON.stringify(input);
    const interrupted = raw.slice(0, raw.indexOf('"keyTerms"'));
    const recovered = parseResearchOutput(interrupted);
    expect(recovered.recovered).toBe(true);
    expect(recovered.value).toMatchObject({ sections: input.sections, evidence: input.evidence });
    const partialEvidence = '{"overview":'+JSON.stringify(input.overview)+',"sections":'+JSON.stringify(input.sections)+',"evidence":{"E001":'+JSON.stringify(input.evidence.E001)+',"E002":{"claim":"unfinished';
    const notes = normalizeResearchNotes(parseResearchOutput(partialEvidence).value, base, { text: "full paper", raw: partialEvidence, warning: "truncated" });
    expect(notes.evidence?.E001).toMatchObject(input.evidence.E001);
    expect(notes.evidence).not.toHaveProperty("E002");
    expect(notes.sections?.["ablation/entropy"]?.content).toContain("Full protocol");
    expect(notes.extraction?.status).toBe("partial");
  });

  it("makes a navigable compact manifest with exact escaped pointers", () => {
    const digest = normalizeResearchNotes(rich(), base, { text: "Full paper" });
    const manifest = digestManifest(digest);
    expect(manifest.outline[0]).toMatchObject({ path: "/sections/ablation~1entropy", evidence_ids: ["E001"] });
    const selected = selectReadingArtifactContent(digest, { path: manifest.outline[0]!.path, max_chars: 10000 });
    expect(selected).toMatchObject({ ok: true, content: { title: "Entropy ablation", evidence_ids: ["E001"] } });
    expect(selectReadingArtifactContent(digest, { path: "/evidence/E001/result" })).toMatchObject({ ok: true, content: { baseline: 50, value: 55 } });
    expect(selectReadingArtifactContent(digest, { path: "/evidence/MISSING" })).toMatchObject({ ok: false, error: "artifact_path_not_found", available_keys: ["E001"] });
    expect(selectReadingArtifactContent(digest, { path: "/constructor" })).toMatchObject({ ok: false, error: "artifact_path_not_found" });
    expect(selectReadingArtifactContent(digest, { path: "/bad~2", section: "evidence" })).toMatchObject({ ok: false, error: "path_and_section_are_mutually_exclusive" });
    expect(selectReadingArtifactContent(digest, { path: "/bad~2" })).toMatchObject({ ok: false, error: "invalid_artifact_pointer" });
    expect(selectReadingArtifactContent(digest, { path: "/sections/ablation~1entropy/content", max_chars: 500 })).toMatchObject({ ok: true, content_format: "text" });
  });

  it("makes invalid JSON, missing locators and broken evidence refs explicit and ineligible for cache", () => {
    const input = rich(); input.sections["ablation/entropy"].evidence_ids = ["UNKNOWN"]; input.evidence.E001.locators = [];
    const digest = normalizeResearchNotes(input, base, { text: "Full text" });
    expect(digest.extraction).toMatchObject({ status: "partial", warnings: expect.arrayContaining(["missing_locator:E001", "unknown_evidence_refs:ablation/entropy:1"]) });
    expect(isCurrentResearchDigest(digest)).toBe(false);
    expect(digest.extraction?.invalid_evidence_refs).toMatchObject({ "ablation/entropy": ["UNKNOWN"] });
    expect(digest.sections?.["ablation/entropy"]?.evidence_ids).toEqual([]);
    expect(reportResearchNotes(digest).extraction).not.toHaveProperty("invalid_evidence_refs");
    const malformed = normalizeResearchNotes(null, base, { text: "Full text", raw: '{"truncated":', warning: "invalid_or_truncated_reader_json" });
    expect(malformed.raw_extraction).toBe('{"truncated":');
    expect(malformed.extraction?.status).toBe("partial");
    expect(reportResearchNotes(digest)).not.toHaveProperty("raw_extraction");
  });

  it("refreshes old schemas, reuses valid v2, preserves metadata and detects source changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rich-reader-"));
    try {
      const path = join(dir, "paper.md"); await writeFile(path, "# Paper\n\nTable 2: full result.");
      const store = new InMemoryDigestArtifactStore();
      await store.putDigest({ key: { paperEntity: "arxiv:2601.11111", focus: "" }, digest: base });
      const readPaper = vi.fn(async () => ({ ...base, artifacts: { markdown_path: path } }));
      const backend: ReadingAgentBackend = { searchLiterature: vi.fn(), readPaper, recallPaper: vi.fn(), summarize: vi.fn(), readTextFile: async ({ filePath }) => ({ status: "success", content: await readFile(filePath, "utf8") }) };
      const generate = vi.fn(async () => JSON.stringify(rich()));
      const input = { backend, llm: { generate }, candidates: [{ candidateId: "paper", title: "Research paper", arxivId: "2601.11111", sourceMode: "arxiv" as const, metadata: { authors: [{ name: "Alice" }], year: 2026, venue: "Conf" } }], sessionKey: "rich", digestArtifactStore: store };
      const first = await readCandidatesWithPolicy(input);
      expect(first.cacheObservations[0]?.cache.unifiedStore.reason).toContain("incompatible_extraction_version");
      const readRun = await store.getArtifact(first.readRunArtifactRef!);
      expect(readRun?.payload).toMatchObject({ papers: [{ title: "Research paper", overview: { reading_summary: "A rich paper with a controlled ablation" }, outline: [{ path: "/sections/ablation~1entropy" }] }] });
      expect(selectReadingArtifactContent(readRun?.payload, { path: "/papers/0/overview" })).toMatchObject({ ok: true, content: { research_question: "Why does it work?" } });
      expect(selectReadingArtifactContent(readRun?.payload, { query: "reading_summary" })).toMatchObject({ ok: true });
      expect(first.digests[0]).toMatchObject({ authors: ["Alice"], year: 2026, venue: "Conf", extraction_version: DIGEST_EXTRACTION_VERSION });
      const second = await readCandidatesWithPolicy(input);
      expect(second.cacheObservations[0]?.cache).toMatchObject({ unifiedStore: { status: "hit" }, readerInvoked: false });
      expect(generate).toHaveBeenCalledOnce();
      await writeFile(path, "# Changed paper\n\nNew ablation.");
      const changed = await readCandidatesWithPolicy(input);
      expect(changed.cacheObservations[0]?.cache.unifiedStore.reason).toBe("source_changed_or_unavailable");
      expect(generate).toHaveBeenCalledTimes(2);
      expect((await store.getDigest({ paperEntity: "arxiv:2601.11111", focus: "" }))?.digest).toMatchObject({ extraction_version: DIGEST_EXTRACTION_VERSION });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("enriches and persists missing bibliography on a valid cache hit without rerunning the reader", async () => {
    const store = new InMemoryDigestArtifactStore();
    const digest = normalizeResearchNotes(rich(), { ...base, arxivId: "2601.11111" }, { text: "Full paper" });
    await store.putDigest({ key: { paperEntity: "arxiv:2601.11111", focus: "" }, digest });
    const backend: ReadingAgentBackend = { searchLiterature: vi.fn(), readPaper: vi.fn(), recallPaper: vi.fn(), summarize: vi.fn(), getPaperMetadata: vi.fn(async () => ({ status: "ok", authors: ["Recovered Author"], published_at: "2026-01-02", venue: "Journal" })) };
    const result = await readCandidatesWithPolicy({ backend, llm: { generate: vi.fn() }, digestArtifactStore: store, candidates: [{ ...base, arxivId: "2601.11111" }], sessionKey: "metadata" });
    expect(backend.readPaper).not.toHaveBeenCalled();
    expect(result.digests[0]).toMatchObject({ authors: ["Recovered Author"], year: 2026, venue: "Journal" });
    expect((await store.getArtifact(result.digestArtifactRefs[0]!))?.payload).toMatchObject({ authors: ["Recovered Author"], year: 2026 });
    expect(result.cacheObservations[0]?.cache.unifiedStore.status).toBe("hit");
  });

  it("passes complete flexible notes to report writer without raw-output duplication", async () => {
    const digest = normalizeResearchNotes(rich(), { ...base, arxivId: "2601.11111", authors: ["Alice"], year: 2026 }, { text: "Full paper", raw: "RAW OUTPUT SHOULD NOT ENTER WRITER" });
    let input = "";
    const backend = createDefaultReadingAgentBackend({ llm: { async generate(request) { input = JSON.stringify(request.messages); return "# Review\n\n## 摘要\nEvidence [1].\n\n## 方法比较\nA finding.\n\n## 参考文献\n[1] Unnormalized old entry.\n\n## 附录\nKeep this appendix."; } } });
    const report = await backend.writeDeepResearchReport!({ userQuery: "review", sourceMode: "arxiv", papers: [digest], sessionKey: "rich-report" });
    expect(input).toContain("Full protocol"); expect(input).toContain("extra_analysis"); expect(input).toContain("100 steps");
    expect(input).not.toContain("RAW OUTPUT SHOULD NOT ENTER WRITER");
    expect(report.reportMarkdown).toContain("Alice");
    expect(report.reportMarkdown).not.toContain("paperId:");
    expect(report.reportMarkdown).not.toContain("Unnormalized old entry");
    expect(report.reportMarkdown).toContain("Keep this appendix");
    expect(report.reportMarkdown.match(/^## (?:References|参考文献)$/gm)).toHaveLength(1);
  });
});

describe("reader failure evidence boundary", () => {
  it("retains fulltext diagnostics, avoids a success cache, and recovers on a subsequent read", async () => {
    const dir=await mkdtemp(join(tmpdir(),"reader-failed-"));
    try {
      const path=join(dir,"paper.md");const text="# Actual paper\nTable 2. Full experiment.";await writeFile(path,text);
      const store=new InMemoryDigestArtifactStore();const put=vi.spyOn(store,"putDigest");
      const backend:ReadingAgentBackend={searchLiterature:vi.fn(),readPaper:async()=>({...base,artifacts:{markdown_path:path}}),recallPaper:vi.fn(),summarize:vi.fn(),readTextFile:async({filePath})=>({status:"success",content:await readFile(filePath,"utf8")})};
      const generate=vi.fn().mockRejectedValueOnce(new Error("llm_empty_response")).mockResolvedValueOnce(JSON.stringify(rich())).mockRejectedValueOnce(new Error("llm_http_502:upstream"));
      const input={backend,llm:{generate},candidates:[{candidateId:"paper",title:base.title,arxivId:"2601.11111",sourceMode:"arxiv" as const}],sessionKey:"failure",digestArtifactStore:store,requireFulltext:true};
      const failed=await readCandidatesWithPolicy(input);expect(failed.digests[0]?.extraction).toMatchObject({status:"partial",reader_status:"failed",error:"llm_empty_response",source_chars:text.length});expect(put).not.toHaveBeenCalled();expect(await store.getArtifact(failed.digestArtifactRefs[0]!)).not.toBeNull();
      const success=await readCandidatesWithPolicy(input);expect(success.digests[0]?.extraction).toMatchObject({status:"complete",reader_status:"succeeded"});expect(put).toHaveBeenCalledOnce();
      const failedRefresh=await readCandidatesWithPolicy({...input,cachePolicy:"refresh"});expect(failedRefresh.digests[0]?.extraction?.reader_status).toBe("failed");expect(put).toHaveBeenCalledOnce();
      const cached=await readCandidatesWithPolicy(input);expect(cached.cacheObservations[0]?.cache.unifiedStore.status).toBe("hit");expect(cached.digests[0]?.extraction?.reader_status).toBe("succeeded");expect(generate).toHaveBeenCalledTimes(3);
    } finally {await rm(dir,{recursive:true,force:true});}
  });
});

it("recognizes old failed-session digests and blocks direct backend synthesis without calling the model", async () => {
 const old = normalizeResearchNotes(null, {...base,artifacts:{markdown_path:"/previous/fulltext.md"}}, {text:"",warning:"reader_not_completed"});
 expect(old.extraction?.reader_status).toBeUndefined();expect(hasReaderFailure(old)).toBe(true);
 const generate=vi.fn();const backend=createDefaultReadingAgentBackend({llm:{generate}});
 await expect(backend.writeDeepResearchReport!({papers:[old],userQuery:"report",sourceMode:"arxiv",sessionKey:"old"})).rejects.toThrow("paper_reader_failed");
 await expect(backend.summarize({papers:[old],userQuery:"summary",sourceMode:"arxiv",sessionKey:"old"})).rejects.toThrow("paper_reader_failed");expect(generate).not.toHaveBeenCalled();
});

it("tolerates historical extraction metadata without a warnings array", () => {
 expect(hasReaderFailure({...base,extraction:{status:"partial"} as any})).toBe(false);
 expect(hasReaderFailure({...base,extraction:{status:"partial",reader_status:"failed"} as any})).toBe(true);
});
