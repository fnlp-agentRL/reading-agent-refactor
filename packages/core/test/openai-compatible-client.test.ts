import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenAiCompatibleLlmClient, type LlmGenerateInput } from "../src/llm/openai-compatible-client.js";

function createClient() {
  return new OpenAiCompatibleLlmClient({
    model: "gpt-4.1",
    baseUrl: "http://127.0.0.1:18080/v1",
    apiKey: "test-key"
  });
}

function createClientWithModel(model: string) {
  return new OpenAiCompatibleLlmClient({
    model,
    baseUrl: "http://127.0.0.1:18080/v1",
    apiKey: "test-key"
  });
}

function createClientWithOptions(options: { model?: string; baseUrl?: string; provider?: string }) {
  return new OpenAiCompatibleLlmClient({
    model: options.model ?? "gpt-4.1",
    baseUrl: options.baseUrl ?? "http://127.0.0.1:18080/v1",
    apiKey: "test-key",
    provider: options.provider
  });
}

describe("openai-compatible-client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends tools/tool_choice and parses tool_calls via complete()", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        capturedBodies.push(JSON.parse(bodyText));
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "read",
                        arguments: "{\"file_path\":\"/tmp/demo.md\"}"
                      }
                    }
                  ]
                }
              }
            ]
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

    const client = createClient();
    const input: LlmGenerateInput = {
      messages: [
        {
          role: "user",
          content: "请读取 skill"
        }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read file content",
            parameters: {
              type: "object",
              properties: {
                file_path: {
                  type: "string"
                }
              }
            }
          }
        }
      ],
      toolChoice: "auto"
    };

    const result = await client.complete(input);
    expect(result.content).toBe("");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.function.name).toBe("read");
    expect(result.finishReason).toBe("tool_calls");

    const sent = capturedBodies[0] as Record<string, unknown>;
    expect(sent.tools).toBeDefined();
    expect(sent.tool_choice).toBe("auto");
    expect(sent.messages).toBeDefined();
  });

  it("parses text content in complete()", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "hello world"
                }
              }
            ]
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

    const client = createClient();
    const result = await client.complete({
      messages: [
        {
          role: "user",
          content: "hi"
        }
      ]
    });

    expect(result.content).toBe("hello world");
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBe("stop");
  });

  it("parses DSML tool-call markup when compatible providers return tool calls as text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: [
                    "我来执行命令。",
                    "<｜｜DSML｜｜tool_calls>",
                    "<｜｜DSML｜｜invoke name=\"local-bash\">",
                    "<｜｜DSML｜｜parameter name=\"description\" string=\"true\">查看当前目录</｜｜DSML｜｜parameter>",
                    "<｜｜DSML｜｜parameter name=\"command\" string=\"true\">pwd</｜｜DSML｜｜parameter>",
                    "<｜｜DSML｜｜parameter name=\"timeout\" string=\"false\">15000</｜｜DSML｜｜parameter>",
                    "</｜｜DSML｜｜invoke>",
                    "</｜｜DSML｜｜tool_calls>"
                  ].join("\n")
                }
              }
            ]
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

    const client = createClient();
    const result = await client.complete({
      messages: [
        {
          role: "user",
          content: "pwd"
        }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "local-bash",
            parameters: {
              type: "object",
              properties: {
                command: {
                  type: "string"
                }
              }
            }
          }
        }
      ],
      toolChoice: "auto"
    });

    expect(result.content).toBe("我来执行命令。");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.function.name).toBe("local-bash");
    expect(JSON.parse(result.toolCalls[0]?.function.arguments ?? "{}")).toEqual({
      description: "查看当前目录",
      command: "pwd",
      timeout: 15000
    });
  });

  it("parses JSON-shaped tool calls from text when the tool name is registered", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: [
                    "I'll execute the `pwd` command using local-bash.",
                    "```",
                    "{\"name\":\"local-bash\",\"input\":{\"command\":\"pwd\"}}",
                    "```",
                    "",
                    "Tool result follows."
                  ].join("\n")
                }
              }
            ]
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

    const client = createClient();
    const result = await client.complete({
      messages: [
        {
          role: "user",
          content: "pwd"
        }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "local-bash",
            parameters: {
              type: "object",
              properties: {
                command: {
                  type: "string"
                }
              }
            }
          }
        }
      ],
      toolChoice: "auto"
    });

    expect(result.content).toBe("I'll execute the `pwd` command using local-bash.\n\nTool result follows.");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.function.name).toBe("local-bash");
    expect(result.toolCalls[0]?.function.arguments).toBe(JSON.stringify({ command: "pwd" }));
  });

  it("does not parse JSON-shaped text as a tool call for unregistered tools", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "{\"name\":\"local-bash\",\"input\":{\"command\":\"pwd\"}}"
                }
              }
            ]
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

    const client = createClient();
    const result = await client.complete({
      messages: [
        {
          role: "user",
          content: "pwd"
        }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            parameters: {
              type: "object",
              properties: {}
            }
          }
        }
      ],
      toolChoice: "auto"
    });

    expect(result.content).toBe("{\"name\":\"local-bash\",\"input\":{\"command\":\"pwd\"}}");
    expect(result.toolCalls).toEqual([]);
  });

  it("keeps generate() compatibility and errors on tool-call-only output", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "read",
                        arguments: "{}"
                      }
                    }
                  ]
                }
              }
            ]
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

    const client = createClient();
    await expect(
      client.generate({
        messages: [
          {
            role: "user",
            content: "read something"
          }
        ]
      })
    ).rejects.toThrowError("llm_empty_response");
  });

  it("omits temperature when not explicitly provided", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        capturedBodies.push(JSON.parse(bodyText));
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "ok"
                }
              }
            ]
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

    const client = createClient();
    await client.complete({
      messages: [
        {
          role: "user",
          content: "hi"
        }
      ]
    });

    const sent = capturedBodies[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(sent, "temperature")).toBe(false);
  });

  it("sends temperature when explicitly provided", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        capturedBodies.push(JSON.parse(bodyText));
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "ok"
                }
              }
            ]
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

    const client = createClient();
    await client.complete({
      messages: [
        {
          role: "user",
          content: "hi"
        }
      ],
      temperature: 0
    });

    const sent = capturedBodies[0] as Record<string, unknown>;
    expect(sent.temperature).toBe(0);
  });

  it("uses max_tokens and disables thinking for DeepSeek compatible endpoints", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        capturedBodies.push(JSON.parse(bodyText));
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "ok"
                }
              }
            ]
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

    const client = createClientWithOptions({
      model: "deepseek-chat",
      baseUrl: "https://api.deepseek.com/v1"
    });
    await client.complete({
      messages: [
        {
          role: "user",
          content: "hi"
        }
      ],
      maxCompletionTokens: 180
    });

    const sent = capturedBodies[0] as Record<string, unknown>;
    expect(sent.max_tokens).toBe(180);
    expect(sent.thinking).toEqual({ type: "disabled" });
    expect(Object.prototype.hasOwnProperty.call(sent, "max_completion_tokens")).toBe(false);
  });

  it.each([
    { model: "deepseek-flash", baseUrl: "https://gateway.example/v1" },
    { model: "alias", baseUrl: "https://api.deepseek.com/v1" },
    { model: "alias", baseUrl: "https://gateway.example/v1", provider: "deepseek" }
  ])("disables DeepSeek thinking in complete and generate: %j", async options => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }));
    }));
    const client = createClientWithOptions(options);
    await client.complete({ messages: [{ role: "user", content: "Use tools if needed" }],
      tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }]
    });
    await client.generate({ messages: [{ role: "user", content: "Write the report" }] });
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.thinking).toEqual({ type: "disabled" });
      expect(body).not.toHaveProperty("reasoning_effort");
    }
  });

  it("keeps max_completion_tokens for generic OpenAI-compatible endpoints", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        capturedBodies.push(JSON.parse(bodyText));
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "ok"
                }
              }
            ]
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

    const client = createClient();
    await client.complete({
      messages: [
        {
          role: "user",
          content: "hi"
        }
      ],
      maxCompletionTokens: 180
    });

    const sent = capturedBodies[0] as Record<string, unknown>;
    expect(sent.max_completion_tokens).toBe(180);
    expect(Object.prototype.hasOwnProperty.call(sent, "max_tokens")).toBe(false);
  });

  it("surfaces sanitized provider error details", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            error: {
              message: "invalid_request_error: bad key sk-sensitive123456789",
              code: "invalid_request"
            }
          }),
          {
            status: 400,
            headers: {
              "content-type": "application/json"
            }
          }
        );
      })
    );

    const client = createClient();
    await expect(
      client.complete({
        messages: [
          {
            role: "user",
            content: "hi"
          }
        ]
      })
    ).rejects.toThrowError("llm_http_400:invalid_request_error: bad key [redacted-key];invalid_request");
  });

  it("omits temperature for models that deprecate temperature", async () => {
    const capturedBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        capturedBodies.push(JSON.parse(bodyText));
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "ok"
                }
              }
            ]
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

    const client = createClientWithModel("claude-opus-4-7");
    await client.complete({
      messages: [
        {
          role: "user",
          content: "hi"
        }
      ],
      temperature: 0
    });

    const sent = capturedBodies[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(sent, "temperature")).toBe(false);
  });
});
