import { createHash } from "node:crypto";

import type {
  LlmChatClient,
  LlmCompleteOutput,
  LlmGenerateInput,
  LlmMessage,
  LlmMessageContent,
  LlmToolCall,
  LlmToolChoice,
  LlmToolDefinition,
  LlmTraceMetadata,
  LlmTraceUsage
} from "./openai-compatible-client.js";
import { sanitizeFunctionParameters } from "./tool-schema-sanitizer.js";

export interface AnthropicLlmClientOptions {
  model: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  provider?: string;
  source?: string;
  anthropicVersion?: string;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
}

interface AnthropicTextBlock {
  type: "text";
  text: string;
}

interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
}

type AnthropicContentBlock = AnthropicTextBlock | AnthropicToolUseBlock | AnthropicToolResultBlock;

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
}

interface AnthropicResponse {
  content?: Array<{
    type?: unknown;
    text?: unknown;
    id?: unknown;
    name?: unknown;
    input?: unknown;
  }>;
  stop_reason?: unknown;
  usage?: {
    input_tokens?: unknown;
    output_tokens?: unknown;
    [key: string]: unknown;
  };
  error?: {
    message?: string;
  };
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function contentToText(content: LlmMessageContent): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to an empty tool input.
  }
  return {};
}

function appendAnthropicMessage(messages: AnthropicMessage[], next: AnthropicMessage): void {
  const previous = messages[messages.length - 1];
  if (previous && previous.role === next.role) {
    previous.content.push(...next.content);
    return;
  }
  messages.push(next);
}

function appendAnthropicUserText(messages: AnthropicMessage[], text: string): void {
  const previous = messages[messages.length - 1];
  const previousContent = previous?.content ?? [];
  if (
    previous?.role === "user" &&
    previousContent.length > 0 &&
    previousContent.every((block) => block.type === "tool_result")
  ) {
    const lastBlock = previousContent[previousContent.length - 1];
    if (lastBlock?.type === "tool_result") {
      lastBlock.content = `${lastBlock.content}\n\n${text}`;
      return;
    }
  }

  appendAnthropicMessage(messages, {
    role: "user",
    content: [{ type: "text", text }]
  });
}

function toAnthropicMessages(inputMessages: LlmMessage[]): { system?: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const messages: AnthropicMessage[] = [];

  for (const message of inputMessages) {
    if (message.role === "system") {
      const text = contentToText(message.content);
      if (text) {
        systemParts.push(text);
      }
      continue;
    }

    if (message.role === "tool") {
      appendAnthropicMessage(messages, {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: message.tool_call_id ?? "tool_call",
            content: contentToText(message.content)
          }
        ]
      });
      continue;
    }

    if (message.role === "assistant") {
      const content: AnthropicContentBlock[] = [];
      const text = contentToText(message.content);
      if (text) {
        content.push({ type: "text", text });
      }
      for (const call of message.tool_calls ?? []) {
        content.push({
          type: "tool_use",
          id: call.id,
          name: call.function.name,
          input: parseJsonObject(call.function.arguments)
        });
      }
      if (content.length > 0) {
        appendAnthropicMessage(messages, {
          role: "assistant",
          content
        });
      }
      continue;
    }

    const text = contentToText(message.content);
    if (text) {
      appendAnthropicUserText(messages, text);
    }
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages
  };
}

function toAnthropicTools(tools: LlmToolDefinition[] | undefined): Array<{
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}> | undefined {
  const output = (tools ?? [])
    .map((tool) => ({
      name: tool.function.name,
      ...(tool.function.description ? { description: tool.function.description } : {}),
      input_schema: sanitizeFunctionParameters(
        tool.function.parameters ?? {
          type: "object",
          properties: {}
        }
      )
    }))
    .filter((tool) => tool.name.trim().length > 0);
  return output.length > 0 ? output : undefined;
}

function toAnthropicToolChoice(choice: LlmToolChoice | undefined): Record<string, unknown> | undefined {
  if (!choice || choice === "auto") {
    return { type: "auto" };
  }
  if (choice === "none") {
    return undefined;
  }
  if (choice === "required") {
    return { type: "any" };
  }
  return {
    type: "tool",
    name: choice.function.name
  };
}

function normalizeUsage(raw: AnthropicResponse["usage"]): LlmTraceUsage | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const promptTokens = typeof raw.input_tokens === "number" ? raw.input_tokens : undefined;
  const completionTokens = typeof raw.output_tokens === "number" ? raw.output_tokens : undefined;
  const totalTokenValues = [promptTokens, completionTokens].filter((value): value is number => typeof value === "number");
  return {
    promptTokens,
    completionTokens,
    totalTokens: totalTokenValues.length > 0 ? totalTokenValues.reduce((sum, value) => sum + value, 0) : undefined,
    raw
  };
}

function normalizeAnthropicInput(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export class AnthropicLlmClient implements LlmChatClient {
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly provider: string;
  private readonly source: string;
  private readonly anthropicVersion: string;
  private readonly contextProfile: { contextWindowTokens?: number; maxOutputTokens?: number };

  constructor(options: AnthropicLlmClientOptions) {
    this.contextProfile = { contextWindowTokens: options.contextWindowTokens, maxOutputTokens: options.maxOutputTokens };
    this.model = options.model.trim();
    this.baseUrl = normalizeBaseUrl(options.baseUrl.trim());
    this.apiKey = options.apiKey.trim();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.provider = options.provider?.trim() || "anthropic";
    this.source = options.source?.trim() || "anthropic";
    this.anthropicVersion = options.anthropicVersion?.trim() || DEFAULT_ANTHROPIC_VERSION;

    if (!this.model || !this.baseUrl || !this.apiKey) {
      throw new Error("llm_client_config_invalid");
    }
  }

  async complete(input: LlmGenerateInput): Promise<LlmCompleteOutput> {
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
      throw new Error("llm_messages_empty");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const convertedMessages = toAnthropicMessages(input.messages);
      const tools = input.toolChoice === "none" ? undefined : toAnthropicTools(input.tools);
      const requestBody = {
        model: this.model,
        max_tokens: input.maxCompletionTokens ?? 4096,
        ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
        ...(convertedMessages.system ? { system: convertedMessages.system } : {}),
        messages: convertedMessages.messages,
        ...(tools ? { tools } : {}),
        ...(tools ? { tool_choice: toAnthropicToolChoice(input.toolChoice) } : {})
      };
      const response = await fetch(`${this.baseUrl}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": this.anthropicVersion
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });

      const payload = (await response.json().catch(() => ({}))) as AnthropicResponse;
      if (!response.ok) {
        throw new Error(`llm_http_${response.status}:${payload.error?.message ?? "request_failed"}`);
      }

      const textParts: string[] = [];
      const toolCalls: LlmToolCall[] = [];
      for (const block of payload.content ?? []) {
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          textParts.push(block.text.trim());
          continue;
        }
        if (block.type === "tool_use" && typeof block.name === "string" && block.name.trim()) {
          const callId = typeof block.id === "string" && block.id.trim() ? block.id.trim() : `call_${toolCalls.length + 1}`;
          toolCalls.push({
            id: callId,
            type: "function",
            function: {
              name: block.name.trim(),
              arguments: JSON.stringify(normalizeAnthropicInput(block.input))
            }
          });
        }
      }

      const content = textParts.join("\n").trim();
      if (!content && toolCalls.length === 0) {
        throw new Error("llm_empty_response");
      }

      return {
        content,
        toolCalls,
        finishReason: typeof payload.stop_reason === "string" ? payload.stop_reason : undefined,
        usage: normalizeUsage(payload.usage)
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async generate(input: LlmGenerateInput): Promise<string> {
    const result = await this.complete(input);
    if (!result.content) {
      throw new Error("llm_empty_response");
    }
    return result.content;
  }

  getContextProfile() { return { ...this.contextProfile }; }

  getTraceMetadata(): LlmTraceMetadata {
    return {
      modelId: this.model,
      modelProvider: this.provider,
      modelSource: this.source,
      modelBaseUrlHash: createHash("sha256").update(this.baseUrl).digest("hex")
    };
  }
}
