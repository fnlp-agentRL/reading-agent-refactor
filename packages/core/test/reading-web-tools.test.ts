import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeWebSearchResult, readWebPage, searchWebMcp } from "../src/reading/web-tools.js";

const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs(); vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); })));
});
async function mcpServer(options: { toolResult?: unknown; status?: number; delayCall?: boolean; tools?: unknown[] } = {}) {
  const requests: Array<{ method?: string; authorization?: string; session?: string; body?: any }> = [];
  const server = createServer(async (req, res) => {
    let data = ""; for await (const part of req) data += part;
    const body = data ? JSON.parse(data) : undefined;
    requests.push({ method: req.method, authorization: req.headers.authorization, session: String(req.headers["mcp-session-id"] ?? ""), body });
    if (options.status) { res.writeHead(options.status).end("upstream unavailable"); return; }
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { res.end(); return; }
    if (body.method === "notifications/initialized") { res.writeHead(202).end(); return; }
    res.setHeader("content-type", "application/json"); res.setHeader("mcp-session-id", "test-session");
    let result: unknown;
    if (body.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "test-search", version: "1" } };
    else if (body.method === "tools/list") result = { tools: options.tools ?? [{ name: "web_search", inputSchema: { type: "object", properties: { query: { type: "string" }, max_results: { type: "integer", maximum: 10 } }, required: ["query"] } }] };
    else if (body.method === "tools/call") {
      if (options.delayCall) return;
      result = options.toolResult ?? { content: [], structuredContent: { results: [{ title: "A", url: "https://example.org/a", snippet: "Result A" }] } };
    } else { res.writeHead(400).end(); return; }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  servers.push(server); server.listen(0, "127.0.0.1"); await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  vi.stubEnv("READING_WEB_SEARCH_MCP_URL", url); vi.stubEnv("READING_WEB_SEARCH_MCP_TOKEN", "test-secret");
  return { requests, url };
}

describe("web_search MCP adapter", () => {
  it("initializes MCP, authenticates, discovers and calls the tool, preserving the result contract", async () => {
    const { requests } = await mcpServer();
    expect(await searchWebMcp({ query: "game agent", topK: 20 })).toMatchObject({ status: "success", query: "game agent", count: 1, results: [{ title: "A", url: "https://example.org/a", snippet: "Result A" }] });
    const call = requests.find(r => r.body?.method === "tools/call")!;
    expect(call.body.params).toEqual({ name: "web_search", arguments: { query: "game agent", max_results: 10 } });
    expect(call.authorization).toBe("Bearer test-secret"); expect(call.session).toBe("test-session");
    expect(requests.filter(r => r.method === "POST").every(r => r.authorization === "Bearer test-secret")).toBe(true);
  });
  it("accepts text JSON, Markdown and successful empty results", () => {
    expect(normalizeWebSearchResult({ content: [{ type: "text", text: JSON.stringify({ results: [{ title: "A", link: "https://example.org", description: "text" }] }) }] }, "q", 5)).toMatchObject({ count: 1, results: [{ snippet: "text" }] });
    expect(normalizeWebSearchResult({ content: [{ type: "text", text: "1. [A](https://example.org)\nDescription" }] }, "q", 5)).toMatchObject({ count: 1, results: [{ title: "A", url: "https://example.org" }] });
    expect(normalizeWebSearchResult({ structuredContent: { results: [] } }, "q", 5)).toMatchObject({ status: "success", count: 0 });
    expect(normalizeWebSearchResult({ content: [{ type: "text", text: "搜索失败" }] }, "q", 5)).toMatchObject({ status: "error" });
  });
  it("returns upstream errors and redacts a reflected credential", async () => {
    await mcpServer({ toolResult: { isError: true, content: [{ type: "text", text: "unauthorized test-secret" }] } });
    const result = await searchWebMcp({ query: "q" });
    expect(result.status).toBe("error"); expect(JSON.stringify(result)).not.toContain("test-secret");
  });
  it("reports HTTP 502 and missing configuration without a legacy bridge fallback", async () => {
    const { requests } = await mcpServer({ status: 502 });
    expect(await searchWebMcp({ query: "q" })).toMatchObject({ status: "error", error: expect.stringContaining("502") });
    expect(requests).toHaveLength(1);
    vi.stubEnv("READING_WEB_SEARCH_MCP_TOKEN", ""); vi.stubEnv("WEB_SEARCH_MCP_TOKEN", "");
    expect(await searchWebMcp({ query: "q" })).toMatchObject({ error: "web_search_mcp_token_not_configured" });
  });
  it("cancels an upstream request at the deadline", async () => {
    await mcpServer({ delayCall: true }); vi.stubEnv("READING_WEB_TIMEOUT_S", "0.1");
    expect(await searchWebMcp({ query: "q" })).toMatchObject({ status: "error", error: "web_search_mcp_timeout" });
  });
});

describe("direct web_read", () => {
  it("extracts page text/title with the existing parser, excludes scripts and limits output", async () => {
    const fetcher = vi.fn(async () => new Response('<html><head><title>Test &amp; Page</title><style>hidden</style></head><body><h1>Hello</h1><script>secretJS()</script><p>World &amp; text</p></body></html>', { headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetcher);
    expect(await readWebPage({ url: "https://example.org", maxChars: 11 })).toMatchObject({ status: "success", title: "Test & Page", content: "Hello World" });
    expect(JSON.stringify(fetcher.mock.calls)).not.toContain("authorization");
  });
  it("rejects local URLs, PDF files and HTTP failures", async () => {
    expect(await readWebPage({ url: "file:///etc/passwd" })).toMatchObject({ status: "error" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("%PDF-", { headers: { "content-type": "application/pdf" } })));
    expect(await readWebPage({ url: "https://example.org/p.pdf" })).toMatchObject({ error: "web_read_unsupported_content_type" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Denied", { status: 403 })));
    expect(await readWebPage({ url: "https://example.org" })).toMatchObject({ error: "web_read_http_error:HTTP 403" });
  });
});
