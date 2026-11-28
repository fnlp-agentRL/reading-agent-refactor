import { staticSnapshotMode, resolveStaticAssets } from "./remote-assets.js";
/**
 * LiteratureHub Adapter
 *
 * Wraps LiteratureHub's REST API to match Reading Agent's expected interfaces.
 * This replaces direct Qdrant access + web PDF downloads with unified
 * local-first literature service calls.
 *
 * LiteratureHub endpoints used:
 *   POST /api/v1/search/offline   → hybrid search (keyword + semantic)
 *   POST /api/v1/search/online    → online search (Semantic Scholar) + optional ingest
 *   POST /api/v1/read             → unified paper read (auto identifier detection)
 *   POST /api/v1/papers/references → references lookup
 *   POST /api/v1/papers/citations → citations lookup
 *
 * The adapter intentionally accepts both older and newer LiteratureHub response
 * shapes so Reading Agent fallbacks keep working during backend rollout.
 */

import type {
ReadingCitationInput,
ReadingCitationListResult,
ReadingPaperCandidate,
ReadingSearchResult,
ReadingSimilarPapersInput
} from "./types.js";

// ---------------------------------------------------------------------------
// Config — set via runtime config (reading.backends.literatureHubUrl)
//          or env var LITERATURE_HUB_URL
// ---------------------------------------------------------------------------

function getLiteratureHubUrl(): string | null {
  const value = process.env.LITERATURE_HUB_URL?.trim();
  return value ? value : null;
}

function getLiteratureHubTimeoutMs(): number {
  const envS = process.env.LITERATURE_HUB_TIMEOUT_S?.trim();
  if (!envS) {
    return 120_000;
  }
  const parsedSeconds = Number.parseInt(envS, 10);
  if (!Number.isFinite(parsedSeconds) || parsedSeconds < 1) {
    return 120_000;
  }
  return parsedSeconds * 1000;
}

function getLiteratureHubOnlineTimeoutMs(): number {
  const envS = process.env.LITERATURE_HUB_ONLINE_TIMEOUT_S?.trim();
  if (!envS) {
    return 45_000;
  }
  const parsedSeconds = Number.parseInt(envS, 10);
  if (!Number.isFinite(parsedSeconds) || parsedSeconds < 1) {
    return 45_000;
  }
  return parsedSeconds * 1000;
}

function normalizeArxivIdForRead(arxivId?: string): string | undefined {
  const trimmed = arxivId?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/v\d+$/i, "");
}

function normalizeArxivIdForMatch(value?: string): string {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) {
    return "";
  }
  return trimmed.replace(/^arxiv:/u, "").replace(/v\d+$/iu, "");
}

function normalizeDoiForMatch(value?: string): string {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) {
    return "";
  }
  return trimmed.replace(/^https?:\/\/(?:dx\.)?doi\.org\//u, "").replace(/^doi:/u, "");
}

function normalizeTitleForMatch(value?: string): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function titleSimilarity(left?: string, right?: string): number {
  const leftTokens = new Set(normalizeTitleForMatch(left).split(" ").filter(Boolean));
  const rightTokens = new Set(normalizeTitleForMatch(right).split(" ").filter(Boolean));
  if (leftTokens.size === 0 || rightTokens.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) {
      intersection += 1;
    }
  }
  return intersection / Math.max(leftTokens.size, rightTokens.size);
}

function getOnlineFallbackEnabled(): boolean {
  const raw = process.env.READING_LITHUB_ONLINE_FALLBACK_ENABLED?.trim().toLowerCase();
  if (!raw) {
    return true;
  }
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function getOnlineFallbackTopK(): number {
  const raw = process.env.READING_LITHUB_ONLINE_TOP_K?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return 3;
  }
  return Math.min(20, Math.max(1, parsed));
}

function getOnlineFallbackMinTitleSim(): number {
  const raw = process.env.READING_LITHUB_ONLINE_MIN_TITLE_SIM?.trim();
  const parsed = raw ? Number.parseFloat(raw) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return 0.75;
  }
  return Math.min(0.95, Math.max(0.1, parsed));
}

function isPaperNotFoundError(error: unknown): boolean {
  const normalized = String(error ?? "").trim().toLowerCase();
  return (
    normalized.includes("paper_not_found") ||
    normalized.includes("paper not found") ||
    normalized.includes("not found in database") ||
    normalized.includes("not_found") ||
    /\bnot found\b/u.test(normalized)
  );
}

function hasReadableReadArtifact(payload: Record<string, unknown>): boolean {
  return Boolean(
    payload.markdown_path ||
      payload.markdownPath ||
      payload.structured_path ||
      payload.structuredPath ||
      payload.meta_path ||
      payload.metaPath ||
      payload.pdf_path ||
      payload.pdfPath
  );
}

function needsOnlineReadRecovery(input: {
  response: Record<string, unknown>;
  doi?: string;
  arxivId?: string;
  ensureMarkdown?: boolean;
}): { needed: boolean; reason?: string } {
  if (isPaperNotFoundError(input.response.error)) {
    return { needed: true, reason: "paper_not_found" };
  }
  if (input.response.status === "ok" || input.response.status === "success") {
    if (input.doi && !input.arxivId && input.ensureMarkdown === true && !hasReadableReadArtifact(input.response)) {
      return { needed: true, reason: "missing_readable_artifacts" };
    }
  }
  return { needed: false };
}

// ---------------------------------------------------------------------------
// Internal HTTP helper
// ---------------------------------------------------------------------------

async function callLiteratureHub<T = unknown>(
  path: string,
  body: unknown,
  options?: {
    timeoutMs?: number;
  }
): Promise<T> {
  const literatureHubTimeoutMs = options?.timeoutMs ?? getLiteratureHubTimeoutMs();
  const literatureHubUrl = getLiteratureHubUrl();
  if (!literatureHubUrl) {
    throw new Error("literaturehub_not_configured");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), literatureHubTimeoutMs);
  const startedAt = Date.now();
  const target = `${literatureHubUrl}${path}`;

  try {
    const response = await fetch(`${literatureHubUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`literaturehub_http_${response.status}: ${detail.slice(0, 200)}`);
    }
    return (await response.json()) as T;
  } catch (error) {
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Search adapter
// ---------------------------------------------------------------------------

interface LitHubSearchHit {
  id?: string;
  paper_id?: string;
  arxiv_id?: string;
  doi?: string;
  pdf_path?: string;
  markdown_path?: string;
  references_path?: string;
  structured_path?: string;
  title?: string;
  abstract?: string;
  authors?: string[];
  venue?: string;
  published_at?: string;
  score?: number;
  similarity_score?: number;
  source?: string;
  rank?: number;
  is_in_local?: boolean;
  local_paper_id?: string;
  year?: number;
  keywords?: string[];
  paper_type?: string;
  has_full_text?: boolean;
}

interface LitHubSimilarDocument {
  title?: string;
  path?: string;
  status?: string;
}

interface LitHubSearchResponse {
  status?: string;
  error_code?: string;
  hits?: LitHubSearchHit[];
  results?: LitHubSearchHit[];
  local_results?: LitHubSearchHit[];
  online_results?: LitHubSearchHit[];
  documents?: LitHubSimilarDocument[];
  total?: number;
  count?: number;
  mode_used?: string;
  discipline?: string | null;
}

interface LitHubOnlineSearchResponse {
  status?: string;
  source?: string;
  query?: string;
  count?: number;
  ingested?: number;
  saved_count?: number;
  pdf_downloaded?: number;
  pdfs_downloaded?: number;
  results?: LitHubSearchHit[];
}

function extractArxivIdFromPath(pathValue: string): string | undefined {
  const normalized = pathValue.trim();
  if (!normalized) {
    return undefined;
  }
  const matches = normalized.match(/\b\d{4}\.\d{4,5}(?:v\d+)?\b/gu);
  if (!matches || matches.length === 0) {
    return undefined;
  }
  return matches[matches.length - 1];
}

function mapSimilarDocumentToHit(document: LitHubSimilarDocument): LitHubSearchHit | null {
  const title = typeof document.title === "string" ? document.title.trim() : "";
  const pathValue = typeof document.path === "string" ? document.path.trim() : "";
  if (!title && !pathValue) {
    return null;
  }
  const inferredArxivId = extractArxivIdFromPath(pathValue);
  const lowerPath = pathValue.toLowerCase();
  const isMarkdown = lowerPath.endsWith(".md");
  const isPdf = lowerPath.endsWith(".pdf");
  return {
    id: inferredArxivId || undefined,
    paper_id: inferredArxivId || undefined,
    arxiv_id: inferredArxivId || undefined,
    title: title || pathValue,
    source: "similar-pdf-documents",
    pdf_path: isPdf ? pathValue : undefined,
    markdown_path: isMarkdown ? pathValue : undefined,
    has_full_text: isPdf || isMarkdown ? true : undefined
  };
}

function getSearchHitDedupeKey(hit: LitHubSearchHit): string {
  const paperId = typeof hit.paper_id === "string" ? hit.paper_id.trim() : "";
  if (paperId) {
    return `paper:${paperId}`;
  }
  const id = typeof hit.id === "string" ? hit.id.trim() : "";
  if (id) {
    return `id:${id}`;
  }
  const arxivId = typeof hit.arxiv_id === "string" ? hit.arxiv_id.trim() : "";
  if (arxivId) {
    return `arxiv:${arxivId}`;
  }
  const doi = typeof hit.doi === "string" ? hit.doi.trim().toLowerCase() : "";
  if (doi) {
    return `doi:${doi}`;
  }
  const title = typeof hit.title === "string" ? hit.title.trim().toLowerCase() : "";
  if (title) {
    return `title:${title}`;
  }
  const pdfPath = typeof hit.pdf_path === "string" ? hit.pdf_path.trim() : "";
  if (pdfPath) {
    return `pdf:${pdfPath}`;
  }
  const markdownPath = typeof hit.markdown_path === "string" ? hit.markdown_path.trim() : "";
  if (markdownPath) {
    return `md:${markdownPath}`;
  }
  return JSON.stringify(hit);
}

function dedupeSearchHits(hits: LitHubSearchHit[]): LitHubSearchHit[] {
  const deduped = new Map<string, LitHubSearchHit>();
  for (const hit of hits) {
    const key = getSearchHitDedupeKey(hit);
    if (!deduped.has(key)) {
      deduped.set(key, hit);
    }
  }
  return [...deduped.values()];
}

function listSearchHits(response: LitHubSearchResponse | LitHubOnlineSearchResponse): LitHubSearchHit[] {
  const hits = "hits" in response && Array.isArray(response.hits) ? response.hits : [];
  const documentHits =
    "documents" in response && Array.isArray(response.documents)
      ? response.documents
          .map((document) => mapSimilarDocumentToHit(document))
          .filter((document): document is LitHubSearchHit => Boolean(document))
      : [];
  const bucketedHits =
    "local_results" in response || "online_results" in response
      ? [
          ...(Array.isArray(response.local_results) ? response.local_results : []),
          ...(Array.isArray(response.online_results) ? response.online_results : [])
        ]
      : [];
  if (Array.isArray(response.results)) {
    return dedupeSearchHits([...hits, ...response.results, ...bucketedHits, ...documentHits]);
  }
  return dedupeSearchHits([...hits, ...bucketedHits, ...documentHits]);
}

function isErrorLikeSearchResponse(response: LitHubSearchResponse | LitHubOnlineSearchResponse): boolean {
  const record = response as Record<string, unknown>;
  const status = typeof record.status === "string" ? record.status.trim().toLowerCase() : "";
  return status === "error" || typeof record.error === "string";
}

function isErrorLikeSearchHit(hit: LitHubSearchHit): boolean {
  const record = hit as Record<string, unknown>;
  const title = typeof hit.title === "string" ? hit.title.trim().toLowerCase() : "";
  const error = typeof record.error === "string" ? record.error.trim() : "";
  if (error) {
    return true;
  }
  return (
    title.startsWith("error:") ||
    title.startsWith("similar search failed") ||
    title.includes("pdf_path does not exist") ||
    title.includes("paper_not_found") ||
    title.includes("not found in database")
  );
}

function extractArxivId(value: string): string | undefined {
  const normalized = value.trim();
  if (!normalized) {
    return undefined;
  }
  return /^\d{4}\.\d{4,5}(v\d+)?$/u.test(normalized) ? normalized : undefined;
}

function mapSearchHitToCandidate(input: {
  hit: LitHubSearchHit;
  mode?: string;
  backend: string;
  source?: string;
  extraMetadata?: Record<string, unknown>;
}): ReadingPaperCandidate {
  const hit = input.hit;
  const paperId = hit.id || hit.paper_id || undefined;
  const inferredArxivId =
    (typeof hit.arxiv_id === "string" ? hit.arxiv_id.trim() : "") ||
    (paperId ? extractArxivId(paperId) : undefined) ||
    (typeof hit.id === "string" ? extractArxivId(hit.id) : undefined);
  const score =
    typeof hit.score === "number"
      ? hit.score
      : typeof hit.similarity_score === "number"
        ? hit.similarity_score
        : undefined;
  const doi = (typeof hit.doi === "string" ? hit.doi.trim() : "") || undefined;
  return {
    candidateId: hit.id || hit.paper_id || `arxiv:${hit.title}`,
    paperId,
    title: hit.title!,
    sourceMode: "arxiv" as const,
    arxivId: inferredArxivId || undefined,
    doi,
    pdfPath: (typeof hit.pdf_path === "string" ? hit.pdf_path.trim() : "") || undefined,
    abstract: hit.abstract || undefined,
    score,
    metadata: {
      service: true,
      backend: input.backend,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.source || hit.source ? { source: input.source || hit.source } : {}),
      doi,
      authors: Array.isArray(hit.authors) ? hit.authors.filter((author) => typeof author === "string") : undefined,
      venue: (typeof hit.venue === "string" ? hit.venue.trim() : "") || undefined,
      year: typeof hit.year === "number" && Number.isInteger(hit.year) && hit.year >= 1 && hit.year <= 9999
        ? hit.year
        : typeof hit.published_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(hit.published_at)
          ? Number(hit.published_at.slice(0, 4)) || undefined
          : undefined,
      published_at: (typeof hit.published_at === "string" ? hit.published_at.trim() : "") || undefined,
      similarity_score: typeof hit.similarity_score === "number" ? hit.similarity_score : undefined,
      rank: typeof hit.rank === "number" ? hit.rank : undefined,
      is_in_local: typeof hit.is_in_local === "boolean" ? hit.is_in_local : undefined,
      local_paper_id:
        (typeof hit.local_paper_id === "string" ? hit.local_paper_id.trim() : "") || undefined,
      pdf_path: (typeof hit.pdf_path === "string" ? hit.pdf_path.trim() : "") || undefined,
      markdown_path: (typeof hit.markdown_path === "string" ? hit.markdown_path.trim() : "") || undefined,
      references_path: (typeof hit.references_path === "string" ? hit.references_path.trim() : "") || undefined,
      structured_path: (typeof hit.structured_path === "string" ? hit.structured_path.trim() : "") || undefined,
      has_full_text: typeof hit.has_full_text === "boolean" ? hit.has_full_text : undefined,
      ...(input.extraMetadata ?? {})
    }
  };
}

/**
 * Search LiteratureHub and transform results into Reading Agent's
 * ReadingSearchResult format.
 */
export async function searchViaLiteratureHub(input: {
  query: string;
  topK?: number;
  mode?: "keyword" | "semantic" | "hybrid";
  discipline?: string;
}): Promise<ReadingSearchResult> {
  const response = await callLiteratureHub<LitHubSearchResponse>(
    "/api/v1/search/offline",
    {
      query: input.query,
      mode: input.mode || "hybrid",
      page: 1,
      per_page: input.topK || 20,
      discipline: input.discipline || undefined,
    }
  );

  const items: ReadingPaperCandidate[] = listSearchHits(response)
    .filter((hit) => hit.title)
    .map((hit) => mapSearchHitToCandidate({ hit, backend: "literatureHub", mode: response.mode_used }));

  return {
    query: input.query,
    sourceMode: "arxiv",
    backend: "literatureHub",
    items,
  };
}

export async function searchOnlineViaLiteratureHub(input: {
  query: string;
  topK?: number;
  discipline?: string;
  searchQueries?: string[];
  keywords?: string[];
  relatedPapers?: Array<{
    title?: string;
    doi?: string;
    arxivId?: string;
  }>;
  ingest?: boolean;
  download?: boolean;
  filters?: {
    yearFrom?: number;
    yearTo?: number;
    categories?: string[];
  };
}): Promise<ReadingSearchResult & { ingested: number; pdfsDownloaded: number }> {
  const response = await callLiteratureHub<LitHubOnlineSearchResponse>(
    "/api/v1/search/online",
    {
      query: input.query,
      limit: input.topK || 10,
      top_k: input.topK || 10,
      search_queries: input.searchQueries && input.searchQueries.length > 0 ? input.searchQueries : undefined,
      keywords: input.keywords && input.keywords.length > 0 ? input.keywords : undefined,
      related_papers:
        input.relatedPapers && input.relatedPapers.length > 0
          ? input.relatedPapers.map((paper) => ({
              title: paper.title || undefined,
              doi: paper.doi || undefined,
              arxiv_id: paper.arxivId || undefined
            }))
          : undefined,
      save_to_library: staticSnapshotMode() ? false : (input.ingest ?? true),
      download: staticSnapshotMode() ? false : (input.download ?? true),
      download_pdf: staticSnapshotMode() ? false : (input.download ?? true),
      discipline: input.discipline || null,
      filters:
        input.filters && (input.filters.yearFrom || input.filters.yearTo || (input.filters.categories?.length ?? 0) > 0)
          ? {
              year_from: input.filters.yearFrom ?? null,
              year_to: input.filters.yearTo ?? null,
              categories: input.filters.categories?.length ? input.filters.categories : null
            }
          : undefined,
      ingest: staticSnapshotMode() ? false : (input.ingest ?? true)
    },
    {
      timeoutMs: getLiteratureHubOnlineTimeoutMs()
    }
  );

  const pdfsDownloaded =
    typeof response.pdf_downloaded === "number"
      ? response.pdf_downloaded
      : typeof response.pdfs_downloaded === "number"
        ? response.pdfs_downloaded
        : 0;

  const items: ReadingPaperCandidate[] = listSearchHits(response)
    .filter((hit) => hit.title)
    .map((hit) =>
      mapSearchHitToCandidate({
        hit,
        backend: "literatureHub",
        source: response.source || "semantic_scholar",
        extraMetadata: {
          ingested: typeof response.ingested === "number" ? response.ingested : undefined,
          saved_count: typeof response.saved_count === "number" ? response.saved_count : undefined,
          pdf_downloaded: typeof response.pdf_downloaded === "number" ? response.pdf_downloaded : undefined,
          pdfs_downloaded: pdfsDownloaded
        }
      })
    );

  return {
    query: input.query,
    sourceMode: "arxiv",
    backend: "literatureHub-online",
    items,
    ingested:
      typeof response.ingested === "number"
        ? response.ingested
        : typeof response.saved_count === "number"
          ? response.saved_count
          : 0,
    pdfsDownloaded
  };
}

export async function findSimilarPapersViaLiteratureHub(
  input: ReadingSimilarPapersInput
): Promise<ReadingSearchResult> {
  const buildSimilarRequestBody = (payload: { pdfPath?: string; title?: string }): Record<string, unknown> => ({
    ...(payload.pdfPath ? { pdf_path: payload.pdfPath } : {}),
    ...(payload.title ? { title: payload.title } : {}),
    top_k: input.topK || 20,
    online: input.online ?? true,
    ...(staticSnapshotMode() ? { ingest_online: false, download_online: false } : {}),
    mode: input.mode || "hybrid"
  });
  const mapSimilarItems = (response: LitHubSearchResponse): ReadingPaperCandidate[] =>
    isErrorLikeSearchResponse(response)
      ? []
      : (response.results?.length ? response.results : listSearchHits(response))
      .filter((hit) => !isErrorLikeSearchHit(hit))
      .filter((hit) => hit.title)
      .map((hit) =>
        mapSearchHitToCandidate({
          hit,
          backend: "literatureHub-similar-pdf",
          mode: response.mode_used || input.mode || "hybrid"
        })
      );

  const query = input.pdfPath || input.title || "";
  const initialResponse = await callLiteratureHub<LitHubSearchResponse>(
    "/api/v1/search/similar-pdf",
    buildSimilarRequestBody({
      pdfPath: input.pdfPath,
      title: input.title
    })
  );
  if (initialResponse.status === "failed" || initialResponse.error_code === "similar_search_request_failed") {
    throw new Error("similar_search_request_failed");
  }
  let items = mapSimilarItems(initialResponse);

  if (items.length === 0 && !input.pdfPath && input.title) {
    try {
      const resolved = await callLiteratureHub<LitHubReadResponse>("/api/v1/read", buildReadRequestBody({ title: input.title }));
      if (isReadResponseSuccessful(resolved)) {
        const resolvedPdfPath = typeof resolved.pdf_path === "string" ? resolved.pdf_path.trim() : "";
        const resolvedTitle = typeof resolved.title === "string" ? resolved.title.trim() : "";
        const shouldRetry = Boolean(
          resolvedPdfPath ||
            (resolvedTitle && resolvedTitle.length > 0 && resolvedTitle.toLowerCase() !== input.title.trim().toLowerCase())
        );
        if (shouldRetry) {
          const retryResponse = await callLiteratureHub<LitHubSearchResponse>(
            "/api/v1/search/similar-pdf",
            buildSimilarRequestBody({
              pdfPath: resolvedPdfPath || undefined,
              title: resolvedPdfPath ? undefined : resolvedTitle || input.title
            })
          );
          items = mapSimilarItems(retryResponse);
        }
      }
    } catch (error) {
    }
  }

  return {
    query,
    sourceMode: "arxiv",
    backend: "literatureHub-similar-pdf",
    items
  };
}

interface LitHubCitationResultItem {
  s2_paper_id?: string;
  s2PaperId?: string;
  id?: string;
  doi?: string | null;
  arxiv_id?: string | null;
  title?: string;
  authors?: string[];
  year?: number | null;
  venue?: string | null;
  is_influential?: boolean;
  contexts?: string[] | null;
  intents?: string[] | null;
}

interface LitHubCitationListResponse {
  status?: string;
  direction?: string;
  identifier?: string;
  identifier_type?: string;
  external_id?: string | null;
  total?: number;
  count?: number;
  offset?: number;
  limit?: number;
  cache_hit?: boolean;
  results?: LitHubCitationResultItem[];
  references?: LitHubCitationResultItem[];
  citations?: LitHubCitationResultItem[];
  error?: string;
}

function listCitationItems(
  response: LitHubCitationListResponse,
  direction: "references" | "citations"
): LitHubCitationResultItem[] {
  if (Array.isArray(response.results)) {
    return response.results;
  }
  if (direction === "references" && Array.isArray(response.references)) {
    return response.references;
  }
  if (direction === "citations" && Array.isArray(response.citations)) {
    return response.citations;
  }
  return [];
}

function mapLitHubCitationListResponse(
  response: LitHubCitationListResponse,
  input: ReadingCitationInput,
  direction: "references" | "citations"
): ReadingCitationListResult {
  const rawResults = listCitationItems(response, direction);
  const results = rawResults
    .filter((item) => typeof item.title === "string")
    .map((item) => ({
      s2PaperId: item.s2_paper_id || item.s2PaperId || item.id || "",
      doi: typeof item.doi === "string" ? item.doi : undefined,
      arxivId: typeof item.arxiv_id === "string" ? item.arxiv_id : undefined,
      title: item.title!,
      authors: Array.isArray(item.authors) ? item.authors.filter((author) => typeof author === "string") : [],
      year: typeof item.year === "number" ? item.year : undefined,
      venue: typeof item.venue === "string" ? item.venue : undefined,
      isInfluential: Boolean(item.is_influential),
      contexts: Array.isArray(item.contexts) ? item.contexts.filter((ctx) => typeof ctx === "string") : null,
      intents: Array.isArray(item.intents) ? item.intents.filter((intent) => typeof intent === "string") : null
    }));

  const identifier = resolveCitationInputIdentifier(input);

  return {
    status: response.status === "error" || response.error ? "error" : "success",
    direction,
    identifier: response.identifier || identifier,
    identifierType: response.identifier_type,
    externalId: response.external_id ?? null,
    total: typeof response.total === "number" ? response.total : results.length,
    count: typeof response.count === "number" ? response.count : results.length,
    offset: typeof response.offset === "number" ? response.offset : input.offset ?? 0,
    limit: typeof response.limit === "number" ? response.limit : input.limit ?? 20,
    cacheHit: typeof response.cache_hit === "boolean" ? response.cache_hit : undefined,
    results,
    error: typeof response.error === "string" ? response.error : undefined
  };
}

function resolveCitationInputIdentifier(input: ReadingCitationInput): string {
  return input.identifier ?? input.paperId ?? input.arxivId ?? input.doi ?? input.s2Id ?? "";
}

const DOI_RE = /^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/iu;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function buildCitationRequestBody(input: ReadingCitationInput): Record<string, unknown> {
  const identifier = resolveCitationInputIdentifier(input);
  const body: Record<string, unknown> = {
    identifier,
    limit: input.limit ?? 20,
    offset: input.offset ?? 0,
    influential_only: input.influentialOnly ?? false,
    include_contexts: input.includeContexts ?? false,
    fresh: input.fresh ?? false
  };
  if (input.doi) {
    body.doi = input.doi;
  } else if (DOI_RE.test(identifier)) {
    body.doi = identifier;
  }
  if (input.paperId) {
    body.paper_id = input.paperId;
  } else if (UUID_RE.test(identifier)) {
    body.paper_id = identifier;
  }
  return body;
}

export async function fetchReferencesViaLiteratureHub(
  input: ReadingCitationInput
): Promise<ReadingCitationListResult> {
  try {
    const response = await callLiteratureHub<LitHubCitationListResponse>(
      "/api/v1/papers/references",
      buildCitationRequestBody(input)
    );
    return mapLitHubCitationListResponse(response, input, "references");
  } catch (error) {
    return {
      status: "error",
      direction: "references",
      identifier: resolveCitationInputIdentifier(input),
      total: 0,
      count: 0,
      offset: input.offset ?? 0,
      limit: input.limit ?? 20,
      results: [],
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function fetchCitationsViaLiteratureHub(
  input: ReadingCitationInput
): Promise<ReadingCitationListResult> {
  try {
    const response = await callLiteratureHub<LitHubCitationListResponse>(
      "/api/v1/papers/citations",
      buildCitationRequestBody(input)
    );
    return mapLitHubCitationListResponse(response, input, "citations");
  } catch (error) {
    return {
      status: "error",
      direction: "citations",
      identifier: resolveCitationInputIdentifier(input),
      total: 0,
      count: 0,
      offset: input.offset ?? 0,
      limit: input.limit ?? 20,
      results: [],
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

// ---------------------------------------------------------------------------
// Read adapter
// ---------------------------------------------------------------------------

interface LitHubReadResponse {
  status?: string;
  id?: string;
  arxiv_id?: string;
  doi?: string;
  title?: string;
  abstract?: string;
  authors?: string[];
  venue?: string;
  year?: number;
  published_at?: string;
  has_full_text?: boolean;
  pdf_path?: string;
  markdown_path?: string;
  references_path?: string;
  structured_path?: string;
  error?: string;
}

function buildReadRequestBody(input: {
  arxivId?: string;
  paperId?: string;
  doi?: string;
  title?: string;
  ensureMarkdown?: boolean;
}): Record<string, unknown> {
  const arxivId = normalizeArxivIdForRead(input.arxivId);
  const identifier = input.paperId || arxivId || input.doi || input.title;
  return {
    ...(input.paperId ? { id: input.paperId, paper_id: input.paperId } : {}),
    ...(arxivId ? { arxiv_id: arxivId } : {}),
    ...(input.doi ? { doi: input.doi } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(identifier ? { identifier } : {}),
    include_legacy: true,
    ...(staticSnapshotMode() ? { ensure_markdown: false } : typeof input.ensureMarkdown === "boolean" ? { ensure_markdown: input.ensureMarkdown } : {})
  };
}

function isReadResponseSuccessful(response: LitHubReadResponse): boolean {
  const status = typeof response.status === "string" ? response.status.trim().toLowerCase() : "";
  if (status === "error" || response.error) {
    return false;
  }
  if (!status) {
    return Boolean(response.id || response.title || response.pdf_path || response.markdown_path);
  }
  return status === "ok" || status === "success";
}

/**
 * Resolve paper assets via LiteratureHub.
 * Returns local PDF path directly — no web download needed.
 */
export async function fetchArxivAssetsViaLiteratureHub(input: {
  arxivId: string;
}): Promise<Record<string, unknown>> {
  try {
    const response = await callLiteratureHub<LitHubReadResponse>("/api/v1/read", buildReadRequestBody(input));

    if (!isReadResponseSuccessful(response)) {
      return {
        status: "error",
        error: response.error || "paper_not_found",
        arxiv_id: input.arxivId,
      };
    }

    if (staticSnapshotMode()) Object.assign(response, await resolveStaticAssets({ ...response }));
    return {
      status: "ok",
      arxiv_id: response.arxiv_id,
      title: response.title,
      abstract: response.abstract,
      authors: response.authors, year: response.year, published_at: response.published_at, venue: response.venue, doi: response.doi,
      paper_id: response.id,
      pdf_path: response.pdf_path || null,
      markdown_path: response.markdown_path || null,
      references_path: response.references_path || null,
      structured_path: response.structured_path || null,
      has_full_text: response.has_full_text,
      source: "literatureHub",
    };
  } catch (error) {
    return {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
      arxiv_id: input.arxivId,
    };
  }
}

/**
 * Read a paper's full content via LiteratureHub.
 * Auto-detects identifier type (UUID, arXiv ID, DOI, title).
 */
export async function readPaperViaLiteratureHub(input: {
  arxivId?: string;
  paperId?: string;
  doi?: string;
  title?: string;
  ensureMarkdown?: boolean;
}): Promise<Record<string, unknown>> {
  const identifier = input.paperId || input.arxivId || input.doi || input.title;
  if (!identifier) {
    return { status: "error", error: "no_identifier_provided" };
  }

  const requestBody = buildReadRequestBody(input);
  const response = await callLiteratureHub<LitHubReadResponse>("/api/v1/read", requestBody);

  if (!isReadResponseSuccessful(response)) {
    return { status: "error", error: response.error || "read_failed" };
  }
  if (staticSnapshotMode()) Object.assign(response, await resolveStaticAssets({ ...response }));
  return {
    status: "ok",
    title: response.title,
    abstract: response.abstract,
    arxiv_id: response.arxiv_id,
    doi: response.doi,
    paper_id: response.id,
    authors: response.authors,
    year: response.year,
    venue: response.venue,
    published_at: response.published_at,
    pdf_path: response.pdf_path,
    markdown_path: response.markdown_path,
    references_path: response.references_path,
    structured_path: response.structured_path,
    has_full_text: response.has_full_text,
    source: "literatureHub",
  };
}

function buildOnlineReadRecoveryQuery(input: {
  arxivId?: string;
  paperId?: string;
  doi?: string;
  title?: string;
}): string {
  const arxivId = normalizeArxivIdForMatch(input.arxivId || input.paperId);
  if (arxivId && /^\d{4}\.\d{4,5}$/u.test(arxivId)) {
    return `arXiv:${arxivId}`;
  }
  const doi = normalizeDoiForMatch(input.doi);
  if (doi) {
    return doi;
  }
  const title = input.title?.trim();
  if (title) {
    return title;
  }
  return input.paperId?.trim() || "";
}

function selectBestOnlineReadCandidate(
  input: {
    arxivId?: string;
    paperId?: string;
    doi?: string;
    title?: string;
  },
  items: ReadingPaperCandidate[]
): { candidate?: ReadingPaperCandidate; reason: string; score?: number } {
  const requestedArxivId = normalizeArxivIdForMatch(input.arxivId || input.paperId);
  const requestedDoi = normalizeDoiForMatch(input.doi);
  const requestedTitle = normalizeTitleForMatch(input.title);
  const minTitleSim = getOnlineFallbackMinTitleSim();

  if (requestedArxivId && /^\d{4}\.\d{4,5}$/u.test(requestedArxivId)) {
    const candidate = items.find((item) => {
      const candidateArxivId = normalizeArxivIdForMatch(item.arxivId || item.paperId || item.candidateId);
      return candidateArxivId === requestedArxivId;
    });
    return candidate ? { candidate, reason: "arxiv_exact" } : { reason: "arxiv_no_exact_match" };
  }

  if (requestedDoi) {
    const candidate = items.find((item) => normalizeDoiForMatch(item.doi) === requestedDoi);
    return candidate ? { candidate, reason: "doi_exact" } : { reason: "doi_no_exact_match" };
  }

  if (requestedTitle) {
    const ranked = items
      .map((item) => ({
        item,
        score: titleSimilarity(input.title, item.title)
      }))
      .sort((left, right) => right.score - left.score);
    const best = ranked[0];
    if (best && best.score >= minTitleSim) {
      return { candidate: best.item, reason: "title_similarity", score: best.score };
    }
    return { reason: "title_no_close_match", score: best?.score };
  }

  const first = items[0];
  return first ? { candidate: first, reason: "first_candidate" } : { reason: "no_candidates" };
}

/**
 * Read a paper through LiteratureHub. When a local read reports paper_not_found
 * or ensureMarkdown cannot be satisfied by any readable local artifact, ask the
 * hub to acquire the paper online, then retry with the matched identifier.
 */
export async function readPaperViaLiteratureHubWithOnlineFallback(input: {
  arxivId?: string;
  paperId?: string;
  doi?: string;
  title?: string;
  ensureMarkdown?: boolean;
  /** Require a PDF or readable artifact without asking the hub to run GPU conversion. */
  requireReadableAssets?: boolean;
}): Promise<Record<string, unknown>> {
  let initial: Record<string, unknown>;
  try {
    initial = await readPaperViaLiteratureHub(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!isPaperNotFoundError(message)) {
      throw error;
    }
    initial = {
      status: "error",
      error: message,
      thrown: true
    };
  }
  const recovery = needsOnlineReadRecovery({
    response: initial,
    doi: input.doi,
    arxivId: input.arxivId,
    ensureMarkdown: input.ensureMarkdown || input.requireReadableAssets
  });
  if (!recovery.needed) {
    return initial;
  }
  if (!getOnlineFallbackEnabled()) {
    return initial;
  }

  const query = buildOnlineReadRecoveryQuery(input);
  if (!query) {
    return initial;
  }

  try {
    const online = await searchOnlineViaLiteratureHub({
      query,
      topK: getOnlineFallbackTopK(),
      ingest: !staticSnapshotMode(),
      download: !staticSnapshotMode()
    });
    const selected = selectBestOnlineReadCandidate(input, online.items);

    if (!selected.candidate) {
      return {
        ...initial,
        online_recovery_attempted: true,
        online_recovery_status: "no_match",
        online_recovery_reason: selected.reason
      };
    }

    const candidate = selected.candidate;
    const candidateArxivId = normalizeArxivIdForMatch(candidate.arxivId);
    const candidatePaperId = candidate.paperId?.trim();
    const paperIdForRetry =
      candidateArxivId && candidatePaperId && normalizeArxivIdForMatch(candidatePaperId) === candidateArxivId
        ? undefined
        : candidatePaperId;
    const retry = await readPaperViaLiteratureHub({
      paperId: paperIdForRetry,
      arxivId: candidate.arxivId,
      doi: candidate.doi,
      title: candidate.title || input.title,
      ensureMarkdown: input.ensureMarkdown
    });
    const retryHasReadableArtifact = hasReadableReadArtifact(retry);
    if (retry.status === "ok" && (input.ensureMarkdown !== true || retryHasReadableArtifact)) {
      return {
        ...retry,
        source: "literatureHub-online-read",
        online_recovery_attempted: true,
        online_recovery_status: "success",
        online_recovery_trigger: recovery.reason,
        online_recovery_reason: selected.reason,
        ingested: online.ingested,
        pdfs_downloaded: online.pdfsDownloaded
      };
    }
    return {
      ...retry,
      online_recovery_attempted: true,
      online_recovery_status:
        retry.status === "ok" && input.ensureMarkdown === true && !retryHasReadableArtifact
          ? "missing_readable_artifacts"
          : "retry_failed",
      online_recovery_trigger: recovery.reason,
      online_recovery_reason: selected.reason
    };
  } catch (error) {
    return {
      ...initial,
      online_recovery_attempted: true,
      online_recovery_status: "error",
      online_recovery_error: error instanceof Error ? error.message : String(error)
    };
  }
}

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

export async function checkLiteratureHubHealth(): Promise<boolean> {
  const literatureHubUrl = getLiteratureHubUrl();
  if (!literatureHubUrl) {
    return false;
  }
  try {
    const response = await fetch(`${literatureHubUrl}/health`, {
      signal: AbortSignal.timeout(5000)
    });
    return response.ok;
  } catch {
    return false;
  }
}
