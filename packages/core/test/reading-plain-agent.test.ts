import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeAgentEngine } from "./helpers/v2-search-fixture.js";
import type { LlmGenerateInput, LlmCompleteOutput } from "../src/llm/openai-compatible-client.js";
import type { ReadingReadInput } from "../src/reading/types.js";

const candidate = { candidateId: "fixture-paper", paperId: "fixture-paper", title: "Fixture Paper", sourceMode: "arxiv" as const, arxivId: "2606.12345", abstract: "fixture abstract" };
function envelope(text: string) {
  return {
    traceId: "plain-agent-test", source: "feishu_webhook" as const, accountId: "default", sessionKey: "plain-agent-test", senderOpenId: "ou_test",
    chat: { chatId: "oc_test", chatType: "p2p" as const, threadId: null },
    message: { messageId: "om_test", messageType: "text" as const, text, content: { text } },
    meta: { receivedAt: new Date().toISOString(), locale: "zh-CN", timezone: "Asia/Shanghai", eventType: "im.message.receive_v1" }
  };
}
function tool(name: string, args: Record<string, unknown> = {}): LlmCompleteOutput {
  return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}
function setup(steps: Array<LlmCompleteOutput>, maxRounds = 30) {
  let round = 0;
  const requests: LlmGenerateInput[] = [];
  const complete = vi.fn(async (request: LlmGenerateInput) => {
    requests.push(request);
    return steps[round++] ?? { content: "model final", finishReason: "stop", toolCalls: [] };
  });
  const generate = vi.fn(async () => { throw new Error("unexpected planner or hidden model call"); });
  const searchLiterature = vi.fn(async (input: { query: string }) => ({ query: input.query, sourceMode: "arxiv" as const, backend: "fixture", items: [candidate] }));
  const readPaper = vi.fn(async (input: ReadingReadInput) => ({ ...input.candidate, abstract: "abstract", contribution: "contribution", method: "method", experiments: "experiments", limitations: "limitations", keyTerms: [], updatedAt: new Date().toISOString() }));
  const summarize = vi.fn(async () => ({ overview: "summary", themes: [], openQuestions: [], paperSummaries: [] }));
  const findSimilarPapers = vi.fn(async () => ({ query: "similar", sourceMode: "arxiv" as const, backend: "fixture", items: [candidate] }));
  const writeDeepResearchReport = vi.fn();
  const webSearch = vi.fn(async () => ({ items: [] }));
  const engine = createRuntimeAgentEngine({ reading: { maxRounds }, services: {
    llm: { complete, generate }, reading: {
      searchLiterature, readPaper, summarize, findSimilarPapers, writeDeepResearchReport, webSearch,
      async recallPaper(input) { return { ...input.candidate, updatedAt: new Date().toISOString() }; }
    }
  } });
  return { requests, complete, generate, searchLiterature, readPaper, summarize, findSimilarPapers, writeDeepResearchReport, webSearch,
    invoke: (text = "请进行深度研究 research-topic-dossier arXiv:2606.12345") => engine.invokeAgent({ agentId: "reading", envelope: envelope(text) }) };
}

afterEach(() => vi.unstubAllEnvs());

describe("plain reading agent", () => {
  it("lets the model reply without planner, skill-mode injection or automatic work", async () => {
    const h = setup([]);
    const result = await h.invoke();
    expect(result.status).toBe("ok");
    expect(result.reply?.content).toContain("model final");
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.searchLiterature).not.toHaveBeenCalled();
    expect(h.readPaper).not.toHaveBeenCalled();
    expect(h.writeDeepResearchReport).not.toHaveBeenCalled();
    const prompt = String(h.requests[0]?.messages[0]?.content);
    expect(prompt).toContain("<available_skills>");
    expect(prompt).not.toContain("planning_hint");
    expect(prompt).not.toContain("RESEARCH_TOPIC_DOSSIER");
    const exposedTools = h.requests[0]?.tools?.map(tool => tool.function.name) ?? [];
    expect(exposedTools).not.toContain("mineru_pdf_to_markdown");
    expect(exposedTools).not.toContain("pdf_to_markdown");
    expect(exposedTools).toContain("read_papers");
  });

  it("never turns search into automatic reading even with retired direct flags set", async () => {
    vi.stubEnv("READING_AGENT_SINGLE_OBJECT_SEARCH", "direct");
    vi.stubEnv("READING_AGENT_MULTI_OBJECT_SEARCH", "direct");
    const h = setup([tool("search_literature_offline", { query: "arXiv:2606.12345" })]);
    await h.invoke("总结 arXiv:2606.12345");
    expect(h.searchLiterature).toHaveBeenCalledOnce();
    expect(h.readPaper).not.toHaveBeenCalled();
    expect(h.summarize).not.toHaveBeenCalled();
    expect(h.complete).toHaveBeenCalledTimes(2);
  });

  it("permits repeated successful searches beyond former research budgets", async () => {
    const h = setup(Array.from({ length: 10 }, () => tool("search_literature_offline", { query: "same query" })));
    const result = await h.invoke();
    expect(result.status).toBe("ok");
    expect(h.searchLiterature).toHaveBeenCalledTimes(10);
    expect(h.readPaper).not.toHaveBeenCalled();
    expect(h.findSimilarPapers).not.toHaveBeenCalled();
  });

  it("uses explicit search strategy without task classification", async () => {
    const h = setup([tool("search_literature_offline", { query: "offline" }), tool("search_literature_online", { query: "online" })]);
    await h.invoke();
    expect(h.searchLiterature).toHaveBeenNthCalledWith(1, expect.objectContaining({ searchPolicy: "offline_only" }));
    expect(h.searchLiterature).toHaveBeenNthCalledWith(2, expect.objectContaining({ searchPolicy: "online_only" }));
  });

  it("does not soft-block model-selected web search for research", async () => {
    const h = setup([tool("web_search", { query: "research topic" })]);
    await h.invoke();
    expect(h.webSearch).toHaveBeenCalledOnce();
  });

  it("keeps core tools available independently of skill names or user tool mentions", async () => {
    const h = setup([]);
    await h.invoke("research-topic-dossier 只使用 web_search");
    const names = h.requests[0]?.tools?.map(t => t.function.name) ?? [];
    expect(names).not.toContain("search_literature");
    expect(names).not.toContain("read_feishu_attachment");
    expect(names).toEqual(expect.arrayContaining(["search_literature_offline", "search_literature_online", "read_papers", "summarize_readings", "write_deep_research_report", "find_similar_papers"]));
  });

  it("does not read candidates implicitly when the report tool has no digests", async () => {
    const h = setup([tool("search_literature_offline", { query: "seed" }), tool("write_deep_research_report")]);
    await h.invoke();
    expect(h.readPaper).not.toHaveBeenCalled();
    expect(h.writeDeepResearchReport).not.toHaveBeenCalled();
    expect(JSON.stringify(h.requests.at(-1)?.messages)).toContain("no_papers_to_write_deep_research_report");
  });

  it("reads and summarizes only when selected, without automatic similar expansion or report", async () => {
    const h = setup([tool("search_literature_offline", { query: "seed" }), tool("read_papers", { search_run_id: "search_run_0001", top_k: 1 }), tool("summarize_readings"), tool("search_literature_offline", { query: "after summary" })]);
    const result = await h.invoke();
    expect(result.status).toBe("ok");
    expect(h.readPaper).toHaveBeenCalledOnce();
    expect(h.summarize).toHaveBeenCalledOnce();
    expect(h.searchLiterature).toHaveBeenCalledTimes(2);
    expect(h.findSimilarPapers).not.toHaveBeenCalled();
    expect(h.writeDeepResearchReport).not.toHaveBeenCalled();
    expect(result.meta.toolCalls).toBe(4);
  });

  it("returns failure at the generic round limit without fallback research", async () => {
    const h = setup([tool("search_literature_offline", { query: "seed" }), tool("read_papers", { search_run_id: "search_run_0001", top_k: 1 })], 2);
    const result = await h.invoke();
    expect(result.status).toBe("failed");
    expect(h.searchLiterature).toHaveBeenCalledOnce();
    expect(h.readPaper).toHaveBeenCalledOnce();
    expect(h.summarize).not.toHaveBeenCalled();
    expect(h.findSimilarPapers).not.toHaveBeenCalled();
    expect(h.writeDeepResearchReport).not.toHaveBeenCalled();
  });

  it("retains per-paper failures without failing the entire read batch", async () => {
    const h = setup([tool("search_literature_offline", { query: "seed" }), tool("read_papers", { search_run_id: "search_run_0001", top_k: 1 })]);
    h.readPaper.mockRejectedValue(new Error("reader unavailable"));
    await h.invoke();
    expect(JSON.stringify(h.requests.at(-1)?.messages)).toContain("reader unavailable");
    expect(h.writeDeepResearchReport).not.toHaveBeenCalled();
  });
});
