import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAiCompatibleLlmClient, type LlmGenerateInput } from "../src/llm/openai-compatible-client.js";
import { runToolCallingLoop } from "../src/llm/tool-calling-runner.js";

vi.mock("node:timers/promises", { spy: true });

const request: LlmGenerateInput = { messages: [{ role: "user", content: "Find papers" }] };

function client(timeoutMs?: number) {
  return new OpenAiCompatibleLlmClient({
    model: "test-model",
    baseUrl: "http://127.0.0.1:18080/v1",
    apiKey: "test-key",
    timeoutMs
  });
}

function failed(status: number, retryAfter?: string) {
  return Response.json({ error: { message: "temporary failure" } }, {
    status,
    headers: retryAfter ? { "retry-after": retryAfter } : undefined
  });
}

function success() {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: "Done" } }] });
}

describe("model request retry", () => {
  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.mocked(sleep).mockReset();
    vi.mocked(sleep).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("resumes the same model round after a gateway 502 without repeating its prior tool", async () => {
    const firstReply = Response.json({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "search", arguments: "{}" } }]
        }
      }]
    });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(firstReply)
      .mockResolvedValueOnce(failed(502))
      .mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetch);
    const handle = vi.fn(async () => ({ type: "tool_result" as const, content: ["paper"] }));

    const result = await runToolCallingLoop({
      llm: client(),
      initialMessages: request.messages,
      tools: [{ definition: { type: "function", function: { name: "search" } }, handle }],
      parseTextResult: text => text || null,
      onNoResult: () => "no result"
    });

    expect(result.result).toBe("Done");
    expect(handle).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[1]?.[1]?.body).toBe(fetch.mock.calls[2]?.[1]?.body);
    expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual([1_000]);
  });

  it("bounds retries and doubles the backoff", async () => {
    const fetch = vi.fn(async () => failed(503));
    vi.stubGlobal("fetch", fetch);

    await expect(client().generate(request)).rejects.toThrow("llm_http_503:temporary failure");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual([1_000, 2_000]);
  });

  it("honors Retry-After in seconds and as an HTTP date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T00:00:00Z"));
    const fetch = vi.fn()
      .mockResolvedValueOnce(failed(429, "3"))
      .mockResolvedValueOnce(failed(504, "Wed, 25 Nov 2026 00:00:06 GMT"))
      .mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetch);

    await expect(client().generate(request)).resolves.toBe("Done");
    expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual([3_000, 6_000]);
  });

  it.each([[429, "30"], [401, "1"]] as const)("returns HTTP %i immediately when retry is ineligible", async (status, retryAfter) => {
    const fetch = vi.fn(async () => failed(status, retryAfter));
    vi.stubGlobal("fetch", fetch);

    await expect(client().generate(request)).rejects.toThrow(`llm_http_${status}:temporary failure`);
    expect(fetch).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(["cancellation", "timeout"] as const)("stops waiting on %s", async cause => {
    const timers = await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
    const controller = new AbortController();
    vi.useFakeTimers();
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    vi.mocked(sleep).mockImplementation((ms, value, options) => {
      started();
      return timers.setTimeout(ms, value, options);
    });
    const fetch = vi.fn(async () => failed(502));
    vi.stubGlobal("fetch", fetch);

    const outcome = expect(client(100).complete({ ...request, signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    await waiting;
    if (cause === "cancellation") controller.abort();
    else await vi.advanceTimersByTimeAsync(100);
    await outcome;
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not replay a stream that has started emitting", async () => {
    const body = [
      'data: {"choices":[{"delta":{"content":"part"}}]}',
      'data: {"error":{"message":"upstream unavailable","code":502}}'
    ].join("\n\n") + "\n\n";
    const fetch = vi.fn(async () => new Response(body, {
      headers: { "content-type": "text/event-stream" }
    }));
    const onDelta = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect(client().complete({ ...request, onDelta })).rejects.toThrow("llm_stream_error");
    expect(onDelta).toHaveBeenCalledExactlyOnceWith({ channel: "content", text: "part" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });
});
