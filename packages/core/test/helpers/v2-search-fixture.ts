import { withAgentTrace } from "../../src/llm/agent-trace.js";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createCapabilityService, type CapabilityServiceOptions } from "../../src/capabilities/capability-service.js";
import type { ReadingServices } from "../../src/types.js";
import type { ReadingAgentBackend } from "../../src/reading/types.js";
import { runReadingOrchestrator as runOrchestrator, createReadingState, type ReadingState } from "../../src/reading/orchestrator.js";
import type { LlmMessage } from "../../src/llm/openai-compatible-client.js";

interface TestOptions { reading?: { maxRounds?: number }; services?: Partial<ReadingServices>; capabilities?: CapabilityServiceOptions }
interface TestEnvelope { traceId: string; sessionKey: string; message: { text?: string; [key: string]: unknown }; meta?: Record<string, unknown>; [key: string]: unknown }
/** Test-only DTO adapter around the same Reading loop used by HTTP chat. */
export function createRuntimeAgentEngine(options: TestOptions = {}) {
  const resources = fileURLToPath(new URL("../../../../resources/reading/", import.meta.url));
  const services: ReadingServices = { capabilities: createCapabilityService({ profiles: [{ agentId: "reading", skillRoots: [resources + "skills"], toolRoots: [resources + "tools"] }], ...options.capabilities }), jobs: { getJob: () => null }, ...options.services };
  if (services.reading && !services.reading.searchPapers) addSearchFixture(services.reading);
  const sessions = new Map<string, { state: ReadingState; messages: LlmMessage[] }>();
  return { async invokeAgent(input: { agentId: string; envelope: TestEnvelope; [key: string]: unknown }) {
    const envelope = input.envelope;
    let session = sessions.get(envelope.sessionKey);
    if (!session) { session = { state: createReadingState(), messages: [] }; sessions.set(envelope.sessionKey, session); }
    const runId = `run_${randomUUID()}`;
    const result = await withAgentTrace({ agentId: "reading", traceId: envelope.traceId, runId, sessionKey: envelope.sessionKey }, { text: envelope.message.text }, () => runOrchestrator({ context: { services, now: () => new Date() }, userText: envelope.message.text ?? "", sessionKey: envelope.sessionKey,
      senderOpenId: "fixture", chatId: envelope.sessionKey, chatType: "p2p", traceId: envelope.traceId, jobId: typeof envelope.meta?.jobId === "string" ? envelope.meta.jobId : runId,
      maxRounds: options.reading?.maxRounds ?? 30, sessionState: session.state, history: session.messages,
      onCheckpoint: async messages => { session!.messages = messages.filter(m => m.role !== "system"); } }));
    return { traceId: envelope.traceId, status: result.status, reply: { type: "text", content: result.replyText, attachments: result.detail?.attachments },
      meta: { agentId: "reading", agentKind: "reading", iterations: result.iterations, toolCalls: result.toolCalls, attachments: result.detail?.attachments, resultDetail: result.detail } };
  } };
}

function addSearchFixture(backend: ReadingAgentBackend) {
    let sequence = 0;
    const refs = new Map<string, string>();
    backend.searchPapers = async input => {
      const result = await backend.searchLiterature({
        query: input.query, topK: input.topK ?? 10, searchQueries: input.searchQueries,
        searchPolicy: input.online ? "online_only" : "offline_only", keywords: input.keywords,
        filters: input.filters ? { yearFrom: input.filters.year_from as number | undefined, yearTo: input.filters.year_to as number | undefined, categories: input.filters.categories as string[] | undefined } : undefined,
        discipline: input.discipline, sessionKey: "fixture"
      });
      return { raw: {}, run: {
        searchRunId: `search_run_${String(++sequence).padStart(4, "0")}`, createdAt: new Date().toISOString(), query: result.query,
        candidates: result.items.map(item => {
          if (!refs.has(item.candidateId)) refs.set(item.candidateId, `cand_${String(refs.size + 1).padStart(4, "0")}`);
          return { ...item, candidateRef: refs.get(item.candidateId)!, metadata: { ...item.metadata, candidate_id: item.candidateId } };
        }), perQuery: [{ query: result.query, backend: result.backend, status: "success", count: result.items.length }]
      } };
    };
 }

export function runReadingOrchestrator(input: Parameters<typeof runOrchestrator>[0]): ReturnType<typeof runOrchestrator> {
  const backend = input.context.services.reading;
  if (backend && !backend.searchPapers) addSearchFixture(backend);
  return runOrchestrator(input);
}
