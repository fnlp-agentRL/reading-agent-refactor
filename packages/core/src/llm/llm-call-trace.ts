import { traceAgentModelCall } from "./agent-trace.js";
import type { LlmChatClient, LlmCompleteOutput, LlmGenerateInput } from "./openai-compatible-client.js";

export interface LlmCallTraceContext {
  traceId: string; sessionKey: string; callSite: string; round?: number;
  agentId?: string; agentKind?: string; turnId?: string; invocationId?: string;
  parentInvocationId?: string; projectId?: string; chatId?: string; delegationId?: string;
}
interface Input { llm: LlmChatClient; request: LlmGenerateInput; trace?: LlmCallTraceContext }
export function traceLlmGenerate(input: Input): Promise<string> {
  return traceAgentModelCall({ mode: "generate", stream: input.trace?.callSite?.includes("report") || input.trace?.callSite === "tool_loop", request: input.request, metadata: input.llm.getTraceMetadata?.(), round: input.trace?.round, callSite: input.trace?.callSite }, onDelta => input.llm.generate(onDelta ? { ...input.request, onDelta } : input.request));
}
export function traceLlmComplete(input: Input): Promise<LlmCompleteOutput> {
  if (!input.llm.complete) throw new Error("llm_complete_unavailable");
  return traceAgentModelCall({ mode: "complete", stream: true, request: input.request, metadata: input.llm.getTraceMetadata?.(), round: input.trace?.round, callSite: input.trace?.callSite }, onDelta => input.llm.complete!(onDelta ? { ...input.request, onDelta } : input.request));
}
