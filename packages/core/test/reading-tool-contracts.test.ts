import { LEGACY_WORKSPACE_ENV } from "../src/compat/legacy-environment.js";
import { mkdtemp, writeFile, rm, readFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeAgentEngine } from "./helpers/v2-search-fixture.js";
import type { LlmGenerateInput, LlmCompleteOutput } from "../src/llm/openai-compatible-client.js";
import { readCandidatesWithPolicy } from "../src/reading/orchestrator.js";
import { InMemoryDigestArtifactStore } from "../src/reading/in-memory-digest-artifact-store.js";
import { FileDigestArtifactStore } from "../src/reading/file-digest-artifact-store.js";
import { selectReadingArtifactContent } from "../src/reading/artifact-reader.js";
import { classifyPaperEvidence, createDefaultReadingAgentBackend } from "../src/reading/default-backend.js";
import type { ReadingDeepResearchReportInput, ReadingPaperDigest, ReadingReadInput } from "../src/reading/types.js";

const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function directory() { const dir = await mkdtemp(join(tmpdir(), "reading-contract-")); dirs.push(dir); return dir; }
const candidates = [1, 2].map(n => ({ candidateId: `backend-${n}`, paperId: `paper-${n}`, title: `Paper ${n}`, arxivId: `2606.0000${n}`, sourceMode: "arxiv" as const, abstract: "abstract" }));
function digest(input: ReadingReadInput): ReadingPaperDigest {
  return { ...input.candidate, abstract: "abstract", contribution: "contribution", method: "method", experiments: "experiments", limitations: "limitations", keyTerms: [], updatedAt: new Date().toISOString() };
}
function backend() { return { readTextFile: vi.fn(async ({ filePath }: { filePath: string }) => ({ status: "success", content: await readFile(filePath, "utf8") })), searchLiterature: vi.fn(async ({ query }: { query: string }) => ({ query, sourceMode: "arxiv" as const, backend: "fixture", items: candidates })), readPaper: vi.fn(async (input: ReadingReadInput) => digest(input)), summarize: vi.fn(async () => ({ overview: "summary", themes: [], openQuestions: [], paperSummaries: [] })), recallPaper: vi.fn(async ({ candidate }: { candidate: ReadingPaperDigest }) => candidate) }; }
function tool(name: string, args: Record<string, unknown> = {}): LlmCompleteOutput { return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }; }
function harness(workspaceDir?: string) {
  if (workspaceDir) vi.stubEnv(LEGACY_WORKSPACE_ENV, workspaceDir);
  vi.stubEnv("READING_AGENT_UNIFIED_DIGEST_ARTIFACTS", "true");
  const store = new InMemoryDigestArtifactStore();
  const base = backend();
  const report = vi.fn(async (input: ReadingDeepResearchReportInput) => ({ title: input.title || "Report", reportMarkdown: "# Report\n\nEvidence.", executiveSummary: ["Conclusion"], sections: [], comparisonTables: [], consensus: [], disagreements: [], limitations: [], openQuestions: [], references: [] }));
  const fetchArxivAssets = vi.fn(async () => ({ status: "success" }));
  let steps: Array<LlmCompleteOutput | ((request: LlmGenerateInput) => LlmCompleteOutput)> = [];
  let index = 0;
  const requests: LlmGenerateInput[] = [];
  const complete = vi.fn(async (request: LlmGenerateInput) => { requests.push(request); const step = steps[index++]; return typeof step === "function" ? step(request) : step ?? { content: "done", finishReason: "stop", toolCalls: [] }; });
  const engine = createRuntimeAgentEngine({ reading: { maxRounds: 20 }, services: {
    readingDigestArtifacts: store,
    reading: { ...base, writeDeepResearchReport: report, fetchArxivAssets,
      ...(workspaceDir ? {
        async writeTextFile({ filePath, content }: { filePath: string; content: string }) { await mkdir(dirname(filePath), { recursive: true }); await writeFile(filePath, content); return { status: "success" }; },
        async writeJsonFile({ filePath, data }: { filePath: string; data: unknown }) { await mkdir(dirname(filePath), { recursive: true }); await writeFile(filePath, JSON.stringify(data)); return { status: "success" }; }
      } : {})
    },
    llm: { complete, async generate() { throw new Error("no hidden model"); } }
  } });
  async function run(script: typeof steps, sessionKey = "contract-session") {
    steps = script; index = 0; requests.length = 0;
    return engine.invokeAgent({ agentId: "reading", envelope: {
      traceId: "contract-test", source: "feishu_webhook", accountId: "default", sessionKey, senderOpenId: "ou_test",
      chat: { chatId: "oc_test", chatType: "p2p", threadId: null },
      message: { messageId: "om_test", messageType: "text", text: "研究报告", content: { text: "研究报告" } },
      meta: { receivedAt: new Date().toISOString(), locale: "zh-CN", timezone: "UTC", eventType: "im.message.receive_v1" }
    } });
  }
  function results(request = requests.at(-1)) { return request?.messages.filter(m => m.role === "tool").map(m => JSON.parse(String(m.content))) ?? []; }
  return { ...base, store, report, requests, fetchArxivAssets, run, results };
}
const search = () => tool("search_literature_offline", { query: "papers" });
const read = (extra: Record<string, unknown> = {}) => tool("read_papers", { candidate_refs: ["cand_0001"], ...extra });

describe("reading tool contracts", () => {
  it("returns registered handles and real custom digest refs that can be read back", async () => {
    const h = harness();
    await h.run([search(), read({ reading_prompt: "extract cost", extraction_schema: { cost: "number" }, read_return_mode: "inline" })]);
    const result = h.results().at(-1);
    expect(result.items[0]).toMatchObject({ candidate_ref: "cand_0001", candidate_id: "backend-1" });
    const artifact = await h.store.getArtifact(result.items[0].digest_ref);
    expect(artifact?.kind).toBe("digest");
    expect((artifact?.payload as ReadingPaperDigest).title).toBe("Paper 1");
    expect(await h.store.getDigest({ paperEntity: "arxiv:2606.00001", focus: "" })).toBeNull();
    await h.run([tool("read_reading_artifact", { artifact_ref: artifact?.artifactRef, section: "contribution" })]);
    expect(h.results().at(-1)).toMatchObject({ ok: true, content: "contribution" });
  });

  it("distinguishes focus and custom extraction requests within one turn", async () => {
    const h = harness();
    await h.run([search(), read(), read({ focus: "实验设计" }), read({ reading_prompt: "cost" }), read({ extraction_schema: { ablations: true } })]);
    expect(h.readPaper).toHaveBeenCalledTimes(4);
    expect(h.readPaper.mock.calls[1]?.[0].candidate.metadata).toMatchObject({ reading_focus: "实验设计" });
    expect(h.readPaper.mock.calls[2]?.[0].candidate.metadata).toMatchObject({ reading_prompt: "cost" });
  });

  it("honors refresh and none rather than taking the same-turn shortcut", async () => {
    const h = harness();
    await h.run([search(), read(), read({ cache_policy: "refresh" }), read({ cache_policy: "none" }), read({ cache_policy: "prefer" })]);
    expect(h.readPaper).toHaveBeenCalledTimes(3);
    expect(h.results().at(-1)).toMatchObject({ skipped_already_read_count: 1 });
  });

  it.each([true, false])("returns status, character count and attachment without content (fulltext=%s)", async fulltext => {
    const h = harness(await directory());
    h.readPaper.mockImplementation(async input => ({ ...digest(input), evidenceLevel: fulltext ? "fulltext" : "abstract" }));
    await h.run([search(), read(), tool("write_deep_research_report")]);
    const result = h.results().at(-1);
    expect(result).toMatchObject({ ok: true, status: "partial", report_markdown_chars: "# Report\n\nEvidence.".length,
      attachments: [{ origin: "runtime_file", resourceType: "file", fileName: "report.md", mimeType: "text/markdown" }] });
    expect(result.message).toBe(`${"报告已生成，但存在证据或提取完整性限制"}，共 ${result.report_markdown_chars} 字符，见附件。`);
    for (const key of ["brief_conclusion", "executive_summary", "open_questions", "citation_map", "report_markdown"]) expect(result).not.toHaveProperty(key);
    expect(result.attachments[0]).not.toHaveProperty("contentText");
    expect(result.quality_issues).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "incomplete_extraction", paper: "Paper 1" })]));
    expect(result.attachments[0].filePath).toMatch(/report\.md$/u);
    expect(await readFile(result.attachments[0].filePath, "utf8")).toBe("# Report\n\nEvidence.");
    expect(await h.store.getArtifact(result.report_artifact_ref)).toMatchObject({ payload: "# Report\n\nEvidence." });
  });

  it("selects the report corpus by registered handles without mutating accumulated readings", async () => {
    const h = harness();
    await h.run([search(), tool("read_papers", { search_run_id: "search_run_0001", top_k: 2 }), tool("write_deep_research_report", { candidate_refs: ["candidate://cand_0002"] }), tool("write_deep_research_report")]);
    expect(h.report.mock.calls[0]?.[0].papers.map(p => p.candidateId)).toEqual(["backend-2"]);
    expect(h.report.mock.calls[1]?.[0].papers).toHaveLength(2);
  });

  it("rejects unknown or unread report candidates and invalid evidence refs", async () => {
    const h = harness();
    await h.run([search(), read(), tool("write_deep_research_report", { candidate_refs: ["backend-1"] }), tool("write_deep_research_report", { candidate_refs: ["cand_0002"] }), tool("write_deep_research_report", { evidence_artifact_refs: ["reading://missing"] })]);
    expect(h.report).not.toHaveBeenCalled();
    expect(h.results().slice(-3).map(result => result.error)).toEqual(["unknown_candidate_ref", "candidate_not_read", "invalid_evidence_artifact_ref"]);
  });

  it("loads evidence and resumes a previous report with its papers in the same session", async () => {
    const h = harness();
    const evidence = await h.store.putArtifact({ kind: "evidence", paperEntity: "arxiv:2606.00001", payload: "latency was 12ms" });
    await h.run([search(), read(), tool("write_deep_research_report", { evidence_artifact_refs: [evidence.artifactRef], title: "Latency study", language: "en" })]);
    const result = h.results().at(-1);
    expect(result.resumable).toBe(true);
    expect(h.report.mock.calls[0]?.[0]).toMatchObject({ userQuery: "研究报告", title: "Latency study", language: "en", evidenceArtifacts: [{ payload: "latency was 12ms" }] });
    await h.run([tool("write_deep_research_report", { resume_report_run_id: result.report_run_id, research_question: "expand limitations" })]);
    expect(h.report.mock.calls[1]?.[0]).toMatchObject({ previousReport: { runId: result.report_run_id, markdown: "# Report\n\nEvidence." }, papers: [{ candidateId: "backend-1" }], researchQuestion: "expand limitations" });
    await h.run([tool("write_deep_research_report", { resume_report_run_id: result.report_run_id })], "other-session");
    expect(h.results().at(-1).error).toBe("report_run_not_found");
  });

  it("normalizes asset URI handles and leaves omitted timeout to the backend", async () => {
    const h = harness();
    await h.run([search(), tool("fetch_arxiv_assets", { candidate_ref: "candidate://cand_0001" })]);
    expect(h.fetchArxivAssets).toHaveBeenCalledWith({ arxivId: "2606.00001", timeoutS: undefined });
  });

  it("rejects ambiguous selectors and describes them in the model schema", async () => {
    const h = harness();
    await h.run([search(), read({ search_run_id: "search_run_0001" })]);
    expect(h.results().at(-1).error).toBe("ambiguous_candidate_selection");
    const definition = h.requests[0]?.tools?.find(t => t.function.name === "read_papers");
    expect(definition?.function.parameters).toHaveProperty("oneOf");
    expect(JSON.stringify(definition)).toContain("max_concurrency");
    expect(JSON.stringify(definition)).toContain("manifest");
  });

  it("marks missing fulltext honestly and does not classify metadata paths as fulltext", async () => {
    const h = harness();
    await h.run([search(), read({ require_fulltext: true })]);
    const result = h.results().at(-1);
    expect(result).toMatchObject({ status: "partial", fulltext_count: 0, fulltext_requirement_met: false, needs_fulltext_count: 1 });
    expect(result.items[0].status).toBe("needs_fulltext");
    expect(classifyPaperEvidence({ ...digest({ candidate: candidates[0]!, sessionKey: "x" }), artifacts: { meta_path: "/metadata.json" } })).toBe("abstract");
  });

  it("bounds object artifact content and reports missing fields and query misses", () => {
    const payload = { method: "x".repeat(2000), experiments: "accuracy 95%" };
    const result = selectReadingArtifactContent(payload, { max_chars: 500 });
    expect(result).toMatchObject({ ok: true, content_format: "json", truncated: true, end_offset: 500, next_offset: 500 });
    expect(String(result.content)).toHaveLength(500);
    expect(selectReadingArtifactContent(payload, { section: "missing" })).toMatchObject({ ok: false, error: "artifact_section_not_found" });
    expect(selectReadingArtifactContent(payload, { query: "not in document" })).toMatchObject({ ok: false, error: "artifact_query_not_found", content: "" });
    expect(selectReadingArtifactContent("abc", { section: "method" })).toMatchObject({ error: "section_requires_object" });
  });

  it("returns bounded snippets for multiple query hits with accurate UTF-16 offsets", () => {
    const text = "😀 latency 12 " + "z".repeat(500) + " latency 20";
    const result = selectReadingArtifactContent(text, { query: "LATENCY", max_matches: 2, context_chars: 200, max_chars: 500 });
    expect(result.ok).toBe(true);
    expect(result.match_count).toBe(2);
    expect(result.returned_chars).toBeLessThanOrEqual(500);
    for (const snippet of result.snippets ?? []) expect(snippet.content).toBe(text.slice(snippet.start_offset, snippet.end_offset));
    expect(selectReadingArtifactContent(text, { query: "latency", start_offset: 0 })).toMatchObject({ error: "query_and_offsets_are_mutually_exclusive" });
  });
});

describe("reader cache and writer parameter execution", () => {
  it("starts every selected reader without an implicit environment concurrency cap", async () => {
    const previous = process.env.READING_READ_PAPERS_MAX_CONCURRENCY;
    process.env.READING_READ_PAPERS_MAX_CONCURRENCY = "2";
    const b = backend();
    const batch = Array.from({ length: 20 }, (_, i) => ({ ...candidates[0]!, candidateId: `parallel-${i}`, arxivId: `2606.${String(i + 1).padStart(5, "0")}` }));
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    b.readPaper.mockImplementation(async input => { started++; await gate; return digest(input); });
    const reading = readCandidatesWithPolicy({ backend: b, candidates: batch, sessionKey: "unlimited", cachePolicy: "none" });
    try {
      await vi.waitFor(() => expect(started).toBe(20), { timeout: 1000 });
    } finally {
      release();
      if (previous === undefined) delete process.env.READING_READ_PAPERS_MAX_CONCURRENCY;
      else process.env.READING_READ_PAPERS_MAX_CONCURRENCY = previous;
      await reading;
    }
  });

  it("limits active readers according to per-call max_concurrency", async () => {
    const b = backend(); let active = 0; let peak = 0;
    b.readPaper.mockImplementation(async input => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 5)); active--; return digest(input); });
    await readCandidatesWithPolicy({ backend: b, candidates: [...candidates, { ...candidates[0]!, candidateId: "third", arxivId: "2606.00003" }], sessionKey: "concurrency", maxConcurrency: 1 });
    expect(peak).toBe(1);
    peak = 0;
    await readCandidatesWithPolicy({ backend: b, candidates, sessionKey: "concurrency", maxConcurrency: 2 });
    expect(peak).toBe(2);
  });

  it("does not write reusable cache in none mode and requires durability for persistent mode", async () => {
    const store = new InMemoryDigestArtifactStore(); const b = backend();
    const input = { backend: b, candidates: [candidates[0]!], sessionKey: "none", digestArtifactStore: store };
    await readCandidatesWithPolicy({ ...input, cachePolicy: "none" });
    expect(await store.getDigest({ paperEntity: "arxiv:2606.00001", focus: "" })).toBeNull();
    await expect(readCandidatesWithPolicy({ ...input, cachePolicy: "persistent" })).rejects.toThrow("persistent_digest_store_required");
    const dir = await directory();
    await readCandidatesWithPolicy({ ...input, digestArtifactStore: new FileDigestArtifactStore(dir), cachePolicy: "persistent" });
    expect(await new FileDigestArtifactStore(dir).getDigest({ paperEntity: "arxiv:2606.00001", focus: "" })).not.toBeNull();
  });

  it("forwards focus into real extraction and leaves the default sidecar untouched", async () => {
    const dir = await directory(); const path = join(dir, "paper.md"); await writeFile(path, "# Paper\n\nAblation and detailed evaluation.");
    const b = backend();
    b.readPaper.mockImplementation(async input => ({ ...digest(input), artifacts: { markdown_path: path } }));
    const generate = vi.fn(async (_request: LlmGenerateInput) => JSON.stringify({ abstract: "profile", contribution: "focused", method: "method", experiments: "ablation", limitations: "limits", keyTerms: ["ablation"] }));
    await readCandidatesWithPolicy({ backend: b, llm: { generate }, candidates: [candidates[0]!], sessionKey: "focus", focus: "ablation evidence" });
    expect(JSON.stringify(generate.mock.calls)).toContain("ablation evidence");
    await expect(readFile(join(dir, "paper.reading-digest.json"), "utf8")).rejects.toThrow();
  });

  it("uses the default sidecar for auto but bypasses it for refresh and none", async () => {
    const dir = await directory(); const path = join(dir, "paper.md"); await writeFile(path, "# Paper\n\nDetailed evaluation.");
    const b = backend(); b.readPaper.mockImplementation(async input => ({ ...digest(input), artifacts: { markdown_path: path } }));
    const generate = vi.fn(async (_request: LlmGenerateInput) => JSON.stringify({ overview: { paper_type: ["method"], research_question: "setup", core_findings: ["extracted"], reading_summary: "profile" }, sections: { evaluation: { title: "Evaluation", summary: "Protocol and findings", content: "Detailed evaluation", evidence_ids: ["E1"] } }, evidence: { E1: { claim: "extracted", locators: [{ section: "Evaluation" }], attribution: "author_reported" } }, keyTerms: [] }));
    const input = { backend: b, llm: { generate }, candidates: [candidates[0]!], sessionKey: "sidecar" };
    const first = await readCandidatesWithPolicy(input);
    const cached = await readCandidatesWithPolicy(input);
    expect(first.cacheObservations[0]?.cache.markdownSidecar).toMatchObject({ status: "miss" });
    expect(cached.cacheObservations[0]?.cache.markdownSidecar).toMatchObject({ status: "hit", path: join(dir, "paper.reading-digest.json") });
    expect(generate).toHaveBeenCalledOnce();
    const refreshed = await readCandidatesWithPolicy({ ...input, cachePolicy: "refresh" });
    const uncached = await readCandidatesWithPolicy({ ...input, cachePolicy: "none" });
    expect(refreshed.cacheObservations[0]?.cache.markdownSidecar).toMatchObject({ status: "bypassed", reason: "policy_refresh" });
    expect(uncached.cacheObservations[0]?.cache.markdownSidecar).toMatchObject({ status: "bypassed", reason: "policy_none" });
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it("passes explicit report title, language, evidence and revision into the actual writer", async () => {
    const generate = vi.fn(async (_input: LlmGenerateInput) => "# Ignored model title\n\nEvidence report [1].");
    const b = createDefaultReadingAgentBackend({ llm: { generate } });
    const result = await b.writeDeepResearchReport!({ userQuery: "研究", sourceMode: "arxiv", sessionKey: "writer", papers: [digest({ candidate: candidates[0]!, sessionKey: "writer" })], title: "Exact requested title", language: "en", previousReport: { runId: "reportrun://old", markdown: "previous body" }, evidenceArtifacts: [{ artifactRef: "reading://evidence/a", kind: "evidence", payload: "latency 12ms" }] });
    expect(result.title).toBe("Exact requested title");
    expect(result.reportMarkdown).toMatch(/^# Exact requested title/);
    const prompt = JSON.stringify(generate.mock.calls[0]?.[0].messages);
    expect(prompt).toContain("Write the report in this language: en");
    expect(prompt).toContain("previous body");
    expect(prompt).toContain("latency 12ms");
  });
  it("passes explicit conversion options to parser instead of using read-first cache", async () => {
    vi.stubEnv("LITERATURE_HUB_URL", "https://hub.test");
    vi.stubEnv("READING_MINERU_SERVICE_URL", "https://parser.test");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: "success", markdown_path: "/parsed.md" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const b = createDefaultReadingAgentBackend();
    await b.mineruPdfToMarkdown!({ pdfPath: "/paper.pdf", arxivId: "2606.00001", startPageId: 2, endPageId: 4, useCache: false });
    expect(fetchMock).toHaveBeenCalledOnce();
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe("https://parser.test/v1/pdf_to_markdown");
    expect(JSON.parse(String(call[1].body))).toMatchObject({ start_page_id: 2, end_page_id: 4, use_cache: false });
  });

  it("does not silently ignore page overrides on a batch-only conversion route", async () => {
    vi.stubEnv("READING_MINERU_SERVICE_URL", "https://parser.test/api/v1/mineru/tasks");
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const result = await createDefaultReadingAgentBackend().mineruPdfToMarkdown!({ pdfPath: "/paper.pdf", startPageId: 1 });
    expect(result.error).toBe("conversion_options_unsupported_by_tasks_route");
    expect(fetchMock).not.toHaveBeenCalled();
  });

});
