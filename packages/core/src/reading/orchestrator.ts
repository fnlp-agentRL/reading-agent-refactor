import { LEGACY_WORKSPACE_ENV, LEGACY_AGENT_IDENTITY } from "../compat/legacy-environment.js";
import { hasReaderFailure, isCompleteReading, digestManifest, isCurrentResearchDigest, mergePaperMetadata, normalizeResearchNotes, publicResearchDigest } from "./digest-v2.js";
import type { ReadingPaperCacheTrace } from "./types.js";
import { executeV2Search, v2SearchToolDefinitions } from "./v2-search/tools.js";
import type { AgentTurnContext, AgentTurnResult, AttachmentRef } from "../types.js";
import { createHash,randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createReadingTodosTool, type ReadingTodo } from "./todos.js";
import { getAgentTraceFilePath } from "../llm/agent-trace.js";
import type { LlmMessage } from "../llm/openai-compatible-client.js";

import { buildAgentSystemPrompt,type PromptSection } from "../llm/prompt-assembly.js";
import { runToolCallingLoop, type ToolLoopTool } from "../llm/tool-calling-runner.js";
import type { ReadingServices } from "../types.js";
import { selectReadingArtifactContent } from "./artifact-reader.js";
import { classifyPaperEvidence } from "./default-backend.js";
import { normalizeDigestKey,normalizeFocus,type ReadingDigestArtifactStore } from "./digest-artifact-contract.js";
import { getDefaultReadingDigestArtifactStore } from "./reading-artifact-store.js";
import { listSessionCandidates,resolveSessionPaper } from "./session-papers.js";
import {
buildPaperReadFailure,
runPaperReaderSubAgent,
runSummarySubAgent,
type ReadingPaperReaderJobState
} from "./sub-agents.js";
import { describeReadingTool } from "./tool-contracts.js";
import { loadReadingToolManifests,resolveToolDefinition } from "./tool-manifest.js";
import type {
ReadingCitationCheckSummary,
ReadingDeepResearchReport,
ReadingPaperCandidate,
ReadingPaperDigest,
ReadingPaperFailure,
ReadingSearchHistoryEntry,
ReadingSourceMode,
ReadingSummary
} from "./types.js";

function nowIso(): string {
  return new Date().toISOString();
}

export interface RunReadingOrchestratorInput {
  sessionState?: ReadingState;
  history?: LlmMessage[];
  signal?: AbortSignal;
  onCheckpoint?: (messages: LlmMessage[], state: ReadingState) => Promise<void>;
  context: AgentTurnContext<ReadingServices>;
  userText: string;
  currentMessageContext?: string;
  hasCurrentMessageAttachments?: boolean;
  maxRounds?: number;
  sessionKey: string;
  senderOpenId: string;
  accountId?: string;
  chatId: string;
  chatType: "p2p" | "group";
  threadId?: string | null;
  projectId?: string;
  receivedAt?: string;
  snapshotAtTurnId?: string;
  traceId?: string;
  invocationId?: string;
  parentAgentId?: string;
  delegationId?: string;
  jobId?: string;
}

export interface ReadingState {
  todos?: ReadingTodo[];
  sourceMode: ReadingSourceMode;
  searchItems: ReadingPaperCandidate[];
  candidateRegistry: Map<string, ReadingPaperCandidate>;
  candidateRefsByKey: Map<string, string>;
  searchRuns: Map<string, string[]>;
  latestSearchRunId?: string;
  nextSearchRunSequence: number;
  paperDigests: ReadingPaperDigest[];
  lastReadFailures: ReadingPaperFailure[];
  summary: ReadingSummary | null;
  deepResearchReport: ReadingDeepResearchReport | null;
  reportPersistenceStatus?: "success" | "failed" | "skipped";
  reportPersistenceError?: string;
  searchAttemptCount: number;
  successfulSearchCount: number;
  searchHistory: ReadingSearchHistoryEntry[];
  completedReadRequests: Set<string>;
}

export function createReadingState(): ReadingState {
  return {
    sourceMode: "arxiv", searchItems: [], candidateRegistry: new Map(), candidateRefsByKey: new Map(),
    searchRuns: new Map(), nextSearchRunSequence: 1, paperDigests: [], lastReadFailures: [],
    summary: null, deepResearchReport: null, searchAttemptCount: 0, successfulSearchCount: 0,
    searchHistory: [], completedReadRequests: new Set()
  };
}

interface ReplyResult extends AgentTurnResult {
  fromDirectModelReply?: boolean;
}

type ReadingBackend = NonNullable<ReadingServices["reading"]>;

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => asString(item)).filter((item) => item.length > 0);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asRawString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(Math.max(Math.trunc(value), min), max);
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) {
      return Math.min(Math.max(parsed, min), max);
    }
  }
  return fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) {
      return true;
    }
    if (["0", "false", "no", "off"].includes(normalized)) {
      return false;
    }
  }
  return fallback;
}

function getReadPaperTimeoutMs(): number {
  const raw = process.env.READING_READ_PAPER_TIMEOUT_S?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  const seconds = Number.isFinite(parsed) ? parsed : 300;
  return Math.max(1, seconds) * 1000;
}

function getReadPapersDefaultTopK(): number {
  return 20;
}

async function mapWithConcurrency<T, TResult>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<TResult>
): Promise<Array<PromiseSettledResult<TResult>>> {
  const normalizedConcurrency = Math.max(1, Math.min(concurrency, items.length || 1));
  const results: Array<PromiseSettledResult<TResult>> = new Array(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      try {
        const value = await worker(items[currentIndex]!, currentIndex);
        results[currentIndex] = {
          status: "fulfilled",
          value
        };
      } catch (error) {
        results[currentIndex] = {
          status: "rejected",
          reason: error
        };
      }
    }
  };

  await Promise.all(new Array(normalizedConcurrency).fill(null).map(() => runWorker()));
  return results;
}

function candidateReadPriority(candidate: ReadingPaperCandidate): number {
  const metadata = candidate.metadata ?? {};
  const hasArtifactPath = [
    metadata.markdown_path,
    metadata.markdownPath,
    metadata.structured_path,
    metadata.structuredPath
  ].some((value) => typeof value === "string" && value.trim().length > 0);
  const hasFullTextFlag = metadata.hasFullText === true || metadata.metadataHasFullText === true;
  return (hasArtifactPath ? 8 : 0) + (hasFullTextFlag ? 4 : 0) + (candidate.pdfPath?.trim() ? 2 : 0) + (candidate.abstract?.trim() ? 1 : 0);
}

export async function readCandidatesWithPolicy(input: {
  backend: NonNullable<ReadingServices["reading"]>;
  llm?: ReadingServices["llm"];
  candidates: ReadingPaperCandidate[];
  sessionKey: string;
  projectId?: string;
  traceId?: string;
  jobState?: ReadingPaperReaderJobState;
  digestArtifactStore?: ReadingDigestArtifactStore;
  focus?: string;
  readingPrompt?: string;
  extractionSchema?: Record<string, unknown>;
  cachePolicy?: "auto" | "prefer" | "refresh" | "none" | "persistent";
  maxConcurrency?: number;
  requireFulltext?: boolean;
}): Promise<{
  digests: ReadingPaperDigest[];
  failures: ReadingPaperFailure[];
  timeoutCount: number;
  readRunArtifactRef?: string;
  digestArtifactRefs: Array<string | undefined>;
  cacheObservations: Array<{ candidateId: string; cache: ReadingPaperCacheTrace }>;
}> {
  const timeoutMs = getReadPaperTimeoutMs();
  const candidates =
    process.env.READING_AGENT_FULLTEXT_FIRST === "true"
      ? [...input.candidates].sort((left, right) => candidateReadPriority(right) - candidateReadPriority(left))
      : input.candidates;
  const store = input.digestArtifactStore ??
    (process.env.READING_AGENT_UNIFIED_DIGEST_ARTIFACTS === "true" ? getDefaultReadingDigestArtifactStore() : undefined);
  const policy = input.cachePolicy ?? "auto";
  if (policy === "persistent" && store?.persistence !== "durable") throw new Error("persistent_digest_store_required");
  const useCache = policy !== "none" && policy !== "refresh";
  const concurrency = input.maxConcurrency === undefined
    ? candidates.length
    : asInteger(input.maxConcurrency, candidates.length, 1, Number.MAX_SAFE_INTEGER);
  const cacheObservations = new Map<string, ReadingPaperCacheTrace>();
  const settled = await mapWithConcurrency(candidates, concurrency, async (candidate) => {
    // Bibliographic read only: no new searches, acquisition, or digest model call.
    if (input.backend.getPaperMetadata && (!Array.isArray(candidate.metadata?.authors) || !candidate.metadata?.authors.length || !candidate.metadata?.year)) {
      try {
        const metadata = await input.backend.getPaperMetadata(candidate);
        if (metadata.status !== "error" && metadata.status !== "failed") candidate = { ...candidate, metadata: { ...Object.fromEntries(Object.entries(metadata).filter(([key, value]) => ["authors", "year", "published_at", "venue", "doi"].includes(key) && value !== undefined && value !== null)), ...Object.fromEntries(Object.entries(candidate.metadata ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== "" && (!Array.isArray(value) || value.length > 0))) } };
      } catch { /* Preserve unknown metadata rather than inventing a bibliography. */ }
    }
    const key = normalizeDigestKey({ paperEntity: getPaperEntity(candidate), focus: input.focus });
    const reusableDigest = !input.readingPrompt && !input.extractionSchema;
    const cache: ReadingPaperCacheTrace = {
      unifiedStore: !store ? { status: "unavailable", reason: "store_not_configured" }
        : !useCache ? { status: "bypassed", reason: `policy_${policy}` }
        : !reusableDigest ? { status: "bypassed", reason: "custom_reading" }
        : { status: "miss", reason: "not_found" },
      readerInvoked: false
    };
    cacheObservations.set(candidate.candidateId, cache);
    if (store && reusableDigest && useCache) {
      cache.unifiedStore = { status: "unavailable", reason: "lookup_not_completed" };
      const cached = await store.getDigest(key);
      cache.unifiedStore = { status: "miss", reason: "not_found" };
      let sourceMatches = true;
      const cachedPaper = cached?.digest as ReadingPaperDigest | undefined;
      const cachedMarkdownPath = asString(cachedPaper?.artifacts?.markdown_path ?? cachedPaper?.artifacts?.markdownPath);
      if (input.llm && cachedPaper?.extraction?.fulltext_hash && cachedMarkdownPath) {
        try { sourceMatches = createHash("sha256").update(await readFile(cachedMarkdownPath, "utf8")).digest("hex") === cachedPaper.extraction.fulltext_hash; }
        catch { sourceMatches = false; }
      }
      if (cached?.digest && typeof cached.digest === "object" && sourceMatches && !hasReaderFailure(cached.digest as ReadingPaperDigest) && (!input.llm || isCurrentResearchDigest(cached.digest as ReadingPaperDigest)) && (!key.focus || (cached.digest as ReadingPaperDigest).artifacts?.reading_focus === key.focus) && (!input.requireFulltext || classifyPaperEvidence(cached.digest as ReadingPaperDigest) === "fulltext")) {
        cache.unifiedStore = { status: "hit", reason: "compatible_digest" };
        const cachedDigest = mergePaperMetadata(cached.digest as ReadingPaperDigest, candidate);
        const oldMetadata = cached.digest as ReadingPaperDigest;
        if ((!oldMetadata.authors?.length && cachedDigest.authors?.length) || (!oldMetadata.year && cachedDigest.year) || (!oldMetadata.venue && cachedDigest.venue)) {
          await store.putDigest({ key, digest: cachedDigest, createdAt: cached.createdAt });
        }
        await store.linkSession({
          sessionId: input.sessionKey,
          artifactRef: cached.artifactRef,
          kind: "digest",
          paperEntity: key.paperEntity,
          focus: key.focus
        });
        return {
          digest: {
            ...mergePaperMetadata(cachedDigest, candidate),
            candidateId: candidate.candidateId,
            title: candidate.title || cachedDigest.title,
            paperId: candidate.paperId ?? cachedDigest.paperId,
            arxivId: candidate.arxivId ?? cachedDigest.arxivId,
            doi: candidate.doi ?? cachedDigest.doi,
            updatedAt: nowIso(),
            artifacts: { ...cachedDigest.artifacts, reading_focus: key.focus,
              reading_request_key: readingRequestKey(candidate, input.focus, input.readingPrompt, input.extractionSchema, input.requireFulltext) }
          },
          artifactRef: cached.artifactRef
        };
      }
      if (cached) cache.unifiedStore = { status: "miss", reason: sourceMatches ? "incompatible_extraction_version_quality_focus_or_evidence" : "source_changed_or_unavailable" };
    }

    cache.readerInvoked = true;
    const readerCandidate = {
      ...candidate,
      metadata: {
        ...(candidate.metadata ?? {}),
        reading_focus: key.focus,
        digest_cache_policy: policy,
        require_fulltext: input.requireFulltext ?? false,
        ...(input.readingPrompt ? { reading_prompt: input.readingPrompt } : {}),
        ...(input.extractionSchema ? { extraction_schema: input.extractionSchema } : {})
      }
    };
    const readDigest = await runPaperReaderSubAgent({
      onDigestCache: observation => { cache.markdownSidecar = observation; },
      backend: input.backend,
      llm: input.llm ?? undefined,
      candidate: readerCandidate,
      sessionKey: input.sessionKey,
      projectId: input.projectId,
      traceId: input.traceId,
      timeoutMs,
      jobState: input.jobState
    });
    const digest: ReadingPaperDigest = {
      ...mergePaperMetadata(readDigest, candidate),
      candidateId: candidate.candidateId,
      artifacts: { ...readDigest.artifacts, reading_focus: key.focus,
        reading_request_key: readingRequestKey(candidate, input.focus, input.readingPrompt, input.extractionSchema, input.requireFulltext) }
    };
    if (!digest.schema_version) Object.assign(digest, normalizeResearchNotes(null, digest, { text: "", warning: "no_fulltext_extraction" }));
    if (!store) {
      return { digest, artifactRef: undefined };
    }
    let digestForStorage = digest;
    const artifactRecord = digest.artifacts && typeof digest.artifacts === "object"
      ? digest.artifacts as Record<string, unknown>
      : {};
    const markdownPath = asString(artifactRecord.markdown_path ?? artifactRecord.markdownPath);
    if (markdownPath) {
      try {
        const markdown = await readFile(markdownPath, "utf8");
        const fulltextRef = `reading://fulltext/${createHash("sha256").update(markdownPath).digest("hex")}`;
        await store.putArtifact({
          artifactRef: fulltextRef,
          kind: "fulltext",
          paperEntity: key.paperEntity,
          focus: key.focus,
          payload: markdown
        });
        digestForStorage = {
          ...digest,
          artifacts: {
            ...artifactRecord,
            fulltext_ref: fulltextRef,
            fulltext_chars: markdown.length
          }
        };
      } catch {
        // Keep the digest usable when the reader only returned a path.
      }
    }
    const stored = reusableDigest && policy !== "none" && !hasReaderFailure(digestForStorage) && (!input.llm || isCurrentResearchDigest(digestForStorage))
      ? await store.putDigest({ key, digest: digestForStorage })
      : await store.putArtifact({
        kind: "digest",
        paperEntity: key.paperEntity,
        focus: key.focus,
        payload: digestForStorage
      });
    await store.linkSession({
      sessionId: input.sessionKey,
      artifactRef: stored.artifactRef,
      kind: "digest",
      paperEntity: key.paperEntity,
      focus: key.focus
    });
    return { digest: digestForStorage, artifactRef: stored.artifactRef };
  });

  const digests: ReadingPaperDigest[] = [];
  const failures: ReadingPaperFailure[] = [];
  const digestArtifactRefs: Array<string | undefined> = [];
  let timeoutCount = 0;

  settled.forEach((result, index) => {
    if (result.status === "fulfilled") {
      digests.push(result.value.digest);
      digestArtifactRefs.push(result.value.artifactRef);
      return;
    }
    const failure = buildPaperReadFailure({
      candidate: candidates[index]!,
      error: result.reason,
      durationMs: timeoutMs
    });
    failures.push(failure);
    if (failure.timeout) {
      timeoutCount += 1;
    }
  });

  const readRunArtifact = store && digestArtifactRefs.length > 0
    ? await store.putArtifact({
      kind: "read_run",
      readRunId: `read_${input.traceId ?? Date.now()}`,
      payload: {
        session_id: input.sessionKey,
        paper_entities: candidates.map(getPaperEntity),
        digest_refs: digestArtifactRefs.filter(Boolean),
        papers: digests.map((digest, index) => ({ title: digest.title, digest_ref: digestArtifactRefs[index],
          ...(digestArtifactRefs[index] && store.getArtifactFilePath ? { digest_file_path: store.getArtifactFilePath(digestArtifactRefs[index]!) } : {}),
          ...digestManifest(digest) })),
        focus: input.focus?.trim() ?? ""
      }
    })
    : undefined;
  if (readRunArtifact && store) {
    await store.linkSession({
      sessionId: input.sessionKey,
      artifactRef: readRunArtifact.artifactRef,
      kind: "read_run"
    });
  }

  return {
    digests,
    failures,
    timeoutCount,
    digestArtifactRefs,
    cacheObservations: [...cacheObservations].map(([candidateId, cache]) => ({ candidateId, cache })),
    ...(readRunArtifact ? { readRunArtifactRef: readRunArtifact.artifactRef } : {})
  };
}

function getCandidateDedupeKey(item: ReadingPaperCandidate): string {
  const arxivId = item.arxivId?.trim().toLowerCase();
  if (arxivId) {
    return `arxiv:${arxivId.replace(/^arxiv:/u, "")}`;
  }
  const doi = (item.doi || (typeof item.metadata?.doi === "string" ? item.metadata.doi : "")).trim().toLowerCase();
  if (doi) {
    return `doi:${doi}`;
  }
  const paperId = item.paperId?.trim().toLowerCase();
  if (paperId) {
    return `paper:${paperId}`;
  }
  return `candidate:${item.candidateId.trim().toLowerCase()}`;
}

function getPaperEntity(item: ReadingPaperCandidate | ReadingPaperDigest): string {
  const arxivId = item.arxivId?.trim().toLowerCase();
  if (arxivId) {
    return `arxiv:${arxivId.replace(/^arxiv:/u, "")}`;
  }
  const doi = item.doi?.trim().toLowerCase();
  if (doi) {
    return `doi:${doi}`;
  }
  const paperId = item.paperId?.trim().toLowerCase();
  if (paperId) {
    return `paper:${paperId}`;
  }
  return `candidate:${item.candidateId.trim().toLowerCase()}`;
}

function getDigestDedupeKey(item: ReadingPaperDigest): string {
  return asString(item.artifacts?.reading_request_key) || `${getPaperEntity(item)}:${normalizeFocus(asString(item.artifacts?.reading_focus))}`;
}

function readingRequestKey(candidate: ReadingPaperCandidate, focus?: string, prompt?: string, schema?: Record<string, unknown>, fulltext?: boolean): string {
  return createHash("sha256").update(JSON.stringify([getPaperEntity(candidate), normalizeFocus(focus), prompt ?? "", schema ?? null, fulltext ?? false])).digest("hex");
}

function mergeSearchCandidates(
  existing: readonly ReadingPaperCandidate[],
  incoming: readonly ReadingPaperCandidate[]
): ReadingPaperCandidate[] {
  const merged = new Map<string, ReadingPaperCandidate>();
  for (const item of existing) {
    merged.set(getCandidateDedupeKey(item), item);
  }
  for (const item of incoming) {
    merged.set(getCandidateDedupeKey(item), item);
  }
  return [...merged.values()];
}

function buildCandidateRef(sequence: number): string {
  return `cand_${sequence.toString(36).padStart(4, "0")}`;
}

function buildSearchRunId(sequence: number): string {
  return `search_run_${sequence.toString(36).padStart(4, "0")}`;
}

function registerSearchRun(input: {
  state: ReadingState;
  items: readonly ReadingPaperCandidate[];
}): {
  searchRunId: string;
  candidateRefs: string[];
  newCandidateCount: number;
  duplicateCount: number;
} {
  const searchRunId = buildSearchRunId(input.state.nextSearchRunSequence);
  input.state.nextSearchRunSequence += 1;
  let newCandidateCount = 0;
  let duplicateCount = 0;
  const candidateRefs: string[] = [];
  for (const item of input.items) {
    const key = getCandidateDedupeKey(item);
    const existingRef = input.state.candidateRefsByKey.get(key);
    let candidateRef: string;
    if (existingRef) {
      duplicateCount += 1;
      input.state.candidateRegistry.set(existingRef, item);
      candidateRef = existingRef;
    } else {
      candidateRef = buildCandidateRef(input.state.candidateRegistry.size + 1);
      input.state.candidateRefsByKey.set(key, candidateRef);
      input.state.candidateRegistry.set(candidateRef, item);
      newCandidateCount += 1;
    }
    if (!candidateRefs.includes(candidateRef)) {
      candidateRefs.push(candidateRef);
    }
  }
  input.state.searchRuns.set(searchRunId, candidateRefs);
  input.state.latestSearchRunId = searchRunId;

  return {
    searchRunId,
    candidateRefs,
    newCandidateCount,
    duplicateCount
  };
}

function formatCandidateRefToolItem(input: {
  persistentSession?: boolean;
  candidateRef: string;
  item: ReadingPaperCandidate;
}): Record<string, unknown> {
  const metadata = input.item.metadata && typeof input.item.metadata === "object" ? input.item.metadata : {};
  const authors = asStringArray(metadata.authors);
  const year = asInteger(metadata.year, 0, 1, 9999);
  const identifierDisplay =
    input.item.arxivId
      ? `arXiv:${input.item.arxivId}`
      : input.item.doi
        ? `DOI:${input.item.doi}`
        : input.item.paperId || input.item.candidateId;
  const hasMarkdown = Boolean(
    asString((metadata as Record<string, unknown>).markdown_path ?? (metadata as Record<string, unknown>).markdownPath)
  );
  return {
    candidate_ref: input.candidateRef,
    candidate_uri: `candidate://${input.candidateRef}`,
    title: input.item.title,
    first_author: authors[0],
    year: year || undefined,
    identifier_display: identifierDisplay,
    readable: Boolean(input.item.pdfPath || hasMarkdown),
    readable_verified: false,
    handle_scope: input.persistentSession ? "session" : "current_invocation",
    score: input.item.score
  };
}

function normalizeCandidateRef(value: string): string {
  return value.trim().replace(/^candidate:\/\/(?=cand_)/u, "");
}

function resolveRegisteredCandidates(input: {
  state: ReadingState;
  candidateRefs: string[];
  searchRunId?: string;
  topK: number;
}):
  | {
    ok: true;
    candidates: ReadingPaperCandidate[];
    candidateRefs: string[];
    searchRunId?: string;
    unknownCandidateRefs?: string[];
  }
  | { ok: false; error: string; unknownCandidateRefs?: string[] } {
  if (input.candidateRefs.length > 0 && input.searchRunId) return { ok: false, error: "ambiguous_candidate_selection" };
  input.candidateRefs = [...new Set(input.candidateRefs.map(normalizeCandidateRef))];
  if (input.candidateRefs.length > 0) {
    const unknownCandidateRefs = input.candidateRefs.filter((candidateRef) => !input.state.candidateRegistry.has(candidateRef));
    const validCandidateRefs = input.candidateRefs.filter((candidateRef) => input.state.candidateRegistry.has(candidateRef));
    if (validCandidateRefs.length === 0) {
      return {
        ok: false,
        error: "unknown_candidate_ref",
        unknownCandidateRefs
      };
    }
    return {
      ok: true,
      candidates: validCandidateRefs.flatMap((candidateRef) => {
        const candidate = input.state.candidateRegistry.get(candidateRef);
        return candidate ? [candidate] : [];
      }),
      candidateRefs: validCandidateRefs,
      ...(unknownCandidateRefs.length > 0 ? { unknownCandidateRefs } : {})
    };
  }

  const searchRunId = input.searchRunId;
  if (!searchRunId) {
    return {
      ok: false,
      error: "search_run_required"
    };
  }
  const runCandidateRefs = input.state.searchRuns.get(searchRunId);
  if (!runCandidateRefs) {
    return {
      ok: false,
      error: "unknown_search_run"
    };
  }
  const candidateRefs = runCandidateRefs.slice(0, input.topK);
  return {
    ok: true,
    candidates: candidateRefs.flatMap((candidateRef) => {
      const candidate = input.state.candidateRegistry.get(candidateRef);
      return candidate ? [candidate] : [];
    }),
    candidateRefs,
    searchRunId
  };
}

function mergePaperDigests(existing: readonly ReadingPaperDigest[], incoming: readonly ReadingPaperDigest[]): ReadingPaperDigest[] {
  const merged = new Map<string, ReadingPaperDigest>();
  for (const item of existing) {
    merged.set(getDigestDedupeKey(item), item);
  }
  for (const item of incoming) {
    merged.set(getDigestDedupeKey(item), item);
  }
  return [...merged.values()].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

function buildReportSearchHistory(state: ReadingState): ReadingSearchHistoryEntry[] {
  const selectedCandidateIds = new Set(state.paperDigests.map((paper) => paper.candidateId));
  return state.searchHistory.map((entry) => ({
    ...entry,
    selectedCount: entry.candidateIds.filter((candidateId) => selectedCandidateIds.has(candidateId)).length
  }));
}

function hashSessionKey(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
}

function trimTrailingSlashes(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "/") {
    return trimmed;
  }
  return trimmed.replace(/\/+$/u, "");
}

function trimPathSegmentSlashes(value: string): string {
  return value.trim().replace(/^\/+|\/+$/gu, "");
}

function joinWorkspacePath(root: string, ...segments: string[]): string {
  const normalizedRoot = trimTrailingSlashes(root) || root.trim();
  const suffix = segments.map(trimPathSegmentSlashes).filter((item) => item.length > 0).join("/");
  if (!suffix) {
    return normalizedRoot;
  }
  return normalizedRoot === "/" ? `/${suffix}` : `${normalizedRoot}/${suffix}`;
}

function toSafeReadingOutputSegment(value: string, fallback: string): string {
  const safe = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 120);
  return safe || fallback;
}

type ReadingPersistenceTarget = { mode: "local"; workspaceDir: string };

async function resolveReadingPersistenceTarget(input: {
  context: AgentTurnContext<ReadingServices>;
  projectId?: string;
}): Promise<ReadingPersistenceTarget | null> {
  const workspaceDir = process.env.READING_CHAT_DATA_DIR?.trim() || process.env[LEGACY_WORKSPACE_ENV]?.trim();
  return workspaceDir ? { mode: "local", workspaceDir: trimTrailingSlashes(workspaceDir) } : null;
}


function buildReadingOutputDir(input: {
  workspaceDir: string;
  sessionKey: string;
  jobId?: string;
}): string {
  if (process.env.READING_CHAT_DATA_DIR && input.jobId) {
    return joinWorkspacePath(process.env.READING_CHAT_DATA_DIR, "runs", toSafeReadingOutputSegment(input.jobId, "run"), "outputs");
  }
  const leafDir = input.jobId?.trim()
    ? toSafeReadingOutputSegment(input.jobId, "job")
    : `session-${hashSessionKey(input.sessionKey)}`;
  return joinWorkspacePath(input.workspaceDir, "reading-agent", leafDir);
}

function ensurePersistenceWriteSucceeded(result: Record<string, unknown>, operation: string): void {
  const status = typeof result.status === "string" ? result.status.trim().toLowerCase() : "";
  const ok = typeof result.ok === "boolean" ? result.ok : undefined;
  if (status === "error" || status === "failed" || ok === false) {
    const error = typeof result.error === "string" ? result.error : JSON.stringify(result);
    throw new Error(`${operation}_failed:${error}`);
  }
}

async function persistReadingOutput(input: {
  backend: ReadingBackend;
  context: AgentTurnContext<ReadingServices>;
  projectId?: string;
  sessionKey: string;
  jobId?: string;
  traceId?: string;
  sourceMode: ReadingSourceMode;
  userQuery: string;
  summary: ReadingSummary | null;
  deepResearchReport?: ReadingDeepResearchReport | null;
  paperDigests: ReadingPaperDigest[];
  replyText: string;
  createdAt: string;
  contentFileName?: string;
}): Promise<
  | {
    status: "skipped";
  }
  | {
    status: "success";
    outputDir: string;
    contentPath: string;
    bibPath?: string;
    resultPath: string;
    tracePath?: string;
  }
  | {
    status: "failed";
    error: string;
  }
> {
  const target = await resolveReadingPersistenceTarget(input);
  if (!target) return { status: "skipped" };
  try {
    if (!input.backend.writeTextFile || !input.backend.writeJsonFile) throw new Error("report_file_writer_not_configured");
    const outputDir = buildReadingOutputDir({ workspaceDir: target.workspaceDir, sessionKey: input.sessionKey, jobId: input.jobId });
    const contentFileName = input.contentFileName?.trim() || "content.md";
    const contentPath = joinWorkspacePath(outputDir, contentFileName);
    const bibFileName = input.deepResearchReport?.bibFileName?.trim() || "references.bib";
    const bibPath = input.deepResearchReport?.bibContent?.trim() ? joinWorkspacePath(outputDir, bibFileName) : undefined;
    const resultPath = joinWorkspacePath(outputDir, "result.json");
    const deepResearchReport = input.deepResearchReport ? { ...input.deepResearchReport, outputDir, reportPath: contentPath,
      reportFileName: contentFileName, ...(bibPath ? { bibPath, bibFileName } : {}), resultPath, mimeType: input.deepResearchReport.mimeType || "text/markdown" } : null;
    ensurePersistenceWriteSucceeded(await input.backend.writeTextFile({ filePath: contentPath, content: deepResearchReport?.reportMarkdown ?? input.replyText, encoding: "utf8" }), "write_report");
    if (bibPath && deepResearchReport?.bibContent) ensurePersistenceWriteSucceeded(await input.backend.writeTextFile({ filePath: bibPath, content: deepResearchReport.bibContent, encoding: "utf8" }), "write_bibliography");
    await input.backend.writeJsonFile({ filePath: resultPath, pretty: true, data: { sessionKey: input.sessionKey, jobId: input.jobId,
      traceId: input.traceId, userQuery: input.userQuery, sourceMode: input.sourceMode, summary: input.summary,
      deepResearchReport, paperDigests: input.paperDigests, createdAt: input.createdAt, outputDir, contentPath, bibPath } }).then(result => ensurePersistenceWriteSucceeded(result, "write_report_metadata"));
    return { status: "success", outputDir, contentPath, bibPath, resultPath, tracePath: getAgentTraceFilePath() };
  } catch (error) { return { status: "failed", error: error instanceof Error ? error.message : String(error) }; }
}

function buildDeepResearchBriefConclusion(report: ReadingDeepResearchReport): string {
  const title = report.title.trim() || "Deep research 报告";
  const summary = report.executiveSummary.map((item) => item.trim()).find(Boolean);
  return summary ? `${title} 已完成。${summary}` : `${title} 已完成，完整 Markdown 报告见附件。`;
}

const RESEARCH_TARGET_ALIASES: Array<{ name: string; patterns: RegExp[] }> = [
  { name: "SWE-bench", patterns: [/swe[- ]bench/iu] },
  { name: "HumanEval", patterns: [/\bhumaneval\b/iu] },
  { name: "MBPP", patterns: [/\bmbpp\b/iu] },
  { name: "APPS", patterns: [/\bapps\b/iu, /\bapps benchmark\b/iu] },
  { name: "CodeContests", patterns: [/codecontests/iu, /code contests/iu] },
  { name: "RepoBench", patterns: [/repobench/iu] },
  { name: "CrossCodeEval", patterns: [/crosscodeeval/iu, /cross[- ]code[- ]eval/iu] },
  { name: "DevBench", patterns: [/\bdevbench\b/iu] },
  { name: "SWE-agent", patterns: [/swe[- ]agent/iu] }
];

function assessResearchTargetCoverage(
  userText: string,
  papers: ReadingPaperDigest[]
): { requested: string[]; resolved: string[]; unresolved: string[] } {
  const requested = RESEARCH_TARGET_ALIASES.filter(({ patterns }) =>
    patterns.some((pattern) => pattern.test(userText))
  ).map(({ name }) => name);
  const searchable = papers
    .map((paper) => `${paper.title} ${paper.arxivId ?? ""} ${paper.doi ?? ""}`)
    .join("\n");
  const resolved = requested.filter((name) => {
    const target = RESEARCH_TARGET_ALIASES.find((item) => item.name === name);
    return target?.patterns.some((pattern) => pattern.test(searchable)) ?? false;
  });
  return {
    requested,
    resolved,
    unresolved: requested.filter((name) => !resolved.includes(name))
  };
}

function annotateDeepResearchReport(
  report: ReadingDeepResearchReport,
  userText: string,
  papers: ReadingPaperDigest[]
): ReadingDeepResearchReport {
  const targetCoverage = assessResearchTargetCoverage(userText, papers);
  const hasNonFulltextEvidence = papers.some((paper) => classifyDigestEvidenceForStats(paper) !== "fulltext" || (paper.extraction && paper.extraction.status !== "complete"));
  return {
    ...report,
    targetCoverage,
    ...(targetCoverage.unresolved.length > 0 || hasNonFulltextEvidence
      ? { quality: "partial" as const }
      : {})
  };
}

function buildDeepResearchReportAttachment(report: ReadingDeepResearchReport) {
  const reportPath = report.reportPath?.trim();
  const fileName = report.reportFileName?.trim() || "deep-research-report.md";
  if (!reportPath) {
    return null;
  }
  return {
    origin: "runtime_file" as const,
    resourceType: "file" as const,
    filePath: reportPath,
    fileName,
    mimeType: report.mimeType?.trim() || "text/markdown",
    label: "reading_deep_research_report",
    contentText: report.reportMarkdown
  };
}

function buildDeepResearchBibAttachment(report: ReadingDeepResearchReport) {
  const bibPath = report.bibPath?.trim();
  const fileName = report.bibFileName?.trim() || "references.bib";
  if (!bibPath || !report.bibContent?.trim()) {
    return null;
  }
  return {
    origin: "runtime_file" as const,
    resourceType: "file" as const,
    filePath: bibPath,
    fileName,
    mimeType: "application/x-bibtex",
    label: "reading_deep_research_bibliography",
    contentText: report.bibContent
  };
}

function buildDeepResearchAttachments(report: ReadingDeepResearchReport) {
  return [buildDeepResearchReportAttachment(report), buildDeepResearchBibAttachment(report)].filter(
    (attachment): attachment is NonNullable<ReturnType<typeof buildDeepResearchReportAttachment>> => Boolean(attachment)
  );
}

function countBibEntries(content: string): number {
  return (content.match(/@\s*[A-Za-z]+\s*\{/gu) ?? []).length;
}

function hasValidBibContent(content: string): boolean {
  return countBibEntries(content) > 0;
}

function citationCheckMaxEntries(): number {
  const raw = process.env.READING_CITATION_CHECK_MAX_ENTRIES?.trim();
  if (!raw) {
    return 200;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 200;
}

function escapeMarkdownCell(value: unknown): string {
  return String(value ?? "")
    .replace(/\|/gu, "\\|")
    .replace(/\r?\n/gu, " ")
    .trim();
}

function buildCitationCheckSection(check: ReadingCitationCheckSummary): string {
  if (check.status === "skipped") {
    return [
      "## 参考文献校验",
      "",
      `校验未执行：${check.warningText || check.error || "未配置或没有可校验的 BibTeX 条目。"}`
    ].join("\n");
  }
  if (check.status === "failed") {
    return ["## 参考文献校验", "", `校验未完成：${check.error || "citation check failed"}`].join("\n");
  }

  const summary = check.summary ?? { total: 0, high: 0, medium: 0, unknown: 0, low: 0 };
  const rows = check.results ?? [];
  const highRows = rows.filter((row) => asString(row.risk).toLowerCase() === "high").slice(0, 10);
  const unknownRows = rows.filter((row) => asString(row.risk).toLowerCase() === "unknown").slice(0, 10);
  const lines = [
    "## 参考文献校验",
    "",
    `共检查 ${summary.total} 条 BibTeX 引用：high ${summary.high}、medium ${summary.medium}、unknown ${summary.unknown}、low ${summary.low}。`
  ];

  if (highRows.length > 0) {
    lines.push("", "### High-risk references", "", "| Key | BibTeX title | Matched title | Reason |", "|---|---|---|---|");
    for (const row of highRows) {
      const bib = row.bib_entry && typeof row.bib_entry === "object" ? (row.bib_entry as Record<string, unknown>) : {};
      const semantic =
        row.semantic_scholar && typeof row.semantic_scholar === "object"
          ? (row.semantic_scholar as Record<string, unknown>)
          : {};
      const top1 = semantic.top1 && typeof semantic.top1 === "object" ? (semantic.top1 as Record<string, unknown>) : {};
      lines.push(
        `| \`${escapeMarkdownCell(row.key)}\` | ${escapeMarkdownCell(bib.title).slice(0, 160)} | ${escapeMarkdownCell(top1.title).slice(0, 160)} | ${escapeMarkdownCell(row.reason).slice(0, 220)} |`
      );
    }
  }

  if (highRows.length === 0 && unknownRows.length > 0) {
    lines.push("", "### 需要人工确认的 references", "", "| Key | Reason |", "|---|---|");
    for (const row of unknownRows) {
      lines.push(`| \`${escapeMarkdownCell(row.key)}\` | ${escapeMarkdownCell(row.reason).slice(0, 220)} |`);
    }
  }

  if (highRows.length === 0 && unknownRows.length === 0) {
    lines.push("", "未发现 high-risk 或 unknown 引用。");
  }

  return lines.join("\n");
}

function appendCitationCheckSection(markdown: string, check: ReadingCitationCheckSummary): string {
  const trimmed = markdown.trimEnd();
  return `${trimmed}\n\n${buildCitationCheckSection(check)}\n`;
}

function buildCitationCheckReplySuffix(check: ReadingCitationCheckSummary): string {
  if (check.status !== "success" || !check.summary) {
    return "";
  }
  const { total, high, medium, unknown, low } = check.summary;
  if (high > 0) {
    const keys = check.highRiskKeys && check.highRiskKeys.length > 0 ? ` 高风险 key：${check.highRiskKeys.join(", ")}。` : "";
    return `参考文献校验发现 ${high} 条 high-risk 引用（共 ${total} 条；medium ${medium}、unknown ${unknown}、low ${low}）。${keys}详情已写入报告末尾。`;
  }
  return `参考文献校验完成：共 ${total} 条，high ${high}、medium ${medium}、unknown ${unknown}、low ${low}；摘要已写入报告末尾。`;
}

async function writeReadingTextFile(input: {
  context: AgentTurnContext<ReadingServices>;
  backend: ReadingBackend;
  projectId?: string;
  target: ReadingPersistenceTarget;
  filePath: string;
  content: string;
}): Promise<void> {
  if (!input.backend.writeTextFile) {
    throw new Error("write_text_file_not_configured");
  }
  ensurePersistenceWriteSucceeded(
    await input.backend.writeTextFile({
      filePath: input.filePath,
      content: input.content,
      encoding: "utf8"
    }),
    "write_text_file"
  );
}

async function writeReadingJsonFile(input: {
  context: AgentTurnContext<ReadingServices>;
  backend: ReadingBackend;
  projectId?: string;
  target: ReadingPersistenceTarget;
  filePath: string;
  data: unknown;
}): Promise<void> {
  if (!input.backend.writeJsonFile) {
    throw new Error("write_json_file_not_configured");
  }
  ensurePersistenceWriteSucceeded(
    await input.backend.writeJsonFile({
      filePath: input.filePath,
      data: input.data,
      pretty: true
    }),
    "write_json_file"
  );
}

async function maybeRunDeepResearchCitationCheck(input: {
  backend: ReadingBackend;
  context: AgentTurnContext<ReadingServices>;
  projectId?: string;
  sessionKey: string;
  jobId?: string;
  traceId?: string;
  sourceMode: ReadingSourceMode;
  userQuery: string;
  summary: ReadingSummary | null;
  report: ReadingDeepResearchReport;
  paperDigests: ReadingPaperDigest[];
}): Promise<ReadingDeepResearchReport> {
  if (!input.report.bibContent?.trim()) {
    return {
      ...input.report,
      citationCheck: {
        status: "skipped",
        warningText: "deep research report has no BibTeX content"
      }
    };
  }
  const bibContent = input.report.bibContent;
  const entryCount = countBibEntries(bibContent);
  if (!hasValidBibContent(bibContent)) {
    return {
      ...input.report,
      citationCheck: {
        status: "skipped",
        warningText: "BibTeX content contains no entries"
      }
    };
  }
  const maxEntries = citationCheckMaxEntries();
  if (entryCount > maxEntries) {
    return {
      ...input.report,
      citationCheck: {
        status: "skipped",
        warningText: `BibTeX entry count ${entryCount} exceeds citation check limit ${maxEntries}`
      }
    };
  }
  if (!input.backend.checkCitations) {
    return {
      ...input.report,
      citationCheck: {
        status: "skipped",
        warningText: "citation check tool is not configured"
      }
    };
  }

  const target = await resolveReadingPersistenceTarget({
    context: input.context,
    projectId: input.projectId
  });
  if (!target || !input.report.reportPath || !input.report.resultPath) {
    return {
      ...input.report,
      citationCheck: {
        status: "skipped",
        warningText: "persistent report paths are unavailable"
      }
    };
  }

  let check: ReadingCitationCheckSummary;
  try {
    check = await input.backend.checkCitations({
      fileText: bibContent,
      filename: input.report.bibFileName?.trim() || "references.bib",
      timeoutS: Number.parseInt(process.env.READING_CITATION_CHECK_TIMEOUT_S || "600", 10)
    });
  } catch (error) {
    check = {
      status: "failed",
      error: error instanceof Error ? error.message : String(error)
    };
  }

  const updatedReport: ReadingDeepResearchReport = {
    ...input.report,
    citationCheck: check
  };
  if (check.status === "success") {
    updatedReport.reportMarkdown = appendCitationCheckSection(input.report.reportMarkdown, check);
    const suffix = buildCitationCheckReplySuffix(check);
    updatedReport.briefConclusion = suffix
      ? `${input.report.briefConclusion?.trim() || buildDeepResearchBriefConclusion(input.report)}\n\n${suffix}`
      : input.report.briefConclusion;
  }

  try {
    if (check.status === "success") {
      await writeReadingTextFile({
        context: input.context,
        backend: input.backend,
        projectId: input.projectId,
        target,
        filePath: input.report.reportPath,
        content: updatedReport.reportMarkdown
      });
    }
    await writeReadingJsonFile({
      context: input.context,
      backend: input.backend,
      projectId: input.projectId,
      target,
      filePath: input.report.resultPath,
      data: {
        projectId: input.projectId ?? null,
        sessionKey: input.sessionKey,
        jobId: input.jobId ?? null,
        traceId: input.traceId ?? null,
        sourceMode: input.sourceMode,
        userQuery: input.userQuery,
        summary: input.summary,
        deepResearchReport: updatedReport,
        paperDigests: input.paperDigests,
        createdAt: input.context.now().toISOString(),
        outputDir: input.report.outputDir,
        contentPath: input.report.reportPath,
        resultPath: input.report.resultPath
      }
    });
  } catch (error) {
    return {
      ...input.report,
      citationCheck: {
        ...check,
        status: check.status === "success" ? "failed" : check.status,
        error: error instanceof Error ? error.message : String(error)
      }
    };
  }

  return updatedReport;
}

function classifyDigestEvidenceForStats(digest: ReadingPaperDigest): "candidate_only" | "bibliographic" | "abstract" | "fulltext" {
  if (digest.evidenceLevel) {
    return digest.evidenceLevel;
  }
  const artifacts = digest.artifacts ?? {};
  const hasFullTextArtifact = Boolean(
    String(artifacts.markdown_path ?? artifacts.markdownPath ?? artifacts.structured_path ?? artifacts.structuredPath ?? "").trim()
  );
  if (hasFullTextArtifact) {
    return "fulltext";
  }
  const hasStableId = Boolean(digest.paperId?.trim() || digest.arxivId?.trim() || digest.doi?.trim());
  if (!hasStableId) {
    return "candidate_only";
  }
  const abstract = digest.abstract.trim().toLowerCase();
  return !abstract || abstract.includes("requires deeper parsing") || abstract.includes("metadata-only mode")
    ? "bibliographic"
    : "abstract";
}

type RuntimeFileAttachmentRef = Extract<AttachmentRef, { origin: "runtime_file" }>;

function isMarkdownRuntimeFileAttachment(attachment: AttachmentRef): attachment is RuntimeFileAttachmentRef {
  if (attachment.origin !== "runtime_file") {
    return false;
  }
  const mimeType = attachment.mimeType?.toLowerCase() ?? "";
  const fileName = attachment.fileName.toLowerCase();
  const label = attachment.label?.toLowerCase() ?? "";
  return (
    mimeType.includes("markdown") ||
    fileName.endsWith(".md") ||
    label.includes("report") ||
    label.includes("reading_deep_research")
  );
}

async function readRuntimeMarkdownAttachment(attachment: RuntimeFileAttachmentRef): Promise<{
  reportMarkdown?: string;
  readStatus: "embedded" | "file" | "missing" | "error";
  error?: string;
}> {
  const embedded = attachment.contentText;
  if (typeof embedded === "string" && embedded.length > 0) {
    return {
      reportMarkdown: embedded,
      readStatus: "embedded"
    };
  }
  const filePath = attachment.filePath.trim();
  if (!filePath) {
    return {
      readStatus: "missing"
    };
  }
  try {
    return {
      reportMarkdown: await readFile(filePath, "utf8"),
      readStatus: "file"
    };
  } catch (error) {
    return {
      readStatus: "error",
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function buildJobResultReportContext(attachments: AttachmentRef[] | undefined): Promise<{
  attachments: Array<Record<string, unknown>>;
  reportMarkdown?: string;
  reportPath?: string;
  reportReadStatus?: string;
  reportReadError?: string;
}> {
  const attachmentSummaries = (attachments ?? []).map((attachment) => ({
    origin: attachment.origin,
    resourceType: attachment.resourceType,
    fileName: "fileName" in attachment ? attachment.fileName : undefined,
    mimeType: "mimeType" in attachment ? attachment.mimeType : undefined,
    label: attachment.origin === "runtime_file" ? attachment.label : undefined,
    filePath: attachment.origin === "runtime_file" ? attachment.filePath : undefined
  }));
  const reportAttachment = (attachments ?? []).find(isMarkdownRuntimeFileAttachment);
  if (!reportAttachment) {
    return {
      attachments: attachmentSummaries
    };
  }
  const readResult = await readRuntimeMarkdownAttachment(reportAttachment);
  return {
    attachments: attachmentSummaries,
    reportMarkdown: readResult.reportMarkdown,
    reportPath: reportAttachment.filePath,
    reportReadStatus: readResult.readStatus,
    reportReadError: readResult.error
  };
}

async function resolveReadingSystemPrompt(input: {
  persistentSession?: boolean;
  context: AgentTurnContext<ReadingServices>;
  sessionKey: string;
  senderOpenId: string;
  projectId?: string;
  snapshotAtTurnId?: string;
  toolsForPrompt: Array<{
    name: string;
    description: string;
  }>;
}): Promise<string> {
  const agentId = "reading";

  const skills = input.context.services.capabilities.listSkills(agentId).map((item) => ({
    name: item.name,
    description: item.summary || "Skill is configured.",
    location: item.path
  }));

  const sections: PromptSection[] = [
    {
      title: "Agent Mission",
      lines: [
        "你是 Reading Agent，负责论文阅读、文献检索与研究报告。",
        ...(input.persistentSession ? ["This is a persistent chat session. Candidate references, search run IDs, read digests and report artifact references remain valid across turns and service restarts within this session. Reuse them for follow-ups; a new invocation does not require re-searching or re-reading. The user-facing run_* ID is also the ID accepted by get_job_result."] : []),
        "Use the available tools to help with paper reading, literature research and reports. Ground claims in tool results and state evidence limitations. Choose the steps and when to reply based on the user's request.",
        "Default to search_literature_offline first. Use complementary local queries and terminology to assess coverage of foundations, main method families and representative evidence. Use search_literature_online only for a specific unresolved gap, missing key paper, insufficient recency, or an explicit online request; do not run both merely for completeness. A search call accepts query plus at most TWO complementary search_queries. A timeout is not proof that no papers exist.",
        "For a publication day or month, pass the exact dates in filters and start with a specific topic phrase. Use the actual last calendar day for a full month: 30 days in April, June, September and November; 28 days in February unless it is a leap year (divisible by 4, except centuries not divisible by 400); 31 days in the other months. The offline tool checks a bounded index window. An empty window means no verified matches among the candidates checked. Keep hard dates and other filters on any follow-up and avoid repeating a timed-out query.",
        "When asked to read and summarize one paper, start with one offline query and top_k=1. Prefer a candidate with full text when there is a choice. Keep any requested dates on every search used to select the paper.",
        "For a literature review, select papers to fill explicit coverage needs, not because they occupy the top-k positions. Before expanding again, identify a concrete unresolved research question. When foundations, main method families, representative controlled evidence and important caveats are supported, write the report; do not keep collecting near-duplicates or pursue exhaustive coverage unless the user requests it. For a known missing foundational paper, resolve its exact title or identifier rather than issuing another broad topic query; prioritize its fulltext over peripheral breadth.",
        "read_papers returns compact per-paper overviews and an outline with exact JSON Pointer paths, plus cache/extraction status. Inspect relevant notes with read_reading_artifact(path=...) when deciding what is supported; summary/report tools already have complete research notes and do not require artifact rereading.",
        "Resolve new paper inputs with search tools before passing registered candidate handles to read_papers. Report and summary tools use saved readings available to the session.",
        "For read_papers, omit focus or leave it empty by default, including broad research and deep research reports. Set focus only when the user explicitly requests a specific aspect of paper reading. Do not turn the research topic, report outline, or your own subquestions into focus, reading_prompt or extraction_schema."
      ]
    },
    {
      title: "Language",
      lines: [
        "Follow the user's explicit language preference; otherwise use the primary language of the current user question. For mixed or unclear input, use the conversation language, falling back to Chinese. Papers, tool results and previous reasoning do not determine the response language.",
        "Use that language for ALL natural-language output: thinking/reasoning (including before and after tool calls), progress and final replies. 中文问题必须用中文思考和回复；英文问题用英文。Pass the same language explicitly to the report writer's language argument. Keep search terms, paper titles, technical terms, code, paths, identifiers and tool protocol fields in their required originals."
      ]
    }
  ];

  return buildAgentSystemPrompt({
    identity: LEGACY_AGENT_IDENTITY,
    tools: input.toolsForPrompt,
    skills,
    sections
  });
}

function isInternalReadingTool(toolName: string): boolean {
  return toolName === "write_todos" || toolName === "read_reading_artifact";
}

function notConfiguredToolResult(toolName: string) {
  return {
    type: "tool_result" as const,
    content: {
      ok: false,
      error: `${toolName}_not_configured`
    }
  };
}

export async function runReadingOrchestrator(input: RunReadingOrchestratorInput): Promise<ReplyResult> {
  const text = input.userText.trim();
  const modelUserText = input.currentMessageContext
    ? [`User message:\n${text || "(empty)"}`, input.currentMessageContext].join("\n\n")
    : text;
  const backend = input.context.services.reading;
  const llm = input.context.services.llm;
  if (!backend || !llm) {
    return { status: "failed", replyText: "Reading Agent backend or model is unavailable.", iterations: 0, toolCalls: 0 };
  }
  const paperReaderJobState: ReadingPaperReaderJobState = { mineruAvailability: "unknown" };
  const state = input.sessionState ?? createReadingState();
  // Readings/search handles belong to the session; delivery belongs to this turn.
  state.deepResearchReport = null;
  state.summary = null;
  state.lastReadFailures = [];
  state.reportPersistenceStatus = undefined;
  state.reportPersistenceError = undefined;
  const writeTodosTool = createReadingTodosTool<ReplyResult>(state);
  const toolManifests = loadReadingToolManifests(input.context.services.capabilities.listTools("reading"));
  const toolDefinition = (name: string, fallbackDescription: string, fallbackParameters: Record<string, unknown>) =>
    describeReadingTool(resolveToolDefinition({ name, fallbackDescription, fallbackParameters, manifests: toolManifests }), input.sessionState ? "session" : "invocation");
  const summarizeReadingsTool: ToolLoopTool<ReplyResult> = {
    definition: toolDefinition(
      "summarize_readings",
      "Summarize all accumulated paper digests in this invocation; returns overview, themes, open_questions and paper_summaries. No arguments. Does not discover/read papers or write a deep research report. Uses configured summarization implementation, including deterministic mode.",
      {
        type: "object",
        additionalProperties: false,
        properties: {}
      }
    ),
    async handle() {
      if (state.paperDigests.length === 0) {
        return {
          type: "tool_result",
          content: {
            ok: false,
            error: "papers_must_be_read_before_summary",
            next_recommended_tool: "read_papers"
          }
        };
      }

      const summaryPapers = state.paperDigests.filter(paper => !hasReaderFailure(paper));
      if (!summaryPapers.length) return { type: "tool_result", content: { ok: false, error: "no_successful_readings_for_summary", next_recommended_tool: "read_papers" } };
      const summary = await runSummarySubAgent({
        backend,
        userQuery: text,
        sourceMode: state.sourceMode,
        papers: summaryPapers,
        sessionKey: input.sessionKey,
        projectId: input.projectId,
        traceId: input.traceId,
        invocationId: input.invocationId,
        chatId: input.chatId
      });

      state.summary = summary;

      return {
        type: "tool_result",
        content: {
          ok: true,
          overview: summary.overview,
          themes: summary.themes,
          open_questions: summary.openQuestions,
          paper_summaries: summary.paperSummaries
        }
      };
    }
  };

  const readReadingArtifactTool: ToolLoopTool<ReplyResult> = {
    definition: toolDefinition(
      "read_reading_artifact",
      "Inspect an existing reading:// or reportrun:// artifact, not a candidate:// search handle. Candidate handles must first be passed to read_papers. Use path from a digest outline to select a nested section/evidence record with JSON Pointer; section selects a top-level field. Select an object field, search literal text/serialized JSON, or page by UTF-16 offsets. All payload types respect max_chars; responses identify content format, truncation and offsets/snippets. Missing fields and unmatched queries are explicit errors. Optional evidence creation saves exactly the selected content.",
      {
        type: "object",
        additionalProperties: false,
        properties: {
          artifact_ref: { type: "string", minLength: 1 },
          section: { type: "string", minLength: 1 },
          path: { type: "string", description: "JSON Pointer from the digest outline, e.g. /sections/algorithm or /evidence/E001. Mutually exclusive with section." },
          query: { type: "string", minLength: 1, maxLength: 1000 },
          max_matches: { type: "integer", minimum: 1, maximum: 20, default: 5 },
          context_chars: { type: "integer", minimum: 200, maximum: 20000, default: 3000 },
          start_offset: { type: "integer", minimum: 0 },
          end_offset: { type: "integer", minimum: 0 },
          create_evidence_artifact: { type: "boolean", default: false },
          max_chars: { type: "integer", minimum: 500, maximum: 100000, default: 8000 }
        },
        required: ["artifact_ref"]
      }
    ),
    async handle({ args }) {
      const artifactRef = asString(args.artifact_ref);
      const store = input.context.services.readingDigestArtifacts ??
        (process.env.READING_AGENT_UNIFIED_DIGEST_ARTIFACTS === "true"
          ? getDefaultReadingDigestArtifactStore()
          : undefined);
      if (!artifactRef) {
        return { type: "tool_result", content: { ok: false, error: "artifact_ref_required" } };
      }
      if (!store) {
        return {
          type: "tool_result",
          content: { ok: false, error: "reading_artifact_store_unavailable", artifact_ref: artifactRef }
        };
      }
      const artifact = await store.getArtifact(artifactRef);
      if (!artifact) {
        return {
          type: "tool_result",
          content: { ok: false, error: "reading_artifact_not_found", artifact_ref: artifactRef }
        };
      }
      const section = asString(args.section);
      const selection = selectReadingArtifactContent(artifact.payload, args);
      if (!selection.ok) return { type: "tool_result", content: { ...selection, artifact_ref: artifactRef } };
      let evidenceArtifactRef: string | undefined;
      if (asBoolean(args.create_evidence_artifact, false) && store) {
        evidenceArtifactRef = `reading://evidence/${createHash("sha256").update(`${artifact.artifactRef}:${JSON.stringify(selection)}`).digest("hex")}`;
        await store.putArtifact({
          artifactRef: evidenceArtifactRef,
          kind: "evidence",
          sourceArtifactRef: artifact.artifactRef,
          paperEntity: artifact.paperEntity,
          focus: artifact.focus,
          payload: selection.content
        });
        await store.linkSession({ sessionId: input.sessionKey, artifactRef: evidenceArtifactRef, kind: "evidence" });
      }
      return {
        type: "tool_result",
        content: {
          artifact_ref: artifact.artifactRef,
          kind: artifact.kind,
          paper_entity: artifact.paperEntity,
          focus: artifact.focus ?? "",
          read_run_id: artifact.readRunId,
          report_run_id: artifact.reportRunId,
          created_at: artifact.createdAt,
          ...(section ? { section } : {}),
          ...(typeof args.path === "string" ? { path: args.path } : {}),
          ...selection,
          ...(evidenceArtifactRef ? { evidence_artifact_ref: evidenceArtifactRef } : {})
        }
      };
    }
  };

  const registeredTools: ToolLoopTool<ReplyResult>[] = [
    ...(writeTodosTool ? [{ ...writeTodosTool, definition: describeReadingTool(writeTodosTool.definition) }] : []),
    ...(process.env.READING_AGENT_UNIFIED_DIGEST_ARTIFACTS === "true" ? [readReadingArtifactTool] : []),
    ...v2SearchToolDefinitions.map((definition): ToolLoopTool<ReplyResult> => ({
      definition,
      async handle({ args }) {
        if (!backend.searchPapers) return notConfiguredToolResult(definition.function.name);
        const content = await executeV2Search(definition.function.name, args, search => backend.searchPapers!(input.signal && !search.online ? { ...search, signal: input.signal } : search), run => {
          const items: ReadingPaperCandidate[] = run.candidates.map(candidate => ({
            candidateId: asString(candidate.metadata.candidate_id) || candidate.paperId || candidate.arxivId || candidate.doi || candidate.candidateRef,
            paperId: candidate.paperId, title: candidate.title, sourceMode: candidate.sourceMode,
            arxivId: candidate.arxivId, doi: candidate.doi, pdfPath: candidate.pdfPath,
            abstract: candidate.abstract, url: candidate.url, metadata: candidate.metadata
          }));
          run.candidates.forEach((candidate, index) => {
            const item = items[index]!;
            state.candidateRegistry.set(candidate.candidateRef, item);
            state.candidateRefsByKey.set(getCandidateDedupeKey(item), candidate.candidateRef);
          });
          state.searchRuns.set(run.searchRunId, run.candidates.map(candidate => candidate.candidateRef));
          state.latestSearchRunId = run.searchRunId;
          state.searchAttemptCount++;
          if (items.length) state.successfulSearchCount++;
          state.sourceMode = items[0]?.sourceMode ?? state.sourceMode;
          state.searchItems = mergeSearchCandidates(state.searchItems, items);
          state.searchHistory.push({
            sequence: state.searchHistory.length + 1, searchedAt: run.createdAt,
            query: run.query, backend: definition.function.name, sourceMode: state.sourceMode,
            searchPolicy: definition.function.name.endsWith("_online") ? "online_only" : "offline_only",
            resultCount: items.length, accumulatedCandidateCount: state.searchItems.length,
            selectedCount: 0, clearlyFailed: !items.length, candidateIds: items.map(item => item.candidateId)
          });
        });
        return { type: "tool_result", content: input.sessionState ? { ...content, handle_scope: "session" } : content };
      }
    })),
    {
      definition: toolDefinition(
        "find_similar_papers",
        "Discover similar papers from one candidate registered in this invocation. Uses its local PDF path when available, otherwise its canonical title. Returns new search_run_id and candidate_ref handles; does not read the results. Optional backend capability.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            seed_candidate_ref: {
              type: "string",
              pattern: "^cand_[A-Za-z0-9_-]+$"
            },
            top_k: { type: "integer" },
            online: { type: "boolean" },
            mode: { type: "string", enum: ["keyword", "semantic", "hybrid"] }
          },
          required: ["seed_candidate_ref"]
        }
      ),
      async handle({ args }) {
        if (!backend.findSimilarPapers) {
          return notConfiguredToolResult("find_similar_papers");
        }
        const seedCandidateRef = normalizeCandidateRef(asString(args.seed_candidate_ref));
        const seed = state.candidateRegistry.get(seedCandidateRef);
        if (!seed) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: "unknown_candidate_ref",
              message:
                "Similarity search requires a candidate_ref returned by search_literature_offline, search_literature_online or find_similar_papers. Resolve the paper first."
            }
          };
        }
        const pdfPath = seed.pdfPath;
        const title = seed.title;
        const query = pdfPath || title;
        state.searchAttemptCount += 1;
        const mode = asString(args.mode);
        let result;
        try {
          result = await backend.findSimilarPapers({
            pdfPath: pdfPath || undefined,
            title: pdfPath ? undefined : title,
            topK: asInteger(args.top_k, 10, 1, 50),
            online: typeof args.online === "boolean" ? args.online : undefined,
            mode: mode === "keyword" || mode === "semantic" || mode === "hybrid" ? mode : undefined,
            sessionKey: input.sessionKey,
            projectId: input.projectId
          });
        } catch (error) {
          input.signal?.throwIfAborted();
          const message = error instanceof Error ? error.message : "";
          if (message !== "similar_search_request_failed" && !/^literaturehub_http_5\d\d:/u.test(message)) throw error;
          return {
            type: "tool_result",
            content: { ok: false, status: "failed", error: "similar_search_request_failed", count: 0, items: [] }
          };
        }
        if (result.items.length > 0) state.successfulSearchCount += 1;
        state.sourceMode = result.sourceMode;
        state.searchItems = mergeSearchCandidates(state.searchItems, result.items);
        state.searchHistory.push({
          sequence: state.searchHistory.length + 1,
          searchedAt: input.context.now().toISOString(),
          query: result.query || query,
          backend: result.backend,
          sourceMode: result.sourceMode,
          searchPolicy: "offline_then_online_fallback",
          resultCount: result.items.length,
          accumulatedCandidateCount: state.searchItems.length,
          selectedCount: 0,
          clearlyFailed: result.items.length === 0,
          candidateIds: result.items.map((item) => item.candidateId)
        });
        const registered = registerSearchRun({
          state,
          items: result.items
        });
        return {
          type: "tool_result",
          content: {
            ok: result.items.length > 0,
            search_run_id: registered.searchRunId,
            seed_candidate_ref: seedCandidateRef,
            query: result.query,
            backend: result.backend,
            count: result.items.length,
            successful_search_count: state.successfulSearchCount,
            search_attempt_count: state.searchAttemptCount,
            accumulated_candidate_count: state.searchItems.length,
            new_candidate_count: registered.newCandidateCount,
            duplicate_count: registered.duplicateCount,
            items: registered.candidateRefs.flatMap((candidateRef) => {
              const item = state.candidateRegistry.get(candidateRef);
              return item ? [formatCandidateRefToolItem({ candidateRef, item, persistentSession: Boolean(input.sessionState) })] : [];
            }),
            next_recommended_tool: "read_papers",
            ...(result.items.length === 0 ? { error: "no_similar_papers_found" } : {})
          }
        };
      }
    },
    {
      definition: toolDefinition(
        "read_papers",
        "Read registered paper candidates and save structured digests. Choose exactly one of candidate_refs or search_run_id; top_k only selects from a search run. Default read_return_mode=none returns a manifest with compact overview, section outline with exact JSON Pointer paths, extraction warnings and artifact refs; full research notes remain stored. Summary/report tools already access saved digests without artifact rereading. Use preview/inline to inspect evidence, focus/custom instructions for targeted extraction, and require_fulltext to check the fulltext requirement. Reports distinguish verified evidence levels.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            candidate_refs: {
              type: "array",
              items: {
                type: "string",
                pattern: "^(?:cand_[A-Za-z0-9_-]+|candidate://(?:cand_[A-Za-z0-9_-]+|[A-Za-z0-9_-]+/[0-9]+))$"
              },
              minItems: 1,
            },
            search_run_id: {
              type: "string",
              minLength: 1
            },
            top_k: { type: "integer", minimum: 1 },
            focus: { type: "string", maxLength: 4000, description: "Optional focused reading purpose. Omit for the shared default digest." },
            reading_prompt: { type: "string", maxLength: 12000 },
            extraction_schema: { type: "object" },
            cache_policy: { type: "string", enum: ["auto", "prefer", "refresh", "none", "persistent"], default: "auto" },
            require_fulltext: { type: "boolean", default: false },
            max_concurrency: { type: "integer", minimum: 1, description: "Optional caller-selected concurrency. Omit to read all selected papers concurrently." },
            read_return_mode: { type: "string", enum: ["none", "preview", "inline"], default: "none" },
            preview_chars: { type: "integer", minimum: 500, maximum: 12000, default: 3000 }
          }
        }
      ),
      async handle({ args }) {
        if (Object.hasOwn(args, "candidate_refs") && Object.hasOwn(args, "search_run_id")) return { type: "tool_result", content: { ok: false, error: "ambiguous_candidate_selection" } };
        const topK = asInteger(args.top_k, getReadPapersDefaultTopK(), 1, Number.MAX_SAFE_INTEGER);
        const focus = normalizeFocus(asString(args.focus)) || undefined;
        const cachePolicy = asString(args.cache_policy) || "auto";
        if (!["auto", "prefer", "refresh", "none", "persistent"].includes(cachePolicy)) return { type: "tool_result", content: { ok: false, error: "invalid_cache_policy" } };
        const cacheStore = input.context.services.readingDigestArtifacts ?? (process.env.READING_AGENT_UNIFIED_DIGEST_ARTIFACTS === "true" ? getDefaultReadingDigestArtifactStore() : undefined);
        if (cachePolicy === "persistent" && cacheStore?.persistence !== "durable") return { type: "tool_result", content: { ok: false, error: "persistent_digest_store_required" } };
        const readReturnMode = ["preview", "inline"].includes(asString(args.read_return_mode))
          ? asString(args.read_return_mode) as "preview" | "inline"
          : "none";
        const previewChars = asInteger(args.preview_chars, 3000, 500, 12000);
        const requireFulltext = asBoolean(args.require_fulltext, false);
        const readingPrompt = asString(args.reading_prompt) || undefined;
        const extractionSchema = args.extraction_schema && typeof args.extraction_schema === "object" && !Array.isArray(args.extraction_schema)
          ? args.extraction_schema as Record<string, unknown>
          : undefined;
        const candidateRefs = Array.isArray(args.candidate_refs)
          ? args.candidate_refs.map((item) => asString(item)).filter((item) => item.length > 0)
          : [];
        const rawPaperInputFields = [
          "papers",
          "paper",
          "title",
          "arxiv_id",
          "arxivId",
          "doi",
          "paper_id",
          "paperId",
          "pdf_path",
          "pdfPath",
          "pdf_url",
          "pdfUrl",
          "url",
          "path"
        ].filter((key) => Object.prototype.hasOwnProperty.call(args, key));
        if (rawPaperInputFields.length > 0) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: "raw_paper_input_forbidden",
              invalid_fields: rawPaperInputFields,
              message:
                "Read accepts only candidate_refs, or search_run_id with top_k. Raw paper objects, titles, identifiers, paths, and URLs must first be resolved by search_literature_offline or search_literature_online."
            }
          };
        }
        const resolved = resolveRegisteredCandidates({
          state,
          candidateRefs,
          searchRunId: asString(args.search_run_id) || undefined,
          topK
        });
        const requestedSearchRunId = asString(args.search_run_id) || undefined;
        const requestedRunRefs = requestedSearchRunId ? state.searchRuns.get(requestedSearchRunId) ?? null : null;
        if (!resolved.ok) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: resolved.error,
              unknown_candidate_refs: resolved.unknownCandidateRefs,
              message:
                "Read requires candidate_refs returned by search_literature_offline/search_literature_online/find_similar_papers, or an explicit valid search_run_id with top_k. Resolve every title, arXiv ID, DOI, or PDF first."
            }
          };
        }
        const candidates = resolved.candidates;

        if (candidates.length === 0) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: "no_candidates_to_read"
            }
          };
        }

        // Tool-calling models may resend an overlapping candidate batch while
        // deciding whether enough evidence has been collected. Avoid paying
        // the reader/backend cost twice for papers already digested in this
        // run, while making the no-op explicit to the model and trace.
        const requestKey = (candidate: ReadingPaperCandidate) => readingRequestKey(candidate, focus, readingPrompt, extractionSchema, requireFulltext);
        const unreadCandidates = candidates.filter((candidate) => cachePolicy === "refresh" || cachePolicy === "none" || !state.completedReadRequests.has(requestKey(candidate)) ||
          !state.paperDigests.some(digest => digest.candidateId === candidate.candidateId && !hasReaderFailure(digest) && (isCompleteReading(digest) || (!requireFulltext && digest.extraction?.reader_status === "unavailable"))));
        if (unreadCandidates.length === 0) {
          return {
            type: "tool_result",
            content: {
              ok: true,
              count: 0,
              success_count: 0,
              skipped_already_read_count: candidates.length,
              papers: [],
              failures: [],
              message: `All requested candidates were already read in this ${input.sessionState ? "session" : "turn"}; use the existing digests to continue synthesis.`
            }
          };
        }
        if (unreadCandidates.length < candidates.length) {
        }

        const { digests, failures, timeoutCount, readRunArtifactRef, digestArtifactRefs: digestRefs, cacheObservations } = await readCandidatesWithPolicy({
          backend,
          llm,
          candidates: unreadCandidates,
          sessionKey: input.sessionKey,
          projectId: input.projectId,
          traceId: input.traceId,
          jobState: paperReaderJobState,
          focus,
          readingPrompt,
          extractionSchema,
          digestArtifactStore: cacheStore,
          cachePolicy: cachePolicy as "auto" | "prefer" | "refresh" | "none" | "persistent",
          maxConcurrency: args.max_concurrency === undefined ? undefined : asInteger(args.max_concurrency, unreadCandidates.length, 1, Number.MAX_SAFE_INTEGER),
          requireFulltext
        });
        state.lastReadFailures = failures;

        if (digests.length > 0) {
          state.paperDigests = mergePaperDigests(state.paperDigests, digests);
        }
        for (const digest of digests) {
          if (!hasReaderFailure(digest) && (isCompleteReading(digest) || (!requireFulltext && digest.extraction?.reader_status === "unavailable")) && (!requireFulltext || classifyPaperEvidence(digest) === "fulltext")) {
            const candidate = unreadCandidates.find((item) => item.candidateId === digest.candidateId);
            if (candidate) state.completedReadRequests.add(requestKey(candidate));
          }
        }
        const readerFailedCount = digests.filter(hasReaderFailure).length;
        const incompleteCount = digests.filter(digest => digest.extraction?.status === "partial").length;
        const successfulCount = digests.length - readerFailedCount;
        const fullTextCount = digests.filter((item) => classifyPaperEvidence(item) === "fulltext").length;
        const items = digests.map((item, index) => {
          const itemHasFulltext = classifyPaperEvidence(item) === "fulltext";
          const itemStatus = hasReaderFailure(item) ? "reader_failed" : requireFulltext && !itemHasFulltext ? "needs_fulltext" : item.extraction?.status === "partial" ? "partial" : "complete";
          return {
            candidate_ref: resolved.candidateRefs.find(ref => state.candidateRegistry.get(ref)?.candidateId === item.candidateId),
            candidate_id: item.candidateId,
            title: item.title,
            bibliography: { authors: item.authors, year: item.year, venue: item.venue },
            status: itemStatus,
            fulltext_available: (item.extraction?.source_chars ?? 0) > 0,
            evidence_level: classifyPaperEvidence(item),
            digest_ref: digestRefs[index],
            ...digestManifest(item),
            digest_cache: cacheObservations.find(observation => observation.candidateId === item.candidateId)?.cache,
            ...(digestRefs[index] && cacheStore?.getArtifactFilePath ? { digest_file_path: cacheStore.getArtifactFilePath(digestRefs[index]!) } : {}),
            ...(readReturnMode === "inline" ? { digest: publicResearchDigest(item) } : {}),
            ...(readReturnMode === "preview" ? {
              preview: {
                contribution: item.contribution.slice(0, previewChars),
                method: item.method.slice(0, previewChars),
                experiments: item.experiments.slice(0, previewChars),
                limitations: item.limitations.slice(0, previewChars)
              }
            } : {})
          };
        });

        return {
          type: "tool_result",
          content: {
            ok: successfulCount > 0,
            status: successfulCount === 0 ? "failed" : failures.length > 0 || incompleteCount > 0 || (requireFulltext && fullTextCount < digests.length) ? "partial" : "complete",
            read_run_id: readRunArtifactRef,
            read_run_overview_path: readRunArtifactRef ? "/papers" : undefined,
            return_mode: readReturnMode,
            require_fulltext: requireFulltext,
            fulltext_requirement_met: !requireFulltext || (fullTextCount === digests.length && failures.length === 0),
            cache_policy: cachePolicy,
            digests_available_to_report: successfulCount > 0,
            reader_failed_count: readerFailedCount,
            handle_scope: input.sessionState ? "session" : "current_invocation",
            items,
            completed: successfulCount,
            failed: failures.length + readerFailedCount,
            extraction_incomplete_count: incompleteCount,
            fulltext_count: fullTextCount,
            fulltext_available_count: digests.filter(item => (item.extraction?.source_chars ?? 0) > 0).length,
            abstract_only_count: digests.filter(item => !hasReaderFailure(item) && classifyPaperEvidence(item) === "abstract").length,
            needs_fulltext_count: requireFulltext ? digests.filter(item => classifyPaperEvidence(item) !== "fulltext" && !((item.extraction?.source_chars ?? 0) > 0)).length : 0,
            ...(resolved.unknownCandidateRefs
              ? {
                status: "partial_candidate_ref_resolution",
                warning: "Some requested candidate_refs were not registered and were skipped.",
                unknown_candidate_refs: resolved.unknownCandidateRefs
              }
              : {}),
            count: digests.length,
            success_count: successfulCount,
            full_text_count: fullTextCount,
            fallback_digest_count: Math.max(digests.length - fullTextCount, 0),
            failed_count: failures.length + readerFailedCount,
            timeout_count: timeoutCount,
            ...(readRunArtifactRef ? { read_run_artifact_ref: readRunArtifactRef } : {}),
            ...(focus ? { focus } : {}),
            papers: readReturnMode === "inline" ? digests.map((item) => ({
              candidate_id: item.candidateId,
              paper_id: item.paperId,
              title: item.title,
              arxiv_id: item.arxivId,
              doi: item.doi,
              authors: item.authors,
              year: item.year,
              venue: item.venue,
              abstract: item.abstract,
              key_terms: item.keyTerms,
              contribution: item.contribution,
              method: item.method,
              experiments: item.experiments,
              limitations: item.limitations
            })) : [],
            failures: [...failures.map((item) => ({
              candidate_id: item.candidateId,
              paper_id: item.paperId,
              title: item.title,
              arxiv_id: item.arxivId,
              pdf_path: item.pdfPath,
              digest_cache: cacheObservations.find(observation => observation.candidateId === item.candidateId)?.cache,
              stage: item.stage,
              error: item.error,
              timeout: item.timeout,
              duration_ms: item.durationMs
            })), ...digests.filter(hasReaderFailure).map(item => ({ candidate_id: item.candidateId, paper_id: item.paperId, title: item.title, stage: "reader", error: item.extraction?.error || "reader_not_completed", fulltext_available: (item.extraction?.source_chars ?? 0) > 0 }))],
            ...(successfulCount === 0 ? { error: "no_papers_read_successfully" } : {})
          }
        };
      }
    },
    {
      definition: toolDefinition(
        "get_paper_references",
        "List references cited by a paper using exactly one stable identifier. Returns paginated citation-graph metadata and optional contexts, not fulltext or registered reading candidates. Resolve returned papers through search tools if reading is needed.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            identifier: { type: "string" },
            paper_id: { type: "string" },
            arxiv_id: { type: "string" },
            doi: { type: "string" },
            s2_id: { type: "string" },
            limit: { type: "integer" },
            offset: { type: "integer" },
            influential_only: { type: "boolean" },
            include_contexts: { type: "boolean" },
            fresh: { type: "boolean" }
          }
        }
      ),
      async handle({ args }) {
        if (!backend.getPaperReferences) {
          return notConfiguredToolResult("get_paper_references");
        }
        const identifiers = ["identifier", "paper_id", "arxiv_id", "doi", "s2_id"].filter(key => asString(args[key]));
        if (identifiers.length !== 1) return { type: "tool_result", content: { ok: false, error: "exactly_one_paper_identifier_required" } };
        const result = await backend.getPaperReferences({
          identifier: asString(args.identifier) || undefined,
          paperId: asString(args.paper_id) || undefined,
          arxivId: asString(args.arxiv_id) || undefined,
          doi: asString(args.doi) || undefined,
          s2Id: asString(args.s2_id) || undefined,
          limit: asInteger(args.limit, 20, 1, 100),
          offset: asInteger(args.offset, 0, 0, 100000),
          influentialOnly: asBoolean(args.influential_only, false),
          includeContexts: asBoolean(args.include_contexts, false),
          fresh: asBoolean(args.fresh, false)
        });
        return {
          type: "tool_result",
          content: {
            ok: result.status === "success",
            status: result.status,
            direction: result.direction,
            identifier: result.identifier,
            identifier_type: result.identifierType,
            external_id: result.externalId,
            total: result.total,
            count: result.count,
            offset: result.offset,
            limit: result.limit,
            cache_hit: result.cacheHit,
            results: result.results.map((item) => ({
              s2_paper_id: item.s2PaperId,
              doi: item.doi,
              arxiv_id: item.arxivId,
              title: item.title,
              authors: item.authors,
              year: item.year,
              venue: item.venue,
              is_influential: item.isInfluential,
              contexts: item.contexts,
              intents: item.intents
            })),
            ...(result.error ? { error: result.error } : {})
          }
        };
      }
    },
    {
      definition: toolDefinition(
        "get_paper_citations",
        "List papers citing a paper using exactly one stable identifier. Returns paginated citation-graph metadata and optional contexts, not fulltext or registered reading candidates. Resolve returned papers through search tools if reading is needed.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            identifier: { type: "string" },
            paper_id: { type: "string" },
            arxiv_id: { type: "string" },
            doi: { type: "string" },
            s2_id: { type: "string" },
            limit: { type: "integer" },
            offset: { type: "integer" },
            influential_only: { type: "boolean" },
            include_contexts: { type: "boolean" },
            fresh: { type: "boolean" }
          }
        }
      ),
      async handle({ args }) {
        if (!backend.getPaperCitations) {
          return notConfiguredToolResult("get_paper_citations");
        }
        const identifiers = ["identifier", "paper_id", "arxiv_id", "doi", "s2_id"].filter(key => asString(args[key]));
        if (identifiers.length !== 1) return { type: "tool_result", content: { ok: false, error: "exactly_one_paper_identifier_required" } };
        const result = await backend.getPaperCitations({
          identifier: asString(args.identifier) || undefined,
          paperId: asString(args.paper_id) || undefined,
          arxivId: asString(args.arxiv_id) || undefined,
          doi: asString(args.doi) || undefined,
          s2Id: asString(args.s2_id) || undefined,
          limit: asInteger(args.limit, 20, 1, 100),
          offset: asInteger(args.offset, 0, 0, 100000),
          influentialOnly: asBoolean(args.influential_only, false),
          includeContexts: asBoolean(args.include_contexts, false),
          fresh: asBoolean(args.fresh, false)
        });
        return {
          type: "tool_result",
          content: {
            ok: result.status === "success",
            status: result.status,
            direction: result.direction,
            identifier: result.identifier,
            identifier_type: result.identifierType,
            external_id: result.externalId,
            total: result.total,
            count: result.count,
            offset: result.offset,
            limit: result.limit,
            cache_hit: result.cacheHit,
            results: result.results.map((item) => ({
              s2_paper_id: item.s2PaperId,
              doi: item.doi,
              arxiv_id: item.arxivId,
              title: item.title,
              authors: item.authors,
              year: item.year,
              venue: item.venue,
              is_influential: item.isInfluential,
              contexts: item.contexts,
              intents: item.intents
            })),
            ...(result.error ? { error: result.error } : {})
          }
        };
      }
    },
    {
      definition: toolDefinition(
        "list_reader_candidates",
        "List/filter papers already read in this session state. Returns candidate_id/paper_id values for recall_reader. Sorted by match score then update time. The chat service persists the state across turns and restarts.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            query: { type: "string" },
            limit: { type: "integer" }
          }
        }
      ),
      async handle({ args }) {
        const query = asString(args.query);
        const limit = asInteger(args.limit, 8, 1, 30);
        const items = listSessionCandidates({
          papers: state.paperDigests,
          sessionKey: input.sessionKey,
          query,
          limit
        });

        return {
          type: "tool_result",
          content: {
            ok: true,
            count: items.length,
            items: items.map((item) => ({
              candidate_id: item.candidateId,
              paper_id: item.paperId,
              title: item.title,
              arxiv_id: item.arxivId,
              updated_at: item.updatedAt,
              one_line: item.oneLine
            }))
          }
        };
      }
    },
    {
      definition: toolDefinition("recall_reader", "Retrieve evidence for one paper in the session registry using candidate_id or paper_id. Default backend selects existing digest fields by question keywords; it does not reread fulltext or run a new Q&A model. Returns digest evidence and adds it to current readings for summary/report. Use artifact inspection for saved fulltext.", {
        type: "object",
        additionalProperties: false,
        properties: {
          candidate_id: { type: "string" },
          paper_id: { type: "string" },
          followup_question: { type: "string" }
        }
      }),
      async handle({ args }) {
        const candidateId = asString(args.candidate_id);
        const paperId = asString(args.paper_id);
        const followupQuestion = asString(args.followup_question) || text;
        if (Boolean(candidateId) === Boolean(paperId)) return { type: "tool_result", content: { ok: false, error: "exactly_one_session_paper_id_required" } };
        const target = resolveSessionPaper({
          papers: state.paperDigests,
          sessionKey: input.sessionKey,
          candidateId,
          paperId
        });

        if (!target) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: "session_candidate_not_found"
            }
          };
        }

        const recalled = await backend.recallPaper({
          candidate: target,
          followupQuestion,
          sessionKey: input.sessionKey,
          projectId: input.projectId
        });
        state.paperDigests = [recalled, ...state.paperDigests.filter((item) => item.candidateId !== recalled.candidateId)];

        return {
          type: "tool_result",
          content: {
            ok: true,
            candidate_id: recalled.candidateId,
            paper_id: recalled.paperId,
            title: recalled.title,
            contribution: recalled.contribution,
            method: recalled.method,
            experiments: recalled.experiments,
            limitations: recalled.limitations
          }
        };
      }
    },
    summarizeReadingsTool,
    {
      definition: toolDefinition(
        "write_deep_research_report",
        "Generate and persist a research report from existing paper digests plus optional stored evidence. Does not search or read missing papers. Omit candidate_refs for accumulated readings or select valid, already-read current-invocation handles. Supports explicit title/language and revision of a resumable report from the same session. Returns generation status, character count and report attachment metadata, plus handles for explicit inspection/revision. No report body or substantive summary is returned. On successful delivery, relay message, character count and attachment only. Do not define the topic, recite remembered paper counts or add a substantive summary unless explicitly requested. For partial results explain only the precise quality_issues returned here; do not invent the cause. Inspect or summarize the report only if the user asks. Complete digests need not be reread first. Failed reader results are rejected; successfully reread failed papers or explicitly select other successful candidates.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string", minLength: 1, maxLength: 500 },
            candidate_refs: { type: "array", minItems: 1, maxItems: 50, items: { type: "string" } },
            evidence_artifact_refs: { type: "array", maxItems: 20, items: { type: "string" } },
            language: { type: "string", default: "zh" },
            research_question: { type: "string", maxLength: 4000 },
            resume_report_run_id: { type: "string" }
          }
        }
      ),
      async handle({ args }) {
        if (!backend.writeDeepResearchReport) return notConfiguredToolResult("write_deep_research_report");
        const store = input.context.services.readingDigestArtifacts ?? (process.env.READING_AGENT_UNIFIED_DIGEST_ARTIFACTS === "true" ? getDefaultReadingDigestArtifactStore() : undefined);
        const resumeRunId = asString(args.resume_report_run_id);
        let previousReport: { runId: string; markdown: string } | undefined;
        let availablePapers = state.paperDigests;
        if (resumeRunId) {
          const previous = await store?.getArtifact(resumeRunId);
          const linked = store && (await store.listSessionArtifacts(input.sessionKey)).some(link => link.artifactRef === resumeRunId);
          const payload = previous?.payload as { reportMarkdown?: unknown; papers?: unknown } | undefined;
          if (!linked || previous?.kind !== "report" || typeof payload?.reportMarkdown !== "string" || !Array.isArray(payload.papers)) {
            return { type: "tool_result", content: { ok: false, error: "report_run_not_found", report_run_id: resumeRunId } };
          }
          const papers = payload.papers.filter((paper): paper is ReadingPaperDigest => Boolean(paper && typeof paper === "object" && typeof paper.candidateId === "string" && typeof paper.title === "string" && typeof paper.abstract === "string"));
          availablePapers = mergePaperDigests(papers, availablePapers);
          previousReport = { runId: resumeRunId, markdown: payload.reportMarkdown };
        }
        const requestedCandidateRefs = Array.isArray(args.candidate_refs) ? [...new Set(args.candidate_refs.map(item => normalizeCandidateRef(asString(item))))] : [];
        const selectedKeys = new Set<string>();
        for (const ref of requestedCandidateRefs) {
          const candidate = state.candidateRegistry.get(ref);
          if (!candidate) return { type: "tool_result", content: { ok: false, error: "unknown_candidate_ref", candidate_ref: ref } };
          const key = getPaperEntity(candidate);
          if (!availablePapers.some(paper => paper.candidateId === candidate.candidateId || getPaperEntity(paper) === key)) return { type: "tool_result", content: { ok: false, error: "candidate_not_read", candidate_ref: ref } };
          selectedKeys.add(key);
          selectedKeys.add(candidate.candidateId);
        }
        const reportPapers = requestedCandidateRefs.length ? availablePapers.filter(paper => selectedKeys.has(getPaperEntity(paper)) || selectedKeys.has(paper.candidateId)) : availablePapers;
        if (!reportPapers.length) return { type: "tool_result", content: { ok: false, error: "no_papers_to_write_deep_research_report" } };
        const failedReadings = reportPapers.filter(hasReaderFailure);
        if (failedReadings.length) return { type: "tool_result", content: { ok: false, error: "paper_reader_failed", papers: failedReadings.map(paper => ({ candidate_id: paper.candidateId, title: paper.title, extraction: paper.extraction })), next_recommended_tool: "read_papers", message: "Selected papers include failed reader results. Reread them successfully or explicitly select other successfully read candidates before writing a report." } };

        const evidenceArtifactRefs = Array.isArray(args.evidence_artifact_refs) ? [...new Set(args.evidence_artifact_refs.map(item => asString(item)))] : [];
        const evidenceArtifacts: Array<{ artifactRef: string; paperEntity?: string; kind: string; payload: unknown }> = [];
        for (const ref of evidenceArtifactRefs) {
          const artifact = await store?.getArtifact(ref);
          if (!artifact || !["digest", "evidence", "fulltext", "report_section"].includes(artifact.kind)) return { type: "tool_result", content: { ok: false, error: "invalid_evidence_artifact_ref", artifact_ref: ref } };
          if (artifact.kind === "digest" && artifact.payload && typeof artifact.payload === "object" && hasReaderFailure(artifact.payload as ReadingPaperDigest)) return { type: "tool_result", content: { ok: false, error: "evidence_reader_failed", artifact_ref: ref, next_recommended_tool: "read_papers" } };
          evidenceArtifacts.push({ artifactRef: ref, kind: artifact.kind, paperEntity: artifact.paperEntity, payload: artifact.payload });
        }
        const reportStartedAt = Date.now();
        let report = await backend.writeDeepResearchReport({
          userQuery: asString(args.research_question) || text,
          sourceMode: state.sourceMode,
          papers: reportPapers,
          sessionKey: input.sessionKey,
          projectId: input.projectId,
          traceId: input.traceId,
          invocationId: input.invocationId,
          chatId: input.chatId,
          title: asString(args.title) || undefined,
          candidateRefs: requestedCandidateRefs.length > 0 ? requestedCandidateRefs : undefined,
          evidenceArtifactRefs,
          evidenceArtifacts,
          previousReport,
          language: asString(args.language) || "zh",
          researchQuestion: asString(args.research_question) || undefined,
          resumeReportRunId: asString(args.resume_report_run_id) || undefined,
          searchHistory: buildReportSearchHistory(state)
        });
        report = annotateDeepResearchReport(report, text, reportPapers);
        if (reportPapers.some(paper => paper.extraction?.status === "partial")) report.quality = "partial";
        const reportPersistence = await persistReadingOutput({
          backend,
          context: input.context,
          projectId: input.projectId,
          sessionKey: input.sessionKey,
          jobId: input.jobId,
          traceId: input.traceId,
          sourceMode: state.sourceMode,
          userQuery: text,
          summary: null,
          deepResearchReport: report,
          paperDigests: reportPapers,
          replyText: report.reportMarkdown,
          createdAt: input.context.now().toISOString(),
          contentFileName: "report.md"
        });
        state.reportPersistenceStatus = reportPersistence.status;
        state.reportPersistenceError = reportPersistence.status === "failed" ? reportPersistence.error : undefined;
        if (reportPersistence.status === "success") {
          report.outputDir = reportPersistence.outputDir;
          report.reportPath = reportPersistence.contentPath;
          report.reportFileName = "report.md";
          if (reportPersistence.bibPath) {
            report.bibPath = reportPersistence.bibPath;
            report.bibFileName = report.bibFileName?.trim() || "references.bib";
          }
          report.resultPath = reportPersistence.resultPath;
          report.mimeType = "text/markdown";
          const checkedReport = await maybeRunDeepResearchCitationCheck({
            backend,
            context: input.context,
            projectId: input.projectId,
            sessionKey: input.sessionKey,
            jobId: input.jobId,
            traceId: input.traceId,
            sourceMode: state.sourceMode,
            userQuery: text,
            summary: null,
            report,
            paperDigests: reportPapers
          });
          Object.assign(report, checkedReport);
        }
        report.briefConclusion = report.briefConclusion?.trim() || buildDeepResearchBriefConclusion(report);
        const reportArtifactStore = input.context.services.readingDigestArtifacts ??
          (process.env.READING_AGENT_UNIFIED_DIGEST_ARTIFACTS === "true"
            ? getDefaultReadingDigestArtifactStore()
            : undefined);
        const reportRunId = `reportrun://${randomUUID()}`;
        let reportArtifactRef: string | undefined;
        if (reportArtifactStore) {
          reportArtifactRef = `reading://reports/${createHash("sha256").update(`${input.sessionKey}:${reportRunId}`).digest("hex")}`;
          await reportArtifactStore.putArtifact({
            artifactRef: reportArtifactRef,
            kind: "report",
            reportRunId,
            payload: report.reportMarkdown
          });
          await reportArtifactStore.linkSession({
            sessionId: input.sessionKey,
            artifactRef: reportArtifactRef,
            kind: "report"
          });
          await reportArtifactStore.putArtifact({ artifactRef: reportRunId, kind: "report", reportRunId,
            payload: { reportMarkdown: report.reportMarkdown, papers: reportPapers, evidenceArtifactRefs } });
          await reportArtifactStore.linkSession({ sessionId: input.sessionKey, artifactRef: reportRunId, kind: "report" });
        }
        state.paperDigests = availablePapers;
        state.deepResearchReport = report;
        state.summary = {
          overview: report.executiveSummary.join("\n") || report.title,
          themes: report.sections.map((section) => section.title).filter(Boolean),
          openQuestions: report.openQuestions,
          paperSummaries: []
        };

        const qualityIssues = reportPapers.flatMap(paper => [
          ...(paper.extraction?.status === "partial" ? [{ kind: "incomplete_extraction", paper: paper.title, warnings: paper.extraction.warnings.slice(0, 8), warning_count: paper.extraction.warnings.length }] : []),
          ...(classifyPaperEvidence(paper) !== "fulltext" ? [{ kind: "limited_source_evidence", paper: paper.title, evidence_level: classifyPaperEvidence(paper) }] : [])
        ]);
        const delivered = reportPersistence.status === "success";
        const complete = report.quality !== "partial";
        const reportAttachment = delivered ? buildDeepResearchReportAttachment(report) : null;
        // The tool result contains attachment metadata only. The runtime delivers
        // the actual file separately; embedding contentText would expose the body.
        const attachments = reportAttachment ? [{
          origin: reportAttachment.origin, resourceType: reportAttachment.resourceType,
          filePath: reportAttachment.filePath, fileName: reportAttachment.fileName,
          mimeType: reportAttachment.mimeType, label: reportAttachment.label
        }] : [];
        return {
          type: "tool_result",
          content: {
            ok: delivered,
            status: delivered ? (complete ? "complete" : "partial") : "failed",
            message: delivered
              ? `${complete ? "报告已生成" : "报告已生成，但存在证据或提取完整性限制"}，共 ${report.reportMarkdown.length} 字符，见附件。`
              : "报告未成功保存，无法交付附件。",
            report_markdown_chars: report.reportMarkdown.length,
            attachments,
            report_run_id: reportRunId,
            resumable: Boolean(reportArtifactStore),
            report_artifact_ref: reportArtifactRef,
            generation_mode: report.generationMode ?? "llm",
            report_quality: report.quality ?? "complete",
            persistence_status: reportPersistence.status,
            ...(qualityIssues.length ? { quality_issues: qualityIssues } : {}),
            ...(reportPersistence.status === "failed" ? { error: reportPersistence.error } : {}),
            ...(report.generationError ? { generation_error: report.generationError } : {})
          }
        };
      }
    },
    {
      definition: toolDefinition(
        "fetch_arxiv_assets",
        "Fetch arXiv PDF/asset metadata for one candidate registered in this invocation with an arXiv ID. Accepts the exact candidate_ref from a search tool. Returns backend resource metadata, not a semantic paper digest. Normal read_papers may already perform this recovery.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            candidate_ref: {
              type: "string",
              pattern: "^(?:cand_[A-Za-z0-9_-]+|candidate://(?:cand_[A-Za-z0-9_-]+|[A-Za-z0-9_-]+/[0-9]+))$"
            },
            timeout_s: { type: "integer" }
          },
          required: ["candidate_ref"]
        }),
      async handle({ args }) {
        if (!backend.fetchArxivAssets) {
          return notConfiguredToolResult("fetch_arxiv_assets");
        }
        const candidateRef = normalizeCandidateRef(asString(args.candidate_ref));
        const candidate = state.candidateRegistry.get(candidateRef);
        if (!candidate) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: "unknown_candidate_ref",
              message: "Fetch arXiv assets requires a candidate_ref returned by search_literature_offline, search_literature_online or find_similar_papers."
            }
          };
        }
        if (!candidate.arxivId) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: "candidate_has_no_arxiv_id",
              candidate_ref: candidateRef
            }
          };
        }
        const result = await backend.fetchArxivAssets({
          arxivId: candidate.arxivId,
          timeoutS: args.timeout_s === undefined ? undefined : asInteger(args.timeout_s, 90, 1, 300)
        });
        return {
          type: "tool_result",
          content: result
        };
      }
    },
    {
      definition: toolDefinition("extract_refs_from_mineru_middle_json", "Extract reference entries from an existing MinerU middle JSON artifact. Pass the middle JSON path produced by a prior MinerU conversion; this tool does not accept a PDF, search query, candidate_ref, or paper identifier and does not read the referenced papers.", {
        type: "object",
        additionalProperties: false,
        properties: {
          middle_json_path: { type: "string" }
        },
        required: ["middle_json_path"]
      }),
      async handle({ args }) {
        if (!backend.extractRefsFromMineruMiddleJson) {
          return notConfiguredToolResult("extract_refs_from_mineru_middle_json");
        }
        return {
          type: "tool_result",
          content: await backend.extractRefsFromMineruMiddleJson({
            middleJsonPath: asString(args.middle_json_path)
          })
        };
      }
    },
    {
      definition: toolDefinition(
        "convert_latex_src_to_markdown",
        "Convert a resolved local LaTeX source archive to Markdown through the configured backend; returns conversion artifacts/status, not candidate handles or semantic digests.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            archive_path: { type: "string" },
            arxiv_id: { type: "string" },
            output_root_dir: { type: "string" },
            use_cache: { type: "boolean" }
          },
          required: ["archive_path"]
        }),
      async handle({ args }) {
        if (!backend.convertLatexSrcToMarkdown) {
          return notConfiguredToolResult("convert_latex_src_to_markdown");
        }
        return {
          type: "tool_result",
          content: await backend.convertLatexSrcToMarkdown({
            archivePath: asString(args.archive_path),
            arxivId: asString(args.arxiv_id) || undefined,
            outputRootDir: asString(args.output_root_dir) || undefined,
            useCache: typeof args.use_cache === "boolean" ? args.use_cache : undefined
          })
        };
      }
    },
    {
      definition: toolDefinition(
        "unpack_latex_src",
        "Unpack a local LaTeX source archive into a directory; returns extraction status/paths. Does not convert to Markdown or read papers.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            archive_path: { type: "string" },
            output_dir: { type: "string" }
          },
          required: ["archive_path"]
        }),
      async handle({ args }) {
        if (!backend.unpackLatexSrc) {
          return notConfiguredToolResult("unpack_latex_src");
        }
        return {
          type: "tool_result",
          content: await backend.unpackLatexSrc({
            archivePath: asString(args.archive_path),
            outputDir: asString(args.output_dir) || undefined
          })
        };
      }
    },
    {
      definition: toolDefinition("glob", "Find files matching a glob within configured allowed filesystem roots. Returns file paths and bounded-scan metadata; may be incomplete. Does not search scholarly indexes or create reading candidate handles.", {
        type: "object",
        additionalProperties: false,
        properties: {
          pattern: { type: "string" },
          cwd: { type: "string" },
          limit: { type: "integer" }
        },
        required: ["pattern"]
      }),
      async handle({ args }) {
        if (!backend.globFiles) {
          return notConfiguredToolResult("glob");
        }
        return {
          type: "tool_result",
          content: await backend.globFiles({
            pattern: asString(args.pattern),
            cwd: asString(args.cwd) || undefined,
            limit: asInteger(args.limit, 100, 1, 1000)
          })
        };
      }
    },
    {
      definition: toolDefinition("read_text_file", "Read an entire text file within configured allowed roots (including skill, Markdown, JSON or report files). No paging or line-range parameters. PDF paths are rejected; use PDF conversion/read tools. Large files produce large results subject to generic context management.", {
        type: "object",
        additionalProperties: false,
        properties: {
          file_path: { type: "string" },
          encoding: { type: "string" }
        },
        required: ["file_path"]
      }),
      async handle({ args }) {
        if (!backend.readTextFile) {
          return notConfiguredToolResult("read_text_file");
        }
        return {
          type: "tool_result",
          content: await backend.readTextFile({
            filePath: asString(args.file_path),
            encoding: asString(args.encoding) || undefined
          })
        };
      }
    },
    {
      definition: toolDefinition("get_job_result", "Inspect one run from this session using the same run_* ID as the chat API. Returns state, answer, attachments and readable attached report content when available. Does not start, cancel or list runs. Report content may be large.", {
        type: "object",
        additionalProperties: false,
        properties: {
          job_id: { type: "string" }
        },
        required: ["job_id"]
      }),
      async handle({ args }) {
        const jobId = asString(args.job_id);
        if (!jobId) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: "job_id_required"
            }
          };
        }
        const job = input.context.services.jobs.getJob(jobId);
        const sameContextJob = job?.sessionKey === input.sessionKey ? job : null;
        if (!sameContextJob) {
          return {
            type: "tool_result",
            content: {
              ok: false,
              error: "job_not_found",
              job_id: jobId
            }
          };
        }
        const reportContext = await buildJobResultReportContext(sameContextJob.attachments);
        return {
          type: "tool_result",
          content: {
            ok: true,
            job: {
              jobId: sameContextJob.jobId,
              projectId: sameContextJob.projectId,
              traceId: sameContextJob.traceId,
              sessionKey: sameContextJob.sessionKey,
              taskKind: sameContextJob.taskKind,
              sourceAgentId: sameContextJob.sourceAgentId,
              targetAgentId: sameContextJob.targetAgentId,
              title: sameContextJob.title,
              inputText: sameContextJob.inputText,
              status: sameContextJob.status,
              createdAt: sameContextJob.createdAt,
              updatedAt: sameContextJob.updatedAt,
              initialReplyAckedAt: sameContextJob.initialReplyAckedAt,
              resultText: sameContextJob.resultText,
              attachments: reportContext.attachments,
              reportPath: reportContext.reportPath,
              reportReadStatus: reportContext.reportReadStatus,
              reportReadError: reportContext.reportReadError,
              reportMarkdown: reportContext.reportMarkdown,
              error: sameContextJob.error
            }
          }
        };
      }
    },
    {
      definition: toolDefinition("write_text_file", "Create or replace a text file within configured allowed roots, creating parent directories. Returns write status/path; does not validate report citations or attach a file to the response.", {
        type: "object",
        additionalProperties: false,
        properties: {
          file_path: { type: "string" },
          content: { type: "string" },
          encoding: { type: "string" }
        },
        required: ["file_path", "content"]
      }),
      async handle({ args }) {
        if (!backend.writeTextFile) {
          return notConfiguredToolResult("write_text_file");
        }
        return {
          type: "tool_result",
          content: await backend.writeTextFile({
            filePath: asString(args.file_path),
            content: asRawString(args.content),
            encoding: asString(args.encoding) || undefined
          })
        };
      }
    },
    {
      definition: toolDefinition("write_json_file", "Create or replace a JSON file within configured allowed roots, creating parent directories. Accepts any JSON value and optional pretty printing. Returns write status/path; does not validate citations or attach the file.", {
        type: "object",
        additionalProperties: false,
        properties: {
          file_path: { type: "string" },
          data: {
            type: ["object", "array", "string", "number", "boolean", "null"]
          },
          pretty: { type: "boolean" }
        },
        required: ["file_path", "data"]
      }),
      async handle({ args }) {
        if (!backend.writeJsonFile) {
          return notConfiguredToolResult("write_json_file");
        }
        return {
          type: "tool_result",
          content: await backend.writeJsonFile({
            filePath: asString(args.file_path),
            data: args.data,
            pretty: typeof args.pretty === "boolean" ? args.pretty : undefined
          })
        };
      }
    },
    {
      definition: toolDefinition(
        "web_search",
        "Search ordinary web pages through the configured web-search bridge, returning URLs/snippets. Does not register paper candidate handles. Separate from any mcp__web_search__web_search tool, which uses its own remote server schema and availability.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            query: { type: "string" },
            top_k: { type: "integer" }
          },
          required: ["query"]
        }
      ),
      async handle({ args }) {
        if (!backend.webSearch) {
          return notConfiguredToolResult("web_search");
        }
        return {
          type: "tool_result",
          content: await backend.webSearch({
            query: asString(args.query) || text,
            topK: asInteger(args.top_k, 5, 1, 20)
          })
        };
      }
    },
    {
      definition: toolDefinition(
        "web_read",
        "Read one ordinary http(s) web page through the configured web-read bridge. Returns remote page content/status. Does not resolve scholarly candidates, read local files or parse PDFs.",
        {
          type: "object",
          additionalProperties: false,
          properties: {
            url: { type: "string" },
            max_chars: { type: "integer" }
          },
          required: ["url"]
        }),
      async handle({ args }) {
        if (!backend.webRead) {
          return notConfiguredToolResult("web_read");
        }
        return {
          type: "tool_result",
          content: await backend.webRead({
            url: asString(args.url),
            maxChars: asInteger(args.max_chars, 8000, 500, 100000)
          })
        };
      }
    },
    {
      definition: toolDefinition("nexdr_research", "Run the optional configured external research backend for a topic. Returns that backend's result and does not register local candidate handles. May be unavailable.", {
        type: "object",
        additionalProperties: false,
        properties: {
          topic: { type: "string" },
          objective: { type: "string" }
        },
        required: ["topic"]
      }),
      async handle({ args }) {
        if (!backend.nexdrResearch) {
          return notConfiguredToolResult("nexdr_research");
        }
        return {
          type: "tool_result",
          content: await backend.nexdrResearch({
            topic: asString(args.topic) || text,
            objective: asString(args.objective) || undefined
          })
        };
      }
    }
  ];

  const tools = registeredTools.filter(tool => {
    const name = tool.definition.function.name;
    return isInternalReadingTool(name) || input.context.services.capabilities.isToolAllowed("reading", name);
  });
  const outcome = await runToolCallingLoop<ReplyResult>({
      contextManagement: { enabled: true },
      signal: input.signal,
      onCheckpoint: input.onCheckpoint ? messages => input.onCheckpoint!(messages, state) : undefined,
      llm,
      initialMessages: [
        {
          role: "system", content: await resolveReadingSystemPrompt({
            persistentSession: Boolean(input.sessionState),
            context: input.context, sessionKey: input.sessionKey, senderOpenId: input.senderOpenId,
            projectId: input.projectId, snapshotAtTurnId: input.snapshotAtTurnId,
            toolsForPrompt: tools.map((tool) => ({ name: tool.definition.function.name, description: tool.definition.function.description || "" }))
          })
        },
        ...(input.history ?? []),
        { role: "user", content: modelUserText }
      ],
      tools,
      parseTextResult(raw) {
        return raw.trim() ? { status: "ok", replyText: raw.trim(), iterations: 1, toolCalls: 0 } : null;
      },
      onNoResult({ toolCalls }) {
        return { status: "failed", replyText: "Reading Agent 未产出最终回复。", iterations: 1, toolCalls };
      },
      maxRounds: input.maxRounds
  });
  const result = {
    ...outcome.result,
    iterations: outcome.iterations,
    toolCalls: outcome.toolCalls,
    detail: { ...(outcome.result.detail ?? {}), toolHistory: outcome.history }
  };
  return finalizeReadingResult({ result, report: state.deepResearchReport });
}


function finalizeReadingResult(input: { result: ReplyResult; report: ReadingDeepResearchReport | null }): ReplyResult {
  const attachments = input.report ? buildDeepResearchAttachments(input.report) : [];
  return attachments.length ? { ...input.result, detail: { ...(input.result.detail ?? {}), persistenceStatus: "success", attachments,
    persistedOutputDir: input.report?.outputDir, persistedContentPath: input.report?.reportPath, persistedBibPath: input.report?.bibPath, persistedJsonPath: input.report?.resultPath } } : input.result;
}
