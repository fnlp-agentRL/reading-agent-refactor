import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline";

type Data = Record<string, unknown>;
export interface TraceSummaryEvent extends Data { event: string; payload?: unknown; }
function object(value: unknown): Data { return value && typeof value === "object" && !Array.isArray(value) ? value as Data : {}; }
function array(value: unknown): Data[] { return Array.isArray(value) ? value.map(object) : []; }
function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function number(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function isSearchTool(name: string): boolean { return /(?:^|__)(?:search_literature(?:_offline|_online)?|find_similar_papers|web_search|qdrant_search)$/u.test(name); }
export interface SummaryPaper {
  title: string;
  candidateRef?: string;
  identifier?: string;
  evidenceLevel?: string;
  status?: string;
  digestRef?: string;
  digestPath?: string;
  digestCache?: Data;
  digestSchema?: string;
  extractionStatus?: string;
  extractionWarnings?: string[];
  sectionCount?: number;
  evidenceCount?: number;
  sourceConversion?: Data;
}
export interface SummaryTool {
  name: string;
  round?: number;
  toolCallId: string;
  callSequence?: number;
  resultSequence?: number;
  args: Data;
  result?: Data;
  status: string;
  durationMs?: number;
  error?: string;
  papers: SummaryPaper[];
  requestedPapers: SummaryPaper[];
  failures: Data[];
  skippedAlreadyRead: number;
  resultNote?: string;
  links?: Array<{ title: string; url: string }>;
}
export interface AgentTraceSummary {
  schemaVersion: "agent.trace.summary.v1";
  traceId?: string;
  runId?: string;
  jobId?: string;
  query: string;
  status: string;
  durationMs?: number;
  rounds: number;
  modelCalls: number;
  tools: SummaryTool[];
  papersRead: SummaryPaper[];
  reports: Data[];
  errors: Data[];
  contextCompactions: Data[];
  incompleteLines: number;
}
/** Pure projection of recorded facts; does not query papers, call models or alter agent execution. */
export function buildAgentTraceSummary(events: TraceSummaryEvent[], incompleteLines = 0): AgentTraceSummary {
  const first = events[0] ?? { event: "" };
  const summary: AgentTraceSummary = { schemaVersion: "agent.trace.summary.v1", traceId: text(first.traceId) || undefined,
    runId: text(first.runId) || undefined, jobId: text(first.jobId) || undefined, query: "", status: "running",
    rounds: 0, modelCalls: 0, tools: [], papersRead: [], reports: [], errors: [], contextCompactions: [], incompleteLines };
  const byCall = new Map<string, SummaryTool>();
  const known = new Map<string, SummaryPaper>();
  const read = new Map<string, SummaryPaper>();
  for (const event of events) {
    const data = object(event.payload);
    const round = number(data.round);
    const key = `${round ?? ""}:${text(data.toolCallId)}`;
    if (event.event === "run.start") {
      const input = object(data.input);
      summary.query = text(input.text) || text(object(input.content).text) || text(data.input);
    } else if (event.event === "run.end") {
      const result = object(data.result);
      const outcome = object(result.result);
      summary.status = text(outcome.status) || text(result.status) || "completed";
      summary.durationMs = number(data.durationMs);
      summary.rounds = Math.max(summary.rounds, number(outcome.iterations) ?? 0);
    } else if (event.event === "run.error") {
      summary.status = "failed";
      summary.durationMs = number(data.durationMs);
      summary.errors.push({ event: event.event, error: data.error, sequence: event.sequence });
    } else if (event.event === "llm.request") {
      summary.modelCalls++;
      if (!data.parentToolCallId) summary.rounds = Math.max(summary.rounds, round ?? 0);
    } else if (event.event.startsWith("context.compaction.")) {
      const { summary: _summary, ...metrics } = data;
      summary.contextCompactions.push({ event: event.event, sequence: event.sequence, ...metrics });
    } else if (event.event === "llm.error") {
      summary.errors.push({ event: event.event, error: data.error, callSite: data.callSite, round, sequence: event.sequence });
    } else if (event.event === "tool.call") {
      const tool: SummaryTool = { name: text(data.toolName), round, toolCallId: text(data.toolCallId), callSequence: number(event.sequence),
        args: isSearchTool(text(data.toolName)) ? object(data.args) : Object.fromEntries(Object.entries(object(data.args)).filter(([field]) => ["query", "strategy", "intent", "top_k", "candidate_refs", "search_run_id", "focus", "read_return_mode", "require_fulltext", "cache_policy", "title", "language", "evidence_artifact_refs", "resume_report_run_id", "url", "job_id", "seed_candidate_ref", "file_path", "pattern", "cwd", "artifact_ref", "section", "path", "start_offset", "end_offset"].includes(field))), status: "running", papers: [], requestedPapers: [], failures: [], skippedAlreadyRead: 0 };
      if (tool.name === "read_papers" && Array.isArray(tool.args.candidate_refs)) tool.requestedPapers = tool.args.candidate_refs.map(ref => {
        const candidateRef = text(ref).replace(/^candidate:\/\/(?=cand_)/u, "");
        return known.get(candidateRef) ?? { title: "未记录标题", candidateRef };
      });
      summary.tools.push(tool); byCall.set(key, tool);
    } else if (event.event === "tool.result" || event.event === "tool.error") {
      const tool = byCall.get(key);
      if (!tool) { summary.errors.push({ event: "unmatched_tool_result", toolCallId: data.toolCallId, sequence: event.sequence }); continue; }
      const result = object(data.result);
      tool.result = Object.fromEntries(["ok", "status", "backend", "count", "completed", "failed", "fulltext_count", "abstract_only_count", "needs_fulltext_count", "skipped_already_read_count"].filter(field => result[field] !== undefined).map(field => [field, result[field]]));
      tool.resultSequence = number(event.sequence);
      tool.durationMs = number(data.durationMs);
      tool.error = text(data.error) || text(result.error) || undefined;
      tool.status = event.event === "tool.error" || result.ok === false || ["failed", "error"].includes(text(result.status)) || (Boolean(result.error) && result.ok !== true)
        ? "failed" : ["partial", "partial_candidate_ref_resolution"].includes(text(result.status)) || result.report_quality === "partial" ? "partial" : "completed";
      const remote = object(result.structuredContent);
      const remoteValue = remote.result;
      if (typeof remoteValue === "string") {
        tool.resultNote = remoteValue.length > 1500 ? remoteValue.slice(0, 1500) + "…（完整内容见 trace）" : remoteValue;
        if (tool.status === "completed") tool.status = "returned_text";
      }
      const remoteRows = array(remote.results ?? object(remoteValue).results ?? result.results);
      if (tool.name === "web_search" || tool.name.endsWith("__web_search")) tool.links = remoteRows.map(row => ({ title: text(row.title), url: text(row.url) })).filter(link => link.title || link.url);
      tool.skippedAlreadyRead = number(result.skipped_already_read_count) ?? 0;
      tool.failures = array(result.failures);
      const isSearch = /^search_literature(?:_offline|_online)?$/u.test(tool.name) || tool.name === "find_similar_papers";
      if (isSearch || tool.name === "read_papers") {
        const rows = Array.isArray(result.items) ? array(result.items) : array(result.candidates ?? result.papers);
        tool.papers = rows.map(row => {
          const candidateRef = text(row.candidate_ref) || text(row.candidate_id);
          const previous = known.get(candidateRef) ?? known.get(candidateRef.replace(/^candidate:\/\//u, ""));
          return { title: text(row.title) || previous?.title || "未记录标题", candidateRef: candidateRef || undefined,
            identifier: text(row.identifier_display) || text(row.arxiv_id) || text(row.paper_id) || text(row.doi) || previous?.identifier,
            evidenceLevel: text(row.evidence_level) || undefined, status: text(row.status) || undefined,
            digestRef: text(row.digest_ref) || undefined, digestPath: text(row.digest_file_path) || undefined,
            digestCache: row.digest_cache ? object(row.digest_cache) : undefined,
            digestSchema: text(row.digest_schema) || undefined, extractionStatus: text(object(row.extraction).status) || undefined,
            extractionWarnings: Array.isArray(object(row.extraction).warnings) ? object(row.extraction).warnings as string[] : undefined,
            sectionCount: Array.isArray(row.outline) ? row.outline.length : undefined, evidenceCount: number(row.evidence_count),
            sourceConversion: row.source_conversion ? object(row.source_conversion) : undefined };
        });
        if (isSearch) {
          for (const paper of tool.papers) if (paper.candidateRef) known.set(paper.candidateRef, paper);
        }
        if (tool.name === "read_papers") for (const paper of tool.papers) {
          if (!["failed", "error"].includes(paper.status ?? "")) read.set(paper.identifier || paper.candidateRef || paper.title, paper);
        }
      }
      if (tool.name === "write_deep_research_report") summary.reports.push({ status: tool.status, path: result.report_path ?? array(result.attachments)[0]?.filePath,
        artifactRef: result.report_artifact_ref, reportRunId: result.report_run_id, title: result.title ?? tool.args.title, characters: result.report_markdown_chars, quality: result.report_quality,
        generationMode: result.generation_mode, references: result.reference_count, persistenceStatus: result.persistence_status, error: tool.error });
    }
  }
  summary.papersRead = [...read.values()];
  return summary;
}
function cacheDescription(cache: Data | undefined): string {
  if (!cache) return "未记录";
  const labels: Record<string, string> = { hit: "命中", miss: "未命中", bypassed: "绕过", unavailable: "不可用" };
  const layer = (value: unknown) => { const observation = object(value); return `${labels[text(observation.status)] || "未记录"}（${text(observation.reason)}）${observation.path ? `；缓存文件：${text(observation.path)}` : ""}`; };
  return `统一 digest store：${layer(cache.unifiedStore)}；Markdown digest 缓存：${cache.markdownSidecar ? layer(cache.markdownSidecar) : "未进入"}；调用论文 reader：${cache.readerInvoked === true ? "是" : "否"}`;
}
function cell(value: unknown): string { return String(value ?? "未记录").replace(/\r?\n/gu, " ").replace(/\|/gu, "\\|"); }
export function renderAgentTraceSummary(summary: AgentTraceSummary, tracePath: string): string {
  const lines = ["# 执行简报", "", `任务：${summary.query || "未记录"}`, "", `状态：${summary.status}；耗时：${summary.durationMs === undefined ? "未记录" : `${(summary.durationMs / 1000).toFixed(1)} 秒`}；轮次：${summary.rounds}；模型调用：${summary.modelCalls}；工具调用：${summary.tools.length}`, "",
    `Trace：\`${tracePath}\``, `Job：\`${summary.jobId || "未记录"}\``, "", "## 工具调用链", "", "| 序号 | 轮次 | 工具 | 状态 | 耗时 | 原始事件序号 |", "|---|---|---|---|---|---|"];
  const searches = summary.tools.filter(tool => /^search_literature(?:_offline|_online)?$/u.test(tool.name) || tool.name === "find_similar_papers");
  const discovered = new Set(searches.flatMap(tool => tool.papers.map(paper => paper.identifier || paper.candidateRef || paper.title)));
  lines.splice(5, 0, "", `文献检索：${searches.length} 次，返回 ${searches.reduce((count, tool) => count + tool.papers.length, 0)} 条，去重 ${discovered.size} 篇；取得阅读结果：${summary.papersRead.length} 篇；artifact 回读：${summary.tools.filter(tool => tool.name === "read_reading_artifact").length} 次；失败调用：${summary.tools.filter(tool => tool.status === "failed").length} 次。`);
  summary.tools.forEach((tool, index) => lines.push(`| ${index + 1} | ${tool.round ?? "?"} | ${cell(tool.name)} | ${tool.status} | ${tool.durationMs === undefined ? "未记录" : `${(tool.durationMs / 1000).toFixed(1)}s`} | ${tool.callSequence ?? "?"} → ${tool.resultSequence ?? "待完成"} |`));
  for (const [index, tool] of summary.tools.entries()) {
    lines.push("", `## ${index + 1}. ${tool.name}`, "");
    if (isSearchTool(tool.name)) lines.push("调用参数（原样；未传字段使用工具默认值）：", "", "```json", JSON.stringify(tool.args, null, 2), "```", "");
    if (tool.args.query) lines.push(`${tool.name === "read_reading_artifact" ? "产物内查找" : "检索"}：${cell(tool.args.query)}`);
    if (tool.args.artifact_ref) lines.push(`产物：\`${cell(tool.args.artifact_ref)}\`；字段：${cell(tool.args.path ?? tool.args.section ?? "完整选择")}。`);
    if (tool.args.strategy || tool.name.includes("_offline") || tool.name.includes("_online")) lines.push(`策略：${cell(tool.args.strategy || (tool.name.endsWith("_offline") ? "offline_only" : "online_only"))}`);
    if (tool.args.file_path) lines.push(`文件：\`${cell(tool.args.file_path)}\``);
    if (tool.args.url) lines.push(`URL：${cell(tool.args.url)}`);
    if (tool.resultNote) lines.push(`返回信息：${cell(tool.resultNote)}`);
    if (tool.links?.length) lines.push(...tool.links.map(link => `- ${cell(link.title)}：${cell(link.url)}`));
    if (tool.result?.backend) lines.push(`后端：${cell(tool.result.backend)}`);
    if (tool.name === "read_papers") {
      lines.push(`Focus：${cell(tool.args.focus || "默认阅读")}`);
      if (tool.requestedPapers.length) lines.push(`请求阅读：${tool.requestedPapers.map(paper => `${cell(paper.title)} [${cell(paper.candidateRef)}]`).join("、")}（请求不等于已完成）。`);
      if (tool.args.search_run_id) lines.push(`选择来源：${cell(tool.args.search_run_id)}；top_k：${cell(tool.args.top_k || "使用工具默认值")}。`);
    }
    if (tool.papers.length) {
      lines.push("", "| 论文 | 候选句柄 | 标识 | 证据级别 / 状态 |", "|---|---|---|---|");
      for (const paper of tool.papers) lines.push(`| ${cell(paper.title)} | ${cell(paper.candidateRef)} | ${cell(paper.identifier)} | ${cell(paper.evidenceLevel || "未记录")} / ${cell(paper.status || "未记录")} |`);
    } else if (/search_literature|find_similar_papers/u.test(tool.name)) lines.push("返回论文：未记录或为空。");
    if (tool.skippedAlreadyRead) lines.push(`跳过本轮已读论文：${tool.skippedAlreadyRead} 篇（不计为新增阅读）。`);
    if (tool.failures.length) lines.push("", "阅读失败：", ...tool.failures.map(failure => `- ${cell(failure.title || failure.candidate_id)}：${cell(failure.error)}；缓存：${cell(cacheDescription(failure.digest_cache ? object(failure.digest_cache) : undefined))}`));
    if (tool.error) lines.push(`错误：${cell(tool.error)}`);
    if (tool.name === "read_papers") for (const paper of tool.papers) {
      lines.push(`- ${cell(paper.title)} 缓存：${cell(cacheDescription(paper.digestCache))}`);
      if (paper.digestRef) lines.push(`- ${cell(paper.title)} digest：\`${paper.digestRef}\``);
      if (paper.digestSchema) lines.push(`  Digest：${cell(paper.digestSchema)}；提取：${cell(paper.extractionStatus)}；章节：${cell(paper.sectionCount)}；证据条目：${cell(paper.evidenceCount)}。`);
      if (paper.sourceConversion) lines.push(`  全文准备：${cell(paper.sourceConversion.method)}；转换质量：${cell(paper.sourceConversion.quality)}；Markdown：\`${cell(paper.sourceConversion.markdown_path)}\`。`);
      if (paper.extractionWarnings?.length) lines.push(`  提取警告：${paper.extractionWarnings.slice(0, 8).map(cell).join("；") + (paper.extractionWarnings.length > 8 ? `；共 ${paper.extractionWarnings.length} 条，完整内容见原始 trace` : "")}`);
      if (paper.digestPath) lines.push(`  本机 JSON：[打开](<${paper.digestPath}>)（路径：\`${paper.digestPath}\`；digest 内容位于 payload 字段）。`);
    }
  }
  lines.push("", "## 阅读与交付", "", `取得阅读结果：${summary.papersRead.length} 篇（按标识去重；具体阅读版本见上面的每次调用）。缓存字段仅指 digest 缓存，不代表 PDF/Markdown 下载缓存。`);
  for (const paper of summary.papersRead) lines.push(`- ${cell(paper.title)}：${cell(paper.evidenceLevel)} / ${cell(paper.status)}`);
  if (!summary.reports.length) lines.push("报告工具：未调用。");
  for (const report of summary.reports) lines.push(`- 报告：${cell(report.title)}；状态：${cell(report.status)}；质量：${cell(report.quality)}；参考文献：${cell(report.references)}`, `  路径：\`${report.path || "未记录"}\`；产物：\`${report.artifactRef || "未记录"}\``);
  if (summary.contextCompactions.length) {
    lines.push("", "## 上下文压缩", "", "完整压缩提示和模型摘要见原始 trace 的 context_compaction 模型调用与 context.compaction.completed 事件。", "");
    for (const entry of summary.contextCompactions) lines.push(`- 事件 ${cell(entry.sequence)}，轮次 ${cell(entry.round)}：${cell(entry.event)}；输入估算 ${cell(entry.beforeTokens)} → ${cell(entry.afterTokens)} tokens；预算 ${cell(entry.inputBudgetTokens)}；保留 skill：${cell(entry.retainedSkillPaths)}${entry.error ? `；错误：${cell(entry.error)}` : ""}`);
  }
  if (summary.errors.length) lines.push("", "## 模型或运行错误", "", ...summary.errors.map(error => `- 事件 ${cell(error.sequence)}：${cell(error.event)}：${cell(error.error || error.toolCallId)}`));
  lines.push("", "说明：简报仅从通用 trace 提取事实，不参与 Agent 编排；completed 仅表示工具调用已返回，业务结果见对应内容；returned_text 表示需查看外部服务文本。没有记录的缓存命中等内部状态不作推断。", "");
  return lines.join("\n");
}
/** Supports historical traces and snapshots of a running trace; malformed/unfinished lines are counted, not fabricated. */
export async function writeAgentTraceSummary(tracePath: string): Promise<{ jsonPath: string; markdownPath: string; summary: AgentTraceSummary }> {
  const events: TraceSummaryEvent[] = [];
  let incompleteLines = 0;
  const reader = createInterface({ input: createReadStream(tracePath), crlfDelay: Infinity });
  for await (const line of reader) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as TraceSummaryEvent;
      // Keep only small model-call metadata; full prompts remain solely in the source trace.
      if (event.event === "llm.request" || event.event === "llm.output") events.push({ ...event, payload: { round: object(event.payload).round, parentToolCallId: object(event.payload).parentToolCallId } });
      else events.push(event);
    } catch { incompleteLines++; }
  }
  const summary = buildAgentTraceSummary(events, incompleteLines);
  const prefix = tracePath.replace(/\.jsonl$/u, "");
  const jsonPath = `${prefix}.summary.json`;
  const markdownPath = `${prefix}.summary.md`;
  await writeFile(jsonPath, JSON.stringify(summary, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await writeFile(markdownPath, renderAgentTraceSummary(summary, basename(tracePath)), { encoding: "utf8", mode: 0o600 });
  return { jsonPath, markdownPath, summary };
}
