import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiteratureHub } from "../src/reading/v2-search/literature-hub.js";
import { executeV2Search, v2SearchToolDefinitions } from "../src/reading/v2-search/tools.js";
import { createDefaultReadingAgentBackend } from "../src/reading/default-backend.js";
import { createRuntimeAgentEngine } from "./helpers/v2-search-fixture.js";
import { buildAgentTraceSummary } from "../src/llm/agent-trace-summary.js";
import type { LlmGenerateInput } from "../src/llm/openai-compatible-client.js";
import type { ReadingReadInput } from "../src/reading/types.js";

const hub = () => new LiteratureHub({ literatureHubUrl: "http://hub.test", literatureHubTimeoutMs: 1000, literatureHubOnlineTimeoutMs: 1000 });
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("8081 search synchronization", () => {
  it("matches both live 8081 descriptions and input schemas exactly", () => {
    const snapshot = JSON.parse(readFileSync(new URL("./fixtures/8081-search-tools.json", import.meta.url), "utf8"));
    expect(v2SearchToolDefinitions.map(tool => ({ name: tool.function.name, description: tool.function.description, inputSchema: tool.function.parameters }))).toEqual(snapshot);
  });

  it("forwards all offline constraints and preserves V2 output and handles", async () => {
    const fetch = vi.fn(async (_url: unknown, _request: RequestInit) => response({ results: [{ title: "Paper", paper_id: "p1", authors: ["Alice"], year: 2025, published_at: "2025-10-01" }], constraints: { applied: true } }));
    vi.stubGlobal("fetch", fetch);
    const onRun = vi.fn();
    const result = await executeV2Search("search_literature_offline", { query: "agents", search_queries: ["setup", "agents"], mode: "semantic", top_k: 7,
      filters: { year_from: 2024, published_to: "2026-01-01", authors_include: [" Alice ", "Alice"], authors_exclude: ["Bob"], author_match: "all", venue: "ICLR", paper_type: "article", has_full_text: true, categories: ["cs.AI"], collection_key: "agents", collection_subdir: "own", collection_path: "/papers", include_legacy: false },
      search_scope: ["title", "authors"], sort_by: "year", order: "asc", discipline: "cs", constraint_mode: "strict"
    }, input => hub().search(input), onRun);
    expect(fetch).toHaveBeenCalledTimes(2);
    const request = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
    expect(fetch.mock.calls[0]![0]).toBe("http://hub.test/api/v1/search/offline");
    expect(request).toMatchObject({ query: "agents", mode: "semantic", page: 1, per_page: 42, discipline: "cs", search_scope: ["title", "authors"], sort_by: "year", order: "asc", enqueue_missing_markdown: false });
    expect(request.filters).toEqual({ year_from: 2024, year_to: 2026, authors_include: ["Alice"], authors_exclude: ["Bob"], author_match: "all", venue: "ICLR", paper_type: "article", has_full_text: true, categories: ["cs.AI"], collection_key: "agents", collection_subdir: "own", collection_path: "/papers", include_legacy: false });
    expect(result).toMatchObject({ status: "complete", executed_query_count: 2, candidates: [{ title: "Paper", paper_id: "p1", authors: ["Alice"], year: 2025 }] });
    const candidate = (result.candidates as Array<Record<string, unknown>>)[0]!;
    expect(candidate.candidate_ref).toMatch(/^candidate:\/\/[0-9a-f-]{36}\/\d+$/u);
    expect(result).not.toHaveProperty("items");
    expect(onRun).toHaveBeenCalledOnce();
  });

  it("executes online queries once each with independent acquisition flags and deterministic sorting", async () => {
    const fetch = vi.fn(async (_url: unknown, request: RequestInit) => {
      const body = JSON.parse(String(request.body));
      return response({ results: [{ title: body.query, citation_count: body.query === "primary" ? 2 : 10 }] });
    });
    vi.stubGlobal("fetch", fetch);
    const result = await executeV2Search("search_literature_online", { query: "primary", search_queries: ["extra"], top_k: 1, keywords: ["agents"], filters: { venue: "ICLR" }, sort: "citation_count", ingest: false, download: false }, input => hub().search(input), () => {});
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, request] of fetch.mock.calls) {
      const body = JSON.parse(String(request.body));
      expect(url).toBe("http://hub.test/api/v1/search/online");
      expect(body.search_queries).toEqual([body.query]);
      expect(body).toMatchObject({ top_k: 1, limit: 1, ingest: false, save_to_library: false, download: false, download_pdf: false, sort: "citation_count", keywords: ["agents"], filters: { venue: "ICLR" } });
    }
    expect(result).toMatchObject({ candidates: [{ title: "extra" }] });
  });

  it.each([
    ["search_literature_offline", { filters: { year_from: 2026, year_to: 2024 } }, "invalid_search_constraint:year_range"],
    ["search_literature_online", { filters: { collection_key: "local" } }, "unsupported_search_constraints:collection_key"],
    ["search_literature_offline", { filters: { published_from: "2025-02-30" } }, "invalid_search_constraint:published_from"],
    ["search_literature_offline", { search_queries: ["a", "b", "c"] }, "search_queries_max_2_additional"],
    ["search_literature_online", { constraint_mode: "best_effort" }, "unsupported_constraint_mode"]
  ])("rejects unsupported constraints in %s without retrieval", async (name, args, error) => {
    const search = vi.fn();
    expect(await executeV2Search(name, { query: "agents", ...args }, search, () => {})).toEqual({ status: "failed", error });
    expect(search).not.toHaveBeenCalled();
  });

  it("retains per-query failures and backend constraint receipts", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, request: RequestInit) => {
      return JSON.parse(String(request.body)).query === "bad" ? response({ error: "unavailable" }, 503) : response({ results: [{ title: "Paper" }], constraints: { applied: ["year_from"] } });
    }));
    const result = await executeV2Search("search_literature_online", { query: "good", search_queries: ["bad"] }, input => hub().search(input), () => {});
    expect(result).toMatchObject({ status: "partial", executed_query_count: 2, per_query: [{ status: "success", count: 1 }, { status: "failed", error: "literature_hub_http_503:unavailable" }], constraints: { backend: { per_query: [{ query: "good", constraints: { applied: ["year_from"] } }] } } });
  });

  it.each(["candidate_refs", "search_run_id"])("reads actual V2 handles via %s and leaves general research focus empty", async selector => {
    vi.stubEnv("LITERATURE_HUB_URL", "http://hub.test");
    vi.stubGlobal("fetch", vi.fn(async () => response({ results: [{ paper_id: "paper-v2", title: "Environment Agents", arxiv_id: "2606.01234", abstract: "evidence" }] })));
    let round = 0;
    const requests: LlmGenerateInput[] = [];
    const readPaper = vi.fn(async ({ candidate }: ReadingReadInput) => ({ ...candidate, abstract: "evidence", contribution: "method", method: "method", experiments: "test", limitations: "scope", keyTerms: [], updatedAt: new Date().toISOString() }));
    const engine = createRuntimeAgentEngine({ services: { reading: { ...createDefaultReadingAgentBackend(), readPaper }, llm: {
      async generate() { throw new Error("no hidden planning"); },
      async complete(request) {
        requests.push(request); round++;
        let name = "search_literature_offline", args: Record<string, unknown> = { query: "environment agents", top_k: 1 };
        if (round === 2) {
          const found = JSON.parse(String(request.messages.find(m => m.role === "tool")!.content));
          name = "read_papers";
          args = selector === "candidate_refs" ? { candidate_refs: [found.candidates[0].candidate_ref] } : { search_run_id: found.search_run_id, top_k: 1 };
        }
        if (round > 2) return { content: "done", finishReason: "stop", toolCalls: [] };
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${round}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
      }
    } } });
    await engine.invokeAgent({ agentId: "reading", envelope: { traceId: "v2-handles", source: "feishu_webhook", accountId: "default", sessionKey: `v2-${selector}`, senderOpenId: "ou_test", chat: { chatId: "oc_test", chatType: "p2p", threadId: null }, message: { messageId: "om_test", messageType: "text", text: "对代码环境配置智能体做深度调研，给出深度研究报告", content: {} }, meta: { receivedAt: new Date().toISOString(), locale: "zh-CN", timezone: "UTC", eventType: "im.message.receive_v1" } } });
    expect(readPaper).toHaveBeenCalledOnce();
    expect(readPaper.mock.calls[0]![0].candidate.metadata?.reading_focus).toBe("");
    const names = requests[0]!.tools!.map(t => t.function.name);
    expect(names).not.toContain("search_literature");
    expect(names).toEqual(expect.arrayContaining(["search_literature_offline", "search_literature_online"]));
    expect(String(requests[0]!.messages[0]!.content)).toContain("Set focus only when the user explicitly requests");
    const readResult = JSON.parse(String(requests[2]!.messages.filter(m => m.role === "tool").at(-1)!.content));
    expect(readResult.items[0].candidate_ref).toMatch(/^candidate:\/\//u);
    expect(readResult.items[0]).not.toHaveProperty("digest");
  });

  it.each([500, 200])("keeps the seed after a similar-paper failure (HTTP %s)", async status => {
    vi.stubEnv("LITERATURE_HUB_URL", "http://hub.test");
    vi.stubEnv("READING_STATIC_SNAPSHOT_MODE", "true");
    const fetch = vi.fn(async (url: string, request: RequestInit) => {
      if (url.endsWith("/offline")) return response({ hits: [{ paper_id: "seed", title: "Seed paper" }] });
      expect(url).toBe("http://hub.test/api/v1/search/similar-pdf");
      expect(JSON.parse(String(request.body))).toMatchObject({
        title: "Seed paper", online: true, ingest_online: false, download_online: false
      });
      return response(status === 500 ? { detail: "unavailable" } : { status: "failed", error_code: "similar_search_request_failed" }, status);
    });
    vi.stubGlobal("fetch", fetch);
    const readPaper = vi.fn(async ({ candidate }: ReadingReadInput) => ({ ...candidate, abstract: "evidence", contribution: "method", method: "method", experiments: "test", limitations: "scope", keyTerms: [], updatedAt: new Date().toISOString() }));
    let round = 0;
    let seed: string;
    const engine = createRuntimeAgentEngine({ services: { reading: { ...createDefaultReadingAgentBackend(), readPaper }, llm: {
      async generate() { throw new Error("no hidden planning"); },
      async complete(request) {
        round++;
        let name = "search_literature_offline", args: Record<string, unknown> = { query: "seed" };
        const previous = request.messages.filter(m => m.role === "tool").at(-1);
        if (round === 2) {
          seed = JSON.parse(String(previous!.content)).candidates[0].candidate_ref;
          name = "find_similar_papers";
          args = { seed_candidate_ref: seed };
        }
        if (round === 3) {
          expect(JSON.parse(String(previous!.content))).toMatchObject({ status: "failed", error: "similar_search_request_failed", items: [] });
          name = "read_papers";
          args = { candidate_refs: [seed!] };
        }
        if (round > 3) return { content: "done", finishReason: "stop", toolCalls: [] };
        return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${round}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
      }
    } } });
    const result = await engine.invokeAgent({ agentId: "reading", envelope: { traceId: "similar-failure", source: "feishu_webhook", accountId: "default", sessionKey: `similar-failure-${status}`, senderOpenId: "ou_test", chat: { chatId: "oc_test", chatType: "p2p", threadId: null }, message: { messageId: "om_test", messageType: "text", text: "请找相关论文并阅读候选", content: {} }, meta: { receivedAt: new Date().toISOString(), locale: "zh-CN", timezone: "UTC", eventType: "im.message.receive_v1" } } });
    expect(result.status).toBe("ok");
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/similar-pdf"))).toHaveLength(1);
    expect(readPaper.mock.calls[0]?.[0].candidate.paperId).toBe("seed");
  });

  it("shows V2 search results and read requests in the derived trace summary", () => {
    const candidate_ref = "candidate://9efe0b8b-1ff8-48a4-a5cc-b722dd206637/1";
    const summary = buildAgentTraceSummary([
      { event: "tool.call", payload: { round: 1, toolName: "search_literature_offline", toolCallId: "s", args: { query: "agents" } } },
      { event: "tool.result", payload: { round: 1, toolCallId: "s", result: { status: "complete", candidates: [{ candidate_ref, title: "Environment Agents" }] } } },
      { event: "tool.call", payload: { round: 2, toolName: "read_papers", toolCallId: "r", args: { candidate_refs: [candidate_ref] } } }
    ]);
    expect(summary.tools[0]!.papers[0]!.title).toBe("Environment Agents");
    expect(summary.tools[1]!.requestedPapers[0]!.title).toBe("Environment Agents");
  });
});
