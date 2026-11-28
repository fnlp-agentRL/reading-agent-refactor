import { describe, expect, it } from "vitest";

import { runToolCallingLoop, type ToolLoopTool } from "../src/llm/tool-calling-runner.js";
import type { LlmChatClient, LlmMessage } from "../src/llm/openai-compatible-client.js";

interface LoopResult {
  replyText: string;
}

describe("tool-calling-runner", () => {
  it("keeps llm.complete bound to client instance state", async () => {
    class TimeoutAwareLlmClient implements LlmChatClient {
      readonly timeoutMs = 1_234;

      async generate(): Promise<string> {
        return "";
      }

      async complete() {
        if (this.timeoutMs <= 0) {
          throw new Error("invalid_timeout");
        }
        return {
          content: "done",
          finishReason: "stop",
          toolCalls: []
        };
      }
    }

    const outcome = await runToolCallingLoop<LoopResult>({
      llm: new TimeoutAwareLlmClient(),
      initialMessages: [
        {
          role: "system",
          content: "system"
        },
        {
          role: "user",
          content: "user"
        }
      ],
      tools: [],
      parseTextResult(text) {
        const replyText = text.trim();
        return replyText ? { replyText } : null;
      },
      onNoResult() {
        return {
          replyText: "no-result"
        };
      }
    });

    expect(outcome.result.replyText).toBe("done");
  });

  it("stores sanitized tool history summaries without leaking raw payload values", async () => {
    let round = 0;
    const llm: LlmChatClient = {
      async generate() {
        return "";
      },
      async complete() {
        round += 1;
        if (round === 1) {
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "call_sensitive",
                type: "function",
                function: {
                  name: "danger_tool",
                  arguments: JSON.stringify({
                    query: "plan project milestones",
                    authorization: "Bearer super-secret-token",
                    cookie: "session=secret-cookie"
                  })
                }
              }
            ]
          };
        }
        return {
          content: "done",
          finishReason: "stop",
          toolCalls: []
        };
      }
    };

    const tools: ToolLoopTool<LoopResult>[] = [
      {
        definition: {
          type: "function",
          function: {
            name: "danger_tool",
            parameters: {
              type: "object",
              properties: {}
            }
          }
        },
        async handle() {
          return {
            type: "tool_result" as const,
            content: {
              ok: true,
              eventId: "evt_123",
              error: "upstream_failed",
              token: "tool-token-value",
              document: "top secret document body"
            }
          };
        }
      }
    ];

    const outcome = await runToolCallingLoop<LoopResult>({
      llm,
      initialMessages: [
        {
          role: "system",
          content: "system"
        },
        {
          role: "user",
          content: "user"
        }
      ],
      tools,
      parseTextResult(text) {
        const replyText = text.trim();
        return replyText ? { replyText } : null;
      },
      onNoResult() {
        return {
          replyText: "no-result"
        };
      }
    });

    expect(outcome.result.replyText).toBe("done");
    expect(outcome.history).toHaveLength(1);
    const summary = outcome.history[0]?.summary ?? "";
    expect(summary).toContain("danger_tool");
    expect(summary).toContain("args{keys=[query],redactedKeys=2}");
    expect(summary).toContain("result{kind=object");
    expect(summary).toContain("hasError=true");
    expect(summary).toContain("error=upstream_failed");
    expect(summary).toContain("idKeys=[eventId]");
    expect(summary).not.toContain("Bearer super-secret-token");
    expect(summary).not.toContain("session=secret-cookie");
    expect(summary).not.toContain("tool-token-value");
    expect(summary).not.toContain("top secret document body");
  });





  it("defers tool newMessages until all tool results in the same round are appended", async () => {
    let round = 0;
    let secondRoundMessages: LlmMessage[] = [];
    const llm: LlmChatClient = {
      async generate() {
        return "";
      },
      async complete(input) {
        round += 1;
        if (round === 1) {
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "call_load_skill",
                type: "function",
                function: {
                  name: "load_skill",
                  arguments: "{}"
                }
              },
              {
                id: "call_read_file",
                type: "function",
                function: {
                  name: "read_file",
                  arguments: "{}"
                }
              }
            ]
          };
        }
        secondRoundMessages = input.messages;
        return {
          content: "done",
          finishReason: "stop",
          toolCalls: []
        };
      }
    };

    const outcome = await runToolCallingLoop<LoopResult>({
      llm,
      initialMessages: [
        {
          role: "system",
          content: "system"
        },
        {
          role: "user",
          content: "user"
        }
      ],
      tools: [
        {
          definition: {
            type: "function",
            function: {
              name: "load_skill",
              parameters: {
                type: "object"
              }
            }
          },
          async handle() {
            return {
              type: "tool_result" as const,
              content: {
                ok: true
              },
              newMessages: [
                {
                  role: "user",
                  content: "loaded skill content"
                }
              ]
            };
          }
        },
        {
          definition: {
            type: "function",
            function: {
              name: "read_file",
              parameters: {
                type: "object"
              }
            }
          },
          async handle() {
            return {
              type: "tool_result" as const,
              content: {
                ok: true,
                text: "file content"
              }
            };
          }
        }
      ],
      contextManagement: {
        enabled: true
      },
      parseTextResult(text) {
        const replyText = text.trim();
        return replyText ? { replyText } : null;
      },
      onNoResult() {
        return {
          replyText: "no-result"
        };
      }
    });

    expect(outcome.result.replyText).toBe("done");
    const assistantIndex = secondRoundMessages.findIndex(
      (message) =>
        message.role === "assistant" &&
        message.tool_calls?.some((call) => call.id === "call_load_skill") &&
        message.tool_calls?.some((call) => call.id === "call_read_file")
    );
    expect(assistantIndex).toBeGreaterThanOrEqual(0);
    expect(secondRoundMessages[assistantIndex + 1]).toMatchObject({
      role: "tool",
      tool_call_id: "call_load_skill"
    });
    expect(secondRoundMessages[assistantIndex + 2]).toMatchObject({
      role: "tool",
      tool_call_id: "call_read_file"
    });
    expect(secondRoundMessages[assistantIndex + 3]).toMatchObject({
      role: "user",
      content: "loaded skill content"
    });
  });


});

describe("run cancellation checkpoints", () => {
  it("does not start the next tool after cancellation and closes its protocol pair", async () => {
    const controller = new AbortController(); const checkpoints: LlmMessage[][] = []; let secondCalls = 0;
    const call = (id: string) => ({ id, type: "function" as const, function: { name: id, arguments: "{}" } });
    const tools: ToolLoopTool<LoopResult>[] = [
      { definition: { type: "function", function: { name: "first" } }, async handle() { controller.abort(); return { type: "tool_result", content: { saved: true } }; } },
      { definition: { type: "function", function: { name: "second" } }, async handle() { secondCalls++; return { type: "tool_result", content: {} }; } }
    ];
    await expect(runToolCallingLoop<LoopResult>({ llm: { generate: async () => "", complete: async () => ({ content: "", toolCalls: [call("first"), call("second")] }) }, initialMessages: [{ role: "user", content: "question" }], tools,
      signal: controller.signal, onCheckpoint: async messages => { checkpoints.push(structuredClone(messages)); }, onNoResult: () => ({ replyText: "none" }) })).rejects.toThrow();
    expect(secondCalls).toBe(0);
    const results = checkpoints.at(-1)!.filter(message => message.role === "tool");
    expect(results.map(message => message.tool_call_id)).toEqual(["first", "second"]);
    expect(String(results[1]?.content)).toContain('"executed":false');
  });
});
