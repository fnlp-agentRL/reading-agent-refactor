import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPaperReaderSubAgent } from "../src/reading/sub-agents.js";
import { reportResearchNotes, digestManifest } from "../src/reading/digest-v2.js";
import { pdfTextToMarkdown } from "../src/reading/pdf-text.js";
import type { ReadingAgentBackend, ReadingPaperCandidate, ReadingPaperDigest } from "../src/reading/types.js";

const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function fixture(withPdf = true) {
  const dir = await mkdtemp(join(tmpdir(), "reading-cpu-pdf-")); dirs.push(dir);
  vi.stubEnv("READING_FILE_TOOL_ROOTS", dir);
  vi.stubEnv("READING_STATIC_SNAPSHOT_MODE", "false");
  const path = join(dir, "paper.md");
  await writeFile(path, "# Paper\n\n## Page 1\n\nThe method learns from student-generated sequences. Result: 31 against baseline 28.\n");
  const candidate: ReadingPaperCandidate = { candidateId: "pdf-candidate", arxivId: "2306.13649", title: "Paper", sourceMode: "arxiv", ...(withPdf ? { pdfPath: join(dir, "paper.pdf") } : {}) };
  const base = { ...candidate, abstract: "abstract", contribution: "", method: "", experiments: "", limitations: "", keyTerms: [], updatedAt: new Date().toISOString() };
  const readPaper = vi.fn(async (): Promise<ReadingPaperDigest> => ({ ...base, artifacts: { pdf_path: join(dir, "paper.pdf") } }));
  const pdfToMarkdown = vi.fn<NonNullable<ReadingAgentBackend["pdfToMarkdown"]>>(async () => ({ status: "success", pdf_path: join(dir, "paper.pdf"), markdown_path: path, conversion_method: "cpu_pdf_text", conversion_quality: "text_only_no_layout_no_tables_no_formula_structure", cache_hit: false }));
  const mineruPdfToMarkdown = vi.fn(async () => { throw new Error("GPU conversion must not run"); });
  const backend: ReadingAgentBackend = { readPaper, pdfToMarkdown, mineruPdfToMarkdown, searchLiterature: vi.fn(), summarize: vi.fn(), recallPaper: vi.fn() };
  const llm = { async generate(input: { messages: Array<{ content: unknown }> }) {
    expect(String(input.messages[1]?.content)).toContain("cpu_pdf_text");
    return JSON.stringify({ overview: { paper_type: ["method"], research_question: "distillation", core_findings: ["31 versus 28"], reading_summary: "A fulltext finding" }, sections: { method: { title: "Method", summary: "Protocol", content: "Student-generated sequences, 31 versus 28.", evidence_ids: ["e1"] } }, evidence: { e1: { claim: "31 versus 28", attribution: "author_reported", locators: [{ page: 1 }] } }, keyTerms: ["distillation"] });
  } };
  return { candidate, backend, llm, readPaper, pdfToMarkdown, mineruPdfToMarkdown, path };
}

describe("internal CPU PDF preparation", () => {
  it("creates Markdown before reading a PDF-only candidate, without GPU or a hub conversion", async () => {
    const f = await fixture();
    const digest = await runPaperReaderSubAgent({ ...f, sessionKey: "cpu-pdf" });
    expect(f.pdfToMarkdown).toHaveBeenCalledOnce();
    expect(f.mineruPdfToMarkdown).not.toHaveBeenCalled();
    expect(f.readPaper).not.toHaveBeenCalled();
    expect(digest.extraction?.status).toBe("complete");
    expect(digest.extraction?.source_chars).toBeGreaterThan(50);
    expect(digest.artifacts?.markdown_path).toBe(f.path);
    expect(reportResearchNotes(digest).source_conversion).toMatchObject({ method: "cpu_pdf_text", quality: "text_only_no_layout_no_tables_no_formula_structure" });
    expect(digestManifest(digest).source_conversion?.markdown_path).toBe(f.path);
  });

  it("also converts PDFs discovered by the backend's read-first path", async () => {
    const f = await fixture(false);
    const digest = await runPaperReaderSubAgent({ ...f, sessionKey: "cpu-pdf-discovered" });
    expect(f.readPaper).toHaveBeenCalledOnce();
    expect(f.pdfToMarkdown).toHaveBeenCalledOnce();
    expect(f.mineruPdfToMarkdown).not.toHaveBeenCalled();
    expect(digest.extraction?.status).toBe("complete");
  });

  it("materializes replica assets before conversion even with populated foreign paths", async () => {
    const f = await fixture();
    const cachedPdf = f.candidate.pdfPath!;
    vi.stubEnv("READING_STATIC_SNAPSHOT_MODE", "true");
    f.candidate.pdfPath = "/workspace/papers/paper.pdf";
    f.candidate.metadata = { pdf_path: f.candidate.pdfPath, markdown_path: "/workspace/papers/paper.md", pdf_text_conversion_attempted: true };
    f.backend.fetchArxivAssets = vi.fn();

    const digest = await runPaperReaderSubAgent({ ...f, sessionKey: "cpu-replica" });

    expect(f.readPaper).toHaveBeenCalledWith(expect.objectContaining({ candidate: expect.objectContaining({
      arxivId: f.candidate.arxivId, pdfPath: undefined
    }) }));
    expect(f.backend.fetchArxivAssets).not.toHaveBeenCalled();
    expect(f.pdfToMarkdown).toHaveBeenCalledExactlyOnceWith({ pdfPath: cachedPdf });
    expect(f.mineruPdfToMarkdown).not.toHaveBeenCalled();
    expect(digest.extraction?.status).toBe("complete");
    expect(f.candidate.pdfPath).toBe("/workspace/papers/paper.pdf");
  });

  it("uses materialized replica Markdown before considering PDF conversion", async () => {
    const f = await fixture();
    vi.stubEnv("READING_STATIC_SNAPSHOT_MODE", "true");
    f.candidate.pdfPath = "/workspace/papers/paper.pdf";
    f.readPaper.mockResolvedValue({ ...await f.readPaper(), artifacts: { markdown_path: f.path } });
    f.readPaper.mockClear();

    await runPaperReaderSubAgent({ ...f, llm: undefined, sessionKey: "cpu-replica-markdown" });

    expect(f.readPaper).toHaveBeenCalledOnce();
    expect(f.pdfToMarkdown).not.toHaveBeenCalled();
    expect(f.mineruPdfToMarkdown).not.toHaveBeenCalled();
  });

  it("keeps foreign paths out of conversion when the replica has no readable asset", async () => {
    const f = await fixture();
    vi.stubEnv("READING_STATIC_SNAPSHOT_MODE", "true");
    f.candidate.pdfPath = "/workspace/papers/paper.pdf";
    f.candidate.metadata = { pdf_path: f.candidate.pdfPath };
    f.readPaper.mockResolvedValue({ ...await f.readPaper(), artifacts: {} });
    f.readPaper.mockClear();

    const digest = await runPaperReaderSubAgent({ ...f, sessionKey: "cpu-replica-unavailable" });

    expect(f.readPaper).toHaveBeenCalledOnce();
    expect(f.pdfToMarkdown).not.toHaveBeenCalled();
    expect(f.mineruPdfToMarkdown).not.toHaveBeenCalled();
    expect(digest.extraction?.status).not.toBe("complete");
  });

  it("tries a newly resolved local PDF after the original path failed", async () => {
    const f = await fixture();
    const resolvedPdf = f.candidate.pdfPath!;
    const oldPdf = "/missing/local/paper.pdf";
    f.candidate.pdfPath = oldPdf;
    f.pdfToMarkdown.mockResolvedValueOnce({ status: "error", error: "pdf_text_extraction_failed:FileNotFoundError" });

    const digest = await runPaperReaderSubAgent({ ...f, sessionKey: "cpu-local-replacement" });

    expect(f.pdfToMarkdown.mock.calls).toEqual([[{ pdfPath: oldPdf }], [{ pdfPath: resolvedPdf }]]);
    expect(f.mineruPdfToMarkdown).not.toHaveBeenCalled();
    expect(digest.extraction?.status).toBe("complete");
  });

  it("attempts a failed PDF path only once in the reader", async () => {
    const f = await fixture();
    f.backend.mineruPdfToMarkdown = undefined;
    f.pdfToMarkdown.mockResolvedValue({ status: "error", error: "pdf_has_no_extractable_text" });

    const digest = await runPaperReaderSubAgent({ ...f, sessionKey: "cpu-local-same-path" });

    expect(f.readPaper).toHaveBeenCalledOnce();
    expect(f.pdfToMarkdown).toHaveBeenCalledExactlyOnceWith({ pdfPath: f.candidate.pdfPath });
    expect(digest.extraction?.status).not.toBe("complete");
  });

  it("recovers stale Markdown metadata from the available local PDF", async () => {
    const f = await fixture();
    f.candidate.metadata = { pdf_path: f.candidate.pdfPath, markdown_path: join(tmpdir(), "missing-cpu-paper.md") };
    f.readPaper.mockResolvedValue({ ...await f.readPaper(), artifacts: { pdf_path: f.candidate.pdfPath!, markdown_path: join(tmpdir(), "missing-cpu-paper.md") } });
    f.readPaper.mockClear();
    const digest = await runPaperReaderSubAgent({ ...f, sessionKey: "cpu-stale-markdown" });
    expect(f.pdfToMarkdown).toHaveBeenCalledOnce();
    expect(f.mineruPdfToMarkdown).not.toHaveBeenCalled();
    expect(digest.artifacts?.markdown_path).toBe(f.path);
    expect(digest.extraction?.status).toBe("complete");
  });

  it("preserves existing readable Markdown without reconverting it", async () => {
    const f = await fixture();
    f.candidate.metadata = { markdown_path: f.path, pdf_path: f.candidate.pdfPath };
    f.readPaper.mockResolvedValue({ ...await f.readPaper(), artifacts: { markdown_path: f.path, pdf_path: f.candidate.pdfPath! } });
    f.readPaper.mockClear();
    await runPaperReaderSubAgent({ ...f, sessionKey: "cpu-existing-markdown" });
    expect(f.pdfToMarkdown).not.toHaveBeenCalled();
    expect(f.mineruPdfToMarkdown).not.toHaveBeenCalled();
  });

  it("returns explicit diagnostics if the CPU interpreter is unavailable", async () => {
    vi.stubEnv("READING_PDF_TEXT_PYTHON", "/nonexistent/python-for-pdf-test");
    const result = await pdfTextToMarkdown({ pdfPath: "/paper.pdf" });
    expect(result).toMatchObject({ status: "error", error: "pdf_text_conversion_unavailable" });
    expect(result).not.toHaveProperty("markdown_path");
  });
});
