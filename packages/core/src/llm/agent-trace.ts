import type { LlmDelta } from "./openai-compatible-client.js";
import { writeAgentTraceSummary } from "./agent-trace-summary.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

interface AgentTraceIdentity {
  traceId: string;
  runId: string;
  agentId: string;
  sessionKey: string;
  jobId?: string;
  invocationId?: string;
}
interface TraceContext extends AgentTraceIdentity {
  observer?: (event: string, payload: unknown) => void;
  path: string;
  sequence: number;
  pending: Promise<void>;
}
const context = new AsyncLocalStorage<TraceContext>();
const toolContext = new AsyncLocalStorage<{ toolCallId: string; round: number }>();
export function withAgentTraceTool<T>(toolCallId: string, round: number, run: () => Promise<T>): Promise<T> { return toolContext.run({ toolCallId, round }, run); }
const secretKey = /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|access_token|refresh_token|api[-_]?key)$/iu;
function redact(value: unknown): unknown {
  if (typeof value === "string" && /^[\[{]/u.test(value.trim())) {
    try { return JSON.stringify(redact(JSON.parse(value))); } catch { return value; }
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secretKey.test(key) ? "[redacted]" : redact(item)]));
  return value;
}
export function getAgentTraceFilePath(): string | undefined { return context.getStore()?.path; }
export function getAgentTraceLlmContext(extra: { round: number; callSite: string }) {
  const current = context.getStore();
  return current ? { traceId: current.traceId, sessionKey: current.sessionKey, ...extra } : undefined;
}
export function recordAgentTrace(event: string, payload: unknown): void {
  const current = context.getStore();
  if (!current) return;
  current.observer?.(event, payload);
  const { traceId, runId, agentId, sessionKey, jobId, invocationId } = current;
  let line: string;
  try {
    line = JSON.stringify({ schemaVersion: "agent.trace.v1", event, sequence: ++current.sequence, timestamp: new Date().toISOString(),
      traceId, runId, agentId, sessionKey, jobId, invocationId, payload: redact(payload) }) + "\n";
  } catch { line = JSON.stringify({ event: "trace.serialization_error", sequence: current.sequence }) + "\n"; }
  current.pending = current.pending.then(() => appendFile(current.path, line, { encoding: "utf8", mode: 0o600 })).catch(error => {
    console.warn("agent_trace_write_failed", { path: current.path, error: String(error) });
  });
}
/** Generic per-invocation tracing; never chooses tools or changes the model's context. */
export async function withAgentTrace<T>(identity: AgentTraceIdentity, input: unknown, run: () => Promise<T>, observer?: (event: string, payload: unknown) => void): Promise<T> {
  const root = process.env.AGENT_TRACE_DIR?.trim();
  if (!root && !observer) return run();
  if (!root) throw new Error("agent_trace_directory_required_for_observer");
  const directory = join(root, identity.traceId.replace(/[^a-zA-Z0-9_-]/gu, "_"));
  try { await mkdir(directory, { recursive: true, mode: 0o700 }); }
  catch (error) { console.warn("agent_trace_init_failed", { error: String(error) }); return run(); }
  const current: TraceContext = { ...identity, observer, path: join(directory, `${identity.runId.replace(/[^a-zA-Z0-9_-]/gu, "_")}.jsonl`), sequence: 0, pending: Promise.resolve() };
  return context.run(current, async () => {
    const started = Date.now();
    recordAgentTrace("run.start", { input });
    try {
      const result = await run();
      recordAgentTrace("run.end", { durationMs: Date.now() - started, result });
      return result;
    } catch (error) {
      recordAgentTrace("run.error", { durationMs: Date.now() - started, error: String(error) });
      throw error;
    } finally {
      await current.pending;
      try { await writeAgentTraceSummary(current.path); }
      catch (error) { console.warn("agent_trace_summary_failed", { path: current.path, error: String(error) }); }
    }
  });
}
export async function traceAgentModelCall<T>(input: { mode: string; request: unknown; metadata?: unknown; round?: number; callSite?: string; stream?: boolean }, call: (onDelta?: (delta: LlmDelta) => void) => Promise<T>): Promise<T> {
  if (!context.getStore()) return call();
  const llmCallId = `llm_${randomUUID()}`;
  const started = Date.now();
  const identity = { llmCallId, mode: input.mode, round: input.round ?? toolContext.getStore()?.round, callSite: input.callSite, parentToolCallId: toolContext.getStore()?.toolCallId };
  recordAgentTrace("llm.request", { ...identity, request: input.request, metadata: input.metadata });
  let buffered: LlmDelta | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => { clearTimeout(timer);timer=undefined;if(buffered){recordAgentTrace("llm.delta",{...identity,...buffered});buffered=undefined;} };
  const onDelta = input.stream ? (delta:LlmDelta) => {
    if(buffered && buffered.channel!==delta.channel)flush();
    if(buffered)buffered.text+=delta.text;else buffered={...delta};
    if(buffered.text.length>=512)flush();else if(!timer)timer=setTimeout(flush,75);
  } : undefined;
  try {
    const output = await call(onDelta);
    flush();
    recordAgentTrace("llm.output", { ...identity, durationMs: Date.now() - started, output });
    return output;
  } catch (error) {
    flush();
    recordAgentTrace("llm.error", { ...identity, durationMs: Date.now() - started, error: String(error) });
    throw error;
  }
}
