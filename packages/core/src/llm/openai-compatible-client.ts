import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { recordAgentTrace } from "./agent-trace.js";

export type LlmMessageRole = "system" | "user" | "assistant" | "tool";

export interface LlmContentPart {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export type LlmMessageContent = string | LlmContentPart[] | null;

export interface LlmToolCallFunction {
  name: string;
  arguments: string;
}

export interface LlmToolCall {
  id: string;
  type: "function";
  function: LlmToolCallFunction;
}

export interface LlmMessage {
  role: LlmMessageRole;
  content: LlmMessageContent;
  name?: string;
  tool_calls?: LlmToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  reasoning?: string;
  reasoning_details?: unknown[];
}

export interface LlmToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export type LlmToolChoice =
  | "auto"
  | "none"
  | "required"
  | {
      type: "function";
      function: {
        name: string;
      };
    };

export interface LlmDelta { channel: "content" | "reasoning"; text: string }

export interface LlmGenerateInput {
  thinking?: boolean;
  onDelta?: (delta: LlmDelta) => void;
  signal?: AbortSignal;
  messages: LlmMessage[];
  temperature?: number;
  tools?: LlmToolDefinition[];
  toolChoice?: LlmToolChoice;
  maxCompletionTokens?: number;
}

export interface LlmCompleteOutput {
  content: string;
  toolCalls: LlmToolCall[];
  reasoning?: string;
  reasoningDetails?: unknown[];
  finishReason?: string;
  usage?: LlmTraceUsage;
}

export interface LlmTraceUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  raw?: unknown;
}

export interface LlmTraceMetadata {
  modelId?: string;
  modelProvider?: string;
  modelSource?: string;
  modelBaseUrlHash?: string;
}

export interface LlmChatClient {
  generate: (input: LlmGenerateInput) => Promise<string>;
  complete?: (input: LlmGenerateInput) => Promise<LlmCompleteOutput>;
  getTraceMetadata?: () => LlmTraceMetadata;
  getContextProfile?: () => { contextWindowTokens?: number; maxOutputTokens?: number };
}

export interface OpenAiCompatibleLlmClientOptions {
  model: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  provider?: string;
  source?: string;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
}

interface ChatCompletionResponse {
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
    [key: string]: unknown;
  };
  choices?: Array<{
    finish_reason?: string;
    message?: {
      role?: LlmMessageRole;
      content?: unknown;
      reasoning_content?: string;
      reasoning?: string;
      reasoning_details?: unknown[];
      tool_calls?: Array<{
        id?: unknown;
        type?: unknown;
        function?: {
          name?: unknown;
          arguments?: unknown;
        };
      }>;
    };
  }>;
  error?: {
    message?: string;
    code?: unknown;
    type?: unknown;
    param?: unknown;
  };
  message?: unknown;
  code?: unknown;
  type?: unknown;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRIES = 2;
const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 15_000;
const TEMPERATURE_DEPRECATED_MODEL_MARKERS = ["claude-opus-4-7"];
const MAX_ERROR_DETAIL_LENGTH = 500;

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function shouldIncludeTemperature(model: string, temperature: number | undefined): boolean {
  if (typeof temperature !== "number") {
    return false;
  }
  const normalizedModel = model.trim().toLowerCase();
  if (!normalizedModel) {
    return true;
  }
  return !TEMPERATURE_DEPRECATED_MODEL_MARKERS.some((marker) => normalizedModel.includes(marker));
}

function isDeepSeek(input: { provider: string; baseUrl: string; model: string }): boolean {
  const haystack = [input.provider, input.baseUrl, input.model].join(" ").toLowerCase();
  return haystack.includes("deepseek");
}

function toRequestBody(input: {
  model: string;
  baseUrl: string;
  provider: string;
  request: LlmGenerateInput;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model,
    // Apply to every DeepSeek call, including readers, reports and compaction.
    ...(isDeepSeek(input) ? { thinking: { type: input.request.thinking ? "enabled" : "disabled" } } : {}),
    // This OpenAI-compatible gateway ignores DeepSeek's native disable flag.
    // Keep the native API and main-agent thinking behavior unchanged.
    ...(isDeepSeek(input) && !input.request.thinking && new URL(input.baseUrl).hostname === "example.invalid" ? { reasoning_effort: "none" } : {}),
    ...(input.request.onDelta ? { stream: true, stream_options: { include_usage: true } } : {}),
    ...(shouldIncludeTemperature(input.model, input.request.temperature)
      ? { temperature: input.request.temperature }
      : {}),
    messages: input.request.messages.map(message => isDeepSeek(input) && input.request.thinking && message.role === "assistant" && message.tool_calls?.length ? { ...message, reasoning_content: message.reasoning_content ?? message.reasoning ?? "" } : message),
    tools: input.request.tools,
    tool_choice: input.request.toolChoice
  };
  if (typeof input.request.maxCompletionTokens === "number") {
    body[isDeepSeek(input) ? "max_tokens" : "max_completion_tokens"] = input.request.maxCompletionTokens;
  }
  return body;
}

function sanitizeErrorDetail(value: unknown): string {
  const raw =
    typeof value === "string"
      ? value
      : value === undefined
        ? ""
        : JSON.stringify(value, (_key, item) => {
            if (typeof item !== "string") {
              return item;
            }
            return item.replace(/\b(?:sk|pk|ak)-[A-Za-z0-9._-]{8,}\b/gu, "[redacted-key]");
          });
  return raw.replace(/\b(?:Bearer\s+)?(?:sk|pk|ak)-[A-Za-z0-9._-]{8,}\b/giu, "[redacted-key]").slice(0, MAX_ERROR_DETAIL_LENGTH);
}

function providerErrorMessage(payload: ChatCompletionResponse): string {
  const error = payload.error;
  const candidates = [
    error?.message,
    payload.message,
    error?.code,
    payload.code,
    error?.type,
    payload.type,
    error?.param
  ];
  const detail = candidates
    .map((item) => (typeof item === "string" || typeof item === "number" ? String(item).trim() : ""))
    .filter(Boolean)
    .join(";");
  if (detail) {
    return sanitizeErrorDetail(detail);
  }
  const fallback = sanitizeErrorDetail(payload);
  return fallback && fallback !== "{}" ? fallback : "request_failed";
}

function retryDelayMs(retry: number, retryAfter: string | null): number {
  const backoff = Math.round(INITIAL_RETRY_DELAY_MS * 2 ** retry * (0.8 + Math.random() * 0.4));
  if (!retryAfter) return backoff;
  const value = retryAfter.trim();
  const requestedDelay = /^\d+$/u.test(value) ? Number(value) * 1_000 : Date.parse(value) - Date.now();
  return Number.isNaN(requestedDelay) ? backoff : Math.max(backoff, requestedDelay);
}

async function fetchCompletion(url: string, request: RequestInit & { signal: AbortSignal }): Promise<Response> {
  for (let retry = 0; ; retry++) {
    request.signal.throwIfAborted();
    const response = await fetch(url, request);
    if (response.ok) return response;

    if (retry < MAX_RETRIES && RETRYABLE_HTTP_STATUSES.has(response.status)) {
      const delayMs = retryDelayMs(retry, response.headers.get("retry-after"));
      if (delayMs <= MAX_RETRY_DELAY_MS) {
        await response.body?.cancel().catch(() => {});
        request.signal.throwIfAborted();
        recordAgentTrace("llm.retry", { status: response.status, nextAttempt: retry + 2, delayMs });
        await sleep(delayMs, undefined, { signal: request.signal });
        continue;
      }
    }

    const payload = await response.json().catch(() => ({})) as ChatCompletionResponse | null;
    request.signal.throwIfAborted();
    throw new Error(`llm_http_${response.status}:${providerErrorMessage(payload ?? {})}`);
  }
}

function normalizeUsage(raw: ChatCompletionResponse["usage"]): LlmTraceUsage | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const promptTokens = typeof raw.prompt_tokens === "number" ? raw.prompt_tokens : undefined;
  const completionTokens = typeof raw.completion_tokens === "number" ? raw.completion_tokens : undefined;
  const totalTokens = typeof raw.total_tokens === "number" ? raw.total_tokens : undefined;
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return {
      raw
    };
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    raw
  };
}

function contentToText(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }

  if (!Array.isArray(content)) {
    return "";
  }

  const lines: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const part = item as { type?: unknown; text?: unknown };
    if (part.type === "text" && typeof part.text === "string") {
      const text = part.text.trim();
      if (text) {
        lines.push(text);
      }
    }
  }
  return lines.join("\n").trim();
}

function normalizeToolCalls(raw: unknown): LlmToolCall[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const output: LlmToolCall[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const value = entry as {
      id?: unknown;
      type?: unknown;
      function?: {
        name?: unknown;
        arguments?: unknown;
      };
    };
    const name = typeof value.function?.name === "string" ? value.function.name.trim() : "";
    if (!name) {
      continue;
    }
    const callId =
      typeof value.id === "string" && value.id.trim().length > 0 ? value.id.trim() : `call_${index + 1}`;
    const args = typeof value.function?.arguments === "string" ? value.function.arguments : "{}";
    output.push({
      id: callId,
      type: "function",
      function: {
        name,
        arguments: args
      }
    });
  }

  return output;
}

function decodeTextEntity(value: string): string {
  return value
    .replace(/&quot;/gu, "\"")
    .replace(/&apos;/gu, "'")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&");
}

function parseDsmlValue(rawValue: string, attrs: string): unknown {
  const text = decodeTextEntity(rawValue.trim());
  const stringAttr = attrs.match(/\bstring=["']([^"']+)["']/iu)?.[1]?.trim().toLowerCase();
  if (stringAttr === "true") {
    return text;
  }
  if (!text) {
    return "";
  }
  if (/^-?\d+(?:\.\d+)?$/u.test(text)) {
    const parsed = Number(text);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (text === "true") {
    return true;
  }
  if (text === "false") {
    return false;
  }
  if (text === "null") {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function parseDsmlToolCalls(content: string): LlmToolCall[] {
  const prefix = "[|｜]{2}DSML[|｜]{2}";
  const toolCallsBlockPattern = new RegExp(`<${prefix}tool_calls>([\\s\\S]*?)<\\/${prefix}tool_calls>`, "giu");
  const invokePattern = new RegExp(`<${prefix}invoke\\s+name=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\/${prefix}invoke>`, "giu");
  const parameterPattern = new RegExp(`<${prefix}parameter\\s+name=["']([^"']+)["']([^>]*)>([\\s\\S]*?)<\\/${prefix}parameter>`, "giu");

  const output: LlmToolCall[] = [];
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = toolCallsBlockPattern.exec(content)) !== null) {
    const block = blockMatch[1] ?? "";
    let invokeMatch: RegExpExecArray | null;
    while ((invokeMatch = invokePattern.exec(block)) !== null) {
      const name = decodeTextEntity((invokeMatch[1] ?? "").trim());
      if (!name) {
        continue;
      }
      const body = invokeMatch[2] ?? "";
      const args: Record<string, unknown> = {};
      let parameterMatch: RegExpExecArray | null;
      while ((parameterMatch = parameterPattern.exec(body)) !== null) {
        const paramName = decodeTextEntity((parameterMatch[1] ?? "").trim());
        if (!paramName) {
          continue;
        }
        args[paramName] = parseDsmlValue(parameterMatch[3] ?? "", parameterMatch[2] ?? "");
      }
      output.push({
        id: `dsml_call_${output.length + 1}`,
        type: "function",
        function: {
          name,
          arguments: JSON.stringify(args)
        }
      });
    }
  }
  return output;
}

function stripDsmlToolCalls(content: string): string {
  const prefix = "[|｜]{2}DSML[|｜]{2}";
  return content
    .replace(new RegExp(`<${prefix}tool_calls>[\\s\\S]*?<\\/${prefix}tool_calls>`, "giu"), "")
    .trim();
}

interface TextEncodedToolCall {
  source: string;
  name: string;
  args: Record<string, unknown>;
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeTextEncodedArgs(raw: unknown): Record<string, unknown> | null {
  if (!raw) {
    return null;
  }
  if (typeof raw === "string") {
    return parseJsonObject(raw);
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function parseTextEncodedToolCall(source: string, allowedToolNames: Set<string>): TextEncodedToolCall | null {
  const obj = parseJsonObject(source.trim());
  if (!obj) {
    return null;
  }
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name || !allowedToolNames.has(name)) {
    return null;
  }
  const args =
    normalizeTextEncodedArgs(obj.input) ??
    normalizeTextEncodedArgs(obj.arguments) ??
    normalizeTextEncodedArgs(obj.parameters);
  if (!args) {
    return null;
  }
  return {
    source,
    name,
    args
  };
}

function parseTextEncodedToolCalls(content: string, tools: LlmToolDefinition[] | undefined): TextEncodedToolCall[] {
  const allowedToolNames = new Set(
    (tools ?? [])
      .map((tool) => tool.function.name.trim())
      .filter((name) => name.length > 0)
  );
  if (allowedToolNames.size === 0) {
    return [];
  }

  const output: TextEncodedToolCall[] = [];
  const seenSources = new Set<string>();
  const addCandidate = (source: string, stripSource = source) => {
    const normalizedSource = source.trim();
    if (!normalizedSource || seenSources.has(normalizedSource)) {
      return;
    }
    const parsed = parseTextEncodedToolCall(normalizedSource, allowedToolNames);
    if (!parsed) {
      return;
    }
    seenSources.add(normalizedSource);
    output.push({
      ...parsed,
      source: stripSource
    });
  };

  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/giu;
  let contentWithoutFences = content;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fencePattern.exec(content)) !== null) {
    addCandidate(fenceMatch[1] ?? "", fenceMatch[0]);
    contentWithoutFences = contentWithoutFences.replace(fenceMatch[0], "");
  }

  for (const line of contentWithoutFences.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      addCandidate(trimmed);
    }
  }

  return output;
}

function stripTextEncodedToolCalls(content: string, calls: TextEncodedToolCall[]): string {
  let output = content;
  for (const call of [...calls].sort((a, b) => b.source.length - a.source.length)) {
    output = output.replace(call.source, "");
  }
  return output
    .split(/\r?\n/u)
    .filter((line) => !calls.some((call) => line.trim() === call.source.trim()))
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function toLlmToolCalls(calls: TextEncodedToolCall[]): LlmToolCall[] {
  return calls.map((call, index) => ({
    id: `text_call_${index + 1}`,
    type: "function" as const,
    function: {
      name: call.name,
      arguments: JSON.stringify(call.args)
    }
  }));
}

/** Parse provider SSE without executing partial tool arguments or accepting a cut-off response. */
async function readCompletionStream(response: Response, onDelta?: (delta: LlmDelta) => void): Promise<ChatCompletionResponse> {
  if(!response.body)throw new Error("llm_stream_body_missing");
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let buffer="",content="",reasoning="",finish: string|undefined,done=false;
  let usage: ChatCompletionResponse["usage"];
  const tools=new Map<number,{id:string;type:string;function:{name:string;arguments:string}}>();
  const details = new Map<string,Record<string,unknown>>();
  const consume=(block:string)=>{
    const raw=block.split("\n").filter(line=>line.startsWith("data:")).map(line=>line.slice(5).trimStart()).join("\n");
    if(!raw)return;
    if(raw.trim()==="[DONE]"){done=true;return;}
    const event=JSON.parse(raw);
    if(event.error)throw new Error(`llm_stream_error:${providerErrorMessage(event)}`);
    if(event.usage)usage=event.usage;
    for(const choice of event.choices ?? []){
      if((choice.index ?? 0)!==0)continue;
      if(choice.finish_reason)finish=choice.finish_reason;
      const delta=choice.delta ?? {};
      const thoughts=delta.reasoning_content ?? delta.reasoning ?? (Array.isArray(delta.reasoning_details)?delta.reasoning_details.map((item: {text?:string})=>typeof item.text==="string"?item.text:"").join(""):"");
      if(typeof thoughts==="string"&&thoughts){reasoning+=thoughts;onDelta?.({channel:"reasoning",text:thoughts});}
      if(Array.isArray(delta.reasoning_details))for(const part of delta.reasoning_details){
        const key=String(part.index ?? part.id ?? details.size),previous=details.get(key);
        if(!previous)details.set(key,{...part});
        else {const merged={...previous,...part};for(const field of ["text","summary","data"])if(typeof previous[field]==="string"&&typeof part[field]==="string")merged[field]=previous[field]+part[field];details.set(key,merged);}
      }
      if(typeof delta.content==="string"&&delta.content){content+=delta.content;onDelta?.({channel:"content",text:delta.content});}
      for(const part of delta.tool_calls ?? []){
        const index=part.index ?? 0;let tool=tools.get(index);
        if(!tool){tool={id:"",type:"function",function:{name:"",arguments:""}};tools.set(index,tool);}
        if(part.id && part.id!==tool.id)tool.id+=part.id;
        if(part.function?.name)tool.function.name+=part.function.name;
        if(part.function?.arguments)tool.function.arguments+=part.function.arguments;
      }
    }
  };
  try{
    while(true){const chunk=await reader.read();if(chunk.done)break;buffer=(buffer+decoder.decode(chunk.value,{stream:true})).replace(/\r\n/g,"\n");let end;
      while((end=buffer.indexOf("\n\n"))>=0){consume(buffer.slice(0,end));buffer=buffer.slice(end+2);}
      if(done){await reader.cancel();break;}
    }
    buffer+=decoder.decode();if(buffer.trim())consume(buffer);
    if(!finish)throw new Error("llm_stream_incomplete");
    return {usage,choices:[{finish_reason:finish,message:{content,reasoning_content:reasoning,...(details.size?{reasoning_details:[...details.values()]}:{}),tool_calls:[...tools.entries()].sort((a,b)=>a[0]-b[0]).map(([,tool])=>tool)}}]};
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}

export class OpenAiCompatibleLlmClient implements LlmChatClient {
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly provider: string;
  private readonly source: string;
  private readonly contextProfile: { contextWindowTokens?: number; maxOutputTokens?: number };

  constructor(options: OpenAiCompatibleLlmClientOptions) {
    this.model = options.model.trim();
    this.baseUrl = normalizeBaseUrl(options.baseUrl.trim());
    this.apiKey = options.apiKey.trim();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.provider = options.provider?.trim() || "openai-compatible";
    this.source = options.source?.trim() || "openai_compatible";
    this.contextProfile = { contextWindowTokens: options.contextWindowTokens, maxOutputTokens: options.maxOutputTokens };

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
      const requestBody = toRequestBody({
        model: this.model,
        baseUrl: this.baseUrl,
        provider: this.provider,
        request: input
      });
      const response = await fetchCompletion(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${this.apiKey}`
        },
        body: JSON.stringify(requestBody),
        signal: input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal
      });

      let payload: ChatCompletionResponse;
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        payload = await readCompletionStream(response, input.onDelta);
      } else {
        payload = await response.json() as ChatCompletionResponse;
        const message = payload.choices?.[0]?.message;
        const reasoning = message?.reasoning_content ?? message?.reasoning;
        if(reasoning)input.onDelta?.({channel:"reasoning",text:reasoning});
        const text = contentToText(message?.content);
        if(text)input.onDelta?.({channel:"content",text});
      }

      const first = payload.choices?.[0];
      const content = contentToText(first?.message?.content);
      const standardToolCalls = normalizeToolCalls(first?.message?.tool_calls);
      const dsmlToolCalls = standardToolCalls.length === 0 && content ? parseDsmlToolCalls(content) : [];
      const textEncodedToolCalls =
        standardToolCalls.length === 0 && dsmlToolCalls.length === 0 && content && input.toolChoice !== "none"
          ? parseTextEncodedToolCalls(content, input.tools)
          : [];
      const toolCalls =
        standardToolCalls.length > 0
          ? standardToolCalls
          : dsmlToolCalls.length > 0
            ? dsmlToolCalls
            : toLlmToolCalls(textEncodedToolCalls);
      const normalizedContent =
        dsmlToolCalls.length > 0
          ? stripDsmlToolCalls(content)
          : textEncodedToolCalls.length > 0
            ? stripTextEncodedToolCalls(content, textEncodedToolCalls)
            : content;
      if (!content && toolCalls.length === 0) {
        throw new Error("llm_empty_response");
      }

      return {
        content: normalizedContent,
        toolCalls,
        ...((first?.message?.reasoning_content ?? first?.message?.reasoning) ? { reasoning: first?.message?.reasoning_content ?? first?.message?.reasoning } : {}),
        ...(first?.message?.reasoning_details ? {reasoningDetails:first.message.reasoning_details} : {}),
        finishReason: first?.finish_reason,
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

  getTraceMetadata(): LlmTraceMetadata {
    return {
      modelId: this.model,
      modelProvider: this.provider,
      modelSource: this.source,
      modelBaseUrlHash: createHash("sha256").update(this.baseUrl).digest("hex")
    };
  }

  getContextProfile() { return { ...this.contextProfile }; }
}
