import type { ToolLoopTool } from "../llm/tool-calling-runner.js";
import type { ReadingState } from "./orchestrator.js";
export interface ReadingTodo { content: string; status: "pending" | "in_progress" | "completed" }
/** Ordinary session-local planning state; no platform memory controller. */
export function createReadingTodosTool<TResult>(state: ReadingState): ToolLoopTool<TResult> {
  return {
    definition: { type: "function", function: { name: "write_todos", description: "Write or replace structured todos in this session's working memory.", parameters: {
      type: "object", additionalProperties: false, properties: { todos: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false,
        properties: { content: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "completed"] } }, required: ["content", "status"] } } }, required: ["todos"] } } },
    async handle({ args }) {
      const todos: ReadingTodo[] = [];
      for (const value of Array.isArray(args.todos) ? args.todos : []) {
        if (!value || typeof value !== "object") continue;
        const record = value as Record<string, unknown>;
        if (typeof record.content === "string" && record.content.trim() && ["pending", "in_progress", "completed"].includes(String(record.status))) todos.push({ content: record.content.trim(), status: record.status as ReadingTodo["status"] });
      }
      if (!todos.length) return { type: "tool_result", content: { ok: false, error: "todos_required" } };
      state.todos = todos;
      return { type: "tool_result", content: { ok: true, todos: todos.map(todo => ({ summary: todo.content, status: todo.status, scope: "session_memory" })) } };
    }
  };
}
