import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createDefaultReadingAgentBackend } from "../src/reading/default-backend.js";
import { searchOnlineViaLiteratureHub } from "../src/reading/literature-hub-adapter.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.LITERATURE_HUB_URL;
  delete process.env.LITERATURE_HUB_TIMEOUT_S;
  delete process.env.LITERATURE_HUB_ONLINE_TIMEOUT_S;
  delete process.env.READING_SEARCH_SERVICE_URL;
  delete process.env.READING_NEXDR_SERVICE_URL;
  delete process.env.READING_CITATION_CHECK_SERVICE_URL;
  delete process.env.READING_CITATION_CHECK_TIMEOUT_S;
  delete process.env.READING_CITATION_CHECK_MAX_ENTRIES;
  delete process.env.READING_BACKEND_HTTP_TIMEOUT_S;
  delete process.env.READING_FETCH_ARXIV_ASSETS_URL;
  delete process.env.READING_PAPER_READER_URL;
  delete process.env.READING_MINERU_SERVICE_URL;
  delete process.env.READING_MINERU_OUTPUT_ROOT_DIR;
  delete process.env.READING_MINERU_TASKS_BACKEND;
  delete process.env.READING_ALLOW_INFER_ARXIV_FROM_PDF_PATH;
  delete process.env.READING_LITHUB_ONLINE_FALLBACK_ENABLED;
  delete process.env.READING_LITHUB_ONLINE_TOP_K;
  delete process.env.READING_LITHUB_ONLINE_MIN_TITLE_SIM;
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("default reading backend", () => {
  function parseJsonRequestBody(call: unknown[]): Record<string, unknown> {
    const init = call[1] as RequestInit | undefined;
    const body = init?.body;
    if (typeof body !== "string") {
      return {};
    }
    return JSON.parse(body) as Record<string, unknown>;
  }

  it("extracts refs from MinerU middle JSON in local fallback mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reading-mineru-"));
    tempDirs.push(dir);

    const middleJsonPath = join(dir, "paper_middle.json");
    await writeFile(
      middleJsonPath,
      JSON.stringify({
        pdf_info: [
          {
            para_blocks: [
              {
                type: "ref_text",
                text: " [1]  Example Reference One. "
              },
              {
                type: "list",
                sub_type: "ref_text",
                lines: [
                  {
                    spans: [
                      { content: "[2] " },
                      { content: "Example Reference Two." }
                    ]
                  }
                ]
              },
              {
                type: "paragraph",
                text: "Not a reference block"
              }
            ]
          }
        ]
      }),
      "utf8"
    );

    const backend = createDefaultReadingAgentBackend({
      fileToolRoots: [dir]
    });

    const result = await backend.extractRefsFromMineruMiddleJson?.({
      middleJsonPath
    });

    expect(result).toEqual({
      status: "success",
      count: 3,
      references: ["[1] Example Reference One.", "[2]", "Example Reference Two."]
    });
  });

  it("aborts service-backed requests after the configured timeout", async () => {
    process.env.READING_NEXDR_SERVICE_URL = "https://example.test/reading/research";
    process.env.READING_BACKEND_HTTP_TIMEOUT_S = "1";

    vi.useFakeTimers();
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          Object.assign(error, {
            name: "AbortError"
          });
          reject(error);
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const assertion = expect(
      backend.nexdrResearch!({ topic: "transformer" })
    ).rejects.toThrow("reading_backend_http_timeout");

    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("returns a structured error when fetch_arxiv_assets service calls fail", async () => {
    process.env.READING_FETCH_ARXIV_ASSETS_URL = "https://example.test/reading/arxiv-assets";

    const fetchMock = vi.fn(async () => new Response("backend unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.fetchArxivAssets?.({
      arxivId: "1706.03762"
    });

    expect(result).toMatchObject({
      status: "error",
      error: "fetch_arxiv_assets_service_failed"
    });
    expect((result as { message?: string }).message).toContain("reading_backend_http_503");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("calls the citation check service with BibTeX text and normalizes risk counts", async () => {
    process.env.READING_CITATION_CHECK_SERVICE_URL = "https://example.test/reading/check-citations";
    process.env.READING_CITATION_CHECK_TIMEOUT_S = "42";

    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          status: "success",
          uploaded_name: "references.bib",
          elapsed_seconds: 1.25,
          summary: {
            total: 2,
            high: 1,
            medium: 0,
            unknown: 0,
            low: 1
          },
          report: {
            results: [
              { key: "bad", risk: "high", reason: "title mismatch" },
              { key: "ok", risk: "low", reason: "metadata match" }
            ]
          }
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend({
      citationCheckLlm: {
        baseUrl: "https://llm.example.test/v1",
        apiKey: "test-llm-key",
        model: "test-model"
      }
    });
    const result = await backend.checkCitations?.({
      fileText: "@article{bad,title={Bad}}\n@article{ok,title={Ok}}",
      filename: "references.bib"
    });

    expect(result).toEqual({
      status: "success",
      summary: {
        total: 2,
        high: 1,
        medium: 0,
        unknown: 0,
        low: 1
      },
      results: [
        { key: "bad", risk: "high", reason: "title mismatch" },
        { key: "ok", risk: "low", reason: "metadata match" }
      ],
      elapsedSeconds: 1.25,
      checkedFilename: "references.bib",
      highRiskKeys: ["bad"],
      warningText: undefined,
      error: undefined
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit | undefined];
    expect(String(call[0])).toBe("https://example.test/reading/check-citations");
    expect(parseJsonRequestBody(call)).toMatchObject({
      file_text: "@article{bad,title={Bad}}\n@article{ok,title={Ok}}",
      filename: "references.bib",
      llm_url: "https://llm.example.test/v1/chat/completions",
      llm_api_key: "test-llm-key",
      model: "test-model",
      timeout: 42,
      include_report: true,
      include_markdown: false
    });
  });

  it("accepts LiteratureHub artifact-only fetch results without falling back", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.READING_FETCH_ARXIV_ASSETS_URL = "https://example.test/reading/arxiv-assets";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response(
          JSON.stringify({
            status: "success",
            arxiv_id: "1706.03762",
            markdown_path: "/tmp/lithub/1706.03762.md",
            structured_path: "/tmp/lithub/1706.03762.structured.json"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("should_not_call_fallback", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.fetchArxivAssets?.({
      arxivId: "1706.03762"
    });

    expect(result).toMatchObject({
      status: "ok",
      arxiv_id: "1706.03762",
      markdown_path: "/tmp/lithub/1706.03762.md",
      structured_path: "/tmp/lithub/1706.03762.structured.json"
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).not.toHaveProperty("ensure_markdown");
  });

  it("uses LiteratureHub online search for missing arXiv assets", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.READING_FETCH_ARXIV_ASSETS_URL = "https://example.test/reading/arxiv-assets";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url === "https://literature-hub.test/api/v1/read" && body.ensure_markdown === false) {
        return new Response(
          JSON.stringify({
            status: "ok",
            arxiv_id: "1708.08382",
            title: "A modular vector magnetometer",
            pdf_path: "/tmp/lithub/1708.08382.pdf",
            markdown_path: "/tmp/lithub/1708.08382.md",
            has_full_text: true
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response(
          JSON.stringify({
            status: "error",
            error: "paper not found"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        return new Response(
          JSON.stringify({
            status: "ok",
            query: "arXiv:1708.08382",
            count: 1,
            ingested: 1,
            pdfs_downloaded: 1,
            results: [
              {
                id: "1708.08382",
                paper_id: "1708.08382",
                arxiv_id: "1708.08382",
                title: "A modular vector magnetometer",
                pdf_path: "/tmp/lithub/1708.08382.pdf"
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("should_not_call_legacy_fallback", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.fetchArxivAssets?.({
      arxivId: "1708.08382v1"
    });

    expect(result).toMatchObject({
      status: "ok",
      arxiv_id: "1708.08382",
      markdown_path: "/tmp/lithub/1708.08382.md",
      source: "literatureHub-online-read"
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://literature-hub.test/api/v1/search/online");
    expect(parseJsonRequestBody(fetchMock.mock.calls[1] ?? [])).toMatchObject({
      query: "arXiv:1708.08382",
      top_k: 1,
      ingest: true,
      download: true,
      download_pdf: true
    });
    expect(parseJsonRequestBody(fetchMock.mock.calls[2] ?? [])).toMatchObject({
      arxiv_id: "1708.08382",
      identifier: "1708.08382",
      include_legacy: true,
      ensure_markdown: false
    });
  });

  it("reads LiteratureHub assets without triggering GPU conversion", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response(
          JSON.stringify({
            status: "success",
            id: "2408.06174",
            arxiv_id: "2408.06174",
            title: "Carrier Injection and Manipulation of Charge-Density Wave",
            abstract: "read api abstract",
            authors: ["Alice Zhang", "Bob Chen"],
            year: 2024,
            venue: "Physical Review B",
            doi: "10.1234/example",
            markdown_path: "/workspace/papers/2408.06174/2408.06174.md",
            structured_path: "/workspace/papers/2408.06174/2408.06174.structured.json",
            has_full_text: true
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.readPaper({
      candidate: {
        candidateId: "arxiv:2408.06174",
        title: "Carrier Injection and Manipulation of Charge-Density Wave",
        sourceMode: "arxiv",
        arxivId: "2408.06174"
      },
      sessionKey: "test"
    });

    expect(result.title).toBe("Carrier Injection and Manipulation of Charge-Density Wave");
    expect(result.authors).toEqual(["Alice Zhang", "Bob Chen"]);
    expect(result.year).toBe(2024);
    expect(result.venue).toBe("Physical Review B");
    expect(result.doi).toBe("10.1234/example");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).toMatchObject({
      identifier: "2408.06174",
      arxiv_id: "2408.06174",
      include_legacy: true,
      ensure_markdown: false
    });
  });

  it("uses LiteratureHub authors in deep research references and BibTeX", async () => {
    const backend = createDefaultReadingAgentBackend();
    const result = await backend.writeDeepResearchReport?.({
      userQuery: "请写 deep research 报告",
      sourceMode: "arxiv",
      sessionKey: "session_lithub_authors_bib",
      papers: [
        {
          candidateId: "arxiv:2408.06174",
          paperId: "2408.06174",
          title: "Carrier Injection and Manipulation of Charge-Density Wave",
          sourceMode: "arxiv",
          arxivId: "2408.06174",
          doi: "10.1234/example",
          authors: ["Alice Zhang", "Bob Chen"],
          year: 2024,
          venue: "Physical Review B",
          abstract: "read api abstract",
          contribution: "contribution",
          method: "method",
          experiments: "experiments",
          limitations: "limitations",
          keyTerms: ["charge-density wave"],
          artifacts: {
            markdown_path: "/workspace/papers/2408.06174/2408.06174.md"
          },
          updatedAt: new Date().toISOString()
        }
      ]
    });

    expect(result?.references[0]?.authors).toEqual(["Alice Zhang", "Bob Chen"]);
    expect(result?.reportMarkdown).toContain("[1] Alice Zhang, Bob Chen.");
    expect(result?.bibContent).toContain("author = {Alice Zhang and Bob Chen}");
    expect(result?.bibContent).toContain("journal = {Physical Review B}");
  });

  it("compresses only report input fields when compact input mode is enabled", async () => {
    const previousMode = process.env.READING_AGENT_REPORT_INPUT_MODE;
    process.env.READING_AGENT_REPORT_INPUT_MODE = "compact";
    let capturedInput = "";
    try {
      const backend = createDefaultReadingAgentBackend({
        llm: {
          async generate(input) {
            const userMessage = input.messages.find((item) => item.role === "user");
            capturedInput = typeof userMessage?.content === "string" ? userMessage.content : "";
            return "# Compact input report\n\n## 执行摘要\n证据来自 [1]。";
          },
          async complete() {
            return { content: "", toolCalls: [], finishReason: "stop" };
          }
        }
      });
      const result = await backend.writeDeepResearchReport?.({
        userQuery: "请写 deep research 报告",
        sourceMode: "arxiv",
        sessionKey: "session_deep_report_compact_input",
        papers: [{
          candidateId: "arxiv:2408.06174",
          paperId: "2408.06174",
          title: "Compact Input Fixture",
          sourceMode: "arxiv",
          arxivId: "2408.06174",
          abstract: "a".repeat(3000),
          contribution: "b".repeat(3000),
          method: "c".repeat(3000),
          experiments: "d".repeat(3000),
          limitations: "e".repeat(3000),
          keyTerms: Array.from({ length: 30 }, (_, index) => `term-${index}`),
          artifacts: { markdown_path: "/tmp/compact-input.md" },
          updatedAt: new Date().toISOString()
        }]
      });
      const payload = JSON.parse(capturedInput) as { papers: Array<Record<string, unknown>> };
      const paper = payload.papers[0] ?? {};
      expect(String(paper.abstract).length).toBeLessThanOrEqual(1850);
      expect(String(paper.contribution).length).toBeLessThanOrEqual(1250);
      expect(String(paper.method).length).toBeLessThanOrEqual(1650);
      expect(String(paper.experiments).length).toBeLessThanOrEqual(1650);
      expect(String(paper.limitations).length).toBeLessThanOrEqual(950);
      expect(paper.evidenceLevel).toBe("fulltext");
      expect(result?.reportMarkdown).toContain("Compact input report");
    } finally {
      if (previousMode === undefined) delete process.env.READING_AGENT_REPORT_INPUT_MODE;
      else process.env.READING_AGENT_REPORT_INPUT_MODE = previousMode;
    }
  });

  it("uses LiteratureHub online search then retries read when read reports paper not found", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    let readCallCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        readCallCount += 1;
        if (readCallCount === 1) {
          return new Response(
            JSON.stringify({
              status: "error",
              error: "paper_not_found"
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" }
            }
          );
        }
        return new Response(
          JSON.stringify({
            status: "success",
            id: "paper-local-1708",
            arxiv_id: "1708.08382",
            title: "A modular vector magnetometer",
            abstract: "Recovered through online acquisition",
            markdown_path: "/tmp/lithub/1708.08382.md",
            has_full_text: true
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        return new Response(
          JSON.stringify({
            status: "ok",
            query: "arXiv:1708.08382",
            ingested: 1,
            pdfs_downloaded: 1,
            results: [
              {
                id: "1708.08382",
                paper_id: "1708.08382",
                arxiv_id: "1708.08382",
                title: "A modular vector magnetometer",
                pdf_path: "/tmp/lithub/1708.08382.pdf"
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.readPaper({
      candidate: {
        candidateId: "arxiv:1708.08382v1",
        title: "A modular vector magnetometer",
        sourceMode: "arxiv",
        arxivId: "1708.08382v1"
      },
      sessionKey: "session_lithub_online_read_recovery"
    });

    expect(result.title).toBe("A modular vector magnetometer");
    expect(result.abstract).toBe("Recovered through online acquisition");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://literature-hub.test/api/v1/search/online");
    expect(parseJsonRequestBody(fetchMock.mock.calls[1] ?? [])).toMatchObject({
      query: "arXiv:1708.08382",
      top_k: 3,
      ingest: true,
      download: true,
      download_pdf: true
    });
    expect(parseJsonRequestBody(fetchMock.mock.calls[2] ?? [])).toMatchObject({
      arxiv_id: "1708.08382",
      identifier: "1708.08382",
      title: "A modular vector magnetometer",
      include_legacy: true,
      ensure_markdown: false
    });
    expect(parseJsonRequestBody(fetchMock.mock.calls[2] ?? [])).not.toHaveProperty("id");
    expect(parseJsonRequestBody(fetchMock.mock.calls[2] ?? [])).not.toHaveProperty("paper_id");
  });

  it("uses LiteratureHub online search when read succeeds without readable artifacts", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    let readCallCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        readCallCount += 1;
        if (readCallCount === 1) {
          return new Response(
            JSON.stringify({
              status: "ok",
              id: "doi-only-local",
              doi: "10.1234/example",
              title: "Recovered DOI Paper",
              abstract: "Metadata only"
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" }
            }
          );
        }
        return new Response(
          JSON.stringify({
            status: "ok",
            id: "doi-recovered",
            doi: "10.1234/example",
            title: "Recovered DOI Paper",
            abstract: "Recovered with markdown",
            markdown_path: "/tmp/lithub/recovered.md",
            has_full_text: true
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        return new Response(
          JSON.stringify({
            status: "ok",
            query: "10.1234/example",
            ingested: 1,
            pdfs_downloaded: 1,
            results: [
              {
                id: "doi-recovered",
                doi: "10.1234/example",
                title: "Recovered DOI Paper",
                pdf_path: "/tmp/lithub/recovered.pdf"
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.readPaper({
      candidate: {
        candidateId: "doi:10.1234/example",
        title: "Recovered DOI Paper",
        sourceMode: "arxiv",
        doi: "10.1234/example"
      },
      sessionKey: "session_lithub_missing_artifact_recovery"
    });

    expect(result.abstract).toBe("Recovered with markdown");
    expect(result.artifacts).toMatchObject({
      markdown_path: "/tmp/lithub/recovered.md"
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://literature-hub.test/api/v1/search/online");
    expect(parseJsonRequestBody(fetchMock.mock.calls[1] ?? [])).toMatchObject({
      query: "10.1234/example",
      ingest: true,
      download: true,
      download_pdf: true
    });
  });

  it("uses arxiv_id instead of paper_id when explicit arxiv paperId mirrors the arxiv id", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response(
          JSON.stringify({
            status: "success",
            id: "internal-paper-2606",
            arxiv_id: "2606.02739",
            title: "Correct Explicit arXiv Paper",
            abstract: "read api abstract",
            markdown_path: "/workspace/papers/2606.02739/2606.02739.md",
            has_full_text: true
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.readPaper({
      candidate: {
        candidateId: "arxiv:2606.02739",
        paperId: "2606.02739",
        title: "arXiv 2606.02739",
        sourceMode: "arxiv",
        arxivId: "2606.02739",
        url: "https://arxiv.org/abs/2606.02739"
      },
      sessionKey: "test"
    });

    expect(result.arxivId).toBe("2606.02739");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).toMatchObject({
      identifier: "2606.02739",
      arxiv_id: "2606.02739",
      title: "arXiv 2606.02739",
      ensure_markdown: false
    });
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).not.toHaveProperty("id");
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).not.toHaveProperty("paper_id");
  });

  it("falls back to reader service when LiteratureHub returns an error payload", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.READING_PAPER_READER_URL = "https://reader-service.test/read";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response(
          JSON.stringify({
            status: "error",
            error: "paper_not_found"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        return new Response(
          JSON.stringify({
            status: "ok",
            query: "arXiv:1706.03762",
            results: []
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://reader-service.test/read") {
        return new Response(
          JSON.stringify({
            status: "ok",
            title: "Reader fallback title",
            abstract: "Reader fallback abstract",
            contribution: "Reader fallback contribution",
            method: "Reader fallback method",
            experiments: "Reader fallback experiments",
            limitations: "Reader fallback limitations",
            key_terms: ["reader", "fallback"]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.readPaper({
      candidate: {
        candidateId: "arxiv:1706.03762",
        title: "Attention Is All You Need",
        sourceMode: "arxiv",
        arxivId: "1706.03762"
      },
      sessionKey: "session_lithub_error_fallback",
      projectId: "project_lithub_error_fallback"
    });

    expect(result.title).toBe("Reader fallback title");
    expect(result.contribution).toBe("Reader fallback contribution");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://literature-hub.test/api/v1/search/online");
  });

  it("preserves abstract from LiteratureHub read responses", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(payload).toMatchObject({
          arxiv_id: "1706.03762",
          identifier: "1706.03762"
        });
        return new Response(
          JSON.stringify({
            id: "1706.03762",
            arxiv_id: "1706.03762",
            title: "Attention Is All You Need",
            abstract: "Transformer abstract from literature hub"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.readPaper({
      candidate: {
        candidateId: "arxiv:1706.03762",
        title: "Attention Is All You Need",
        sourceMode: "arxiv",
        arxivId: "1706.03762"
      },
      sessionKey: "session_lithub_abstract",
      projectId: "project_lithub_abstract"
    });

    expect(result.abstract).toBe("Transformer abstract from literature hub");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("uses default timeout when LITERATURE_HUB_TIMEOUT_S is invalid", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.LITERATURE_HUB_TIMEOUT_S = "invalid";

    vi.useFakeTimers();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted_early"));
        });
        setTimeout(() => {
          resolve(
            new Response(
              JSON.stringify({
                hits: [
                  {
                    id: "1706.03762",
                    title: "Attention Is All You Need",
                    abstract: "Transformer paper",
                    score: 0.9
                  }
                ],
                total: 1,
                mode_used: "hybrid"
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" }
              }
            )
          );
        }, 1);
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const pending = backend.searchLiterature({
      query: "transformer",
      sourceMode: "arxiv",
      topK: 3,
      sessionKey: "session_timeout_invalid_env",
      projectId: "project_timeout_invalid_env"
    });

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result.backend).toBe("literatureHub");
    expect(result.items.length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("accepts new LiteratureHub offline search response shape", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/search/offline") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        query: "kagome superconductor",
        mode: "hybrid",
        page: 1,
        per_page: 5
      });
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "paper-uuid-1",
              title: "Kagome superconductivity under pressure",
              authors: ["Author One"],
              abstract: "Kagome abstract",
              doi: "10.1234/kagome",
              venue: "Physical Review B",
              published_at: "2024-01-01",
              pdf_path: "/workspace/papers/kagome.pdf",
              markdown_path: "/workspace/markdown/kagome.md",
              score: 0.98
            }
          ],
          total: 1,
          page: 1,
          per_page: 5
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "kagome superconductor",
      sourceMode: "arxiv",
      topK: 5,
      sessionKey: "session_lithub_results_shape",
      projectId: "project_lithub_results_shape"
    });

    expect(result.backend).toBe("literatureHub");
    expect(result.items[0]).toMatchObject({
      paperId: "paper-uuid-1",
      title: "Kagome superconductivity under pressure",
      doi: "10.1234/kagome",
      pdfPath: "/workspace/papers/kagome.pdf",
      metadata: {
        doi: "10.1234/kagome",
        markdown_path: "/workspace/markdown/kagome.md",
        venue: "Physical Review B"
      }
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("merges LiteratureHub bucketed search results when hits is empty", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/search/offline") {
        return new Response("unexpected_url", { status: 500 });
      }
      return new Response(
        JSON.stringify({
          hits: [],
          local_results: [
            {
              id: "paper-uuid-local",
              title: "Bucketed local kagome result",
              doi: "10.1234/local-kagome",
              pdf_path: "/workspace/papers/local-kagome.pdf",
              markdown_path: "/workspace/markdown/local-kagome.md",
              score: 0.87
            }
          ],
          online_results: [
            {
              id: "paper-uuid-online",
              title: "Bucketed online kagome result",
              doi: "10.1234/online-kagome",
              pdf_path: "/workspace/papers/online-kagome.pdf",
              markdown_path: "/workspace/markdown/online-kagome.md",
              score: 0.82
            }
          ],
          total: 2
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "kagome superconductor",
      sourceMode: "arxiv",
      topK: 5,
      sessionKey: "session_lithub_empty_hits_bucket_shape",
      projectId: "project_lithub_empty_hits_bucket_shape"
    });

    expect(result.backend).toBe("literatureHub");
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      paperId: "paper-uuid-local",
      title: "Bucketed local kagome result",
      doi: "10.1234/local-kagome",
      pdfPath: "/workspace/papers/local-kagome.pdf"
    });
    expect(result.items[1]).toMatchObject({
      paperId: "paper-uuid-online",
      title: "Bucketed online kagome result",
      doi: "10.1234/online-kagome",
      pdfPath: "/workspace/papers/online-kagome.pdf"
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("finds similar papers through LiteratureHub without changing normal search flow", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/search/similar-pdf") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        pdf_path: "/workspace/papers/query.pdf",
        top_k: 2,
        online: true,
        mode: "hybrid"
      });
      return new Response(
        JSON.stringify({
          query: {
            pdf_path: "/workspace/papers/query.pdf",
            paper_id: "query-paper",
            title: "Query Paper"
          },
          results: [
            {
              source: "local",
              id: "similar-paper",
              title: "Similar Kagome Paper",
              doi: "10.1234/similar",
              score: 0.91,
              pdf_path: "/workspace/papers/similar.pdf",
              markdown_path: "/workspace/markdown/similar.md"
            }
          ],
          count: 1
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.findSimilarPapers?.({
      pdfPath: "/workspace/papers/query.pdf",
      topK: 2,
      online: true,
      mode: "hybrid"
    });

    expect(result).toMatchObject({
      backend: "literatureHub-similar-pdf",
      query: "/workspace/papers/query.pdf",
      items: [
        {
          paperId: "similar-paper",
          title: "Similar Kagome Paper",
          doi: "10.1234/similar",
          pdfPath: "/workspace/papers/similar.pdf",
          metadata: {
            doi: "10.1234/similar",
            markdown_path: "/workspace/markdown/similar.md"
          }
        }
      ]
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not expose similar paper search when LiteratureHub is not configured", () => {
    const backend = createDefaultReadingAgentBackend();

    expect(backend.findSimilarPapers).toBeUndefined();
  });

  it("accepts LiteratureHub similar-pdf local and online result buckets", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/search/similar-pdf") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        title: "EnvBench: A Benchmark for Automated Environment Setup",
        top_k: 8,
        online: true,
        mode: "hybrid"
      });
      return new Response(
        JSON.stringify({
          status: "success",
          results: [],
          query_paper: {
            source: "local",
            matched_by: "title",
            paper_id: "envbench-paper",
            title: "EnvBench: A Benchmark for Automated Environment Setup",
            arxiv_id: "2503.14443"
          },
          local_results: [
            {
              source: "local",
              rank: 1,
              paper_id: "piper-paper",
              title: "PIPer: On-Device Environment Setup via Online Reinforcement Learning",
              arxiv_id: "2509.25455",
              pdf_path: "/workspace/papers/2509.25455.pdf",
              markdown_path: "/workspace/markdown/2509.25455.md",
              similarity_score: 7.99
            }
          ],
          online_results: [
            {
              source: "local+online",
              rank: 2,
              is_in_local: true,
              local_paper_id: "piper-paper",
              paper_id: "piper-paper",
              title: "PIPer: On-Device Environment Setup via Online Reinforcement Learning",
              arxiv_id: "2509.25455",
              doi: "10.48550/arxiv.2509.25455",
              pdf_path: "/workspace/papers/2509.25455.pdf",
              markdown_path: "/workspace/markdown/2509.25455.md"
            }
          ],
          diagnostics: {
            local_total: 2,
            online_count: 1
          }
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.findSimilarPapers?.({
      title: "EnvBench: A Benchmark for Automated Environment Setup",
      topK: 8,
      online: true,
      mode: "hybrid"
    });

    expect(result).toMatchObject({
      backend: "literatureHub-similar-pdf",
      query: "EnvBench: A Benchmark for Automated Environment Setup",
      items: [
        {
          paperId: "piper-paper",
          title: "PIPer: On-Device Environment Setup via Online Reinforcement Learning",
          arxivId: "2509.25455",
          pdfPath: "/workspace/papers/2509.25455.pdf",
          score: 7.99,
          metadata: {
            backend: "literatureHub-similar-pdf",
            mode: "hybrid",
            source: "local",
            similarity_score: 7.99,
            rank: 1,
            markdown_path: "/workspace/markdown/2509.25455.md"
          }
        }
      ]
    });
    expect(result?.items).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries similar-pdf with resolved pdf path when title-only lookup returns empty", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;

      if (url === "https://literature-hub.test/api/v1/search/similar-pdf") {
        if (payload.title === "ResearchEnvBench" && !payload.pdf_path) {
          return new Response(
            JSON.stringify({
              status: "success",
              results: [],
              local_results: [],
              online_results: []
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" }
            }
          );
        }

        expect(payload).toMatchObject({
          pdf_path: "/workspace/papers/research-envbench.pdf",
          top_k: 6,
          online: true,
          mode: "hybrid"
        });
        return new Response(
          JSON.stringify({
            status: "success",
            local_results: [
              {
                source: "local",
                paper_id: "repolaunch-paper",
                title: "RepoLaunch: Automating Build&Test Pipeline of Code Repositories on A",
                arxiv_id: "2603.05026",
                pdf_path: "/workspace/papers/2603.05026.pdf",
                similarity_score: 8.1
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }

      if (url === "https://literature-hub.test/api/v1/read") {
        expect(payload).toMatchObject({
          title: "ResearchEnvBench",
          identifier: "ResearchEnvBench"
        });
        return new Response(
          JSON.stringify({
            status: "success",
            id: "2603.06739",
            arxiv_id: "2603.06739",
            title: "ResearchEnvBench: Benchmarking Agents on Environment Synthesis for Research Code Execution",
            pdf_path: "/workspace/papers/research-envbench.pdf"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }

      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.findSimilarPapers?.({
      title: "ResearchEnvBench",
      topK: 6,
      online: true,
      mode: "hybrid"
    });

    expect(result).toMatchObject({
      backend: "literatureHub-similar-pdf",
      query: "ResearchEnvBench",
      items: [
        {
          paperId: "repolaunch-paper",
          title: "RepoLaunch: Automating Build&Test Pipeline of Code Repositories on A",
          arxivId: "2603.05026",
          pdfPath: "/workspace/papers/2603.05026.pdf",
          score: 8.1
        }
      ]
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("accepts LiteratureHub similar-pdf documents task response shape", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/search/similar-pdf") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        title: "ResearchEnvBench",
        top_k: 10,
        online: true,
        mode: "hybrid"
      });
      return new Response(
        JSON.stringify({
          task_id: "similar_20260608T120905Z_c80790e7",
          documents: [
            {
              title: "ResearchEnvBench: Benchmarking Agents on Environment Synthesis for Research Code Execution",
              path: "/workspace/literature/literature/markdown/2603.06739/2603.06739.md",
              status: "success"
            },
            {
              title: "EnvBench: A Benchmark for Automated Environment Setup",
              path: "/workspace/literature/literature/markdown/2503.14443/2503.14443.md",
              status: "success"
            },
            {
              title: "ResearcherBench: Evaluating Deep AI Research Systems on the Frontiers of Scientific Inquiry",
              path: "/workspace/arxiv/pdfs/2507.16280v1.pdf",
              status: "success"
            }
          ]
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.findSimilarPapers?.({
      title: "ResearchEnvBench",
      topK: 10,
      online: true,
      mode: "hybrid"
    });

    expect(result).toMatchObject({
      backend: "literatureHub-similar-pdf",
      query: "ResearchEnvBench"
    });
    expect(result?.items).toHaveLength(3);
    expect(result?.items[0]).toMatchObject({
      paperId: "2603.06739",
      arxivId: "2603.06739",
      title: "ResearchEnvBench: Benchmarking Agents on Environment Synthesis for Research Code Execution",
      metadata: {
        markdown_path:
          "/workspace/literature/literature/markdown/2603.06739/2603.06739.md",
        source: "similar-pdf-documents"
      }
    });
    expect(result?.items[2]).toMatchObject({
      paperId: "2507.16280v1",
      arxivId: "2507.16280v1",
      pdfPath: "/workspace/arxiv/pdfs/2507.16280v1.pdf"
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("falls back to LiteratureHub online search for explicit paper target when offline is low-confidence", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/search/offline") {
        return new Response(
          JSON.stringify({
            hits: [
              {
                id: "old-1",
                title: "An old unrelated memory agent paper",
                abstract: "not the requested paper",
                score: 0.8
              }
            ],
            total: 1,
            mode_used: "hybrid"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(payload).toMatchObject({
          limit: 3,
          top_k: 3,
          save_to_library: true,
          ingest: true
        });
        return new Response(
          JSON.stringify({
            status: "success",
            source: "semantic_scholar",
            query: "MemAgent: Reshaping Long-Context LLM with Multi-Conv RL-based Memory Agent",
            count: 1,
            ingested: 1,
            pdfs_downloaded: 1,
            results: [
              {
                id: "new-1",
                paper_id: "new-1",
                arxiv_id: "2504.00022",
                title: "MemAgent: Reshaping Long-Context LLM with Multi-Conv RL-based Memory Agent",
                abstract: "target paper",
                score: 1,
                pdf_path: "/workspace/papers/2504.00022.pdf",
                markdown_path: "/workspace/papers/2504.00022.md",
                references_path: "/workspace/papers/2504.00022.references.json",
                structured_path: "/workspace/papers/2504.00022.structured.json",
                has_full_text: true
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "搜索阅读文章：MemAgent: Reshaping Long-Context LLM with Multi-Conv RL-based Memory Agent",
      sourceMode: "arxiv",
      topK: 3,
      explicitPaperTarget: true,
      sessionKey: "session_explicit_online_fallback",
      projectId: "project_explicit_online_fallback"
    });

    expect(result.backend).toBe("literatureHub-online-fallback");
    expect(result.items[0]?.title).toContain("MemAgent");
    expect(result.items[0]?.metadata).toMatchObject({
      markdown_path: "/workspace/papers/2504.00022.md",
      structured_path: "/workspace/papers/2504.00022.structured.json",
      references_path: "/workspace/papers/2504.00022.references.json",
      has_full_text: true
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("passes structured online search fields to LiteratureHub when combining offline and online", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/search/offline") {
        return new Response(
          JSON.stringify({
            hits: [
              {
                id: "offline-topic",
                title: "Repository setup agents for research code",
                abstract: "local readable paper",
                score: 0.8,
                markdown_path: "/workspace/papers/offline-topic.md",
                has_full_text: true
              }
            ],
            total: 1,
            mode_used: "hybrid"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        expect(parseJsonRequestBody([input, init])).toMatchObject({
          query: "LLM agents for research code environment setup",
          top_k: 10,
          search_queries: [
            "research code environment setup agents",
            "LLM agents environment synthesis benchmark"
          ],
          keywords: ["LLM agents", "environment setup", "research code execution"],
          related_papers: [
            {
              title: "ResearchEnvBench: Benchmarking Agents on Environment Synthesis for Research Code Execution",
              arxiv_id: "2606.02739"
            }
          ],
          filters: {
            year_from: 2024,
            year_to: null,
            categories: ["Computer Science"]
          },
          discipline: "computer_science",
          ingest: true,
          download: true
        });
        return new Response(
          JSON.stringify({
            status: "success",
            source: "semantic_scholar",
            count: 1,
            ingested: 1,
            pdf_downloaded: 1,
            results: [
              {
                id: "online-topic",
                paper_id: "online-topic",
                title: "Environment Synthesis Agents for Research Code Execution",
                abstract: "online paper",
                score: 1,
                pdf_path: "/workspace/papers/online-topic.pdf",
                has_full_text: true
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "LLM agents for research code environment setup",
      sourceMode: "arxiv",
      topK: 10,
      intent: "broad_topic",
      searchPolicy: "offline_and_online",
      searchQueries: [
        "research code environment setup agents",
        "LLM agents environment synthesis benchmark"
      ],
      keywords: ["LLM agents", "environment setup", "research code execution"],
      relatedPapers: [
        {
          title: "ResearchEnvBench: Benchmarking Agents on Environment Synthesis for Research Code Execution",
          arxivId: "2606.02739"
        }
      ],
      filters: {
        yearFrom: 2024,
        categories: ["Computer Science"]
      },
      discipline: "computer_science",
      requireReadableArtifacts: true,
      sessionKey: "session_structured_online",
      projectId: "project_structured_online"
    });

    expect(result.backend).toBe("literatureHub-offline-online");
    expect(result.items.map((item) => item.paperId)).toEqual(expect.arrayContaining(["offline-topic", "online-topic"]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses online_only without calling LiteratureHub offline search", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/search/offline") {
        return new Response("should_not_call_offline", { status: 500 });
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        expect(parseJsonRequestBody([input, init])).toMatchObject({
          query: "Perovskite-organic tandem solar cells with a photo-transformable stabilizer",
          search_queries: ["Perovskite-organic tandem solar cells with a photo-transformable stabilizer"],
          top_k: 3
        });
        return new Response(
          JSON.stringify({
            status: "success",
            source: "semantic_scholar",
            count: 1,
            ingested: 1,
            results: [
              {
                id: "online-title",
                paper_id: "online-title",
                title: "Perovskite-organic tandem solar cells with a photo-transformable stabilizer",
                abstract: "target",
                score: 1
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "Perovskite-organic tandem solar cells with a photo-transformable stabilizer",
      sourceMode: "arxiv",
      topK: 3,
      intent: "paper_title",
      searchPolicy: "online_only",
      searchQueries: ["Perovskite-organic tandem solar cells with a photo-transformable stabilizer"],
      sessionKey: "session_online_only",
      projectId: "project_online_only"
    });

    expect(result.backend).toBe("literatureHub-online");
    expect(result.items[0]?.title).toContain("Perovskite-organic tandem");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://literature-hub.test/api/v1/search/online");
  });

  it("uses a short dedicated timeout for LiteratureHub online search", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.LITERATURE_HUB_ONLINE_TIMEOUT_S = "1";
    vi.useFakeTimers();

    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted_online_search")));
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = searchOnlineViaLiteratureHub({
      query: "online timeout probe",
      topK: 3,
      ingest: false,
      download: false
    });
    const rejection = expect(pending).rejects.toThrow("aborted_online_search");

    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;

    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps offline results when online fallback has no readable artifacts", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/search/offline") {
        return new Response(
          JSON.stringify({
            hits: [
              {
                id: "offline-1",
                paper_id: "offline-1",
                arxiv_id: "2401.00001",
                title: "An unrelated old paper",
                abstract: "low confidence but locally readable enough to keep",
                score: 0.4,
                pdf_path: "/workspace/papers/offline-1.pdf"
              }
            ],
            total: 1,
            mode_used: "hybrid"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        return new Response(
          JSON.stringify({
            status: "success",
            source: "semantic_scholar",
            count: 1,
            ingested: 1,
            pdfs_downloaded: 0,
            results: [
              {
                id: "online-title-only",
                paper_id: "online-title-only",
                title: "Ferroelectric negative capacitance oscillator target",
                abstract: "online metadata without pdf or markdown",
                score: 1
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "Ferroelectric negative capacitance oscillator target",
      sourceMode: "arxiv",
      topK: 3,
      searchPolicy: "offline_then_online_fallback",
      requireReadableArtifacts: true,
      onlineFallbackHint: {
        eligible: true,
        reason: "previous_search_low_confidence"
      },
      sessionKey: "session_unreadable_online_fallback",
      projectId: "project_unreadable_online_fallback"
    });

    expect(result.backend).toBe("literatureHub");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.paperId).toBe("offline-1");
    expect(result.items[0]?.title).toBe("An unrelated old paper");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe("https://literature-hub.test/api/v1/search/online");
  });

  it("uses LiteratureHub read-first in mineruPdfToMarkdown and skips mineru service call", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.READING_MINERU_SERVICE_URL = "https://mineru-service.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response(
          JSON.stringify({
            status: "success",
            id: "2408.06174",
            arxiv_id: "2408.06174",
            title: "Carrier Injection and Manipulation of Charge-Density Wave",
            abstract: "read api abstract",
            pdf_path: "/workspace/papers/2408.06174.pdf",
            markdown_path: "/workspace/papers/2408.06174/2408.06174.md",
            references_path: "/workspace/papers/2408.06174/2408.06174.references.json",
            structured_path: "/workspace/papers/2408.06174/2408.06174.structured.json",
            has_full_text: true
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url.includes("mineru-service.test")) {
        return new Response("should_not_call_mineru_service", { status: 500 });
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.mineruPdfToMarkdown?.({
      pdfPath: "/workspace/papers/2408.06174.pdf",
      arxivId: "2408.06174"
    });

    expect(result).toMatchObject({
      status: "success",
      arxiv_id: "2408.06174",
      markdown_path: "/workspace/papers/2408.06174/2408.06174.md",
      structured_path: "/workspace/papers/2408.06174/2408.06174.structured.json"
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).toMatchObject({
      identifier: "2408.06174",
      arxiv_id: "2408.06174",
      ensure_markdown: true
    });
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).not.toHaveProperty("paper_id");
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).not.toHaveProperty("id");
  });

  it("normalizes versioned arxiv ids before LiteratureHub read-first", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.READING_MINERU_SERVICE_URL = "https://mineru-service.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response(
          JSON.stringify({
            status: "success",
            id: "9bc1ec82-ec3b-49f4-9672-633b7607040a",
            arxiv_id: "2310.00573",
            title: "Introduction to SQUID Sensors for Electronics Engineers",
            pdf_path: "/workspace/papers/2310.00573v1.pdf",
            markdown_path: "/workspace/2310.00573/2310.00573.md",
            has_full_text: true
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url.includes("mineru-service.test")) {
        return new Response("should_not_call_mineru_service", { status: 500 });
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.mineruPdfToMarkdown?.({
      pdfPath: "/workspace/papers/2310.00573v1.pdf",
      arxivId: "2310.00573v1"
    });

    expect(result).toMatchObject({
      status: "success",
      arxiv_id: "2310.00573",
      markdown_path: "/workspace/2310.00573/2310.00573.md"
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).toMatchObject({
      identifier: "2310.00573",
      arxiv_id: "2310.00573",
      ensure_markdown: true
    });
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).not.toHaveProperty("paper_id");
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).not.toHaveProperty("id");
  });

  it("skips LiteratureHub read-first by default when only pdf path looks like arxiv id", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.READING_MINERU_SERVICE_URL = "https://mineru-service.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response("should_not_call_literature_hub_read", { status: 500 });
      }
      if (url === "https://mineru-service.test/v1/pdf_to_markdown") {
        return new Response(
          JSON.stringify({
            status: "success",
            markdown_path: "/tmp/local-2024.12345.md",
            structured_path: "/tmp/local-2024.12345.structured.json"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.mineruPdfToMarkdown?.({
      pdfPath: "/tmp/uploads/2024.12345.pdf"
    });

    expect(result).toMatchObject({
      status: "success",
      markdown_path: "/tmp/local-2024.12345.md"
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://mineru-service.test/v1/pdf_to_markdown",
      expect.objectContaining({
        method: "POST"
      })
    );
  });

  it("uses LiteratureHub MinerU batch tasks endpoint when configured", async () => {
    process.env.READING_MINERU_SERVICE_URL = "https://literature-hub.test/api/v1/mineru/tasks";
    process.env.READING_MINERU_OUTPUT_ROOT_DIR = "/tmp/mineru-output";
    process.env.READING_MINERU_TASKS_BACKEND = "hybrid-auto-engine";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/mineru/tasks") {
        return new Response(
          JSON.stringify({
            batch_task_id: "batch_1",
            status: "completed",
            backend: "hybrid-auto-engine",
            items: [
              {
                item_id: "item_1",
                status: "completed",
                paper_id: "external_1",
                pdf_path: "/tmp/uploads/example paper.pdf",
                markdown_path: "/tmp/mineru-output/example_paper/example_paper.md"
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.mineruPdfToMarkdown?.({
      pdfPath: "/tmp/uploads/example paper.pdf"
    });

    expect(result).toMatchObject({
      status: "success",
      paper_id: "external_1",
      pdf_path: "/tmp/uploads/example paper.pdf",
      markdown_path: "/tmp/mineru-output/example_paper/example_paper.md"
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://literature-hub.test/api/v1/mineru/tasks",
      expect.objectContaining({
        method: "POST"
      })
    );
    expect(parseJsonRequestBody(fetchMock.mock.calls[0] ?? [])).toMatchObject({
      backend: "hybrid-auto-engine",
      skip_existing: true,
      items: [
        {
          pdf_path: "/tmp/uploads/example paper.pdf",
          markdown_path: "/tmp/mineru-output/example_paper/example_paper.md"
        }
      ]
    });
  });

  it("enables LiteratureHub read-first from pdf path when arxiv inference opt-in is true", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    process.env.READING_MINERU_SERVICE_URL = "https://mineru-service.test";
    process.env.READING_ALLOW_INFER_ARXIV_FROM_PDF_PATH = "true";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/read") {
        return new Response(
          JSON.stringify({
            status: "success",
            id: "2024.12345",
            arxiv_id: "2024.12345",
            markdown_path: "/workspace/papers/2024.12345/2024.12345.md",
            structured_path: "/workspace/papers/2024.12345/2024.12345.structured.json"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url.includes("mineru-service.test")) {
        return new Response("should_not_call_mineru_service", { status: 500 });
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.mineruPdfToMarkdown?.({
      pdfPath: "/tmp/uploads/2024.12345.pdf"
    });

    expect(result).toMatchObject({
      status: "success",
      arxiv_id: "2024.12345",
      markdown_path: "/workspace/papers/2024.12345/2024.12345.md"
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://literature-hub.test/api/v1/read",
      expect.objectContaining({
        method: "POST"
      })
    );
  });

  it("keeps offline path for normal topic search without triggering online fallback", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/search/offline") {
        return new Response(
          JSON.stringify({
            hits: [
              {
                id: "paper-1",
                title: "Transformer Scaling Laws",
                abstract: "topic relevant",
                score: 0.9
              }
            ],
            total: 1,
            mode_used: "hybrid"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "请总结最近的 transformer 论文",
      sourceMode: "arxiv",
      topK: 3,
      explicitPaperTarget: false,
      sessionKey: "session_topic_offline_only",
      projectId: "project_topic_offline_only"
    });

    expect(result.backend).toBe("literatureHub");
    expect(result.items.length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("triggers online fallback from orchestrator hint when previous search was low-confidence", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://literature-hub.test/api/v1/search/offline") {
        return new Response(
          JSON.stringify({
            hits: [
              {
                id: "old-2",
                title: "A loosely related detector paper",
                abstract: "not exact",
                score: 0.7
              }
            ],
            total: 1,
            mode_used: "hybrid"
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      if (url === "https://literature-hub.test/api/v1/search/online") {
        return new Response(
          JSON.stringify({
            status: "success",
            source: "semantic_scholar",
            query: "Design and Performance of a Monolithic Plastic Scintillator Tracker with Embedded Scatterers",
            count: 1,
            ingested: 1,
            pdfs_downloaded: 1,
            results: [
              {
                id: "new-2",
                paper_id: "new-2",
                arxiv_id: "2504.12345",
                title: "Design and Performance of a Monolithic Plastic Scintillator Tracker with Embedded Scatterers",
                abstract: "target hit",
                score: 1
              }
            ]
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        );
      }
      return new Response("unexpected_url", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "Design and Performance of a Monolithic Plastic Scintillator Tracker with Embedded Scatterers",
      sourceMode: "arxiv",
      topK: 3,
      explicitPaperTarget: false,
      onlineFallbackHint: {
        eligible: true,
        reason: "previous_search_low_confidence"
      },
      sessionKey: "session_hint_online_fallback",
      projectId: "project_hint_online_fallback"
    });

    expect(result.backend).toBe("literatureHub-online-fallback");
    expect(result.items[0]?.title).toContain("Monolithic Plastic Scintillator Tracker");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps scipapers source-mode inference for non-LiteratureHub search backends", async () => {
    process.env.READING_SEARCH_SERVICE_URL = "https://legacy-reading-search.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://legacy-reading-search.test") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        query: "protein engineering clinical biology benchmark",
        sourceMode: "scipapers",
        topK: 4
      });
      return new Response(
        JSON.stringify({
          query: payload.query,
          source_mode: "scipapers",
          backend: "legacy-search-service",
          items: [
            {
              candidateId: "sci-1",
              paperId: "sci-1",
              title: "Clinical Protein Engineering Benchmark",
              sourceMode: "scipapers",
              abstract: "biology hit"
            }
          ]
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "protein engineering clinical biology benchmark",
      topK: 4,
      sessionKey: "session_scipapers_fallback",
      projectId: "project_scipapers_fallback"
    });

    expect(result.sourceMode).toBe("scipapers");
    expect(result.backend).toBe("legacy-search-service");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("preserves scipapers fallback routing when LiteratureHub is configured", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async () => new Response("unexpected_literaturehub_call", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.searchLiterature({
      query: "protein engineering clinical biology benchmark",
      topK: 4,
      sessionKey: "session_scipapers_with_literaturehub",
      projectId: "project_scipapers_with_literaturehub"
    });

    expect(result.sourceMode).toBe("scipapers");
    expect(result.backend).toBe("scipapers-local-sim");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls LiteratureHub references endpoint with normalized payload", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/papers/references") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        identifier: "1706.03762",
        limit: 10,
        offset: 5,
        influential_only: true,
        include_contexts: false,
        fresh: false
      });
      return new Response(
        JSON.stringify({
          status: "success",
          direction: "references",
          identifier: "1706.03762",
          identifier_type: "arxiv_id",
          external_id: "arxiv:1706.03762",
          total: 1,
          count: 1,
          offset: 5,
          limit: 10,
          cache_hit: true,
          results: [
            {
              s2_paper_id: "43428880d75b3a14257c3ee9bda054e61eb869c0",
              arxiv_id: "1705.03122",
              title: "Convolutional Sequence to Sequence Learning",
              authors: ["Jonas Gehring"],
              year: 2017,
              venue: "ICML",
              is_influential: true
            }
          ]
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.getPaperReferences?.({
      identifier: "arXiv:1706.03762",
      limit: 10,
      offset: 5,
      influentialOnly: true
    });

    expect(result).toBeDefined();
    expect(result?.status).toBe("success");
    expect(result?.direction).toBe("references");
    expect(result?.results[0]?.title).toContain("Convolutional Sequence");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("accepts new LiteratureHub references response shape", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/papers/references") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        doi: "10.1234/source-paper",
        identifier: "10.1234/source-paper",
        limit: 20,
        offset: 0
      });
      return new Response(
        JSON.stringify({
          paper: {
            id: "source-paper",
            title: "Source Paper",
            doi: "10.1234/source-paper"
          },
          references: [
            {
              title: "Referenced Paper",
              doi: "10.1234/referenced",
              authors: ["Author Two"],
              venue: "Journal",
              published_at: "2020-01-01"
            }
          ],
          source: "semantic_scholar",
          cached: true
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.getPaperReferences?.({
      doi: "10.1234/source-paper"
    });

    expect(result).toMatchObject({
      status: "success",
      direction: "references",
      identifier: "10.1234/source-paper",
      count: 1,
      results: [
        {
          title: "Referenced Paper",
          doi: "10.1234/referenced",
          authors: ["Author Two"]
        }
      ]
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("normalizes arXiv-prefixed identifier for citations endpoint", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/papers/citations") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        identifier: "1706.03762",
        limit: 20,
        offset: 0
      });
      return new Response(
        JSON.stringify({
          status: "success",
          direction: "citations",
          identifier: "1706.03762",
          identifier_type: "arxiv_id",
          external_id: "arxiv:1706.03762",
          total: 0,
          count: 0,
          offset: 0,
          limit: 20,
          results: []
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.getPaperCitations?.({
      identifier: "arXiv:1706.03762"
    });

    expect(result).toBeDefined();
    expect(result?.status).toBe("success");
    expect(result?.direction).toBe("citations");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("normalizes DOI-prefixed identifier for citation endpoints", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url !== "https://literature-hub.test/api/v1/papers/references") {
        return new Response("unexpected_url", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      expect(payload).toMatchObject({
        identifier: "10.1038/s41586-023-00000-0",
        limit: 20,
        offset: 0
      });
      return new Response(
        JSON.stringify({
          status: "success",
          direction: "references",
          identifier: "10.1038/s41586-023-00000-0",
          identifier_type: "doi",
          external_id: "doi:10.1038/s41586-023-00000-0",
          total: 0,
          count: 0,
          offset: 0,
          limit: 20,
          results: []
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.getPaperReferences?.({
      identifier: "A title-like value should not override a valid DOI alias",
      doi: "doi:10.1038/s41586-023-00000-0"
    });

    expect(result).toBeDefined();
    expect(result?.status).toBe("success");
    expect(result?.identifier).toBe("10.1038/s41586-023-00000-0");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects title-like identifier for citation endpoints", async () => {
    process.env.LITERATURE_HUB_URL = "https://literature-hub.test";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const backend = createDefaultReadingAgentBackend();
    const result = await backend.getPaperCitations?.({
      identifier: "Attention Is All You Need"
    });

    expect(result).toBeDefined();
    expect(result?.status).toBe("error");
    expect(result?.error).toContain("identifier must be UUID");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("instructs summarize llm to follow user query language", async () => {
    let capturedSystemPrompt = "";
    const backend = createDefaultReadingAgentBackend({
      llm: {
        async generate(input) {
          const systemMessage = input.messages.find((item) => item.role === "system");
          capturedSystemPrompt = typeof systemMessage?.content === "string" ? systemMessage.content : "";
          return JSON.stringify({
            overview: "中文综述",
            themes: ["主题A"],
            openQuestions: [],
            paperSummaries: [{ paperId: "2303.17220", title: "Milestones", oneLine: "概述 [arXiv:2303.17220]" }]
          });
        },
        async complete() {
          return {
            content: "",
            toolCalls: [],
            finishReason: "stop"
          };
        }
      }
    });

    const result = await backend.summarize({
      userQuery: "请用中文总结自动驾驶最新论文",
      sourceMode: "arxiv",
      sessionKey: "session_summary_language",
      papers: [
        {
          candidateId: "arxiv:2303.17220",
          paperId: "2303.17220",
          title: "Milestones in Autonomous Driving and Intelligent Vehicles",
          sourceMode: "arxiv",
          arxivId: "2303.17220",
          abstract: "abstract",
          contribution: "contribution",
          method: "method",
          experiments: "experiments",
          limitations: "limitations",
          keyTerms: ["autonomous driving"],
          updatedAt: new Date().toISOString()
        }
      ]
    });

    expect(result.overview).toBe("中文综述");
    expect(capturedSystemPrompt).toContain("Output language must follow the user's query language");
    expect(capturedSystemPrompt).toContain("if the query is Chinese, write all fields in Chinese");
  });

  it("extracts deep research markdown from loose llm json with invalid markdown escapes", async () => {
    const backend = createDefaultReadingAgentBackend({
      llm: {
        async generate() {
          return [
            "{",
            '  "title": "低温报告",',
            '  "reportMarkdown": "# 低温报告\\n\\n## 执行摘要\\n需要讨论 1/\\`f\\` 噪声 [1]。",',
            '  "executiveSummary": ["摘要"],',
            '  "sections": [],',
            '  "comparisonTables": [],',
            '  "consensus": [],',
            '  "disagreements": [],',
            '  "limitations": [],',
            '  "openQuestions": [],',
            '  "references": []',
            "}"
          ].join("\n");
        },
        async complete() {
          return {
            content: "",
            toolCalls: [],
            finishReason: "stop"
          };
        }
      }
    });

    const result = await backend.writeDeepResearchReport?.({
      userQuery: "请写 deep research 报告",
      sourceMode: "arxiv",
      sessionKey: "session_deep_report_loose_json",
      papers: [
        {
          candidateId: "arxiv:2303.17220",
          paperId: "2303.17220",
          title: "Paper One",
          sourceMode: "arxiv",
          arxivId: "2303.17220",
          abstract: "abstract",
          contribution: "contribution",
          method: "method",
          experiments: "experiments",
          limitations: "limitations",
          keyTerms: ["noise"],
          updatedAt: new Date().toISOString()
        }
      ]
    });

    expect(result).toBeDefined();
    expect(result?.title).toBe("低温报告");
    expect(result?.reportMarkdown).toContain("# 低温报告");
    expect(result?.reportMarkdown).toContain("1/`f` 噪声");
    expect(result?.reportMarkdown.trim().startsWith("{")).toBe(false);
  });

  it("asks deep research llm for markdown and derives structured report fields from markdown", async () => {
    let capturedSystemPrompt = "";
    const backend = createDefaultReadingAgentBackend({
      llm: {
        async generate(input) {
          const systemMessage = input.messages.find((item) => item.role === "system");
          capturedSystemPrompt = typeof systemMessage?.content === "string" ? systemMessage.content : "";
          return [
            "# 低温报告",
            "",
            "## 执行摘要",
            "- 主要发现来自论文 [1]。",
            "",
            "## 比较表格",
            "| 参考 | 结论 |",
            "|---|---|",
            "| [1] | 有效 |",
            "",
            "## 开放问题",
            "1. 如何降低 1/`f` 噪声？",
            "",
            "## References",
            "[1] Paper One, arXiv:2303.17220"
          ].join("\n");
        },
        async complete() {
          return {
            content: "",
            toolCalls: [],
            finishReason: "stop"
          };
        }
      }
    });

    const result = await backend.writeDeepResearchReport?.({
      userQuery: "请写 deep research 报告",
      sourceMode: "arxiv",
      sessionKey: "session_deep_report_markdown",
      skillContent: [
        "执行链路必须是：find_similar_papers -> read_papers -> write_deep_research_report。",
        "现在执行工具调用以获得必要数据。"
      ].join("\n"),
      papers: [
        {
          candidateId: "arxiv:2303.17220",
          paperId: "2303.17220",
          title: "Paper One",
          sourceMode: "arxiv",
          arxivId: "2303.17220",
          abstract: "abstract",
          contribution: "contribution",
          method: "method",
          experiments: "experiments",
          limitations: "limitations",
          keyTerms: ["noise"],
          updatedAt: new Date().toISOString()
        }
      ]
    });

    expect(capturedSystemPrompt).toContain("Return Markdown only");
    expect(capturedSystemPrompt).toContain("terminal synthesis stage");
    expect(capturedSystemPrompt).toContain("8,000-12,000 Chinese characters");
    expect(capturedSystemPrompt).toContain("persisted as a Markdown file attachment");
    expect(capturedSystemPrompt).toContain("Cover every provided paper with substantive discussion");
    expect(capturedSystemPrompt).toContain("Do not simulate tool calls");
    expect(capturedSystemPrompt).not.toContain("Additional loaded skill guidance");
    expect(capturedSystemPrompt).not.toContain("执行链路必须是");
    expect(capturedSystemPrompt).not.toContain("现在执行工具调用");
    expect(capturedSystemPrompt).not.toContain("Return JSON only");
    expect(result).toBeDefined();
    expect(result?.title).toBe("低温报告");
    expect(result?.reportMarkdown).toContain("# 低温报告");
    expect(result?.sections.map((section) => section.title)).toContain("执行摘要");
    expect(result?.comparisonTables[0]?.markdown).toContain("| 参考 | 结论 |");
    expect(result?.openQuestions).toEqual(["如何降低 1/`f` 噪声？"]);
    expect(result?.references[0]).toMatchObject({
      id: 1,
      title: "Paper One",
      citationKey: expect.any(String),
      evidenceLevel: "abstract",
      arxivId: "2303.17220"
    });
    expect(result?.reportMarkdown).toContain("## References");
    expect(result?.bibContent).toContain("@");
    expect(result?.bibContent).toContain("eprint = {2303.17220}");
    expect(result?.citationMap?.["1"]).toBe(result?.references[0]?.citationKey);
  });

  it("injects research-topic-dossier into the report writer prompt", async () => {
    let capturedSystemPrompt = "";
    const backend = createDefaultReadingAgentBackend({
      llm: {
        async generate(input) {
          const systemMessage = input.messages.find((item) => item.role === "system");
          capturedSystemPrompt = typeof systemMessage?.content === "string" ? systemMessage.content : "";
          return "# Topic Dossier\n\n## Selected Reading\n[1] Paper One";
        },
        async complete() {
          return {
            content: "",
            toolCalls: [],
            finishReason: "stop"
          };
        }
      }
    });

    await backend.writeDeepResearchReport?.({
      userQuery: "构建主题研究档案",
      sourceMode: "arxiv",
      sessionKey: "session_topic_dossier_prompt",
      skillName: "research-topic-dossier",
      skillContent: "Required assets: taxonomy_ledger, evidence_ledger, coverage_matrix.",
      papers: [
        {
          candidateId: "arxiv:2303.17220",
          paperId: "2303.17220",
          title: "Paper One",
          sourceMode: "arxiv",
          arxivId: "2303.17220",
          abstract: "abstract",
          contribution: "contribution",
          method: "method",
          experiments: "experiments",
          limitations: "limitations",
          keyTerms: ["taxonomy"],
          updatedAt: new Date().toISOString()
        }
      ]
    });

    expect(capturedSystemPrompt).toContain("Active Reading Skill: research-topic-dossier");
    expect(capturedSystemPrompt).toContain("taxonomy_ledger, evidence_ledger, coverage_matrix");
    expect(capturedSystemPrompt).toContain("terminal synthesis stage");
  });

  it("retries a report 504 with compact evidence and explains the degraded result", async () => {
    const calls: Array<{ maxCompletionTokens?: number; userChars: number; systemPrompt: string }> = [];
    let generateCount = 0;
    const backend = createDefaultReadingAgentBackend({
      llm: {
        async generate(input) {
          generateCount += 1;
          const userMessage = input.messages.find((item) => item.role === "user");
          const systemMessage = input.messages.find((item) => item.role === "system");
          calls.push({
            maxCompletionTokens: input.maxCompletionTokens,
            userChars: typeof userMessage?.content === "string" ? userMessage.content.length : 0,
            systemPrompt: typeof systemMessage?.content === "string" ? systemMessage.content : ""
          });
          if (generateCount === 1) {
            throw new Error("llm_http_504:request_failed");
          }
          return "# 精简报告\n\n## 执行摘要\n基于压缩证据生成。";
        },
        async complete() {
          return {
            content: "",
            toolCalls: [],
            finishReason: "stop"
          };
        }
      }
    });

    const result = await backend.writeDeepResearchReport?.({
      userQuery: "请写 deep research 报告",
      sourceMode: "arxiv",
      sessionKey: "session_deep_report_504_retry",
      papers: [
        {
          candidateId: "arxiv:2303.17220",
          paperId: "2303.17220",
          title: "Paper One",
          sourceMode: "arxiv",
          arxivId: "2303.17220",
          abstract: "abstract ".repeat(2_000),
          contribution: "contribution ".repeat(1_000),
          method: "method ".repeat(1_000),
          experiments: "experiments ".repeat(1_000),
          limitations: "limitations ".repeat(1_000),
          keyTerms: ["benchmark"],
          updatedAt: new Date().toISOString()
        }
      ]
    });

    expect(generateCount).toBe(2);
    expect(calls[0]?.maxCompletionTokens).toBe(100_000);
    expect(calls[1]?.maxCompletionTokens).toBe(24_000);
    expect(calls[1]?.userChars).toBeLessThan(calls[0]?.userChars ?? 0);
    expect(calls[1]?.systemPrompt).toContain("full report generation timed out upstream");
    expect(result?.generationMode).toBe("llm_compact_retry");
    expect(result?.quality).toBe("partial");
    expect(result?.generationError).toContain("full_report_timeout:llm_http_504");
    expect(result?.reportMarkdown).toContain("完整报告生成请求发生上游 HTTP 504 超时");
    expect(result?.briefConclusion).toContain("精简版");
  });

  it("builds a dossier-shaped deterministic fallback when its report llm fails", async () => {
    const backend = createDefaultReadingAgentBackend({
      llm: {
        async generate() {
          throw new Error("report_llm_unavailable");
        },
        async complete() {
          return {
            content: "",
            toolCalls: [],
            finishReason: "stop"
          };
        }
      }
    });

    const result = await backend.writeDeepResearchReport?.({
      userQuery: "构建主题研究档案",
      sourceMode: "arxiv",
      sessionKey: "session_topic_dossier_fallback",
      skillName: "research-topic-dossier",
      skillContent: "unchanged skill content",
      searchHistory: [
        {
          sequence: 1,
          searchedAt: "2026-07-28T00:00:00.000Z",
          query: "agentic science reviews",
          backend: "literatureHub-offline-online",
          sourceMode: "arxiv",
          intent: "broad_topic",
          searchPolicy: "offline_and_online",
          filters: {
            yearFrom: 2024,
            yearTo: 2026
          },
          resultCount: 12,
          accumulatedCandidateCount: 12,
          selectedCount: 1,
          clearlyFailed: false,
          candidateIds: ["arxiv:2303.17220"]
        }
      ],
      papers: [
        {
          candidateId: "arxiv:2303.17220",
          paperId: "2303.17220",
          title: "Paper One",
          sourceMode: "arxiv",
          arxivId: "2303.17220",
          abstract: "abstract",
          contribution: "contribution",
          method: "method",
          experiments: "experiments",
          limitations: "limitations",
          keyTerms: ["taxonomy"],
          updatedAt: new Date().toISOString()
        }
      ]
    });

    expect(result?.reportMarkdown).toContain("scope_record:");
    expect(result?.reportMarkdown).toContain("search_log:");
    expect(result?.reportMarkdown).toContain('query: "agentic science reviews"');
    expect(result?.reportMarkdown).toContain("initial_result_count: 12");
    expect(result?.reportMarkdown).toContain("accumulated_candidate_count: 12");
    expect(result?.reportMarkdown).toContain("selected_count: 1");
    expect(result?.reportMarkdown).not.toContain("search trace is not part of report input");
    expect(result?.reportMarkdown).toContain("taxonomy_ledger:");
    expect(result?.reportMarkdown).toContain("evidence_ledger:");
    expect(result?.reportMarkdown).toContain("coverage_matrix:");
    expect(result?.reportMarkdown).toContain("not_available");
    expect(result?.reportMarkdown).toContain("## Selected Reading");
    expect(result?.generationMode).toBe("deterministic_fallback");
    expect(result?.generationError).toBe("report_llm_unavailable");
    expect(result?.quality).toBe("partial");
  });
});

it("keeps the generic writer taxonomy free of OPD-specific task instructions", async () => {
  const requests: string[] = [];
  const backend = createDefaultReadingAgentBackend({ llm: { async generate(input) { requests.push(JSON.stringify(input.messages)); return "# Parameter-efficient tuning\n\nA research synthesis.\n\n## References\n[1] Paper"; } } });
  await backend.writeDeepResearchReport!({ userQuery: "Review parameter-efficient fine-tuning", sourceMode: "arxiv", sessionKey: "writer-taxonomy", papers: [{ candidateId: "p", title: "Paper", sourceMode: "arxiv", abstract: "abstract", contribution: "contribution", method: "method", experiments: "results", limitations: "limitations", keyTerms: [], updatedAt: new Date().toISOString() }] });
  expect(requests).not.toHaveLength(0);
  expect(requests.join("\n")).not.toContain("token selection, teacher access");
  expect(requests.join("\n")).not.toContain("preserving teacher/student");
});
