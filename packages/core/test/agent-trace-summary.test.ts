import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAgentTraceSummary, renderAgentTraceSummary, writeAgentTraceSummary } from "../src/llm/agent-trace-summary.js";

function event(name: string, sequence: number, payload: unknown) { return { event: name, sequence, traceId: "trace", runId: "run", jobId: "job", payload }; }
const call = (sequence: number, id: string, name: string, args: unknown, round = sequence) => event("tool.call", sequence, { toolCallId: id, toolName: name, args, round });
const result = (sequence: number, id: string, name: string, value: unknown, round = sequence - 1) => event("tool.result", sequence, { toolCallId: id, toolName: name, result: value, durationMs: 100, round });

describe("trace-derived execution summary", () => {
  it("shows compaction budgets and protected skills without duplicating summary text", () => {
    const summary = buildAgentTraceSummary([event("context.compaction.completed", 1, { round: 6, beforeTokens: 60000, afterTokens: 14000, inputBudgetTokens: 80000, retainedSkillPaths: ["/skills/SKILL.md"], summary: "long continuation notes" })]);
    const markdown = renderAgentTraceSummary(summary, "run.jsonl");
    expect(markdown).toContain("60000 → 14000 tokens");
    expect(markdown).toContain("/skills/SKILL.md");
    expect(JSON.stringify(summary)).not.toContain("long continuation notes");
  });
  it("lists exact search results, reads, failures and report artifacts without copying full tool payloads", () => {
    const entries = [event("run.start", 1, { input: { text: "深度调研" } }),
      event("llm.request", 2, { round: 1, request: { messages: [{ content: "long prompt" }] } }),
      call(3, "search", "search_literature", { query: "coding environments", strategy: "offline_only" }),
      result(4, "search", "search_literature", { ok: true, backend: "local", items: [{ title: "Paper A", candidate_ref: "cand_1", identifier_display: "arXiv:1234" }, { title: "Paper B", candidate_ref: "cand_2" }] }),
      call(5, "read", "read_papers", { candidate_refs: ["cand_1", "cand_2"], focus: "setup" }),
      result(6, "read", "read_papers", { ok: true, status: "partial", items: [{ title: "Paper A", candidate_ref: "cand_1", status: "complete", evidence_level: "fulltext", digest_ref: "reading://digest/a", digest_file_path: "/tmp/digests/a.json", digest_cache: { unifiedStore: { status: "hit", reason: "compatible_digest" }, readerInvoked: false }, digest: { method: "large evidence" } }], failures: [{ title: "Paper B", error: "timeout" }] }),
      call(7, "report", "write_deep_research_report", {}),
      result(8, "report", "write_deep_research_report", { ok: true, status: "complete", title: "Report", report_path: "/report.md", report_artifact_ref: "reading://report", report_quality: "complete", reference_count: 1 }),
      event("run.end", 9, { durationMs: 900, result: { result: { status: "ok", iterations: 4 } } })];
    const summary = buildAgentTraceSummary(entries);
    expect(summary.status).toBe("ok");
    expect(summary.tools.map(t => t.name)).toEqual(["search_literature", "read_papers", "write_deep_research_report"]);
    expect(summary.tools[0]?.papers).toHaveLength(2);
    expect(summary.tools[1]?.failures).toEqual([{ title: "Paper B", error: "timeout" }]);
    expect(summary.papersRead).toMatchObject([{ title: "Paper A", identifier: "arXiv:1234", evidenceLevel: "fulltext" }]);
    expect(summary.reports[0]).toMatchObject({ path: "/report.md", references: 1 });
    expect(JSON.stringify(summary)).not.toContain("large evidence");
    const markdown = renderAgentTraceSummary(summary, "run.jsonl");
    expect(markdown).toContain("Paper B：timeout");
    expect(markdown).toContain("coding environments");
    expect(markdown).toContain("/report.md");
    expect(markdown).toContain("reading://digest/a");
    expect(markdown).toContain("[打开](</tmp/digests/a.json>)");
    expect(summary.papersRead[0]?.digestPath).toBe("/tmp/digests/a.json");
    expect(summary.papersRead[0]?.digestCache).toMatchObject({ unifiedStore: { status: "hit" }, readerInvoked: false });
    expect(markdown).toContain("统一 digest store：命中");
    expect(markdown).toContain("调用论文 reader：否");
  });

  it.each(["search_literature_offline", "search_literature_online"])("shows complete structured search arguments for %s", name => {
    const args = { query: "environment setup", search_queries: ["dependency resolution", "container builds"], top_k: 15,
      filters: { year_from: 2024, authors_include: ["Alice"], has_full_text: false },
      ...(name.endsWith("_offline") ? { mode: "semantic", search_scope: ["title", "abstract"], sort_by: "year", order: "asc" } : { keywords: ["agents"], sort: "latest", ingest: false, download: false }) };
    const summary = buildAgentTraceSummary([call(1, "search", name, args), result(2, "search", name, { status: "complete", candidates: [] })]);
    expect(summary.tools[0]?.args).toEqual(args);
    const markdown = renderAgentTraceSummary(summary, "run.jsonl");
    const parameters = markdown.match(/```json\n([\s\S]*?)\n```/u)?.[1];
    expect(JSON.parse(parameters!)).toEqual(args);
    expect(summary.tools[0]?.args).not.toHaveProperty("constraint_mode");
  });

  it("keeps a reader's exact digest navigation path in the summary", () => {
    const summary = buildAgentTraceSummary([call(1, "inspect", "read_reading_artifact", { artifact_ref: "reading://digests/a", path: "/sections/theorem/proof", start_offset: 0, end_offset: 8000 }), result(2, "inspect", "read_reading_artifact", { ok: true })]);
    expect(summary.tools[0]?.args).toMatchObject({ path: "/sections/theorem/proof", start_offset: 0, end_offset: 8000 });
    expect(renderAgentTraceSummary(summary, "trace.jsonl")).toContain("/sections/theorem/proof");
  });

  it("does not count discovered or skipped candidates as newly read papers and retains focus versions", () => {
    const entries = [call(1, "a", "search_literature", {}), result(2, "a", "search_literature", { items: [{ title: "Unread", candidate_ref: "cand_u" }] }),
      call(3, "b", "read_papers", { candidate_refs: ["cand_u"] }), result(4, "b", "read_papers", { skipped_already_read_count: 1, items: [] }),
      call(5, "c", "read_papers", { focus: "method" }), result(6, "c", "read_papers", { items: [{ title: "Read", candidate_ref: "cand_r", evidence_level: "abstract", status: "needs_fulltext" }] }),
      call(7, "d", "read_papers", { focus: "experiments" }), result(8, "d", "read_papers", { items: [{ title: "Read", candidate_ref: "cand_r", evidence_level: "fulltext", status: "complete" }] })];
    const summary = buildAgentTraceSummary(entries);
    expect(summary.papersRead).toHaveLength(1);
    expect(summary.tools[1]?.skippedAlreadyRead).toBe(1);
    expect(summary.tools[1]?.requestedPapers[0]?.title).toBe("Unread");
    expect(summary.tools[2]?.args.focus).toBe("method");
    expect(summary.tools[3]?.args.focus).toBe("experiments");
    expect(summary.status).toBe("running");
  });

  it("pairs repeated tool call IDs by round and reports model/run errors", () => {
    const entries = [call(1, "same", "read_papers", {}, 1), result(2, "same", "read_papers", { ok: false, error: "bad ref" }, 1),
      call(3, "same", "read_papers", {}, 2), result(4, "same", "read_papers", { ok: true, count: 0 }, 2),
      event("llm.error", 5, { error: "upstream timeout" }), event("run.error", 6, { error: "failed", durationMs: 1000 })];
    const summary = buildAgentTraceSummary(entries);
    expect(summary.tools.map(t => t.status)).toEqual(["failed", "completed"]);
    expect(summary.status).toBe("failed");
    expect(summary.errors).toHaveLength(2);
  });

  it("preserves remote business-error text instead of treating the transport wrapper as search success", () => {
    const summary = buildAgentTraceSummary([call(1, "web", "mcp__web_search__web_search", { query: "topic" }),
      result(2, "web", "mcp__web_search__web_search", { ok: true, structuredContent: { result: "搜索失败: ConnectError" } })]);
    expect(summary.tools[0]?.status).toBe("returned_text");
    expect(renderAgentTraceSummary(summary, "trace.jsonl")).toContain("搜索失败: ConnectError");
  });

  it("generates summary files from a running trace with an unfinished final line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trace-summary-"));
    try {
      const path = join(dir, "run.jsonl");
      await writeFile(path, JSON.stringify(event("run.start", 1, { input: { text: "query" } })) + '\n{"event":');
      const output = await writeAgentTraceSummary(path);
      expect(output.summary.incompleteLines).toBe(1);
      expect(output.summary.status).toBe("running");
      expect(await readFile(output.markdownPath, "utf8")).toContain("query");
      expect(JSON.parse(await readFile(output.jsonPath, "utf8")).schemaVersion).toBe("agent.trace.summary.v1");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
