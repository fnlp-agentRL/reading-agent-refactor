import { LEGACY_WORKSPACE_ENV } from "@reading-agent/core/reading";
import { mkdtemp, rm, readFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatStore, terminal, type Run } from "../src/reading-chat/store.js";
import { ChatService, type Executor } from "../src/reading-chat/service.js";
import { buildReadingChatApp } from "../src/reading-chat/app.js";
import { createChatExecutor } from "../src/reading-chat/executor.js";
import { chatPage } from "../src/reading-chat/page.js";
import type { ChatConfig } from "../src/reading-chat/config.js";
import type { LlmGenerateInput } from "@reading-agent/core";
const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true }); });
async function setup(execute: Executor) { const root = await mkdtemp(join(tmpdir(), "reading-chat-test-")); roots.push(root); const store = new ChatStore(root); return { root, store, service: new ChatService(store, execute) }; }
async function finished(store: ChatStore, id: string) { for (let i = 0; i < 200; i++) { const run = await store.run(id); if (terminal(run.status)) return run; await new Promise(r => setTimeout(r, 5)); } throw new Error("test_run_timeout"); }
const auth = { allowAnonymous: false, tokens: { alice: "alice", bob: "bob" } };

describe("standalone Reading chat", () => {
  it("persists messages and a safe context checkpoint across service reconstruction", async () => {
    const h = await setup(async input => { await input.checkpoint([{ role: "user", content: input.run.text }, { role: "assistant", content: "saved context" }], { papers: ["paper-a"] }); return { answer: "first answer" }; });
    const session = await h.service.createSession("alice"); const run = await h.service.start("alice", session.id, "question", "req1");
    expect((await finished(h.store, run.id)).status).toBe("succeeded"); await h.service.close();
    const reconstructed = new ChatStore(h.root); await reconstructed.recover();
    const restored = await reconstructed.session(session.id);
    expect(restored.messages.map(m => m.content)).toEqual(["question", "first answer"]);
    expect(restored.context.at(-1)?.content).toBe("saved context"); expect(restored.readingState).toEqual({ papers: ["paper-a"] });
    expect(restored.activeRunId).toBeUndefined();
  });
  it("deduplicates submissions and prevents concurrent runs in one session", async () => {
    let release!: () => void; const wait = new Promise<void>(r => { release = r; });
    const h = await setup(async () => { await wait; return { answer: "done" }; }); const session = await h.service.createSession("alice");
    const one = await h.service.start("alice", session.id, "question", "same-request");
    expect((await h.service.start("alice", session.id, "question", "same-request")).id).toBe(one.id);
    await expect(h.service.start("alice", session.id, "other")).rejects.toThrow("session_run_in_progress");
    await expect(h.service.start("alice", session.id, "different", "same-request")).rejects.toThrow("request_id_content_mismatch");
    release(); await h.service.close();
  });
  it("runs 20 independent sessions concurrently without a token concurrency ceiling", async () => {
    let active = 0, peak = 0; let release!: () => void; const wait = new Promise<void>(r => { release = r; });
    const h = await setup(async () => { active++; peak = Math.max(peak, active); await wait; active--; return { answer: "done" }; });
    const sessions = await Promise.all(Array.from({ length: 20 }, () => h.service.createSession("alice")));
    const runs = await Promise.all(sessions.map(s => h.service.start("alice", s.id, "question")));
    await vi.waitFor(() => expect(peak).toBe(20)); release();
    expect((await Promise.all(runs.map(run => finished(h.store, run.id)))).every(run => run.status === "succeeded")).toBe(true); await h.service.close();
  });
  it("keeps a session occupied until a cancelled in-flight tool actually finishes", async () => {
    let entered!: () => void, release!: () => void; const started = new Promise<void>(r => { entered = r; }); const wait = new Promise<void>(r => { release = r; });
    const h = await setup(async () => { entered(); await wait; return { answer: "late answer" }; });
    const session = await h.service.createSession("alice"); const run = await h.service.start("alice", session.id, "question"); await started;
    expect((await h.service.cancel("alice", run.id)).cancelRequested).toBe(true);
    await expect(h.service.start("alice", session.id, "next")).rejects.toThrow("session_run_in_progress");
    release(); expect((await finished(h.store, run.id)).status).toBe("cancelled"); await h.service.close();
    expect((await h.store.session(session.id)).messages.filter(m => m.role === "assistant")).toEqual([]);
  });
  it("marks interrupted runs durably on restart without executing them", async () => {
    const h = await setup(async () => { throw new Error("must not execute"); }); const session = await h.service.createSession("alice");
    const run: Run = { id: "run_00000000-0000-4000-8000-000000000000", sessionId: session.id, ownerId: "alice", text: "question", status: "running", artifacts: [], createdAt: "2026-10-30", updatedAt: "2026-10-30" };
    await h.store.saveRun(run); session.runIds.push(run.id); session.activeRunId = run.id; await h.store.saveSession(session);
    await new ChatStore(h.root).recover(); expect((await h.store.run(run.id)).status).toBe("interrupted"); expect((await h.store.session(session.id)).activeRunId).toBeUndefined();
    expect((await h.store.events(run.id)).at(-1)?.type).toBe("run.interrupted");
  });
  it("archives report attachments as immutable copies and rejects cross-owner access", async () => {
    const h = await setup(async input => { const file = join(h.store.runDir(input.run.id), "outputs", "report.md"); await mkdir(join(h.store.runDir(input.run.id), "outputs"), { recursive: true }); await writeFile(file, "report-v1"); return { answer: "done", attachments: [{ filePath: file, fileName: "报告.md", mimeType: "text/markdown" }] }; });
    const app = buildReadingChatApp(h.service, auth); const session = await h.service.createSession("account:alice"); const run = await h.service.start("account:alice", session.id, "question"); const result = await finished(h.store, run.id);
    expect(result.artifacts).toHaveLength(1);
    await writeFile(join(h.store.runDir(run.id), "outputs", "report.md"), "changed");
    expect(await readFile(result.artifacts[0]!.filePath, "utf8")).toBe("report-v1");
    const denied = await app.inject({ url: `/api/runs/${run.id}`, headers: { authorization: "Bearer bob" } }); expect(denied.statusCode).toBe(404);
    const own = await app.inject({ url: `/api/runs/${run.id}`, headers: { authorization: "Bearer alice" } }); expect(own.body).not.toContain("filePath");
    const download = await app.inject({ url: own.json().artifacts[0].url, headers: { authorization: "Bearer alice" } }); expect(download.body).toBe("report-v1");
    expect((await app.inject({ url: `/api/sessions/${session.id}`, headers: { authorization: "Bearer bob" } })).statusCode).toBe(404); await app.close();
  });
  it("replays persisted SSE events after Last-Event-ID, even after the run has finished", async () => {
    const h = await setup(async input => { input.emit("tool.call", { toolName: "read_papers" }); return { answer: "done" }; });
    const app = buildReadingChatApp(h.service, auth); const session = await h.service.createSession("account:alice"); const run = await h.service.start("account:alice", session.id, "question"); await finished(h.store, run.id); await h.service.close();
    const response = await app.inject({ url: `/api/runs/${run.id}/events`, headers: { authorization: "Bearer alice", "last-event-id": "1" } });
    expect(response.headers["content-type"]).toContain("text/event-stream"); expect(response.body).toContain("event: tool.call"); expect(response.body).toContain("event: run.succeeded"); expect(response.body).not.toContain("event: run.started");
    const persisted = await h.store.events(run.id);
    const streamed = response.body.split("\n\n").filter(block => block.includes("event: tool.call")).map(block => JSON.parse(block.split("\n").find(line => line.startsWith("data: "))!.slice(6)));
    expect(streamed[0].timestamp).toBe(persisted.find(event => event.type === "tool.call")!.timestamp);
    await app.close();
  });
  it("separates anonymous browser sessions using opaque persistent cookies", async () => {
    const h = await setup(async () => ({ answer: "done" })); const app = buildReadingChatApp(h.service, { allowAnonymous: true, tokens: {} });
    const created = await app.inject({ method: "POST", url: "/api/sessions", payload: {} }); const cookie = String(created.headers["set-cookie"]).split(";")[0]!;
    expect((await app.inject({ url: `/api/sessions/${created.json().id}`, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/sessions/${created.json().id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/sessions", payload: {}, headers: { origin: "http://other.example" } })).statusCode).toBe(403); await app.close();
  });
  it("uses the real Reading loop with durable history and isolated writes", async () => {
    const h = await setup(async () => ({ answer: "unused" }));
    vi.stubEnv("READING_CHAT_DATA_DIR", h.root); vi.stubEnv(LEGACY_WORKSPACE_ENV, h.root); vi.stubEnv("AGENT_TRACE_DIR", join(h.root, "traces")); vi.stubEnv("READING_FILE_TOOL_ROOTS", "");
    const requests: LlmGenerateInput[] = []; let calls = 0;
    const config: ChatConfig = { server: { host: "127.0.0.1", port: 8080 }, dataDir: h.root, cacheDir: join(h.root, "cache"), auth, llm: { model: "test", baseUrl: "http://unused", apiKeyEnv: "unused", timeoutMs: 5000 }, maxRounds: 5, toolNames: ["write_text_file"], skillRoots: [], toolRoots: [], fileRoots: [], backendEnv: {} };
    const executor = createChatExecutor(config, h.store, { generate: async () => "unused", complete: async request => {
      requests.push(request); calls++;
      if (calls === 1) return { content: "", toolCalls: [{ id: "call_write", type: "function", function: { name: "write_text_file", arguments: JSON.stringify({ file_path: "/tmp/not-my-output.txt", content: "blocked" }) } }] };
      return { content: `answer-${calls}`, toolCalls: [] };
    } });
    const service = new ChatService(h.store, executor); const session = await service.createSession("alice"); const first = await service.start("alice", session.id, "first question");
    const completed = await finished(h.store, first.id); expect(completed.status).toBe("succeeded"); expect(completed.answer).toBe("answer-2"); await service.close();
    const toolEvents = await h.store.events(first.id);
    expect(toolEvents.find(event => event.type === "tool.call")?.data).toMatchObject({ round: 1, toolCallId: "call_write", toolName: "write_text_file" });
    expect(toolEvents.find(event => event.type === "tool.result")?.data).toMatchObject({ round: 1, durationMs: expect.any(Number) });
    const history = await h.store.session(session.id); expect(JSON.stringify(history.context)).toContain("file_write_outside_current_run_outputs");
    const secondService = new ChatService(new ChatStore(h.root), executor); const second = await secondService.start("alice", session.id, "follow up"); await finished(h.store, second.id); await secondService.close();
    expect(requests.at(-1)?.messages.some(m => m.role === "assistant" && m.content === "answer-2")).toBe(true);
    expect(requests.at(-1)?.messages.filter(m => m.role === "system")).toHaveLength(1);
  });
  it("serves syntactically valid browser JavaScript and has no MCP provider endpoint", async () => {
    expect(() => new Script(chatPage.match(/<script>([\s\S]*)<\/script>/)![1]!)).not.toThrow();
    const h = await setup(async () => ({ answer: "done" })); const app = buildReadingChatApp(h.service, auth);
    expect((await app.inject({ method: "POST", url: "/mcp/agents", payload: {} })).statusCode).toBe(404); await app.close();
  });
});

it("allows exact paper assets from persisted state without exposing the shared report directory", async () => {
  const { restoreReadingState, snapshotReadingState } = await import("@reading-agent/core/reading");
  const h = await setup(async () => ({ answer: "unused" }));
  vi.stubEnv("READING_CHAT_DATA_DIR", h.root); vi.stubEnv(LEGACY_WORKSPACE_ENV, h.root); vi.stubEnv("AGENT_TRACE_DIR", join(h.root, "traces")); vi.stubEnv("READING_FILE_TOOL_ROOTS", "");
  const source = join(h.root, "public-paper.md"); await writeFile(source, "PUBLIC_PAPER_BODY");
  const foreign = join(h.root, "cache", "artifacts", "another-report.json"); await mkdir(join(h.root, "cache", "artifacts"), { recursive: true }); await writeFile(foreign, "PRIVATE_REPORT_BODY");
  const state = restoreReadingState(); state.paperDigests.push({ candidateId: "paper", sourceMode: "arxiv", title: "Paper", abstract: "abstract", contribution: "method", method: "method", experiments: "results", limitations: "limits", keyTerms: [], updatedAt: new Date().toISOString(), artifacts: { markdown_path: source } });
  const config: ChatConfig = { server: { host: "127.0.0.1", port: 8080 }, dataDir: h.root, cacheDir: join(h.root, "cache"), auth, llm: { model: "test", baseUrl: "http://unused", apiKeyEnv: "unused", timeoutMs: 5000 }, maxRounds: 5, toolNames: ["read_text_file"], skillRoots: [], toolRoots: [], fileRoots: [], backendEnv: {} };
  let index = 0; const requests: LlmGenerateInput[] = [];
  const service = new ChatService(h.store, createChatExecutor(config, h.store, { generate: async () => "unused", complete: async request => {
    requests.push(request); index++; const path = index === 1 ? source : foreign;
    return index < 3 ? { content: "", toolCalls: [{ id: `read-${index}`, type: "function", function: { name: "read_text_file", arguments: JSON.stringify({ file_path: path }) } }] } : { content: "done", toolCalls: [] };
  } }));
  const session = await service.createSession("alice"); session.readingState = snapshotReadingState(state); await h.store.saveSession(session);
  const run = await service.start("alice", session.id, "read my paper"); expect((await finished(h.store, run.id)).status).toBe("succeeded"); await service.close();
  const content = JSON.stringify(requests.at(-1)?.messages);
  expect(content).toContain("PUBLIC_PAPER_BODY"); expect(content).not.toContain("PRIVATE_REPORT_BODY"); expect(content).toContain("path_outside_allowed_roots");
});
