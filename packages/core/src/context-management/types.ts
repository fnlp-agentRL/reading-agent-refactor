import type { LlmChatClient, LlmMessage, LlmToolDefinition } from "../llm/openai-compatible-client.js";

export interface TranscriptMessageEntry {
  id: string;
  rawMessage: LlmMessage;
  round: number;
}

export interface RecoveryReference {
  tool: string;
  field: string;
  value: string;
  title?: string;
}

export interface ToolLoopContextManagementOptions {
  enabled?: boolean;
  /** Total model/endpoint capacity, including output. No guessed fallback. */
  contextWindowTokens?: number;
  reservedOutputTokens?: number;
  triggerRatio?: number;
  targetRatio?: number;
  keepRecentTokens?: number;
  summaryMaxTokens?: number;
  summaryLlm?: LlmChatClient;
  tokenCounter?: (messages: LlmMessage[], tools: LlmToolDefinition[]) => number;
}
