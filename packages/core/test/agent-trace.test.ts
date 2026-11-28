import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withAgentTrace, getAgentTraceFilePath, withAgentTraceTool } from "../src/llm/agent-trace.js";
import { traceLlmGenerate, traceLlmComplete } from "../src/llm/llm-call-trace.js";
import { createRuntimeAgentEngine } from "./helpers/v2-search-fixture.js";

const dirs: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function root() { const dir = await mkdtemp(join(tmpdir(), "agent-trace-")); dirs.push(dir); vi.stubEnv("AGENT_TRACE_DIR", dir); return dir; }
async function events(path: string) { return (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line)); }
const identity = { traceId: "trace-test", runId: "run-test", agentId: "reading", sessionKey: "session-test" };

describe("generic agent trace", () => {
  it("persists full prompt/output and errors without changing the model request", async () => {
    await root(); let path = "";
    const content = "p".repeat(12000);
    const generate = vi.fn(async () => "o".repeat(6000));
    await withAgentTrace(identity, { text: "task" }, async () => {
      path = getAgentTraceFilePath()!;
      await traceLlmGenerate({ llm: { generate }, request: { messages: [{ role: "user", content }] } });
      await expect(traceLlmGenerate({ llm: { generate: async () => { throw new Error("upstream failed"); } }, request: { messages: [{ role: "user", content: "failure" }] } })).rejects.toThrow("upstream failed");
      return "done";
    });
    const entries = await events(path);
    expect(entries.map(e => e.event)).toEqual(["run.start", "llm.request", "llm.output", "llm.request", "llm.error", "run.end"]);
    expect(entries[1].payload.request.messages[0].content).toHaveLength(12000);
    expect(entries[2].payload.output).toHaveLength(6000);
    expect(entries[1].payload.llmCallId).toBe(entries[2].payload.llmCallId);
    expect(entries.map(e => e.sequence)).toEqual([1,2,3,4,5,6]);
    expect(generate).toHaveBeenCalledWith({ messages: [{ role: "user", content }] });
  });

  it("records nested model calls under the tool and redacts structured credentials", async () => {
    await root(); let path = "";
    await withAgentTrace(identity, { api_key: "never-store" }, async () => {
      path = getAgentTraceFilePath()!;
      await withAgentTraceTool("call-reader", 2, () => traceLlmComplete({
        llm: { generate: async () => "", complete: async () => ({ content: "answer", toolCalls: [{ id: "call-x", type: "function", function: { name: "example", arguments: JSON.stringify({ api_key: "never-store", value: "kept" }) } }] }) },
        request: { messages: [{ role: "tool", content: JSON.stringify({ authorization: "never-store", value: "kept" }) }] }
      }));
    });
    const raw = await readFile(path, "utf8");
    expect(raw).not.toContain("never-store");
    expect(raw).toContain("kept");
    const entries = await events(path);
    expect(entries[1].payload).toMatchObject({ parentToolCallId: "call-reader", round: 2 });
  });

  it("flushes run failures before propagating the original error", async () => {
    await root(); let path = "";
    await expect(withAgentTrace(identity, "task", async () => { path = getAgentTraceFilePath()!; throw new Error("task failed"); })).rejects.toThrow("task failed");
    expect((await events(path)).at(-1)).toMatchObject({ event: "run.error", payload: { error: "Error: task failed" } });
  });

  it("records actual per-round projected requests, tool results and separate runs for the same session", async () => {
    const dir = await root(); let round = 0;
    const engine = createRuntimeAgentEngine({ reading: { maxRounds: 4 }, services: {
      llm: { async generate() { return ""; }, async complete() {
        return round++ % 2 === 0 ? { content: "", toolCalls: [{ id: "call-search", type: "function", function: { name: "search_literature_offline", arguments: '{"query":"test"}' } }] } : { content: "final answer", toolCalls: [] };
      } },
      reading: { async searchLiterature() { return { query: "test", sourceMode: "arxiv", backend: "fixture", items: [] }; }, async readPaper() { throw new Error("not called"); }, async recallPaper(input) { return input.candidate; }, async summarize() { return { overview: "", themes: [], openQuestions: [], paperSummaries: [] }; } }
    } });
    const envelope = { traceId: "same-trace", source: "feishu_webhook" as const, accountId: "default", sessionKey: "same-session", senderOpenId: "user", chat: { chatId: "chat", chatType: "p2p" as const, threadId: null }, message: { messageId: "msg", messageType: "text" as const, text: "search", content: { text: "search" } }, meta: { receivedAt: new Date().toISOString(), locale: "en", timezone: "UTC", eventType: "im.message.receive_v1" } };
    await engine.invokeAgent({ agentId: "reading", envelope });
    await engine.invokeAgent({ agentId: "reading", envelope });
    const files = (await readdir(join(dir, "same-trace"))).filter(file => file.endsWith(".jsonl"));
    expect(files).toHaveLength(2);
    const entries = await events(join(dir, "same-trace", files[0]!));
    const requests = entries.filter(e => e.event === "llm.request");
    expect(requests.map(e => e.payload.round)).toEqual([1,2]);
    expect(requests[0].payload.request.tools.some((t: { function: { name: string } }) => t.function.name === "read_papers")).toBe(true);
    expect(requests[1].payload.request.messages.some((m: { role: string }) => m.role === "tool")).toBe(true);
    expect(entries.find(e => e.event === "tool.call").payload).toMatchObject({ toolCallId: "call-search", args: { query: "test" } });
    expect(entries.find(e => e.event === "tool.result").payload.result).toMatchObject({ status: "complete", candidates: [] });
    expect(entries.at(-1).event).toBe("run.end");
    const summaryPath = join(dir, "same-trace", files[0]!.replace(/\.jsonl$/u, ".summary.json"));
    const summary = JSON.parse(await readFile(summaryPath, "utf8"));
    expect(summary.status).toBe("ok");
    expect(summary.tools[0].name).toBe("search_literature_offline");
  });
});

it("streams report text with attribution while keeping reader JSON out of client deltas",async()=>{
 await root();let path="";
 await withAgentTrace(identity,{text:"task"},async()=>{
  path=getAgentTraceFilePath()!;
  await traceLlmGenerate({llm:{generate:async request=>{request.onDelta?.({channel:"content",text:"report paragraph"});return "report paragraph";}},request:{messages:[{role:"user",content:"report"}]},trace:{traceId:identity.traceId,sessionKey:identity.sessionKey,callSite:"reading_deep_research_report"}});
  await traceLlmGenerate({llm:{generate:async request=>{expect(request.onDelta).toBeUndefined();return '{"sections":{}}';}},request:{messages:[{role:"user",content:"reader"}]},trace:{traceId:identity.traceId,sessionKey:identity.sessionKey,callSite:"reading_single_paper_digest"}});
 });
 const deltas=(await events(path)).filter(e=>e.event==="llm.delta");expect(deltas).toHaveLength(1);expect(deltas[0].payload).toMatchObject({text:"report paragraph",callSite:"reading_deep_research_report"});
});
