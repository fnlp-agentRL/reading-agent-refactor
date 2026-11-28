import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile, appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LlmMessage } from "@reading-agent/core";

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export const terminal = (status: RunStatus) => !["queued", "running"].includes(status);
export interface Artifact { id: string; name: string; mimeType: string; filePath: string; bytes: number }
export interface ChatMessage { role: "user" | "assistant"; content: string; runId: string; createdAt: string; artifacts?: Artifact[] }
export interface Session {
  id: string; ownerId: string; title: string; createdAt: string; updatedAt: string;
  runIds: string[]; activeRunId?: string; messages: ChatMessage[]; context: LlmMessage[]; readingState?: unknown;
}
export interface Run {
  id: string; sessionId: string; ownerId: string; text: string; requestId?: string;
  status: RunStatus; createdAt: string; updatedAt: string; finishedAt?: string;
  continuationOf?: string;
  progress?: { stage: "thinking" | "tool" | "responding" | "report"; toolName?: string; lastEventAt: string };
  cancelRequested?: boolean; answer?: string; error?: string; artifacts: Artifact[];
}
export interface RunEvent { sequence: number; type: string; timestamp: string; data: unknown }
export const timestamp = () => new Date().toISOString();
export const id = (kind: string) => `${kind}_${randomUUID()}`;
function safe(value: string): string {
  if (!/^(?:session|run|artifact)_[a-f0-9-]{36}$/.test(value)) throw Object.assign(new Error("not_found"), { statusCode: 404 });
  return value;
}
export class ChatStore {
  private readonly writes = new Map<string, Promise<void>>();
  constructor(readonly root: string) {}
  sessionPath(value: string) { return join(this.root, "sessions", `${safe(value)}.json`); }
  runDir(value: string) { return join(this.root, "runs", safe(value)); }
  runPath(value: string) { return join(this.runDir(value), "run.json"); }
  async write(path: string, value: unknown) {
    const serialized = JSON.stringify(value);
    const pending = (this.writes.get(path) ?? Promise.resolve()).then(async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${randomUUID()}.tmp`;
      await writeFile(temp, serialized, { mode: 0o600 });
      await rename(temp, path);
    });
    this.writes.set(path, pending);
    try { await pending; } finally { if (this.writes.get(path) === pending) this.writes.delete(path); }
  }
  async read<T>(path: string): Promise<T> {
    try { return JSON.parse(await readFile(path, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw Object.assign(new Error("not_found"), { statusCode: 404 }); throw error; }
  }
  session(value: string) { return this.read<Session>(this.sessionPath(value)); }
  run(value: string) { return this.read<Run>(this.runPath(value)); }
  saveSession(value: Session) { value.updatedAt = timestamp(); return this.write(this.sessionPath(value.id), value); }
  saveRun(value: Run) { value.updatedAt = timestamp(); return this.write(this.runPath(value.id), value); }
  async sessions() {
    await mkdir(join(this.root, "sessions"), { recursive: true, mode: 0o700 });
    const names = (await readdir(join(this.root, "sessions"))).filter(name => /^session_[a-f0-9-]{36}\.json$/.test(name));
    return Promise.all(names.map(name => this.read<Session>(join(this.root, "sessions", name))));
  }
  async events(runId: string): Promise<RunEvent[]> {
    try { return (await readFile(join(this.runDir(runId), "events.jsonl"), "utf8")).trim().split("\n").filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as RunEvent]; } catch { return []; } }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }
  async appendEvent(runId: string, value: RunEvent) {
    await mkdir(this.runDir(runId), { recursive: true, mode: 0o700 });
    await appendFile(join(this.runDir(runId), "events.jsonl"), JSON.stringify(value) + "\n", { mode: 0o600 });
  }
  async recover() {
    // A process restart interrupts execution; it never silently resubmits a tool call.
    for (const session of await this.sessions()) {
      let changed = Boolean(session.activeRunId);
      for (const runId of session.runIds) {
        let run: Run;
        try { run = await this.run(runId); } catch (error) { if ((error as { statusCode?: number }).statusCode === 404) continue; throw error; }
        if (run.status === "succeeded" && run.answer && !session.messages.some(message => message.runId === runId && message.role === "assistant")) {
          changed = true;
          session.messages.push({ role: "assistant", content: run.answer, runId, createdAt: run.finishedAt ?? run.updatedAt, artifacts: run.artifacts });
        }
        if (terminal(run.status)) continue;
        changed = true;
        run.status = "interrupted"; run.error = "server_restarted"; run.finishedAt = timestamp();
        await this.saveRun(run);
        const events = await this.events(run.id);
        await this.appendEvent(run.id, { sequence: (events.at(-1)?.sequence ?? 0) + 1, timestamp: timestamp(), type: "run.interrupted", data: { error: run.error } });
      }
      session.activeRunId = undefined;
      if (changed) await this.saveSession(session);
    }
  }
}
