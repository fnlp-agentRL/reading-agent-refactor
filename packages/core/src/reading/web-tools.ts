import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_MCP_URL = "https://siyin-pool.sotatts.online/websearch/mcp";
type Data = Record<string, unknown>;
const record = (value: unknown): Data => value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
function timeoutMs() {
  const seconds = Number(process.env.READING_WEB_TIMEOUT_S ?? 45);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 45000;
}
function decoded(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

/** Adapt MCP source data to the existing web_search result contract. */
export function normalizeWebSearchResult(result: unknown, query: string, limit: number): Data {
  const response = record(result);
  const content = Array.isArray(response.content) ? response.content.map(record) : [];
  const sourceText = content.map(item => text(item.text)).filter(Boolean).join("\n");
  let payload = decoded(response.structuredContent ?? sourceText);
  if (record(payload).result !== undefined) payload = decoded(record(payload).result);
  const data = record(payload);
  const reason = text(data.error) || text(data.message) || sourceText;
  if (response.isError === true || data.status === "error" || data.success === false || data.ok === false ||
      (data.error && !Array.isArray(data.results)) || /搜索失败|search failed|unauthorized/iu.test(sourceText)) {
    return { status: "error", query, backend: "mcp", error: `web_search_upstream_failed:${reason.slice(0, 1000) || "MCP tool returned an error"}` };
  }
  const rows = Array.isArray(payload) ? payload : data.results ?? data.items ?? data.hits;
  const results: Data[] = [];
  if (Array.isArray(rows)) {
    for (const value of rows) {
      const row = record(value), url = text(row.url ?? row.link ?? row.href);
      if (!/^https?:\/\//iu.test(url)) continue;
      results.push({ title: text(row.title ?? row.name) || url, url, snippet: text(row.snippet ?? row.description ?? row.content) });
    }
  } else {
    // Some MCP services return plain Markdown instead of structured JSON.
    const body = typeof payload === "string" ? payload : sourceText;
    for (const block of body.split(/\n\s*\n/u)) {
      const markdownLinks = [...block.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gu)];
      const urls = markdownLinks.length ? markdownLinks.map(match => ({ title: match[1]!, url: match[2]! }))
        : [...block.matchAll(/https?:\/\/[^\s<>"\])]+/gu)].map(match => ({ title: "", url: match[0] }));
      for (const item of urls) {
        if (results.some(row => row.url === item.url)) continue;
        const title = item.title || block.split("\n").find(line => line.trim() && !line.includes(item.url))?.replace(/^\s*[#\d.*-]+[.)\s]*/u, "").trim() || item.url;
        results.push({ title, url: item.url, snippet: block.trim() });
      }
    }
    if (!results.length && body.trim()) return { status: "error", query, backend: "mcp", error: "web_search_unrecognized_result", message: body.slice(0, 1500) };
  }
  const selected = results.slice(0, limit);
  return { status: "success", query, backend: "mcp", count: selected.length, results: selected };
}

/** One MCP session per call; no shared session state or search-count ceiling. */
export async function searchWebMcp(input: { query: string; topK?: number }): Promise<Data> {
  const query = input.query.trim();
  if (!query) return { status: "error", error: "query_required" };
  const token = process.env.READING_WEB_SEARCH_MCP_TOKEN?.trim() || process.env.WEB_SEARCH_MCP_TOKEN?.trim();
  if (!token) return { status: "error", query, error: "web_search_mcp_token_not_configured" };
  const limit = Math.max(1, Math.min(20, Math.trunc(input.topK ?? 5)));
  const duration = timeoutMs(), controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), duration);
  const client = new Client({ name: "reading-agent", version: "1.0.0" }, { capabilities: {} });
  const sanitize = (value: string) => value.split(token).join("[redacted]");
  let transport: StreamableHTTPClientTransport | undefined;
  try {
    const endpoint = new URL(process.env.READING_WEB_SEARCH_MCP_URL?.trim() || DEFAULT_MCP_URL);
    if (!["http:", "https:"].includes(endpoint.protocol)) throw new Error("invalid_mcp_url_protocol");
    transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: `Bearer ${token}` }, redirect: "error" },
      fetch: (url, init) => fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal }),
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 }
    });
    const options = { signal: controller.signal, timeout: duration };
    await client.connect(transport, options);
    const listed = await client.listTools({}, options);
    const tool = listed.tools.find(item => item.name === "web_search");
    if (!tool) throw new Error("web_search_tool_not_advertised");
    const properties = record(tool.inputSchema.properties);
    const maximum = Number(record(properties.max_results).maximum);
    const requested = Number.isFinite(maximum) && maximum >= 1 ? Math.min(limit, maximum) : limit;
    const result = await client.callTool({ name: tool.name, arguments: { query, max_results: requested } }, undefined, options);
    // Credentials never enter the agent context, including reflected upstream errors.
    return JSON.parse(sanitize(JSON.stringify(normalizeWebSearchResult(result, query, limit)))) as Data;
  } catch (error) {
    return { status: "error", query, backend: "mcp", error: controller.signal.aborted ? "web_search_mcp_timeout" : `web_search_mcp_${typeof record(error).code === "number" && Number(record(error).code) >= 100 ? `http_${record(error).code}` : "error"}:${sanitize(error instanceof Error ? error.message : String(error)).slice(0, 1000)}` };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
    await transport?.close().catch(() => {});
  }
}

function htmlToText(html: string): Promise<{ title: string; content: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.READING_WEB_TEXT_PYTHON?.trim() || "python3", [fileURLToPath(new URL("./web-page-text.py", import.meta.url))], { timeout: 10000, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", code => {
      if (code !== 0) { reject(new Error(`web_html_parser_failed:${stderr.slice(0, 300)}`)); return; }
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.end(html);
  });
}

/** Direct page retrieval replaces the bridge's web_read endpoint. */
export async function readWebPage(input: { url: string; maxChars?: number }): Promise<Data> {
  let url: URL;
  try { url = new URL(input.url); } catch { return { status: "error", error: "invalid_web_url" }; }
  if (!["http:", "https:"].includes(url.protocol)) return { status: "error", error: "web_url_must_be_http_or_https" };
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs());
  const maxChars = Math.max(1, Math.min(100000, Math.trunc(input.maxChars ?? 8000)));
  try {
    const response = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 ReadingAgent", accept: "text/html,text/plain,application/xhtml+xml" }, signal: controller.signal });
    if (!response.ok) { await response.body?.cancel(); return { status: "error", url: input.url, error: `web_read_http_error:HTTP ${response.status}` }; }
    const contentType = response.headers.get("content-type") ?? "";
    if (/pdf|octet-stream|^image\//iu.test(contentType)) { await response.body?.cancel(); return { status: "error", url: input.url, error: "web_read_unsupported_content_type" }; }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = []; let size = 0;
    if (reader) try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.length;
        if (size > 8 * 1024 * 1024) { await reader.cancel(); throw new Error("web_page_too_large"); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const body = Buffer.concat(chunks).toString("utf8");
    if (body.startsWith("%PDF-")) return { status: "error", url: input.url, error: "web_read_unsupported_content_type" };
    const html = /html/iu.test(contentType);
    const page = html ? await htmlToText(body) : { content: body, title: "" };
    return { status: "success", url: input.url, method: html ? "direct_http_html_parser" : "direct_http_raw", status_code: response.status, content_type: contentType, ...(page.title ? { title: page.title } : {}), content: page.content.slice(0, maxChars) };
  } catch (error) {
    return { status: "error", url: input.url, error: controller.signal.aborted ? "web_read_timeout" : `web_read_http_error:${error instanceof Error ? error.message : String(error)}` };
  } finally { clearTimeout(timer); }
}
