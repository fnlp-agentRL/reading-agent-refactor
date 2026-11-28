import { getAgentTraceLlmContext, recordAgentTrace, withAgentTraceTool } from "./agent-trace.js";
import type { LlmChatClient, LlmMessage, LlmToolCall, LlmToolDefinition } from "./openai-compatible-client.js";
import type { LlmCallTraceContext } from "./llm-call-trace.js";
import { traceLlmComplete, traceLlmGenerate } from "./llm-call-trace.js";
import { compactContext, isContextOverflow, projectContext } from "../context-management/context-manager.js";
import { ToolLoopTranscriptStore } from "../context-management/transcript-store.js";
import type { ToolLoopContextManagementOptions } from "../context-management/types.js";

export interface ToolLoopContext {
  round: number;
  messages: LlmMessage[];
}

export type ToolLoopHandlerResult<TResult> =
  | {
      type: "final";
      result: TResult;
    }
  | {
      type: "tool_result";
      content: unknown;
      newMessages?: LlmMessage[];
    };

export interface ToolLoopTool<TResult> {
  definition: LlmToolDefinition;
  handle: (input: {
    call: LlmToolCall;
    args: Record<string, unknown>;
    context: ToolLoopContext;
  }) => Promise<ToolLoopHandlerResult<TResult>>;
}

export interface RunToolLoopInput<TResult> {
  signal?: AbortSignal;
  onCheckpoint?: (messages: LlmMessage[]) => Promise<void>;
  llm: LlmChatClient;
  initialMessages: LlmMessage[];
  tools: ToolLoopTool<TResult>[];
  llmTrace?: Omit<LlmCallTraceContext, "round" | "callSite"> & {
    callSite?: string;
  };
  contextManagement?: ToolLoopContextManagementOptions;
  onAssistantMessage?: (input: {
    text: string;
    context: ToolLoopContext;
  }) => Promise<void> | void;
  onToolCall?: (input: {
    call: LlmToolCall;
    args: Record<string, unknown>;
    context: ToolLoopContext;
  }) => Promise<void> | void;
  onToolExecuted?: (input: {
    call: LlmToolCall;
    args: Record<string, unknown>;
    result: unknown;
    context: ToolLoopContext;
  }) => Promise<void> | void;
  parseTextResult?: (text: string, context: ToolLoopContext) => Promise<TResult | null> | TResult | null;
  onNoResult: (input: {
    text: string;
    context: ToolLoopContext;
    toolCalls: number;
  }) => TResult;
  maxRounds?: number;
}

export interface RunToolLoopOutput<TResult> {
  result: TResult;
  iterations: number;
  toolCalls: number;
  history: ToolLoopHistoryEntry[];
}

export interface ToolLoopHistoryEntry {
  round: number;
  toolName: string;
  summary: string;
}

function parseArguments(argumentsText: string): Record<string, unknown> {
  const raw = argumentsText.trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({
      ok: false,
      error: "tool_result_serialize_failed"
    });
  }
}

function currentContext(round: number, messages: LlmMessage[]): ToolLoopContext {
  return {
    round,
    messages
  };
}

function cloneMessage(message: LlmMessage): LlmMessage {
  return {
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((part) => (part && typeof part === "object" ? { ...part } : part))
      : message.content,
    tool_calls: message.tool_calls?.map((call) => ({
      ...call,
      function: {
        ...call.function
      }
    }))
  };
}

function recordCompactionDebugEvent(
  options: ToolLoopContextManagementOptions | undefined,
  input: {
    event: string;
    round: number;
    payload: Record<string, unknown>;
  }
): void {
  recordAgentTrace(input.event, { round: input.round, ...input.payload });

}

async function completeWithContextManagement(input: {
  llm: LlmChatClient;
  transcript: ToolLoopTranscriptStore;
  options: ToolLoopContextManagementOptions | undefined;
  toolDefinitions: LlmToolDefinition[];
  round: number;
  llmTrace?: RunToolLoopInput<unknown>["llmTrace"];
}) {
  if (typeof input.llm.complete !== "function") {
    throw new Error("llm_complete_unavailable");
  }
  const trace = (callSite: string) => input.llmTrace
    ? { ...input.llmTrace, round: input.round, callSite }
    : getAgentTraceLlmContext({ round: input.round, callSite });
  const event = (event: string, payload: Record<string, unknown>) => recordCompactionDebugEvent(input.options, { event, round: input.round, payload });
  const compact = (force = false) => compactContext({
    store: input.transcript, llm: input.llm, tools: input.toolDefinitions, options: input.options, force, event,
    async summarize(llm, messages, maxTokens) {
      if (!llm.complete) throw new Error("context_summary_complete_unavailable");
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await traceLlmComplete({ llm, request: { messages: attempt ? [...messages, { role: "user", content: `The prior attempt exceeded the output limit. Produce a complete, substantially shorter continuation summary under ${Math.min(3000, Math.floor(maxTokens * 0.6))} characters, including whitespace. Prioritize task state and a few decisive findings. Exact recovery addresses are preserved separately. Do not enumerate all source details.` }] : messages, toolChoice: "none", maxCompletionTokens: maxTokens }, trace: trace(attempt ? "context_compaction:shorter_retry" : "context_compaction") });
        if (result.toolCalls.length) throw new Error("context_summary_incomplete");
        if (result.finishReason !== "length" && result.finishReason !== "max_tokens") return result.content;
        event("context.compaction.summary_retry", { attempt: attempt + 1, reason: "summary_output_limit", maxTokens });
      }
      throw new Error("context_summary_incomplete");
    }
  });
  let projection = await compact();
  const complete = async (retry: boolean) => {
    event("context.budget", {
      estimatedInputTokens: projection.estimatedInputTokens, inputBudgetTokens: projection.inputBudgetTokens,
      reservedOutputTokens: projection.reservedOutputTokens, toolSchemasIncluded: true,
      usageCalibration: input.transcript.getUsageScale(), budgetSource: input.options?.contextWindowTokens ? "loop_config" : input.llm.getContextProfile?.().contextWindowTokens ? "model_config" : "unconfigured",
      proactiveCompaction: input.options?.enabled === true && projection.inputBudgetTokens !== null, retry
    });
    const result = await traceLlmComplete({
      llm: input.llm,
      request: { messages: projection.messages, tools: input.toolDefinitions, toolChoice: "auto", ...(projection.reservedOutputTokens ? { maxCompletionTokens: projection.reservedOutputTokens } : {}) },
      trace: trace(`${input.llmTrace?.callSite ?? "tool_loop"}${retry ? ":context_retry" : ""}`)
    });
    input.transcript.observeUsage(projection.localInputTokens, result.usage?.promptTokens);
    event("context.usage", { estimatedInputTokens: projection.estimatedInputTokens, actualInputTokens: result.usage?.promptTokens ?? null, usageCalibration: input.transcript.getUsageScale() });
    return result;
  };
  try { return await complete(false); }
  catch (error) {
    if (input.options?.enabled !== true || !isContextOverflow(error)) throw error;
    projection = await compact(true);
    return await complete(true); // Exactly one retry per rejected request.
  }
}

const SENSITIVE_KEY_PATTERN =
  /(token|authorization|cookie|secret|password|passwd|api[-_]?key|credential|private[-_]?key|session)/iu;
const MAX_HISTORY_KEYS = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function summarizeKeys(input: Record<string, unknown>): {
  visibleKeys: string[];
  redactedCount: number;
  extraCount: number;
} {
  const allKeys = Object.keys(input).sort();
  const visible: string[] = [];
  let redactedCount = 0;

  for (const key of allKeys) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      redactedCount += 1;
      continue;
    }
    visible.push(key);
  }

  return {
    visibleKeys: visible.slice(0, MAX_HISTORY_KEYS),
    redactedCount,
    extraCount: Math.max(visible.length - MAX_HISTORY_KEYS, 0)
  };
}

function compactText(value: string, maxLength = 64): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function normalizeErrorCode(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  if (!normalized) {
    return null;
  }
  if (!/^[\w./:-]+$/u.test(normalized)) {
    return null;
  }
  return compactText(normalized);
}

function summarizeArgs(args: Record<string, unknown>): string {
  const summary = summarizeKeys(args);
  const parts = [`keys=${summary.visibleKeys.length > 0 ? `[${summary.visibleKeys.join(",")}]` : "none"}`];
  if (summary.redactedCount > 0) {
    parts.push(`redactedKeys=${summary.redactedCount}`);
  }
  if (summary.extraCount > 0) {
    parts.push(`moreKeys=${summary.extraCount}`);
  }
  return parts.join(",");
}

function summarizeResult(result: unknown): string {
  if (Array.isArray(result)) {
    return `kind=array,len=${result.length}`;
  }
  if (result === null) {
    return "kind=null";
  }
  if (!isRecord(result)) {
    return `kind=${typeof result}`;
  }

  const keySummary = summarizeKeys(result);
  const parts = [
    "kind=object",
    `keys=${keySummary.visibleKeys.length > 0 ? `[${keySummary.visibleKeys.join(",")}]` : "none"}`
  ];
  if (keySummary.redactedCount > 0) {
    parts.push(`redactedKeys=${keySummary.redactedCount}`);
  }
  if (keySummary.extraCount > 0) {
    parts.push(`moreKeys=${keySummary.extraCount}`);
  }

  if (typeof result.ok === "boolean") {
    parts.push(`ok=${result.ok}`);
  }
  if (Object.prototype.hasOwnProperty.call(result, "error")) {
    parts.push("hasError=true");
    const errorCode = normalizeErrorCode(result.error);
    if (errorCode) {
      parts.push(`error=${errorCode}`);
    }
  }

  const idKeys = keySummary.visibleKeys
    .filter((key) => /(?:^|[_-])(id|uuid)$/iu.test(key) || /Id$/u.test(key))
    .slice(0, 3);
  if (idKeys.length > 0) {
    parts.push(`idKeys=[${idKeys.join(",")}]`);
  }

  return parts.join(",");
}

function buildToolHistoryEntry(input: {
  round: number;
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
}): ToolLoopHistoryEntry {
  return {
    round: input.round,
    toolName: input.toolName,
    summary: `${input.toolName} args{${summarizeArgs(input.args)}} result{${summarizeResult(input.result)}}`
  };
}

export async function runToolCallingLoop<TResult>(input: RunToolLoopInput<TResult>): Promise<RunToolLoopOutput<TResult>> {
  const maxRounds = input.maxRounds ?? 4;
  const toolsByName = new Map<string, ToolLoopTool<TResult>>();
  for (const tool of input.tools) {
    toolsByName.set(tool.definition.function.name, tool);
  }

  const messages: LlmMessage[] = [...input.initialMessages];
  const transcript = new ToolLoopTranscriptStore();
  transcript.appendMessages(messages, 0);
  const toolDefinitions = input.tools.map((tool) => tool.definition);
  let totalToolCalls = 0;
  const history: ToolLoopHistoryEntry[] = [];
  const checkpoint = () => input.onCheckpoint?.(projectContext(transcript, input.llm, toolDefinitions, input.contextManagement).messages);
  input.signal?.throwIfAborted();
  await checkpoint();

  if (typeof input.llm.complete !== "function") {
    const projection = projectContext(transcript, input.llm, [], input.contextManagement);
    const content = await traceLlmGenerate({
      llm: input.llm,
      request: {
        messages: projection.messages
      },
      trace: input.llmTrace
        ? {
            ...input.llmTrace,
            round: 1,
            callSite: input.llmTrace.callSite ?? "tool_loop"
          }
        : getAgentTraceLlmContext({ round: 1, callSite: "tool_loop" })
    });
    const text = content.trim();
    input.signal?.throwIfAborted();
    transcript.appendMessages([{ role: "assistant", content: text }], 1);
    await checkpoint();
    const context = currentContext(1, messages);
    const parsed = input.parseTextResult ? await input.parseTextResult(text, context) : null;
    return {
      result: parsed ?? input.onNoResult({ text, context, toolCalls: totalToolCalls }),
      iterations: 1,
      toolCalls: totalToolCalls,
      history
    };
  }

  for (let round = 1; round <= maxRounds; round += 1) {
    input.signal?.throwIfAborted();
    const completion = await completeWithContextManagement({
      llm: input.llm,
      transcript,
      options: input.contextManagement,
      toolDefinitions,
      round,
      llmTrace: input.llmTrace
    });
    input.signal?.throwIfAborted();

    const assistantMessage = {
      role: "assistant",
      content: completion.content || null,
      ...(completion.reasoning ? {reasoning_content:completion.reasoning} : {}),
      ...(completion.reasoningDetails ? {reasoning_details:completion.reasoningDetails} : {}),
      tool_calls: completion.toolCalls.length > 0 ? completion.toolCalls : undefined
    } satisfies LlmMessage;
    messages.push(assistantMessage);
    transcript.appendMessages([assistantMessage], round);

    if (completion.toolCalls.length > 0 && completion.content.trim()) {
      await input.onAssistantMessage?.({
        text: completion.content.trim(),
        context: currentContext(round, messages)
      });
    }

    if (completion.toolCalls.length === 0) {
      input.signal?.throwIfAborted();
      await checkpoint();
      const text = completion.content.trim();
      const context = currentContext(round, messages);
      const parsed = input.parseTextResult ? await input.parseTextResult(text, context) : null;
      return {
        result: parsed ?? input.onNoResult({ text, context, toolCalls: totalToolCalls }),
        iterations: round,
        toolCalls: totalToolCalls,
        history
      };
    }

    const deferredNewMessages: LlmMessage[] = [];
    const closePendingCalls = async (from: number, error: string) => {
      for (const pending of completion.toolCalls.slice(from)) {
        const message: LlmMessage = { role: "tool", tool_call_id: pending.id, name: pending.function.name, content: safeJson({ ok: false, error, executed: false }) };
        messages.push(message); transcript.appendMessages([message], round);
      }
      await checkpoint();
    };
    for (const [callIndex, call] of completion.toolCalls.entries()) {
      if (input.signal?.aborted) { await closePendingCalls(callIndex, "cancelled_before_execution"); input.signal.throwIfAborted(); }
      totalToolCalls += 1;
      const args = parseArguments(call.function.arguments);
      recordAgentTrace("tool.call", { round, toolCallId: call.id, toolName: call.function.name, args });
      await input.onToolCall?.({
        call,
        args,
        context: currentContext(round, messages)
      });
      const tool = toolsByName.get(call.function.name);
      if (!tool) {
        const unsupportedResult = {
          ok: false,
          error: "unsupported_tool",
          toolName: call.function.name
        };
        recordAgentTrace("tool.result", { round, toolCallId: call.id, toolName: call.function.name, result: unsupportedResult });
        const historyEntry = buildToolHistoryEntry({
          round,
          toolName: call.function.name,
          args,
          result: unsupportedResult
        });
        await input.onToolExecuted?.({
          call,
          args,
          result: unsupportedResult,
          context: currentContext(round, messages)
        });
        history.push(historyEntry);
        const unsupportedMessage = {
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: safeJson(unsupportedResult)
        } satisfies LlmMessage;
        messages.push(unsupportedMessage);
        transcript.appendMessages([unsupportedMessage], round);
        continue;
      }

      let result:
        | Awaited<ReturnType<typeof tool.handle>>
        | undefined;
      try {
        result = await withAgentTraceTool(call.id, round, () => tool.handle({
          call,
          args,
          context: currentContext(round, messages)
        }));
      } catch (error) {
        recordAgentTrace("tool.error", { round, toolCallId: call.id, toolName: call.function.name, error: String(error) });
        const failedResult = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          toolName: call.function.name
        };
        await input.onToolExecuted?.({
          call,
          args,
          result: failedResult,
          context: currentContext(round, messages)
        });
        const failedMessage: LlmMessage = { role: "tool", tool_call_id: call.id, name: call.function.name, content: safeJson(failedResult) };
        messages.push(failedMessage); transcript.appendMessages([failedMessage], round);
        await closePendingCalls(callIndex + 1, "not_executed_after_tool_failure");
        throw error;
      }
      if (!result) {
        continue;
      }
      const historyEntry = buildToolHistoryEntry({
        round,
        toolName: call.function.name,
        args,
        result: result.type === "final" ? result.result : result.content
      });
      recordAgentTrace("tool.result", { round, toolCallId: call.id, toolName: call.function.name, result: result.type === "final" ? result.result : result.content });
      await input.onToolExecuted?.({
        call,
        args,
        result: result.type === "final" ? result.result : result.content,
        context: currentContext(round, messages)
      });
      history.push(historyEntry);
      if (result.type === "final") {
        return {
          result: result.result,
          iterations: round,
          toolCalls: totalToolCalls,
          history
        };
      }

      const toolMessage = {
        role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content: safeJson(result.content)
      } satisfies LlmMessage;
      messages.push(toolMessage);
      transcript.appendMessages([toolMessage], round);
      if (result.type === "tool_result" && result.newMessages && result.newMessages.length > 0) {
        deferredNewMessages.push(...result.newMessages.map((message) => cloneMessage(message)));
      }
    }
    if (deferredNewMessages.length > 0) {
      messages.push(...deferredNewMessages);
      transcript.appendMessages(deferredNewMessages, round);
    }
    await checkpoint();
    input.signal?.throwIfAborted();
  }

  const context = currentContext(maxRounds, messages);
  return {
    result: input.onNoResult({
      text: "",
      context,
      toolCalls: totalToolCalls
    }),
    iterations: maxRounds,
    toolCalls: totalToolCalls,
    history
  };
}
