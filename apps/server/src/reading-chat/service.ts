import { sessionPapers, sessionPaperPage } from "./papers.js";
import { copyFile, mkdir, realpath, stat } from "node:fs/promises";
import { basename, join, relative, isAbsolute } from "node:path";
import type { LlmMessage } from "@reading-agent/core";
import { ChatStore, id, timestamp, terminal, type Session, type Run, type Artifact } from "./store.js";

export interface ExecuteInput {
  session: Session; run: Run; signal: AbortSignal;
  emit: (type: string, data: unknown) => void;
  checkpoint: (context: LlmMessage[], readingState: unknown) => Promise<void>;
}
export interface ExecuteResult { answer: string; attachments?: Array<{ filePath: string; fileName?: string; mimeType?: string }> }
export type Executor = (input: ExecuteInput) => Promise<ExecuteResult>;
const fail = (code: number, message: string) => Object.assign(new Error(message), { statusCode: code });
export class ChatService {
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void>; run: Run }>();
  private readonly locks = new Map<string, Promise<unknown>>();
  constructor(readonly store: ChatStore, private readonly execute: Executor) {}
  private async locked<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(action); this.locks.set(key, next);
    try { return await next; } finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }
  async session(ownerId: string, sessionId: string) {
    const session = await this.store.session(sessionId);
    if (session.ownerId !== ownerId) throw fail(404, "not_found");
    return session;
  }
  async run(ownerId: string, runId: string) {
    const run = await this.store.run(runId);
    if (run.ownerId !== ownerId) throw fail(404, "not_found");
    return run;
  }
  async createSession(ownerId: string, title = "新对话") {
    const session: Session = { id: id("session"), ownerId, title, createdAt: timestamp(), updatedAt: timestamp(), runIds: [], messages: [], context: [] };
    await this.store.saveSession(session); return session;
  }
  async start(ownerId: string, sessionId: string, text: string, requestId?: string, continuationOf?: string) {
    return this.locked(sessionId, async () => {
      const session = await this.session(ownerId, sessionId);
      if (requestId) for (const runId of session.runIds) { const existing = await this.store.run(runId); if (existing.requestId === requestId) { if (existing.text !== text || existing.continuationOf !== continuationOf) throw fail(409, "request_id_content_mismatch"); return existing; } }
      if (session.activeRunId) throw fail(409, "session_run_in_progress");
      const run: Run = { id: id("run"), sessionId, ownerId, text, requestId, status: "queued", createdAt: timestamp(), updatedAt: timestamp(), artifacts: [], ...(continuationOf ? { continuationOf } : {}) };
      await this.store.saveRun(run);
      session.runIds.push(run.id); session.activeRunId = run.id;
      session.messages.push({ role: "user", content: text, runId: run.id, createdAt: timestamp() });
      if (session.runIds.length === 1 && session.title === "新对话") session.title = text.slice(0, 60);
      await this.store.saveSession(session);
      const controller = new AbortController();
      const done = new Promise<void>(resolve => setImmediate(() => { void this.perform(session, run, controller).catch(error => console.error("reading_run_persistence_failed", run.id, String(error))).finally(resolve); }));
      this.active.set(run.id, { controller, done, run });
      return run;
    });
  }
  async continueRun(ownerId: string, runId: string, requestId: string) {
    const previous = await this.run(ownerId, runId);
    if (!["interrupted", "failed"].includes(previous.status)) throw fail(409, "run_not_continuable");
    // An explicit user action creates a new run. The old run and its tool history remain immutable.
    const text = "请基于本会话已保存的材料继续完成下面的研究请求。先核对已有结果，复用已读材料；不要假定上一轮未确认的工具操作已经成功。\n\n原研究请求：\n" + previous.text;
    return this.start(ownerId, previous.sessionId, text, requestId, previous.id);
  }
  /** First-turn idempotency uses the existing durable runs, not another job registry. */
  async startRequest(ownerId: string, text: string, requestId: string, sessionId?: string) {
    if (sessionId) return this.start(ownerId, sessionId, text, requestId);
    return this.locked(`request:${ownerId}:${requestId}`, async () => {
      for (const session of await this.store.sessions()) {
        if (session.ownerId !== ownerId) continue;
        for (const runId of session.runIds) {
          const run = await this.store.run(runId);
          if (run.requestId !== requestId) continue;
          if (run.text !== text) throw fail(409, "request_id_content_mismatch");
          return run;
        }
      }
      const session = await this.createSession(ownerId);
      return this.start(ownerId, session.id, text, requestId);
    });
  }
  private async perform(session: Session, run: Run, controller: AbortController) {
    let sequence = (await this.store.events(run.id)).at(-1)?.sequence ?? 0;
    let pending = Promise.resolve();
    let lastProgressSave = 0;
    let paperCount = sessionPapers(session.readingState).length;
    const emit = (type: string, data: unknown) => {
      const event = { sequence: ++sequence, type, data, timestamp: timestamp() };
      pending = pending.then(() => this.store.appendEvent(run.id, event));
      const detail = data as Record<string, unknown>;
      const stage = type === "tool.call" ? "tool" : type === "thinking.delta" ? "thinking" : type === "report.delta" ? "report" : type === "assistant.delta" ? "responding" : undefined;
      if (stage) {
        const changed = run.progress?.stage !== stage || (type === "tool.call" && run.progress?.toolName !== detail.toolName);
        run.progress = { stage, lastEventAt: event.timestamp, ...(stage === "tool" && typeof detail.toolName === "string" ? { toolName: detail.toolName.slice(0, 160) } : {}) };
        if (changed || Date.now() - lastProgressSave >= 5000) {
          lastProgressSave = Date.now(); pending = pending.then(() => this.store.saveRun(run));
        }
      }

    };
    try {
      run.status = "running"; await this.store.saveRun(run); emit("run.started", { runId: run.id });
      const result = await this.execute({ session, run, signal: controller.signal, emit, checkpoint: async (context, readingState) => {
        session.context = context.filter(message => message.role !== "system"); session.readingState = readingState;
        await this.store.saveSession(session);
        const count = sessionPapers(readingState).length;
        if (count !== paperCount) { paperCount = count; emit("papers.updated", sessionPaperPage(readingState)); }
      } });
      controller.signal.throwIfAborted();
      run.artifacts = await this.archive(session, run, result.attachments ?? []);
      run.answer = result.answer; run.status = "succeeded";
      session.messages.push({ role: "assistant", content: result.answer, runId: run.id, createdAt: timestamp(), artifacts: run.artifacts });
      emit("assistant.message", { content: result.answer });
    } catch (error) {
      run.status = controller.signal.aborted ? "cancelled" : "failed";
      run.error = controller.signal.aborted ? "cancelled_by_user" : error instanceof Error ? error.message : String(error);
      emit("run.error", { error: run.error });
    } finally {
      // Save results before the terminal event and before releasing this session.
      run.finishedAt = timestamp(); session.activeRunId = undefined;
      await this.store.saveRun(run); await this.store.saveSession(session);
      emit(`run.${run.status}`, { runId: run.id, artifacts: run.artifacts.map(({ filePath: _, ...a }) => a) });
      try { await pending; } finally { this.active.delete(run.id); }
    }
  }
  private async archive(session: Session, run: Run, attachments: NonNullable<ExecuteResult["attachments"]>): Promise<Artifact[]> {
    const result: Artifact[] = []; const seen = new Set<string>();
    const roots = await Promise.all(session.runIds.map(async rid => { const path = this.store.runDir(rid); await mkdir(path, { recursive: true, mode: 0o700 }); return realpath(path); }));
    for (const attachment of attachments) {
      const source = await realpath(attachment.filePath);
      if (seen.has(source)) continue;
      if (!roots.some(root => { const path = relative(root, source); return path !== ".." && !path.startsWith("../") && !isAbsolute(path); })) throw fail(403, "artifact_outside_session");
      seen.add(source);
      const artifactId = id("artifact"); const name = basename(attachment.fileName ?? source);
      const path = join(this.store.runDir(run.id), "artifacts", artifactId);
      await mkdir(join(this.store.runDir(run.id), "artifacts"), { recursive: true, mode: 0o700 });
      await copyFile(source, path);
      result.push({ id: artifactId, name, mimeType: attachment.mimeType ?? "application/octet-stream", filePath: path, bytes: (await stat(path)).size });
    }
    return result;
  }
  async cancel(ownerId: string, runId: string) {
    const run = await this.run(ownerId, runId);
    if (terminal(run.status)) return run;
    const active = this.active.get(runId);
    if (active) { active.run.cancelRequested = true; active.controller.abort(); await this.store.saveRun(active.run); }
    // Do not release the session while an in-flight tool may still be writing.
    return { ...run, cancelRequested: true };
  }
  async close() { for (const work of this.active.values()) work.controller.abort(); await Promise.allSettled([...this.active.values()].map(work => work.done)); }
}
