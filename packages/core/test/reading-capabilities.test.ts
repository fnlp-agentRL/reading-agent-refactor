import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCapabilityService } from "../src/capabilities/capability-service.js";
import { createReadingState } from "../src/reading/orchestrator.js";
import { createReadingTodosTool } from "../src/reading/todos.js";
import { snapshotReadingState, restoreReadingState } from "../src/reading/session-state.js";

describe("Reading-only capabilities", () => {
  it("checks the allow-list against discovered tools and refreshes at the next listing", async () => {
    const root = await mkdtemp(join(tmpdir(), "reading-catalog-"));
    try {
      const create = async (name: string) => { await mkdir(join(root, name)); await writeFile(join(root, name, "TOOL.md"), `# ${name}\nTool description.`); };
      await create("allowed"); await create("private");
      const service = createCapabilityService({ profiles: [{ agentId: "reading", toolNames: ["allowed", "new"], toolRoots: [root] }] });
      expect(service.listTools("reading").map(tool => tool.name)).toEqual(["allowed"]);
      expect(service.isToolAllowed("reading", "private")).toBe(false);
      expect(service.isToolAllowed("reading", "new")).toBe(false);
      await create("new");
      expect(service.listTools("reading").map(tool => tool.name)).toEqual(["allowed", "new"]);
      expect(service.isToolAllowed("reading", "new")).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("persists todos in the same Reading state instead of a second memory subsystem", async () => {
    const state = createReadingState(); const tool = createReadingTodosTool(state);
    const result = await tool.handle({ call: { id: "todo", type: "function", function: { name: "write_todos", arguments: "{}" } }, args: { todos: [{ content: "Read evidence", status: "in_progress" }] }, context: { round: 1, messages: [] } });
    expect(result).toMatchObject({ type: "tool_result", content: { ok: true, todos: [{ summary: "Read evidence", status: "in_progress", scope: "session_memory" }] } });
    expect(restoreReadingState(JSON.parse(JSON.stringify(snapshotReadingState(state)))).todos).toEqual([{ content: "Read evidence", status: "in_progress" }]);
  });
});
