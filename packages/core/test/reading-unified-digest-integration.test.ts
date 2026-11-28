import { describe, expect, it, vi } from "vitest";

import { createRuntimeAgentEngine } from "./helpers/v2-search-fixture.js";
import type { ReadingReadInput } from "../src/reading/types.js";
import { getDefaultReadingDigestArtifactStore } from "../src/reading/reading-artifact-store.js";
import { InMemoryDigestArtifactStore } from "../src/reading/in-memory-digest-artifact-store.js";
import { readCandidatesWithPolicy } from "../src/reading/orchestrator.js";

function envelope(sessionKey: string, traceId: string) {
  return {
    traceId,
    source: "feishu_webhook" as const,
    accountId: "default",
    sessionKey,
    senderOpenId: "ou_unified_digest",
    chat: { chatId: `oc_${sessionKey}`, chatType: "p2p" as const, threadId: null },
    message: {
      messageId: `om_${traceId}`,
      messageType: "text" as const,
      text: "请总结论文 arXiv:2512.12345。",
      content: { text: "请总结论文 arXiv:2512.12345。" }
    },
    meta: {
      receivedAt: new Date().toISOString(),
      locale: "zh-CN",
      timezone: "Asia/Shanghai",
      eventType: "im.message.receive_v1"
    }
  };
}

describe("unified digest integration", () => {
  it("keeps focused digests independent from the default digest", async () => {
    const store = new InMemoryDigestArtifactStore();
    const readPaper = vi.fn(async (input: ReadingReadInput) => ({
      candidateId: input.candidate.candidateId,
      paperId: "focus-paper",
      title: input.candidate.title,
      sourceMode: input.candidate.sourceMode,
      arxivId: "focus-paper",
      abstract: "abstract",
      contribution: "focus-specific contribution",
      method: "method",
      experiments: "experiments",
      limitations: "limitations",
      keyTerms: ["focus"],
      updatedAt: new Date().toISOString()
    }));
    const backend = {
      readPaper,
      searchLiterature: vi.fn(),
      recallPaper: vi.fn(),
      summarize: vi.fn()
    };
    const candidate = {
      candidateId: "focus-candidate",
      paperId: "focus-paper",
      title: "Focus Fixture",
      sourceMode: "arxiv" as const,
      arxivId: "focus-paper",
      abstract: "abstract"
    };

    const firstRead = await readCandidatesWithPolicy({ backend, candidates: [candidate], sessionKey: "focus-default", digestArtifactStore: store, traceId: "focus-default-trace" });
    await readCandidatesWithPolicy({ backend, candidates: [candidate], sessionKey: "focus-experiment", digestArtifactStore: store, focus: "实验设计", traceId: "focus-experiment-trace" });
    const cachedRead = await readCandidatesWithPolicy({ backend, candidates: [candidate], sessionKey: "focus-experiment-2", digestArtifactStore: store, focus: "实验设计", traceId: "focus-experiment-2-trace" });

    expect(readPaper).toHaveBeenCalledTimes(2);
    expect(firstRead.cacheObservations[0]?.cache).toMatchObject({ unifiedStore: { status: "miss" }, readerInvoked: true });
    expect(cachedRead.cacheObservations[0]?.cache).toMatchObject({ unifiedStore: { status: "hit" }, readerInvoked: false });
    expect(cachedRead.cacheObservations[0]?.cache.markdownSidecar).toBeUndefined();
    expect((await store.listSessionArtifacts("focus-default")).some((item) => item.focus === "")).toBe(true);
    expect((await store.listSessionArtifacts("focus-experiment")).some((item) => item.focus === "实验设计")).toBe(true);
  });

  it("reuses the default-focus digest across Reading Agent sessions", async () => {
    const names = [
      "READING_AGENT_PLANNER_MODE",
      "READING_AGENT_SINGLE_OBJECT_SEARCH",
      "READING_AGENT_SUMMARY_MODE",
      "READING_AGENT_UNIFIED_DIGEST_ARTIFACTS"
    ] as const;
    const previous = new Map(names.map((name) => [name, process.env[name]]));
    process.env.READING_AGENT_PLANNER_MODE = "heuristic";
    process.env.READING_AGENT_SINGLE_OBJECT_SEARCH = "direct";
    process.env.READING_AGENT_SUMMARY_MODE = "deterministic";
    process.env.READING_AGENT_UNIFIED_DIGEST_ARTIFACTS = "true";

    const readPaper = vi.fn(async (input: ReadingReadInput) => ({
      candidateId: input.candidate.candidateId,
      paperId: "2512.12345",
      title: input.candidate.title,
      sourceMode: input.candidate.sourceMode,
      arxivId: "2512.12345",
      abstract: "cached abstract",
      contribution: "cached contribution",
      method: "cached method",
      experiments: "cached experiments",
      limitations: "cached limitations",
      keyTerms: ["cache"],
      updatedAt: new Date().toISOString()
    }));
    const searchLiterature = vi.fn(async () => ({
      query: "arXiv:2512.12345",
      sourceMode: "arxiv" as const,
      backend: "fixture",
      items: [
        {
          candidateId: "cand_unified_digest",
          paperId: "2512.12345",
          title: "Unified Digest Fixture",
          sourceMode: "arxiv" as const,
          arxivId: "2512.12345",
          abstract: "fixture abstract"
        }
      ]
    }));

    let round = 0;
    const complete = vi.fn(async () => {
      const step = round++ % 3;
      if (step === 2) return { content: "done", finishReason: "stop", toolCalls: [] };
      return {
        content: "", finishReason: "tool_calls",
        toolCalls: [{ id: `unified-${round}`, type: "function" as const, function: {
          name: step === 0 ? "search_literature_offline" : "read_papers",
          arguments: JSON.stringify(step === 0 ? { query: "arXiv:2512.12345", top_k: 1 } : { search_run_id: "search_run_0001", top_k: 1 })
        } }]
      };
    });

    try {
      const engine = createRuntimeAgentEngine({
        services: {
          reading: {
            searchLiterature,
            readPaper,
            async recallPaper(input) {
              return { ...input.candidate, updatedAt: new Date().toISOString() };
            },
            async summarize() {
              throw new Error("deterministic summary should bypass backend summarize");
            }
          },
          llm: { complete, async generate() { throw new Error("planner should be bypassed"); } }
        }
      });

      const first = await engine.invokeAgent({ agentId: "reading", envelope: envelope("unified-session-a", "trace_unified_a") });
      const second = await engine.invokeAgent({ agentId: "reading", envelope: envelope("unified-session-b", "trace_unified_b") });

      expect(first.status).toBe("ok");
      expect(second.status).toBe("ok");
      expect(readPaper).toHaveBeenCalledOnce();
      expect(searchLiterature).toHaveBeenCalledTimes(2);
      const sessionArtifacts = await getDefaultReadingDigestArtifactStore().listSessionArtifacts("unified-session-a");
      expect(sessionArtifacts.some((item) => item.kind === "digest")).toBe(true);
      expect(sessionArtifacts.some((item) => item.kind === "read_run")).toBe(true);
    } finally {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

