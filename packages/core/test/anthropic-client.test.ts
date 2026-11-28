import { afterEach, describe, expect, it, vi } from "vitest";

import { AnthropicLlmClient, type LlmGenerateInput } from "../src/index.js";

function createClient() {
  return new AnthropicLlmClient({
    model: "claude-opus-4-7",
    baseUrl: "https://api.anthropic.com/v1",
    apiKey: "test-key"
  });
}

describe("anthropic-client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends Messages API tools and parses tool_use blocks as internal tool calls", async () => {
    const capturedBodies: unknown[] = [];
    const capturedHeaders: HeadersInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedHeaders.push(init?.headers ?? {});
        capturedBodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
        return new Response(
          JSON.stringify({
            content: [
              {
                type: "text",
                text: "我来执行 pwd。"
              },
              {
                type: "tool_use",
                id: "toolu_1",
                name: "local-bash",
                input: {
                  command: "pwd"
                }
              }
            ],
            stop_reason: "tool_use",
            usage: {
              input_tokens: 12,
              output_tokens: 8
            }
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        );
      })
    );

    const input: LlmGenerateInput = {
      messages: [
        {
          role: "system",
          content: "你是 Sci Agent。"
        },
        {
          role: "user",
          content: "执行 pwd"
        }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "local-bash",
            description: "Run bash in workspace",
            parameters: {
              type: "object",
              properties: {
                command: {
                  type: "string"
                }
              },
              required: ["command"]
            }
          }
        }
      ],
      toolChoice: "auto"
    };

    const result = await createClient().complete(input);

    expect(result.content).toBe("我来执行 pwd。");
    expect(result.toolCalls).toEqual([
      {
        id: "toolu_1",
        type: "function",
        function: {
          name: "local-bash",
          arguments: JSON.stringify({
            command: "pwd"
          })
        }
      }
    ]);
    expect(result.finishReason).toBe("tool_use");
    expect(result.usage).toMatchObject({
      promptTokens: 12,
      completionTokens: 8,
      totalTokens: 20
    });

    expect(String((capturedHeaders[0] as Record<string, string>)["anthropic-version"])).toBe("2023-06-01");
    expect(capturedBodies[0]).toMatchObject({
      model: "claude-opus-4-7",
      system: "你是 Sci Agent。",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "执行 pwd"
            }
          ]
        }
      ],
      tools: [
        {
          name: "local-bash",
          description: "Run bash in workspace",
          input_schema: {
            type: "object",
            properties: {
              command: {
                type: "string"
              }
            },
            required: ["command"]
          }
        }
      ],
      tool_choice: {
        type: "auto"
      }
    });
  });

  it("sanitizes incompatible tool schemas before sending Anthropic tools", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
        return new Response(
          JSON.stringify({
            content: [
              {
                type: "text",
                text: "好的"
              }
            ],
            stop_reason: "end_turn"
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        );
      })
    );

    await createClient().complete({
      messages: [
        {
          role: "user",
          content: "测试工具"
        }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "bad-schema-tool",
            description: "schema contains top-level anyOf and nested oneOf",
            parameters: {
              anyOf: [
                {
                  type: "object",
                  properties: {
                    command: { type: "string" }
                  },
                  required: ["command"]
                },
                {
                  type: "object",
                  properties: {
                    workDir: { type: "string" }
                  }
                }
              ],
              properties: {
                mode: {
                  oneOf: [
                    { type: "string" },
                    { type: "integer" }
                  ]
                }
              }
            }
          }
        }
      ],
      toolChoice: "auto"
    });

    expect(capturedBodies[0]).toMatchObject({
      tools: [
        {
          name: "bad-schema-tool",
          input_schema: {
            type: "object",
            properties: {
              mode: {
                type: "string"
              }
            },
            additionalProperties: true
          }
        }
      ]
    });
    const schema = ((capturedBodies[0] as Record<string, unknown>).tools as Array<Record<string, unknown>>)[0]?.input_schema as Record<string, unknown>;
    expect(schema).not.toHaveProperty("anyOf");
    expect(schema).not.toHaveProperty("oneOf");
    expect(schema).not.toHaveProperty("allOf");
  });

  it("converts internal tool-call history back to Anthropic tool_use and tool_result messages", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
        return new Response(
          JSON.stringify({
            content: [
              {
                type: "text",
                text: "当前目录是 /workspace/demo"
              }
            ],
            stop_reason: "end_turn"
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        );
      })
    );

    const result = await createClient().complete({
      messages: [
        {
          role: "user",
          content: "执行 pwd"
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "toolu_1",
              type: "function",
              function: {
                name: "local-bash",
                arguments: "{\"command\":\"pwd\"}"
              }
            }
          ]
        },
        {
          role: "tool",
          tool_call_id: "toolu_1",
          name: "local-bash",
          content: "{\"stdout\":\"/workspace/demo\\n\"}"
        }
      ],
      tools: [],
      toolChoice: "none"
    });

    expect(result.content).toBe("当前目录是 /workspace/demo");
    expect(result.toolCalls).toEqual([]);
    expect(capturedBodies[0]).toMatchObject({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "执行 pwd"
            }
          ]
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "local-bash",
              input: {
                command: "pwd"
              }
            }
          ]
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: "{\"stdout\":\"/workspace/demo\\n\"}"
            }
          ]
        }
      ]
    });
    expect((capturedBodies[0] as Record<string, unknown>).tools).toBeUndefined();
  });

  it("folds synthetic user context after tool_result into the Anthropic tool_result block", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
        return new Response(
          JSON.stringify({
            content: [
              {
                type: "text",
                text: "已加载 skill。"
              }
            ],
            stop_reason: "end_turn"
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        );
      })
    );

    await createClient().complete({
      messages: [
        {
          role: "user",
          content: "加载绘图 skill"
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "toolu_skill",
              type: "function",
              function: {
                name: "load-skill",
                arguments: "{\"skillName\":\"fibmat-cycle-performance-plotting\"}"
              }
            }
          ]
        },
        {
          role: "tool",
          tool_call_id: "toolu_skill",
          name: "load-skill",
          content: "{\"ok\":true,\"status\":\"inline\"}"
        },
        {
          role: "user",
          content: "<system-reminder>\nSkill root directory: /workspace/skills/fibmat-cycle-performance-plotting.\n</system-reminder>\n\n# Skill"
        }
      ],
      tools: [],
      toolChoice: "none"
    });

    const body = capturedBodies[0] as {
      messages: Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
    };
    expect(body.messages).toHaveLength(3);
    expect(body.messages[2]?.role).toBe("user");
    expect(body.messages[2]?.content).toHaveLength(1);
    expect(body.messages[2]?.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "toolu_skill"
    });
    expect(String(body.messages[2]?.content[0]?.content ?? "")).toContain("{\"ok\":true,\"status\":\"inline\"}");
    expect(String(body.messages[2]?.content[0]?.content ?? "")).toContain("Skill root directory: /workspace/skills/fibmat-cycle-performance-plotting.");
    expect(body.messages[2]?.content.some((block) => block.type === "text")).toBe(false);
  });
});
