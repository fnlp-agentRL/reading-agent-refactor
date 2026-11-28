import { describe, expect, it } from "vitest";
import { compactContext, contextBudget, estimateInputTokens, projectContext } from "../src/context-management/context-manager.js";
import { ToolLoopTranscriptStore } from "../src/context-management/transcript-store.js";
import { runToolCallingLoop } from "../src/llm/tool-calling-runner.js";
import type { LlmChatClient, LlmMessage, LlmToolDefinition } from "../src/llm/openai-compatible-client.js";

const client: LlmChatClient = {
  async generate() { return "unused"; },
  getContextProfile: () => ({ contextWindowTokens: 8000, maxOutputTokens: 1024 })
};
const options = { enabled: true, keepRecentTokens: 500, summaryMaxTokens: 512 };
const tool = (name: string): LlmToolDefinition => ({ type: "function", function: { name, parameters: { type: "object" } } });
function appendGroup(store: ToolLoopTranscriptStore, id: string, content: string, name = "search_literature_offline") {
  store.appendMessages([
    { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] },
    { role: "tool", name, tool_call_id: id, content }
  ], 1);
}
function fixture() {
  const store = new ToolLoopTranscriptStore();
  store.appendMessages([{ role: "system", content: "system policy" }, { role: "user", content: "Review the papers. Offline first. Keep citations." }], 0);
  return store;
}
function setup(store = fixture()) {
  const requests: LlmMessage[][] = [];
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  return { store, requests, events, input: {
    store, llm: client, tools: [tool("search_literature_offline")], options,
    async summarize(_llm: LlmChatClient, messages: LlmMessage[]) { requests.push(messages); return "Paper A reports 31 under condition B; source reading://digest/a. Failed lookup used a wrong ref. Next: compare supported evidence."; },
    event(event: string, data: Record<string, unknown>) { events.push({ event, data }); }
  } };
}

describe("semantic context management", () => {
  it("keeps large tool results intact below the model budget; has no 24k/50k fallback", async () => {
    const s = setup(); appendGroup(s.store, "large", "full result ".repeat(6000));
    s.input.options = { ...options };
    const llm = { ...client, getContextProfile: () => ({ contextWindowTokens: 1_000_000, maxOutputTokens: 16384 }) };
    const result = await compactContext({ ...s.input, llm });
    expect(result.messages.at(-1)?.content).toBe("full result ".repeat(6000));
    expect(s.requests).toHaveLength(0);
    const unknown = { generate: client.generate };
    expect(contextBudget(unknown).inputBudgetTokens).toBeNull();
    expect((await compactContext({ ...s.input, llm: unknown })).messages).toEqual(result.messages);
    expect(contextBudget(llm).inputBudgetTokens).toBe(983616);
  });

  it("counts tool schemas, Chinese, call arguments, and calibrates from actual usage", () => {
    const messages: LlmMessage[] = [{ role: "user", content: "中文证据".repeat(100) }];
    const schema = tool("search"); schema.function.description = "schema".repeat(1000);
    expect(estimateInputTokens(messages, [schema])).toBeGreaterThan(estimateInputTokens(messages));
    expect(estimateInputTokens(messages)).toBeGreaterThan(400);
    const store = fixture(); const first = projectContext(store, client, [schema]);
    store.observeUsage(first.localInputTokens, first.localInputTokens * 2);
    expect(projectContext(store, client, [schema]).estimatedInputTokens).toBe(first.localInputTokens * 2);
    store.observeUsage(first.localInputTokens, 1);
    expect(store.getUsageScale()).toBe(2);
  });

  it("semantically summarizes all old content and retains successful skill text verbatim", async () => {
    const s = setup(); const skill = "Full skill instructions. ".repeat(40) + "END_SKILL_REQUIREMENT";
    appendGroup(s.store, "skill", JSON.stringify({ status: "success", file_path: "/skills/review/SKILL.md", content: skill }), "read_text_file");
    appendGroup(s.store, "old", "START_EVIDENCE " + "x".repeat(27000) + " END_EVIDENCE reading://digest/a");
    appendGroup(s.store, "recent", "Recent exact result 42.");
    const result = await compactContext(s.input);
    expect(JSON.stringify(result.messages)).toContain(skill);
    expect(result.messages[0]?.content).toBe("system policy");
    expect(result.messages[1]?.content).toBe("Review the papers. Offline first. Keep citations.");
    expect(JSON.stringify(result.messages)).toContain("Recent exact result 42.");
    expect(JSON.stringify(result.messages)).toContain("Paper A reports 31");
    expect(s.requests.length).toBeGreaterThan(1);
    expect(JSON.stringify(s.requests)).toContain("START_EVIDENCE");
    expect(JSON.stringify(s.requests)).toContain("END_EVIDENCE");
    expect(result.estimatedInputTokens).toBeLessThan(result.inputBudgetTokens! * 0.6);
    expect(s.events.at(-1)?.event).toBe("context.compaction.completed");
    expect(s.events.at(-1)?.data.summary).toContain("reading://digest/a");
  });

  it("uses the checkpoint on subsequent rounds and only summarizes newly accumulated history", async () => {
    const s = setup(); appendGroup(s.store, "old", "OLD_SOURCE_MARKER" + "o".repeat(27000));
    await compactContext(s.input);
    const calls = s.requests.length;
    await compactContext(s.input);
    expect(s.requests).toHaveLength(calls);
    appendGroup(s.store, "new", "NEW_SOURCE_MARKER" + "n".repeat(27000));
    await compactContext(s.input);
    const second = JSON.stringify(s.requests.slice(calls));
    expect(second).toContain("NEW_SOURCE_MARKER");
    expect(second).toContain("previousSummary");
    expect(second).not.toContain("OLD_SOURCE_MARKER");
  });

  it("keeps parallel tool calls and their results paired in the recent tail", async () => {
    const s = setup(); appendGroup(s.store, "old", "o".repeat(27000));
    s.store.appendMessages([
      { role: "assistant", content: null, tool_calls: ["a", "b"].map(id => ({ id, type: "function", function: { name: "lookup", arguments: "{}" } })) },
      { role: "tool", name: "lookup", tool_call_id: "a", content: "first" },
      { role: "tool", name: "lookup", tool_call_id: "b", content: "second" }
    ], 2);
    const result = await compactContext(s.input);
    const index = result.messages.findIndex(message => message.tool_calls?.some(call => call.id === "a"));
    expect(index).toBeGreaterThan(0);
    expect(result.messages.slice(index + 1).map(message => message.tool_call_id)).toEqual(["a", "b"]);
  });

  it("does not install an empty, failed or nonreducing summary", async () => {
    for (const response of ["", "w".repeat(30000), new Error("summary provider failed")]) {
      const s = setup(); appendGroup(s.store, "old", "o".repeat(27000));
      const before = projectContext(s.store, client, s.input.tools);
      await expect(compactContext({ ...s.input, async summarize() { if (response instanceof Error) throw response; return response; } })).rejects.toThrow();
      expect(projectContext(s.store, client, s.input.tools)).toEqual(before);
      expect(s.store.getSummary()).toBe("");
      expect(s.events.at(-1)?.data.activeContextUnchanged).toBe(true);
    }
  });

  it("never silently deletes protected instructions when they alone exceed capacity", async () => {
    const s = setup(); s.store.appendMessages([{ role: "user", content: "Explicit user requirements ".repeat(2000) }], 1);
    await expect(compactContext(s.input)).rejects.toThrow("no_reducible_history");
    expect(s.requests).toHaveLength(0);
  });

  it("does not pin a failed skill read", async () => {
    const s = setup(); appendGroup(s.store, "failed", JSON.stringify({ status: "error", file_path: "/skills/SKILL.md", content: "NOT_LOADED" }), "read_text_file");
    appendGroup(s.store, "old", "o".repeat(27000));
    const result = await compactContext(s.input);
    expect(JSON.stringify(result.messages)).not.toContain("NOT_LOADED");
    expect(s.store.getSkillMessages()).toHaveLength(0);
  });

  it("retains exact artifact/run/local-path references even when a model abbreviates them", async () => {
    const s = setup(); const ref = "reading://digests/12345678-complete-identifier.json";
    appendGroup(s.store, "old", JSON.stringify({ search_run_id: "exact-search-run", items: [{ title: "Paper A", digest_ref: ref, digest_file_path: "/local/complete/path/digest.json", notes: "o".repeat(27000) }] }));
    const result = await compactContext({ ...s.input, async summarize() { return "Paper A has useful evidence; digest 1234…json."; } });
    expect(s.store.getReferences()).toContainEqual({ tool: "search_literature_offline", field: "digest_ref", value: ref, title: "Paper A" });
    expect(JSON.stringify(result.messages)).toContain(ref);
    expect(JSON.stringify(result.messages)).toContain("exact-search-run");
    expect(JSON.stringify(result.messages)).toContain("/local/complete/path/digest.json");
    expect(JSON.stringify(projectContext(s.store, client, s.input.tools).messages)).toContain(ref);
  });
});

describe("tool loop semantic compaction integration", () => {
  it("uses a separate model call, continues tool execution, and honors actual output reserve", async () => {
    let rounds = 0; let summaries = 0; let finalMessages: LlmMessage[] = [];
    const llm: LlmChatClient = {
      ...client,
      async complete(input) {
        if (input.toolChoice === "none") {
          summaries++; expect(input.tools).toBeUndefined();
          return { content: "Lookup found evidence reading://digest/a; continue comparison.", toolCalls: [], finishReason: "stop" };
        }
        rounds++; finalMessages = input.messages;
        expect(input.maxCompletionTokens).toBe(1024);
        if (rounds === 1) return { content: "", toolCalls: [{ id: "load", type: "function", function: { name: "lookup", arguments: "{}" } }] };
        return { content: "done", toolCalls: [], usage: { promptTokens: 800 } };
      }
    };
    const result = await runToolCallingLoop({ llm, initialMessages: [{ role: "user", content: "Research query" }], tools: [{ definition: tool("lookup"), async handle() { return { type: "tool_result", content: { note: "evidence ".repeat(4000) } }; } }], contextManagement: options, parseTextResult: text => text, onNoResult: () => "no-result" });
    expect(result.result).toBe("done"); expect(rounds).toBe(2); expect(summaries).toBeGreaterThan(0);
    expect(JSON.stringify(finalMessages)).toContain("Lookup found evidence");
    expect(result.toolCalls).toBe(1);
  });

  it("compresses and retries exactly once on provider context overflow", async () => {
    let attempts = 0; let summaries = 0;
    const store = fixture(); appendGroup(store, "seed", "source ".repeat(5000));
    const llm: LlmChatClient = { ...client, getContextProfile: () => ({ contextWindowTokens: 100000, maxOutputTokens: 1024 }), async complete(input) {
      if (input.toolChoice === "none") { summaries++; return { content: "Source evidence retained; proceed.", toolCalls: [] }; }
      attempts++;
      if (attempts === 1) throw new Error("llm_http_400: context length exceeded");
      expect(JSON.stringify(input.messages)).toContain("Source evidence retained");
      return { content: "done", toolCalls: [] };
    } };
    const result = await runToolCallingLoop({ llm, initialMessages: store.listEntries().map(entry => entry.rawMessage), tools: [], contextManagement: options, parseTextResult: text => text, onNoResult: () => "none" });
    expect(result.result).toBe("done"); expect(attempts).toBe(2); expect(summaries).toBeGreaterThan(0);
  });

  it("rejects truncated summaries instead of installing them", async () => {
    const store = fixture(); appendGroup(store, "seed", "source ".repeat(5000));
    const llm: LlmChatClient = { ...client, async complete() { return { content: "unfinished", toolCalls: [], finishReason: "length" }; } };
    await expect(runToolCallingLoop({ llm, initialMessages: store.listEntries().map(entry => entry.rawMessage), tools: [], contextManagement: options, onNoResult: () => "none" })).rejects.toThrow("context_summary_incomplete");
  });

  it("retries a truncated summary once without feeding its partial output into the retry", async () => {
    const store = fixture(); appendGroup(store, "seed", "source ".repeat(5000));
    let summaries = 0; let shorterRetries = 0;
    const llm: LlmChatClient = { ...client, async complete(input) {
      if (input.toolChoice === "none") {
        summaries++;
        if (summaries === 1) return { content: "TRUNCATED_OUTPUT", toolCalls: [], finishReason: "length" };
        expect(JSON.stringify(input.messages)).not.toContain("TRUNCATED_OUTPUT");
        if (JSON.stringify(input.messages).includes("substantially shorter")) shorterRetries++;
        return { content: "Complete continuation notes with source references.", toolCalls: [], finishReason: "stop" };
      }
      return { content: "done", toolCalls: [] };
    } };
    const result = await runToolCallingLoop({ llm, initialMessages: store.listEntries().map(entry => entry.rawMessage), tools: [], contextManagement: options, parseTextResult: text => text, onNoResult: () => "none" });
    expect(result.result).toBe("done"); expect(summaries).toBeGreaterThan(1); expect(shorterRetries).toBe(1);
  });
});

describe("persisted chat context checkpoints", () => {
  it("preserves recovery addresses through compaction in a later turn", async () => {
    const first = setup(); const ref = "reading://digests/stable-full-reference";
    appendGroup(first.store, "old-paper", JSON.stringify({ digest_ref: ref, notes: "x".repeat(27000) }));
    appendGroup(first.store, "recent", "recent evidence");
    const projected = await compactContext(first.input);
    const nextStore = new ToolLoopTranscriptStore(); nextStore.appendMessages(JSON.parse(JSON.stringify(projected.messages)), 0);
    appendGroup(nextStore, "new-paper", "y".repeat(27000)); appendGroup(nextStore, "last", "latest evidence");
    const resumed = setup(nextStore); const result = await compactContext(resumed.input);
    expect(JSON.stringify(result.messages)).toContain(ref);
    expect(nextStore.getReferences().some(item => item.value === ref)).toBe(true);
  });
});
