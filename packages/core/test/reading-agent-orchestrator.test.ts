import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { createRuntimeAgentEngine } from "./helpers/v2-search-fixture.js";
import { runReadingOrchestrator } from "./helpers/v2-search-fixture.js";
import type { ReadingAgentBackend, ReadingReadInput } from "../src/reading/types.js";

function buildEnvelope(text: string, traceId: string, sessionKey = "feishu:reading:test") {
  return {
    traceId,
    source: "feishu_webhook" as const,
    accountId: "default",
    sessionKey,
    senderOpenId: "ou_test",
    chat: {
      chatId: "oc_chat_1",
      chatType: "p2p" as const,
      threadId: null
    },
    message: {
      messageId: `om_${traceId}`,
      messageType: "text" as const,
      text,
      content: {
        text
      }
    },
    meta: {
      receivedAt: new Date().toISOString(),
      locale: "zh-CN",
      timezone: "Asia/Shanghai",
      eventType: "im.message.receive_v1"
    }
  };
}

function readingSessionOutputDir(workspaceDir: string, sessionKey: string): string {
  const hash = createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
  return `${workspaceDir.replace(/\/+$/u, "")}/reading-agent/session-${hash}`;
}

describe("reading orchestrator", () => {

  it("skips duplicate candidate reads within one model loop", async () => {
    const previousPlannerMode = process.env.READING_AGENT_PLANNER_MODE;
    const previousSummaryMode = process.env.READING_AGENT_SUMMARY_MODE;
    process.env.READING_AGENT_PLANNER_MODE = "heuristic";
    process.env.READING_AGENT_SUMMARY_MODE = "deterministic";
    let round = 0;
    const complete = vi.fn(async () => {
      round += 1;
      if (round === 1) {
        return {
          content: "",
          finishReason: "tool_calls" as const,
          toolCalls: [{ id: "search", type: "function" as const, function: { name: "search_literature_offline", arguments: JSON.stringify({ query: "duplicate read fixture", top_k: 1 }) } }]
        };
      }
      if (round === 2 || round === 3) {
        return {
          content: "",
          finishReason: "tool_calls" as const,
          toolCalls: [{ id: `read-${round}`, type: "function" as const, function: { name: "read_papers", arguments: JSON.stringify({ candidate_refs: ["cand_0001"] }) } }]
        };
      }
      return { content: "done", finishReason: "stop" as const, toolCalls: [] };
    });
    const readPaper = vi.fn(async (input: ReadingReadInput) => ({
      candidateId: input.candidate.candidateId,
      paperId: "dup-paper",
      title: "Duplicate Read Fixture",
      sourceMode: "arxiv" as const,
      arxivId: "2606.09999",
      abstract: "abstract",
      contribution: "contribution",
      method: "method",
      experiments: "experiments",
      limitations: "limitations",
      keyTerms: [],
      updatedAt: new Date().toISOString()
    }));
    try {
      const engine = createRuntimeAgentEngine({
      reading: { maxRounds: 8 },
        services: {
          reading: {
            async searchLiterature(input) {
              return { query: input.query, sourceMode: "arxiv" as const, backend: "fixture", items: [{ candidateId: "cand_dup", paperId: "dup-paper", title: "Duplicate Read Fixture", sourceMode: "arxiv" as const, arxivId: "2606.09999", abstract: "abstract" }] };
            },
            readPaper,
            async recallPaper(input) { return { ...input.candidate, updatedAt: new Date().toISOString() }; },
            async summarize() { throw new Error("deterministic summary should bypass backend summarize"); }
          },
          llm: { complete, async generate() { throw new Error("planner should be bypassed"); } }
        }
      });
      const response = await engine.invokeAgent({
        agentId: "reading",
        envelope: buildEnvelope("请查找并总结 duplicate read fixture 的方法和局限。", "trace_reading_duplicate_candidate_guard")
      });
      expect(response.status).toBe("ok");
      expect(readPaper).toHaveBeenCalledOnce();
      expect(complete).toHaveBeenCalledTimes(4);
    } finally {
      if (previousPlannerMode === undefined) delete process.env.READING_AGENT_PLANNER_MODE;
      else process.env.READING_AGENT_PLANNER_MODE = previousPlannerMode;
      if (previousSummaryMode === undefined) delete process.env.READING_AGENT_SUMMARY_MODE;
      else process.env.READING_AGENT_SUMMARY_MODE = previousSummaryMode;
    }
  });

  it.each([false, true])("requires search-registered candidates, including strict read tools (%s)", async (strictReadTools) => {
    let round = 0;
    const readPaper = vi.fn(async (input) => ({
      candidateId: input.candidate.candidateId,
      paperId: input.candidate.paperId,
      title: input.candidate.title,
      sourceMode: input.candidate.sourceMode,
      arxivId: input.candidate.arxivId,
      abstract: "verified abstract",
      contribution: "verified contribution",
      method: "method",
      experiments: "experiments",
      limitations: "limitations",
      keyTerms: [],
      updatedAt: new Date().toISOString()
    }));
    let secondRoundMessages = "";

    const engine = createRuntimeAgentEngine({
      reading: { maxRounds: 8 },
      services: {
        reading: {
          async searchLiterature(input) {
            expect(input.query).toContain("2606.02739");
            return {
              query: input.query,
              sourceMode: "arxiv" as const,
              backend: "literaturehub",
              items: [
                {
                  candidateId: "arxiv:2606.02739",
                  paperId: "2606.02739",
                  title: "Verified arXiv Paper",
                  sourceMode: "arxiv" as const,
                  arxivId: "2606.02739",
                  abstract: "large metadata must stay server-side",
                  metadata: {
                    authors: ["Verified Author"],
                    year: 2026,
                    markdown_path: "/tmp/verified.md"
                  }
                }
              ]
            };
          },
          readPaper,
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            return {
              overview: `summary:${input.papers.length}`,
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          }
        },
        llm: {
          async complete(input) {
            round += 1;
            if (round === 1) {
              if (strictReadTools) expect(input.tools?.map((tool) => tool.function.name)).toContain("search_literature_offline");
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "search",
                    type: "function" as const,
                    function: {
                      name: "search_literature_offline",
                      arguments: JSON.stringify({ query: "arXiv:2606.02739", top_k: 1 })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              secondRoundMessages = JSON.stringify(input.messages);
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "read",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({ candidate_refs: ["cand_0001"] })
                    }
                  }
                ]
              };
            }
            if (round === 3) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "summary",
                    type: "function" as const,
                    function: {
                      name: "summarize_readings",
                      arguments: "{}"
                    }
                  }
                ]
              };
            }
            if (round === 4) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{
                  id: "read_similar",
                  type: "function" as const,
                  function: { name: "read_papers", arguments: JSON.stringify({ candidate_refs: ["cand_0002"] }) }
                }]
              };
            }
            if (round === 5) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{
                  id: "summarize",
                  type: "function" as const,
                  function: { name: "summarize_readings", arguments: "{}" }
                }]
              };
            }
            return {
              content: "done",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [{ kind: "arxiv_id", value: "2606.02739", arxiv_id: "2606.02739" }],
              goals: ["read", "summarize"],
              ...(strictReadTools ? { tool_constraint: { mode: "strict", tools: ["read_papers", "summarize_readings"], reason: "explicit reading tools" } } : {}),
              research_mode: "none",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high"
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("阅读 arXiv:2606.02739", "trace_reading_candidate_ref_flow")
    });

    expect(result.status).toBe("ok");
    expect(readPaper).toHaveBeenCalledWith(
      expect.objectContaining({
        candidate: expect.objectContaining({
          candidateId: "arxiv:2606.02739",
          arxivId: "2606.02739"
        })
      })
    );
    expect(secondRoundMessages).toContain('\\"candidate_ref\\":\\"cand_0001\\"');
    expect(secondRoundMessages).toContain("large metadata must stay server-side"); // V2 returns abstracts and full search metadata.
    expect(secondRoundMessages).not.toContain('"candidate_id":"arxiv:2606.02739"');
  });

  it("rejects fabricated raw paper objects instead of inferring arXiv identifiers", async () => {
    let round = 0;
    const readPaper = vi.fn();
    let secondRoundMessages = "";

    const engine = createRuntimeAgentEngine({
      services: {
        reading: {
          async searchLiterature() {
            return {
              query: "Millennium Simulation",
              sourceMode: "arxiv" as const,
              backend: "literaturehub",
              items: []
            };
          },
          readPaper,
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize() {
            return { overview: "", themes: [], openQuestions: [], paperSummaries: [] };
          }
        },
        llm: {
          async complete(input) {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "fabricated-read",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({
                        papers: [{ candidate_id: "arxiv:Millennium Simulation" }]
                      })
                    }
                  }
                ]
              };
            }
            secondRoundMessages = JSON.stringify(input.messages);
            return { content: "cannot read unverified paper", finishReason: "stop", toolCalls: [] };
          },
          async generate() {
            return JSON.stringify({
              objects: [{ kind: "paper_title", value: "Millennium Simulation", title: "Millennium Simulation" }],
              goals: ["read"],
              research_mode: "none",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("阅读 Millennium Simulation", "trace_reading_reject_fabricated_arxiv")
    });

    expect(result.status).toBe("ok");
    expect(readPaper).not.toHaveBeenCalled();
    expect(secondRoundMessages).toContain("raw_paper_input_forbidden");
    expect(secondRoundMessages).toContain("must first be resolved by search_literature");
  });

  it("requires a registered candidate ref for similar-paper discovery", async () => {
    let round = 0;
    const findSimilarPapers = vi.fn();
    let secondRoundMessages = "";

    const engine = createRuntimeAgentEngine({
      services: {
        reading: {
          async searchLiterature() {
            return { query: "", sourceMode: "arxiv" as const, backend: "unused", items: [] };
          },
          findSimilarPapers,
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              abstract: "",
              contribution: "",
              method: "",
              experiments: "",
              limitations: "",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return { ...input.candidate, updatedAt: new Date().toISOString() };
          },
          async summarize() {
            return { overview: "", themes: [], openQuestions: [], paperSummaries: [] };
          }
        },
        llm: {
          async complete(input) {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "similar",
                    type: "function" as const,
                    function: {
                      name: "find_similar_papers",
                      arguments: JSON.stringify({ title: "Millennium Simulation" })
                    }
                  }
                ]
              };
            }
            secondRoundMessages = JSON.stringify(input.messages);
            return { content: "resolve first", finishReason: "stop", toolCalls: [] };
          },
          async generate() {
            return JSON.stringify({
              objects: [{ kind: "paper_title", value: "Millennium Simulation", title: "Millennium Simulation" }],
              goals: ["search"],
              research_mode: "deep_research",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("找 Millennium Simulation 的相似论文", "trace_reading_similar_requires_ref")
    });

    expect(result.status).toBe("ok");
    expect(findSimilarPapers).not.toHaveBeenCalled();
    expect(secondRoundMessages).toContain("unknown_candidate_ref");
  });

  it("keeps search_literature available for broad-topic deep research", async () => {
    const searchLiterature = vi.fn(async (input: { query: string }) => ({
      query: input.query,
      sourceMode: "arxiv" as const,
      backend: "qdrant-local-sim",
      items: [
        {
          candidateId: "arxiv:2503.14443",
          paperId: "2503.14443",
          title: "EnvBench: A Benchmark for Automated Environment Setup",
          sourceMode: "arxiv" as const,
          arxivId: "2503.14443",
          abstract: "Automated environment setup benchmark."
        }
      ]
    }));
    let round = 0;
    let secondRoundMessages = "";
    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
          }
        ]
      },
      services: {
        reading: {
          searchLiterature,
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              abstract: "",
              contribution: "unused",
              method: "unused",
              experiments: "unused",
              limitations: "unused",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize() {
            return {
              overview: "unused",
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          }
        },
        llm: {
          async complete(input) {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call_search",
                    type: "function" as const,
                    function: {
                      name: "search_literature_offline",
                      arguments: JSON.stringify({
                        query: "repository environment configuration agent",
                        top_k: 1
                      })
                    }
                  }
                ]
              };
            }
            secondRoundMessages = JSON.stringify(input.messages);
            return {
              content: "已完成领域调研检索。",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "代码仓库环境配置智能体",
                  kind: "broad_topic",
                  value: "代码仓库环境配置智能体",
                  confidence: "high"
                }
              ],
              goals: ["search", "read", "summarize"],
              research_mode: "deep_research",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: false,
              confidence: "high",
              reason: "broad topic research report"
            });
          }
        }
      }
    });

    const response = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("深度调研 代码仓库环境配置智能体 相关研究", "trace_reading_topic_deep_research_allows_search")
    });

    expect(response.status).toBe("ok");
    expect(searchLiterature).toHaveBeenCalledTimes(1);
    expect(secondRoundMessages).toContain("qdrant-local-sim");
    expect(secondRoundMessages).not.toContain("seeded_deep_research_requires_similar");
  });

  it("keeps search_literature available to resolve identifier-only seeded deep research", async () => {
    const searchLiterature = vi.fn(async (input: { query: string }) => ({
      query: input.query,
      sourceMode: "arxiv" as const,
      backend: "qdrant-local-sim",
      items: [
        {
          candidateId: "arxiv:2408.06174",
          paperId: "2408.06174",
          title: "Identifier Seed Paper",
          sourceMode: "arxiv" as const,
          arxivId: "2408.06174",
          abstract: "Seed abstract."
        }
      ]
    }));
    const findSimilarPapers = vi.fn(async () => ({
      query: "Identifier Seed Paper",
      sourceMode: "arxiv" as const,
      backend: "literatureHub-similar-pdf",
      items: []
    }));
    let round = 0;
    let firstRoundSystemPrompt = "";
    let secondRoundMessages = "";

    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
          }
        ]
      },
      services: {
        reading: {
          searchLiterature,
          findSimilarPapers,
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: "",
              contribution: "unused",
              method: "unused",
              experiments: "unused",
              limitations: "unused",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize() {
            return {
              overview: "unused",
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          }
        },
        llm: {
          async complete(input) {
            round += 1;
            const systemMessage = input.messages.find((item) => item.role === "system");
            const systemPrompt = typeof systemMessage?.content === "string" ? systemMessage.content : "";
            if (round === 1) {
              firstRoundSystemPrompt = systemPrompt;
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "resolve_seed",
                    type: "function" as const,
                    function: {
                      name: "search_literature_offline",
                      arguments: JSON.stringify({
                        query: "arXiv:2408.06174",
                        top_k: 1
                      })
                    }
                  }
                ]
              };
            }
            secondRoundMessages = JSON.stringify(input.messages);
            return {
              content: "已完成 seed 解析。",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "arXiv:2408.06174",
                  kind: "arxiv_id",
                  value: "2408.06174",
                  confidence: "high"
                }
              ],
              goals: ["search", "read", "summarize"],
              research_mode: "deep_research",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high",
              reason: "identifier-seeded deep research"
            });
          }
        }
      }
    });

    const response = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("调研 arXiv:2408.06174 的相关工作", "trace_reading_identifier_seed_allows_resolution_search")
    });

    expect(response.status).toBe("ok");
    expect(firstRoundSystemPrompt).toContain("search_literature_offline");
    expect(firstRoundSystemPrompt).toContain("candidate_ref");
    expect(firstRoundSystemPrompt).toContain("read_papers");
    expect(searchLiterature).toHaveBeenCalledTimes(1);
    expect(secondRoundMessages).not.toContain("seeded_deep_research_requires_similar");
    expect(findSimilarPapers).not.toHaveBeenCalled();
  });

  it("rejects id-only arxiv candidates from direct read_papers tool calls", async () => {
    let round = 0;
    const searchLiterature = vi.fn(async () => {
      throw new Error("search_should_not_be_called_for_explicit_arxiv_id");
    });
    const readPaper = vi.fn(async (input) => ({
      candidateId: input.candidate.candidateId,
      paperId: input.candidate.paperId,
      title: input.candidate.title,
      sourceMode: input.candidate.sourceMode,
      arxivId: input.candidate.arxivId,
      abstract: "",
      contribution: `read ${input.candidate.arxivId}`,
      method: "",
      experiments: "",
      limitations: "",
      keyTerms: [],
      updatedAt: new Date().toISOString()
    }));

    const engine = createRuntimeAgentEngine({
      services: {
        reading: {
          searchLiterature,
          readPaper,
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            return {
              overview: `summary for ${input.papers.map((item) => item.arxivId).join(",")}`,
              themes: [],
              openQuestions: [],
              paperSummaries: input.papers.map((item) => ({
                paperId: item.paperId ?? item.arxivId,
                title: item.title,
                oneLine: item.contribution
              }))
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call_read",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({
                        papers: [
                          {
                            candidate_id: "arxiv:2606.02739",
                            paper_id: "2606.02739",
                            arxiv_id: "2606.02739",
                            source_mode: "arxiv",
                            url: "https://arxiv.org/abs/2606.02739"
                          }
                        ],
                        top_k: 1
                      })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call_summary",
                    type: "function" as const,
                    function: {
                      name: "summarize_readings",
                      arguments: "{}"
                    }
                  }
                ]
              };
            }
            return {
              content: "2606.02739 summary",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "arXiv:2606.02739",
                  kind: "arxiv_id",
                  value: "2606.02739",
                  confidence: "high"
                }
              ],
              goals: ["read", "summarize"],
              research_mode: "none",
              suggested_steps: [
                {
                  tool: "read_papers",
                  inputs: {
                    papers: [
                      {
                        candidate_id: "arxiv:2606.02739",
                        paper_id: "2606.02739",
                        arxiv_id: "2606.02739",
                        source_mode: "arxiv"
                      }
                    ],
                    top_k: 1
                  }
                }
              ],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high",
              reason: "explicit arxiv reading task"
            });
          }
        }
      }
    });

    const response = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("帮我阅读总结arxiv的2606.02739", "trace_reading_id_only_arxiv")
    });

    expect(response.status).toBe("ok");
    expect(searchLiterature).not.toHaveBeenCalled();
    expect(readPaper).not.toHaveBeenCalled();
    expect(response.reply?.content).toContain("2606.02739 summary");
  });

  it("does not supplement explicit read_papers selections with cached search results", async () => {
    let round = 0;
    const readPaper = vi.fn(async (input) => ({
      candidateId: input.candidate.candidateId,
      paperId: input.candidate.paperId,
      title: input.candidate.title,
      sourceMode: input.candidate.sourceMode,
      arxivId: input.candidate.arxivId,
      abstract: input.candidate.abstract ?? "",
      contribution: `read ${input.candidate.paperId}`,
      method: "",
      experiments: "",
      limitations: "",
      keyTerms: [],
      updatedAt: new Date().toISOString()
    }));

    const response = await runReadingOrchestrator({
      context: {
        services: {
          reading: {
            async searchLiterature() {
              return {
                query: "attention",
                sourceMode: "arxiv",
                backend: "qdrant-local-sim",
                items: [
                  {
                    candidateId: "arxiv:1706.03762",
                    paperId: "1706.03762",
                    title: "Attention Is All You Need",
                    sourceMode: "arxiv",
                    arxivId: "1706.03762",
                    abstract: "Transformer"
                  },
                  {
                    candidateId: "arxiv:2005.14165",
                    paperId: "2005.14165",
                    title: "Language Models are Few-Shot Learners",
                    sourceMode: "arxiv",
                    arxivId: "2005.14165",
                    abstract: "GPT-3"
                  },
                  {
                    candidateId: "arxiv:1810.04805",
                    paperId: "1810.04805",
                    title: "BERT",
                    sourceMode: "arxiv",
                    arxivId: "1810.04805",
                    abstract: "BERT"
                  }
                ]
              };
            },
            readPaper,
            async recallPaper(input: Parameters<ReadingAgentBackend["recallPaper"]>[0]) {
              return {
                ...input.candidate,
                updatedAt: new Date().toISOString()
              };
            },
            async summarize(input: Parameters<ReadingAgentBackend["summarize"]>[0]) {
              return {
                overview: `summary:${input.papers.map((paper) => paper.paperId).join(",")}`,
                themes: [],
                openQuestions: [],
                paperSummaries: input.papers.map((paper) => ({
                  paperId: paper.paperId,
                  title: paper.title,
                  oneLine: paper.contribution
                }))
              };
            }
          },
          llm: {
            async complete() {
              round += 1;
              if (round === 1) {
                return {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "search",
                      type: "function" as const,
                      function: {
                        name: "search_literature_offline",
                        arguments: JSON.stringify({ query: "attention", top_k: 3 })
                      }
                    }
                  ]
                };
              }
              if (round === 2) {
                return {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "read_selected",
                      type: "function" as const,
                      function: {
                        name: "read_papers",
                        arguments: JSON.stringify({
                          search_run_id: "search_run_0001",
                          top_k: 1
                        })
                      }
                    }
                  ]
                };
              }
              if (round === 3) {
                return {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "summarize",
                      type: "function" as const,
                      function: {
                        name: "summarize_readings",
                        arguments: "{}"
                      }
                    }
                  ]
                };
              }
              return {
                content: "summary:1706.03762",
                finishReason: "stop",
                toolCalls: []
              };
            },
            async generate() {
              return JSON.stringify({
                objects: [{ kind: "broad_topic", value: "attention", label: "attention" }],
                goals: ["search", "read", "summarize"],
                research_mode: "none",
                suggested_steps: [],
                constraints: {},
                needs_clarification: false,
                explicit_paper_target: false,
                confidence: "high",
                reason: "search then read selected"
              });
            }
          },
          memoryProfiles: {
            getProfile() {
              return {
                profile: "reading-test-no-memory-writes",
                readScopes: [],
                writeScopes: []
              };
            }
          },
          memory: {
            async buildPromptContext() {
              return {
                sections: []
              };
            }
          },
          capabilities: {
            getAgentProfile() {
              return {
                agentId: "reading",
              };
            },
            listTools() {
              return [];
            },
            listSkills() {
              return [];
            },
            isToolAllowed() {
              return true;
            }
          }
        } as unknown as Parameters<typeof runReadingOrchestrator>[0]["context"]["services"],
        now: () => new Date("2026-06-24T00:00:00.000Z")
      },
      userText: "找 attention 论文并只读第一篇",
      maxRounds: 4,
      sessionKey: "feishu:reading:explicit-selection-no-supplement",
      senderOpenId: "ou_test",
      chatId: "oc_chat_1",
      chatType: "p2p",
      projectId: "protein-design",
      traceId: "trace_reading_explicit_selection_no_supplement"
    });

    expect(response.status).toBe("ok");
    expect(readPaper).toHaveBeenCalledOnce();
    expect(readPaper).toHaveBeenCalledWith(
      expect.objectContaining({
        candidate: expect.objectContaining({
          candidateId: "arxiv:1706.03762",
          paperId: "1706.03762"
        })
      })
    );
  });

  it("lets tool loop fetch arxiv references instead of direct-reading the paper", async () => {
    const fetchArxivAssets = vi.fn(async (input: { arxivId: string }) => ({
      status: "success",
      arxiv_id: input.arxivId,
      pdf_path: `/tmp/${input.arxivId}.pdf`
    }));
    const mineruPdfToMarkdown = vi.fn(async () => ({
      status: "success"
    }));
    const getPaperReferences = vi.fn(async (input: { identifier?: string; arxivId?: string; limit?: number }) => ({
      status: "success" as const,
      direction: "references" as const,
      identifier: input.arxivId ?? input.identifier ?? "",
      identifierType: "arxiv_id",
      externalId: `arxiv:${input.arxivId ?? input.identifier ?? ""}`,
      total: 1,
      count: 1,
      offset: 0,
      limit: input.limit ?? 20,
      cacheHit: true,
      results: [
        {
          s2PaperId: "43428880d75b3a14257c3ee9bda054e61eb869c0",
          arxivId: "1705.03122",
          title: "Convolutional Sequence to Sequence Learning",
          authors: ["Jonas Gehring"],
          year: 2017,
          venue: "International Conference on Machine Learning",
          isInfluential: true
        }
      ]
    }));
    let round = 0;

    const engine = createRuntimeAgentEngine({
      services: {
        reading: {
          async searchLiterature() {
            throw new Error("search_should_not_be_called_for_direct_arxiv_reference_request");
          },
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: "",
              method: "",
              experiments: "",
              limitations: "",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize() {
            return {
              overview: "",
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          },
          fetchArxivAssets,
          mineruPdfToMarkdown,
          getPaperReferences
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call_refs",
                    type: "function" as const,
                    function: {
                      name: "get_paper_references",
                      arguments: JSON.stringify({
                        arxiv_id: "2506.03762",
                        limit: 10
                      })
                    }
                  }
                ]
              };
            }
            return {
              content: "前10条参考文献：1. Convolutional Sequence to Sequence Learning (arXiv:1705.03122)",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "arXiv:2506.03762",
                  kind: "arxiv_id",
                  value: "2506.03762",
                  confidence: "high"
                }
              ],
              goals: ["references"],
              suggested_steps: [
                {
                  tool: "get_paper_references",
                  why: "user asks for first 10 references of a known arXiv paper"
                }
              ],
              constraints: {
                limit: 10
              },
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high",
              reason: "arxiv reference list request"
            });
          }
        },
      }
    });

    const response = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("请给我 arXiv:2506.03762 的参考文献列表，先返回前10条。", "trace_reading_arxiv_refs")
    });

    expect(response.status).toBe("ok");
    expect(response.reply?.content).toContain("Convolutional Sequence to Sequence Learning");
    expect(getPaperReferences).toHaveBeenCalledOnce();
    expect(getPaperReferences).toHaveBeenCalledWith(
      expect.objectContaining({
        arxivId: "2506.03762",
        limit: 10
      })
    );
    expect(fetchArxivAssets).not.toHaveBeenCalled();
    expect(mineruPdfToMarkdown).not.toHaveBeenCalled();
  });

  it("does not treat 'long-context' as explicit tex tool request", async () => {
    const seenToolNames: string[][] = [];
    let capturedSystemPrompt = "";

    const engine = createRuntimeAgentEngine({
      services: {
        reading: {
          async searchLiterature() {
            return {
              query: "",
              sourceMode: "arxiv",
              backend: "qdrant-local-sim",
              items: []
            };
          },
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: "",
              method: "",
              experiments: "",
              limitations: "",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize() {
            return {
              overview: "",
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          }
        },
        llm: {
          async complete(input) {
            seenToolNames.push((input.tools ?? []).map((tool) => tool.function.name));
            const systemMessage = input.messages.find((item) => item.role === "system");
            capturedSystemPrompt = typeof systemMessage?.content === "string" ? systemMessage.content : "";
            return {
              content: "ok",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return "not-used";
          }
        },
      }
    });

    const response = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope(
        "搜索阅读文章：MemAgent: Reshaping Long-Context LLM with Multi-Conv RL-based Memory Agent",
        "trace_reading_long_context"
      )
    });

    expect(response.status).toBe("ok");
    expect(seenToolNames[0]).toContain("search_literature_offline");
    expect(capturedSystemPrompt).toContain("candidate_ref");
    expect(capturedSystemPrompt).not.toContain("用户已明确要求工具：");
  });

  it("keeps single-paper summary report requests out of deep research", async () => {
    let capturedSystemPrompt = "";
    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
            skillNames: ["reading-deep-research"],
            skillRoots: ["../../resources/reading/skills"],
          }
        ]
      },
      services: {
        reading: {
          async searchLiterature() {
            return {
              query: "unused",
              sourceMode: "arxiv",
              backend: "unused",
              items: []
            };
          },
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              abstract: "",
              contribution: "unused",
              method: "unused",
              experiments: "unused",
              limitations: "unused",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize() {
            return {
              overview: "unused",
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          }
        },
        llm: {
          async complete(input) {
            const systemMessage = input.messages.find((message) => message.role === "system");
            capturedSystemPrompt = typeof systemMessage?.content === "string" ? systemMessage.content : "";
            return {
              content: "这是单篇论文总结。",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return "{";
          }
        }
      }
    });

    const response = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope(
        "请给这篇论文写一个总结报告：Attention Is All You Need for Sequence to Sequence Learning in Neural Machine Translation",
        "trace_reading_single_paper_summary_report"
      )
    });

    expect(response.status).toBe("ok");
    expect(capturedSystemPrompt).not.toContain("research_mode=\"deep_research\"");
    expect(capturedSystemPrompt).not.toContain("【已加载 Skill: reading-deep-research】");
    expect(capturedSystemPrompt).not.toContain("当前任务已进入 deep research 模式");
    expect(capturedSystemPrompt).toContain("search_literature_offline");
  });

  it("passes the 8081 structured search contract into the search backend", async () => {
    const searchPapers = vi.fn(async (input: import("../src/reading/v2-search/types.js").SearchInput) => ({ raw: {}, run: {
      searchRunId: "v2-fixture", createdAt: new Date().toISOString(), query: input.query,
      candidates: [], perQuery: []
    } }));
    let round = 0;
    const engine = createRuntimeAgentEngine({ services: {
      reading: {
        searchPapers,
        async searchLiterature() { throw new Error("retired entry point"); },
        async readPaper() { throw new Error("not called"); },
        async recallPaper(input) { return input.candidate; },
        async summarize() { return { overview: "", themes: [], openQuestions: [], paperSummaries: [] }; }
      },
      llm: { async generate() { throw new Error("no planner"); }, async complete() {
        if (++round === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "search", type: "function", function: {
          name: "search_literature_offline", arguments: JSON.stringify({ query: "environment agents", top_k: 5,
            mode: "semantic", search_queries: ["setup agents", "environment synthesis"], search_scope: ["title", "abstract"],
            filters: { year_from: 2024, authors_include: ["Alice"], collection_key: "agents" },
            discipline: "computer_science", sort_by: "year", order: "asc", constraint_mode: "strict"
          })
        } }] };
        return { content: "done", finishReason: "stop", toolCalls: [] };
      } }
    } });
    await engine.invokeAgent({ agentId: "reading", envelope: buildEnvelope("深度研究环境配置智能体", "structured-search") });
    expect(searchPapers).toHaveBeenCalledExactlyOnceWith({ query: "environment agents", topK: 5, online: false,
      mode: "semantic", searchQueries: ["setup agents", "environment synthesis"], searchScope: ["title", "abstract"],
      filters: { year_from: 2024, authors_include: ["Alice"], collection_key: "agents" }, discipline: "computer_science", sortBy: "year", order: "asc"
    });
  });

  it("registers only capability-allowed reading tools in the tool loop", async () => {
    const writeTextCalls: string[] = [];
    const seenToolNames: string[][] = [];
    let round = 0;

    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
            toolNames: ["search_literature_offline"]
          }
        ]
      },
      services: {
        reading: {
          async searchLiterature(input) {
            return {
              query: input.query,
              sourceMode: "arxiv",
              backend: "qdrant-local-sim",
              items: []
            };
          },
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: "unused",
              method: "unused",
              experiments: "unused",
              limitations: "unused",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize() {
            return {
              overview: "unused",
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          },
          async writeTextFile(input) {
            writeTextCalls.push(input.filePath);
            return {
              status: "success",
              file_path: input.filePath
            };
          }
        },
        llm: {
          async complete(input) {
            seenToolNames.push((input.tools ?? []).map((tool) => tool.function.name));
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call_disallowed_write",
                    type: "function" as const,
                    function: {
                      name: "write_text_file",
                      arguments: JSON.stringify({
                        file_path: "/tmp/blocked.txt",
                        content: "blocked"
                      })
                    }
                  }
                ]
              };
            }
            return {
              content: "capability-filtered",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return "not-used";
          }
        },
      }
    });

    const response = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("请尝试写文件", "trace_reading_capability_filter")
    });

    expect(response.status).toBe("ok");
    expect(response.reply?.content).toContain("capability-filtered");
    expect(writeTextCalls).toEqual([]);
    expect(seenToolNames[0]).toContain("search_literature_offline");
    expect(seenToolNames[0]).not.toContain("reply");
    expect(seenToolNames[0]).not.toContain("write_text_file");
  });

  it("runs search -> parallel read -> summarize -> final answer with tool loop", async () => {
    const searchCalls: string[] = [];
    const readCalls: string[] = [];
    const summarizeCalls: string[] = [];

    let round = 0;
    const engine = createRuntimeAgentEngine({
      services: {
        reading: {
          async searchLiterature(input) {
            searchCalls.push(input.query);
            return {
              query: input.query,
              sourceMode: "arxiv",
              backend: "qdrant-local-sim",
              items: [
                {
                  candidateId: "arxiv:1706.03762",
                  paperId: "1706.03762",
                  title: "Attention Is All You Need",
                  sourceMode: "arxiv",
                  arxivId: "1706.03762",
                  abstract: "Transformer"
                },
                {
                  candidateId: "arxiv:2005.14165",
                  paperId: "2005.14165",
                  title: "Language Models are Few-Shot Learners",
                  sourceMode: "arxiv",
                  arxivId: "2005.14165",
                  abstract: "Few-shot"
                }
              ]
            };
          },
          async readPaper(input) {
            readCalls.push(input.candidate.candidateId);
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: `${input.candidate.title} contribution`,
              method: `${input.candidate.title} method`,
              experiments: `${input.candidate.title} experiments`,
              limitations: `${input.candidate.title} limitations`,
              keyTerms: ["transformer"],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              contribution: `followup:${input.followupQuestion}`,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            summarizeCalls.push(input.userQuery);
            return {
              overview: "summary-overview",
              themes: ["theme-a"],
              openQuestions: ["question-a"],
              paperSummaries: input.papers.map((paper) => ({
                paperId: paper.paperId,
                title: paper.title,
                oneLine: paper.contribution
              }))
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call_1",
                    type: "function" as const,
                    function: {
                      name: "search_literature_offline",
                      arguments: JSON.stringify({
                        query: "transformer few-shot",
                        source_mode: "arxiv",
                        top_k: 2
                      })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call_2",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({
                        search_run_id: "search_run_0001",
                        top_k: 2
                      })
                    }
                  }
                ]
              };
            }
            if (round === 3) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call_3",
                    type: "function" as const,
                    function: {
                      name: "summarize_readings",
                      arguments: JSON.stringify({
                        source_mode: "arxiv"
                      })
                    }
                  }
                ]
              };
            }
            return {
              content: "reading-final",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return "not-used";
          }
        },
      }
    });

    const response = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("请总结 transformer 和 few-shot 论文", "trace_reading_pipeline")
    });

    expect(response.status).toBe("ok");
    expect(response.reply?.content).toContain("reading-final");
    expect(searchCalls.length).toBe(1);
    expect(readCalls.sort()).toEqual(["arxiv:1706.03762", "arxiv:2005.14165"].sort());
    expect(summarizeCalls.length).toBe(1);
    expect(response.meta.agentId).toBe("reading");
    expect(response.meta.toolCalls).toBeGreaterThanOrEqual(3);
  });

  it("supports follow-up recall from session registry", async () => {
    let round = 0;
    const engine = createRuntimeAgentEngine({
      services: {
        reading: {
          async searchLiterature() {
            return {
              query: "attention",
              sourceMode: "arxiv",
              backend: "qdrant-local-sim",
              items: [
                {
                  candidateId: "arxiv:1706.03762",
                  paperId: "1706.03762",
                  title: "Attention Is All You Need",
                  sourceMode: "arxiv",
                  arxivId: "1706.03762",
                  abstract: "Transformer"
                }
              ]
            };
          },
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: "base-contribution",
              method: "base-method",
              experiments: "base-experiments",
              limitations: "base-limit",
              keyTerms: ["attention"],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              contribution: `recall:${input.followupQuestion}`,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            return {
              overview: "overview",
              themes: ["theme"],
              openQuestions: ["open"],
              paperSummaries: input.papers.map((paper) => ({
                paperId: paper.paperId,
                title: paper.title,
                oneLine: paper.contribution
              }))
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "setup_search",
                    type: "function" as const,
                    function: {
                      name: "search_literature_offline",
                      arguments: JSON.stringify({ query: "attention", top_k: 1 })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "setup_read",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({ top_k: 1 })
                    }
                  }
                ]
              };
            }
            if (round === 3) {
              return {
                content: "first-done",
                finishReason: "stop",
                toolCalls: []
              };
            }
            return {
              content: "followup-done",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return "not-used";
          }
        },
      }
    });

    const sessionKey = "feishu:reading:followup";
    const first = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("先读 attention 论文", "trace_reading_followup_1", sessionKey)
    });
    expect(first.status).toBe("ok");
    expect(first.reply?.content).toContain("first-done");

    const followup = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("继续讲方法", "trace_reading_followup_2", sessionKey)
    });
    expect(followup.status).toBe("ok");
    expect(followup.reply?.content).toContain("followup-done");
  });

  it("accepts DOI-only read_papers inputs and forwards them to the reading backend", async () => {
    let round = 0;
    const readCalls: Array<{ doi?: string; title: string; candidateId: string }> = [];
    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
          }
        ]
      },
      services: {
        reading: {
          async searchLiterature(input) {
            return {
              query: input.query,
              sourceMode: "arxiv" as const,
              backend: "fixture-doi-resolver",
              items: [{
                candidateId: "doi:10.1000/test-doi",
                paperId: "paper:doi-seeded",
                title: "DOI 10.1000/test-doi",
                sourceMode: "arxiv" as const,
                doi: "10.1000/test-doi",
                abstract: "resolved from doi"
              }]
            };
          },
          async readPaper(input) {
            readCalls.push({
              doi: input.candidate.doi,
              title: input.candidate.title,
              candidateId: input.candidate.candidateId
            });
            return {
              candidateId: input.candidate.candidateId,
              paperId: "paper:doi-seeded",
              title: "DOI Resolved Paper",
              sourceMode: input.candidate.sourceMode,
              abstract: "resolved from doi",
              contribution: "doi contribution",
              method: "doi method",
              experiments: "doi experiments",
              limitations: "doi limitations",
              keyTerms: ["doi"],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            return {
              overview: `doi-summary:${input.papers.length}`,
              themes: [],
              openQuestions: [],
              paperSummaries: input.papers.map((paper) => ({
                paperId: paper.paperId,
                title: paper.title,
                oneLine: paper.contribution
              }))
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "read_doi",
                    type: "function" as const,
                    function: {
                      name: "search_literature_offline",
                      arguments: JSON.stringify({ query: "10.1000/test-doi", top_k: 1 })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{
                  id: "read_doi_registered",
                  type: "function" as const,
                  function: {
                    name: "read_papers",
                    arguments: JSON.stringify({ candidate_refs: ["cand_0001"] })
                  }
                }]
              };
            }
            if (round === 3) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "summarize_doi",
                    type: "function" as const,
                    function: {
                      name: "summarize_readings",
                      arguments: "{}"
                    }
                  }
                ]
              };
            }
            return {
              content: "doi-summary:1",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "10.1000/test-doi",
                  kind: "doi",
                  value: "10.1000/test-doi",
                  confidence: "high"
                }
              ],
              goals: ["read", "summarize"],
              research_mode: "none",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high",
              reason: "doi direct read"
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("阅读 DOI 10.1000/test-doi", "trace_reading_doi_only_read")
    });

    expect(result.status).toBe("ok");
    expect(result.reply?.content).toContain("doi-summary:1");
    expect(readCalls).toEqual([
      {
        doi: "10.1000/test-doi",
        title: "DOI 10.1000/test-doi",
        candidateId: "doi:10.1000/test-doi"
      }
    ]);
  });

  it("preserves a direct deep research report instead of overwriting it with summary fallback", async () => {
    let round = 0;
    let summarizeCount = 0;
    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
          }
        ]
      },
      services: {
        reading: {
          async searchLiterature(input) {
            return {
              query: input.query,
              sourceMode: "arxiv",
              backend: "qdrant-local-sim",
              items: [
                {
                  candidateId: "arxiv:2502.13681",
                  paperId: "2502.13681",
                  title: "Repo2Run: Automated Building Executable Environment for Code Repository at Scale",
                  sourceMode: "arxiv",
                  arxivId: "2502.13681",
                  abstract: "Repository environment automation."
                }
              ]
            };
          },
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: "repo setup",
              method: "agent workflow",
              experiments: "benchmark",
              limitations: "coverage",
              keyTerms: ["repo", "setup"],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize() {
            summarizeCount += 1;
            return {
              overview: "fallback-summary-should-not-run",
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "search_topic",
                    type: "function" as const,
                    function: {
                      name: "search_literature_offline",
                      arguments: JSON.stringify({ query: "代码仓库环境配置智能体", top_k: 3 })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "read_core",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({ top_k: 1 })
                    }
                  }
                ]
              };
            }
            return {
              content: "这是最终深度调研报告，不应被 fallback summary 覆盖。",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "代码仓库环境配置智能体",
                  kind: "broad_topic",
                  value: "代码仓库环境配置智能体",
                  confidence: "high"
                }
              ],
              goals: ["search", "read", "summarize"],
              research_mode: "deep_research",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: false,
              confidence: "high",
              reason: "broad topic research report"
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("深度调研 代码仓库环境配置智能体 相关研究", "trace_reading_deep_research_preserve_direct_report")
    });

    expect(result.status).toBe("ok");
    expect(result.reply?.content).toContain("这是最终深度调研报告");
    expect(result.reply?.content).not.toContain("fallback-summary-should-not-run");
    expect(summarizeCount).toBe(0);
  });

  it("auto-expands similar papers before summary for explicit deep-research seeds", async () => {
    let round = 0;
    const similarCalls: string[] = [];
    const readCalls: string[] = [];
    const summarizedTitles: string[] = [];
    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
          }
        ]
      },
      services: {
        reading: {
          async searchLiterature() {
            throw new Error("search_should_not_be_called_for_seeded_deep_research");
          },
          async findSimilarPapers(input) {
            similarCalls.push(input.title ?? "");
            return {
              query: input.title ?? "",
              sourceMode: "arxiv" as const,
              backend: "literatureHub-similar-pdf",
              items: [
                {
                  candidateId: "similar:autoseed",
                  paperId: "similar:autoseed",
                  title: "SetupBench: Assessing Software Engineering Agents' Ability to Bootstrap Development Environments",
                  sourceMode: "arxiv" as const,
                  abstract: "Environment setup benchmark."
                }
              ]
            };
          },
          async readPaper(input) {
            readCalls.push(input.candidate.title);
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title:
                input.candidate.title ||
                "ResearchEnvBench: Benchmarking Agents on Environment Synthesis for Research Code Execution",
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: `contribution:${input.candidate.candidateId}`,
              method: "benchmark",
              experiments: "setup tasks",
              limitations: "limited coverage",
              keyTerms: ["environment setup"],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            summarizedTitles.push(...input.papers.map((paper) => paper.title));
            return {
              overview: `deep-summary:${input.papers.length}`,
              themes: [],
              openQuestions: [],
              paperSummaries: input.papers.map((paper) => ({
                paperId: paper.paperId,
                title: paper.title,
                oneLine: paper.contribution
              }))
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "read_seed",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({
                        papers: [{
                          candidate_id: "arxiv:2603.06739",
                          paper_id: "2603.06739",
                          arxiv_id: "2603.06739",
                          title: "ResearchEnvBench",
                          source_mode: "arxiv"
                        }],
                        top_k: 1
                      })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "summarize",
                    type: "function" as const,
                    function: {
                      name: "summarize_readings",
                      arguments: "{}"
                    }
                  }
                ]
              };
            }
            if (round === 3) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{
                  id: "summarize",
                  type: "function" as const,
                  function: { name: "summarize_readings", arguments: "{}" }
                }]
              };
            }
            return {
              content: "done",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "ResearchEnvBench",
                  kind: "paper_title",
                  value: "ResearchEnvBench",
                  confidence: "high"
                }
              ],
              goals: ["read", "summarize"],
              research_mode: "deep_research",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high",
              reason: "seed paper deep research"
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope(
        "以 ResearchEnvBench 为起点做深度调研并总结",
        "trace_reading_seeded_deep_research_auto_similar_expansion"
      )
    });

    expect(result.status).toBe("ok");
    expect(similarCalls).toEqual([]);
    expect(readCalls).toEqual([]);
    expect(summarizedTitles).toEqual([]);
  });

  it("keeps comparison papers in summary for explicit arxiv compare requests", async () => {
    let round = 0;
    const summarizedTitles: string[] = [];
    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
          }
        ]
      },
      services: {
        reading: {
          async searchLiterature() {
            throw new Error("search_should_not_be_called");
          },
          async findSimilarPapers() {
            return {
              query: "ResearchEnvBench",
              sourceMode: "arxiv" as const,
              backend: "literatureHub-similar-pdf",
              items: [
                {
                  candidateId: "similar:setupbench",
                  paperId: "similar:setupbench",
                  title: "SetupBench: Assessing Software Engineering Agents' Ability to Bootstrap Development Environments",
                  sourceMode: "arxiv" as const,
                  abstract: "Environment setup benchmark."
                }
              ]
            };
          },
          async readPaper(input) {
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title:
                input.candidate.title ||
                "ResearchEnvBench: Benchmarking Agents on Environment Synthesis for Research Code Execution",
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: `contribution:${input.candidate.candidateId}`,
              method: "benchmark",
              experiments: "setup tasks",
              limitations: "limited coverage",
              keyTerms: ["environment setup"],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            summarizedTitles.push(...input.papers.map((paper) => paper.title));
            return {
              overview: `compare-summary:${input.papers.length}`,
              themes: [],
              openQuestions: [],
              paperSummaries: input.papers.map((paper) => ({
                paperId: paper.paperId,
                title: paper.title,
                oneLine: paper.contribution
              }))
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "read_seed",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({
                        papers: [
                          {
                            candidate_id: "arxiv:2603.06739",
                            paper_id: "2603.06739",
                            arxiv_id: "2603.06739",
                            title: "ResearchEnvBench",
                            source_mode: "arxiv"
                          }
                        ],
                        top_k: 1
                      })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "similar_seed",
                    type: "function" as const,
                    function: {
                      name: "find_similar_papers",
                      arguments: JSON.stringify({ title: "ResearchEnvBench", top_k: 1 })
                    }
                  }
                ]
              };
            }
            if (round === 3) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "read_similar",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({ top_k: 1 })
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
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "arXiv:2603.06739",
                  kind: "arxiv_id",
                  value: "2603.06739",
                  confidence: "high"
                }
              ],
              goals: ["read", "compare", "summarize"],
              research_mode: "none",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high",
              reason: "compare explicit paper with similar work"
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope(
        "阅读 arXiv:2603.06739 并和相似论文对比",
        "trace_reading_compare_explicit_arxiv_keeps_comparison_papers"
      )
    });

    expect(result.status).toBe("ok");
    expect(result.reply?.content).toContain("done");
    expect(summarizedTitles).toEqual([]);
  });

  it("retries similar-paper expansion after a transient before-summary failure", async () => {
    let round = 0;
    let similarCallCount = 0;
    const summarizeCounts: number[] = [];
    const readCalls: string[] = [];
    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
          }
        ]
      },
      services: {
        reading: {
          async searchLiterature() {
            throw new Error("search_should_not_be_called_for_seeded_deep_research");
          },
          async findSimilarPapers() {
            similarCallCount += 1;
            if (similarCallCount === 1) {
              throw new Error("transient_similar_failure");
            }
            return {
              query: "Seed Paper",
              sourceMode: "arxiv" as const,
              backend: "literatureHub-similar-pdf",
              items: [
                {
                  candidateId: "similar:envbench",
                  paperId: "envbench-paper",
                  title: "EnvBench: A Benchmark for Automated Environment Setup",
                  sourceMode: "arxiv" as const,
                  abstract: "Environment setup benchmark."
                }
              ]
            };
          },
          async readPaper(input) {
            readCalls.push(input.candidate.title);
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: input.candidate.title,
              method: "benchmark",
              experiments: "setup tasks",
              limitations: "",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            summarizeCounts.push(input.papers.length);
            return {
              overview: `retry-summary:${input.papers.length}`,
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "read_seed",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({
                        papers: [
                          {
                            candidate_id: "seed-paper",
                            paper_id: "seed-paper",
                            title: "Seed Paper",
                            source_mode: "arxiv"
                          }
                        ],
                        top_k: 1
                      })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "summarize_first",
                    type: "function" as const,
                    function: {
                      name: "summarize_readings",
                      arguments: "{}"
                    }
                  }
                ]
              };
            }
            if (round === 3) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "summarize_second",
                    type: "function" as const,
                    function: {
                      name: "summarize_readings",
                      arguments: "{}"
                    }
                  }
                ]
              };
            }
            return {
              content: "",
              finishReason: "stop",
              toolCalls: []
            };
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "Seed Paper",
                  kind: "paper_title",
                  value: "Seed Paper",
                  confidence: "high"
                }
              ],
              goals: ["read", "summarize"],
              research_mode: "deep_research",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high",
              reason: "seed paper deep research"
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope(
        "以 Seed Paper 为起点做深度调研并总结",
        "trace_reading_deep_research_retry_similar_expansion"
      )
    });

    expect(result.status).toBe("failed");
    expect(similarCallCount).toBe(0);
    expect(summarizeCounts).toEqual([]);
    expect(readCalls).toEqual([]);
  });

  it("accumulates similar-paper candidates across multiple seed expansions", async () => {
    let round = 0;
    const readCalls: string[] = [];
    const engine = createRuntimeAgentEngine({
      capabilities: {
        profiles: [
          {
            agentId: "reading",
          }
        ]
      },
      services: {
        reading: {
          async searchLiterature() {
            throw new Error("search_should_not_be_called_for_seeded_deep_research");
          },
          async findSimilarPapers(input) {
            if (input.title === "Seed A") {
              return {
                query: input.title,
                sourceMode: "arxiv" as const,
                backend: "literatureHub-similar-pdf",
                items: [
                  {
                    candidateId: "similar:shared",
                    paperId: "shared-paper",
                    title: "Shared Similar Paper",
                    sourceMode: "arxiv" as const,
                    abstract: "Shared candidate."
                  },
                  {
                    candidateId: "similar:a-only",
                    paperId: "a-only",
                    title: "Seed A Similar Paper",
                    sourceMode: "arxiv" as const,
                    abstract: "A-only candidate."
                  }
                ]
              };
            }
            return {
              query: input.title ?? "",
              sourceMode: "arxiv" as const,
              backend: "literatureHub-similar-pdf",
              items: [
                {
                  candidateId: "similar:shared-duplicate",
                  paperId: "shared-paper",
                  title: "Shared Similar Paper Duplicate",
                  sourceMode: "arxiv" as const,
                  abstract: "Duplicate candidate."
                },
                {
                  candidateId: "similar:b-only",
                  paperId: "b-only",
                  title: "Seed B Similar Paper",
                  sourceMode: "arxiv" as const,
                  abstract: "B-only candidate."
                }
              ]
            };
          },
          async readPaper(input) {
            readCalls.push(input.candidate.paperId ?? input.candidate.candidateId);
            return {
              candidateId: input.candidate.candidateId,
              paperId: input.candidate.paperId,
              title: input.candidate.title,
              sourceMode: input.candidate.sourceMode,
              arxivId: input.candidate.arxivId,
              abstract: input.candidate.abstract ?? "",
              contribution: input.candidate.title,
              method: "similarity",
              experiments: "seed expansion",
              limitations: "",
              keyTerms: [],
              updatedAt: new Date().toISOString()
            };
          },
          async recallPaper(input) {
            return {
              ...input.candidate,
              updatedAt: new Date().toISOString()
            };
          },
          async summarize(input) {
            return {
              overview: `summary:${input.papers.length}`,
              themes: [],
              openQuestions: [],
              paperSummaries: []
            };
          }
        },
        llm: {
          async complete() {
            round += 1;
            if (round === 1) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "similar_seed_a",
                    type: "function" as const,
                    function: {
                      name: "find_similar_papers",
                      arguments: JSON.stringify({ title: "Seed A", top_k: 2 })
                    }
                  }
                ]
              };
            }
            if (round === 2) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "similar_seed_b",
                    type: "function" as const,
                    function: {
                      name: "find_similar_papers",
                      arguments: JSON.stringify({ title: "Seed B", top_k: 2 })
                    }
                  }
                ]
              };
            }
            if (round === 3) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "read_all_similar",
                    type: "function" as const,
                    function: {
                      name: "read_papers",
                      arguments: JSON.stringify({ top_k: 10 })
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
          },
          async generate() {
            return JSON.stringify({
              objects: [
                {
                  label: "Seed A",
                  kind: "paper_title",
                  value: "Seed A",
                  confidence: "high"
                },
                {
                  label: "Seed B",
                  kind: "paper_title",
                  value: "Seed B",
                  confidence: "high"
                }
              ],
              goals: ["read", "summarize"],
              research_mode: "deep_research",
              suggested_steps: [],
              constraints: {},
              needs_clarification: false,
              explicit_paper_target: true,
              confidence: "high",
              reason: "multi-seed paper deep research"
            });
          }
        }
      }
    });

    const result = await engine.invokeAgent({
      agentId: "reading",
      envelope: buildEnvelope("对 Seed A 和 Seed B 做相关研究", "trace_reading_multi_seed_similar_accumulation")
    });

    expect(result.status).toBe("ok");
    expect(result.reply?.content).toContain("done");
    expect(readCalls).toEqual([]);
  });
  it("clamps read_papers top_k by READING_READ_PAPERS_MAX_TOP_K", async () => {
    const previousMaxTopK = process.env.READING_READ_PAPERS_MAX_TOP_K;
    process.env.READING_READ_PAPERS_MAX_TOP_K = "2";
    const readCalls: string[] = [];
    let round = 0;

    try {
      const engine = createRuntimeAgentEngine({
        services: {
          reading: {
            async searchLiterature(input) {
              return {
                query: input.query,
                sourceMode: "arxiv",
                backend: "qdrant-local-sim",
                items: [
                  { candidateId: "arxiv:a1", paperId: "a1", title: "paper-a", sourceMode: "arxiv", arxivId: "2301.00001" },
                  { candidateId: "arxiv:a2", paperId: "a2", title: "paper-b", sourceMode: "arxiv", arxivId: "2301.00002" },
                  { candidateId: "arxiv:a3", paperId: "a3", title: "paper-c", sourceMode: "arxiv", arxivId: "2301.00003" }
                ]
              };
            },
            async readPaper(input) {
              readCalls.push(input.candidate.candidateId);
              return {
                candidateId: input.candidate.candidateId,
                paperId: input.candidate.paperId,
                title: input.candidate.title,
                sourceMode: input.candidate.sourceMode,
                arxivId: input.candidate.arxivId,
                abstract: "",
                contribution: "",
                method: "",
                experiments: "",
                limitations: "",
                keyTerms: [],
                updatedAt: new Date().toISOString()
              };
            },
            async recallPaper(input) {
              return {
                ...input.candidate,
                updatedAt: new Date().toISOString()
              };
            },
            async summarize() {
              return {
                overview: "done",
                themes: [],
                openQuestions: [],
                paperSummaries: []
              };
            }
          },
          llm: {
            async complete() {
              round += 1;
              if (round === 1) {
                return {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "s1",
                      type: "function" as const,
                      function: {
                        name: "search_literature_offline",
                        arguments: JSON.stringify({
                          query: "autonomous driving latest",
                          source_mode: "arxiv",
                          top_k: 10
                        })
                      }
                    }
                  ]
                };
              }
              if (round === 2) {
                return {
                  content: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "r1",
                      type: "function" as const,
                      function: {
                        name: "read_papers",
                        arguments: JSON.stringify({
                          top_k: 9
                        })
                      }
                    }
                  ]
                };
              }
              return {
                content: "ok",
                finishReason: "stop",
                toolCalls: []
              };
            },
            async generate() {
              return "not-used";
            }
          },
        }
      });

      const response = await engine.invokeAgent({
        agentId: "reading",
        envelope: buildEnvelope("总结自动驾驶论文", "trace_reading_topk_clamp")
      });

      expect(response.status).toBe("ok");
      expect(readCalls.length).toBe(0);
    } finally {
      if (previousMaxTopK === undefined) {
        delete process.env.READING_READ_PAPERS_MAX_TOP_K;
      } else {
        process.env.READING_READ_PAPERS_MAX_TOP_K = previousMaxTopK;
      }
    }
  });
});
