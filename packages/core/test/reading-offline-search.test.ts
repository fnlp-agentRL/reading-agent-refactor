import { afterEach, describe, expect, it, vi } from "vitest";
import { LiteratureHub } from "../src/reading/v2-search/literature-hub.js";
import { executeV2Search } from "../src/reading/v2-search/tools.js";
import { offlineSearchQueries } from "./fixtures/offline-search-queries.js";

const hub = (timeoutMs = 5000) => new LiteratureHub({
  literatureHubUrl: "http://hub.test",
  literatureHubTimeoutMs: timeoutMs,
  literatureHubOnlineTimeoutMs: 5000
});
const response = (payload: unknown) => new Response(JSON.stringify(payload));
const hit = (title: string, published_at?: string) => ({ title, published_at });
const requestBody = (request: RequestInit) => JSON.parse(String(request.body));

afterEach(() => vi.unstubAllGlobals());

describe("Reading offline query set", () => {
  it.each(offlineSearchQueries)("$id — $question", async (scenario) => {
    const matching = scenario.dates
      ? [hit("First included day", scenario.dates[0]), hit("Last included day", scenario.dates[1])]
      : [hit("Native result")];
    const take = scenario.args.top_k ?? 10;
    const fetch = vi.fn(async (_url: string, _request: RequestInit) => response({
      hits: scenario.dates
        ? [hit("Missing date"), hit("Malformed date", "2026-01-32"), hit("Outside range", "9998-01-01"), ...matching]
        : matching
    }));
    vi.stubGlobal("fetch", fetch);
    const onRun = vi.fn();
    const result = await executeV2Search("search_literature_offline", scenario.args, input => hub().search(input), onRun);
    if (scenario.error) {
      expect(result).toEqual({ status: "failed", error: scenario.error });
      expect(fetch).not.toHaveBeenCalled();
      expect(onRun).not.toHaveBeenCalled();
      return;
    }
    expect(onRun).toHaveBeenCalledOnce();
    if (scenario.empty) {
      expect(fetch).not.toHaveBeenCalled();
      expect(result).toMatchObject({ candidates: [], constraints: { backend: { coverage: "empty_filter_intersection" } } });
      return;
    }
    expect(fetch.mock.calls.length).toBeGreaterThan(0);
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(2);
    for (const [url, request] of fetch.mock.calls) {
      expect(url).toBe("http://hub.test/api/v1/search/offline");
      const body = requestBody(request);
      expect(body.filters).toEqual(scenario.indexFilters);
      expect(body.search_scope).toEqual(scenario.args.search_scope);
      expect(body.discipline).toEqual(scenario.args.discipline);
      expect(body.mode).toBe(scenario.expectedMode ?? "hybrid");
      expect(body.sort_by).toBe(scenario.args.sort_by ?? "relevance");
      expect(body.order).toBe(scenario.args.order ?? "desc");
      expect(body.enqueue_missing_markdown).toBe(false);
      expect(body.per_page).toBeLessThanOrEqual(body.mode === "keyword" ? 100 : 80);
    }
    expect(result).toMatchObject({ status: "complete", constraints: { requested: scenario.args.filters },
      candidates: matching.slice(0, take).map(paper => expect.objectContaining({ title: paper.title })) });
    expect((result.candidates as unknown[]).length).toBe(Math.min(take, matching.length));
  });

  it("spends a second window on an alternate query only when there are too few verified matches", async () => {
    const fetch = vi.fn(async (_url: string, request: RequestInit) => response({ hits: requestBody(request).query === "specific agent"
      ? [hit("First paper", "2026-10-01")]
      : [hit("Other month", "2026-09-30"), hit("First paper", "2026-10-01"), hit("Second paper", "2026-10-31")]
    }));
    vi.stubGlobal("fetch", fetch);
    const result = await hub().search({ query: "specific agent", searchQueries: ["agent benchmark", "broad agent"], topK: 2,
      filters: { published_from: "2026-10-01", published_to: "2026-10-31" } });
    expect(fetch.mock.calls.map(([, request]) => requestBody(request).query)).toEqual(["specific agent", "agent benchmark"]);
    expect(result.run.candidates.map(candidate => candidate.title)).toEqual(["First paper", "Second paper"]);
    expect(result.raw.hits.map((paper: { title: string }) => paper.title)).toEqual(["First paper", "Second paper"]);
    expect(new Set(result.run.candidates.map(candidate => candidate.candidateRef)).size).toBe(2);
    expect(result.run.constraints).toMatchObject({ backend: { coverage: "bounded_post_filter", candidate_limit: 40, candidate_count: 4 } });
  });

  it("can verify matches on the second keyword page without refetching the first page", async () => {
    const fetch = vi.fn(async (_url: string, request: RequestInit) => response({
      total: 1000,
      hits: requestBody(request).page === 1 ? [hit("Other month", "2026-09-30")] : [hit("Target", "2026-10-31")]
    }));
    vi.stubGlobal("fetch", fetch);
    const { run } = await hub().search({ query: "agent", mode: "keyword", topK: 1,
      filters: { published_from: "2026-10-01", published_to: "2026-10-31" } });
    expect(fetch.mock.calls.map(([, request]) => requestBody(request).page)).toEqual([1, 2]);
    expect(run.candidates.map(candidate => candidate.title)).toEqual(["Target"]);
  });

  it("can fill a larger date-filtered keyword request in one page", async () => {
    const corpus = Array.from({ length: 100 }, (_, i) => hit(`Paper ${i}`, i >= 80 ? "2025-10-21" : "2025-09-30"));
    const fetch = vi.fn(async (_url: string, request: RequestInit) => response({
      total: corpus.length,
      hits: corpus.slice(0, requestBody(request).per_page)
    }));
    vi.stubGlobal("fetch", fetch);
    const { run } = await hub().search({ query: "LLM agent", mode: "keyword", topK: 15,
      filters: { published_from: "2025-10-01", published_to: "2025-10-31" } });
    expect(fetch).toHaveBeenCalledOnce();
    expect(run.candidates).toHaveLength(15);
    expect(run.constraints?.backend).toMatchObject({ candidate_count: 100, matched_result_count: 15 });
  });

  it("checks the alternate phrase with semantic retrieval if broad hybrid results miss the date range", async () => {
    const fetch = vi.fn(async (_url: string, request: RequestInit) => response({ hits: requestBody(request).mode === "semantic"
      ? [hit("Target paper", "2026-09-28")]
      : [hit("Wrong month", "2026-04-08")]
    }));
    vi.stubGlobal("fetch", fetch);
    const { run } = await hub().search({ query: "LLM agent", searchQueries: ["agent framework"], topK: 15,
      filters: { published_from: "2026-09-01", published_to: "2026-09-30" } });
    expect(fetch.mock.calls.map(([, request]) => {
      const { query, mode, per_page } = requestBody(request);
      return { query, mode, per_page };
    })).toEqual([
      { query: "LLM agent", mode: "hybrid", per_page: 80 },
      { query: "agent framework", mode: "semantic", per_page: 20 }
    ]);
    expect(run.candidates.map(candidate => candidate.title)).toEqual(["Target paper"]);
  });

  it("widens a sparse semantic window when the caller supplies no alternate phrase", async () => {
    const corpus = Array.from({ length: 64 }, (_, i) => hit(`Paper ${i}`, i === 33 ? "2026-02-07" : "2026-03-01"));
    const fetch = vi.fn(async (_url: string, request: RequestInit) => response({ hits: corpus.slice(0, requestBody(request).per_page) }));
    vi.stubGlobal("fetch", fetch);
    const { run } = await hub().search({ query: "LLM agent", topK: 1,
      filters: { published_from: "2026-02-01", published_to: "2026-02-28" } });
    expect(fetch.mock.calls.map(([, request]) => [requestBody(request).mode, requestBody(request).per_page])).toEqual([
      ["semantic", 20], ["semantic", 64]
    ]);
    expect(run.candidates.map(candidate => candidate.title)).toEqual(["Paper 33"]);
  });

  it("uses the remaining date-search budget for a small semantic window after a hybrid timeout", async () => {
    const fetch = vi.fn(async (_url: string, request: RequestInit) => {
      if (requestBody(request).mode === "hybrid") throw new DOMException("timed out", "TimeoutError");
      return response({ hits: [hit("Target paper", "2026-09-28")] });
    });
    vi.stubGlobal("fetch", fetch);
    const { run } = await hub().search({ query: "agent", topK: 15,
      filters: { published_from: "2026-09-01", published_to: "2026-09-30" } });
    expect(fetch.mock.calls.map(([, request]) => requestBody(request).mode)).toEqual(["hybrid", "semantic"]);
    expect(run.candidates.map(candidate => candidate.title)).toEqual(["Target paper"]);
  });

  it("stops after one indexed request when the caller's target is filled", async () => {
    const fetch = vi.fn(async () => response({ hits: [hit("目标一", "2026-10-01"), hit("目标二", "2026-10-31")] }));
    vi.stubGlobal("fetch", fetch);
    const { run } = await hub().search({ query: "智能体", searchQueries: ["evaluation", "benchmark"], topK: 2,
      filters: { published_from: "2026-10-01", published_to: "2026-10-31" } });
    expect(fetch).toHaveBeenCalledOnce();
    expect(run.candidates.map(candidate => candidate.title)).toEqual(["目标一", "目标二"]);
  });

  it("uses the configured deadline and does not retry a blocked backend", async () => {
    const fetch = vi.fn(async (_url: string, request: RequestInit) => {
      await new Promise(resolve => setTimeout(resolve, 30));
      request.signal?.throwIfAborted();
      return response({ hits: [] });
    });
    vi.stubGlobal("fetch", fetch);
    const { run } = await hub(10).search({ query: "agent", searchQueries: ["benchmark"], filters: { published_from: "2026-10-01" } });
    expect(fetch).toHaveBeenCalledOnce();
    expect(run.perQuery).toMatchObject([{ status: "failed", count: 0 }]);
  });

  it("propagates run cancellation and does not register a candidate from a canceled request", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort(new Error("run canceled"));
      return response({ hits: [hit("Canceled result", "2026-10-01")] });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(hub().search({ query: "agent", filters: { published_from: "2026-10-01" }, signal: controller.signal })).rejects.toThrow("run canceled");
    expect(fetch).toHaveBeenCalledOnce();
  });
});
