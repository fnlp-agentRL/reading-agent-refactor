import { writeAgentTraceSummary } from "../packages/core/src/llm/agent-trace-summary.js";
const paths = process.argv.slice(2);
if (!paths.length) throw new Error("Usage: node --import tsx/esm scripts/agent-trace-summary.ts TRACE.jsonl [...TRACE.jsonl]");
for (const path of paths) {
  const result = await writeAgentTraceSummary(path);
  console.log(JSON.stringify({ jsonPath: result.jsonPath, markdownPath: result.markdownPath, status: result.summary.status, tools: result.summary.tools.length, papersRead: result.summary.papersRead.length }));
}
