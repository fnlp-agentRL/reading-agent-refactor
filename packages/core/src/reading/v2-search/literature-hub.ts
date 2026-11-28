import { staticSnapshotMode } from "../remote-assets.js";
// Search implementation synchronized from reading-mcp-v2; see PROVENANCE.md.
import { randomUUID } from "node:crypto";
import type { PaperCandidate, SearchRun, SourceMode } from "./types.js";
import type { RuntimeConfig } from "./types.js";
import { publicationDate, planDateSearch } from "./offline-date-search.js";

type AnyRecord = Record<string, any>;
type SearchInput = Parameters<LiteratureHub["search"]>[0];

function record(value: unknown): AnyRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as AnyRecord : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function hits(payload: AnyRecord): AnyRecord[] {
  for (const key of ["results", "items", "papers", "hits", "data"]) {
    const value = payload[key];
    if (Array.isArray(value)) return value as AnyRecord[];
    if (value && typeof value === "object") {
      for (const nested of ["results", "items", "papers", "hits"]) {
        if (Array.isArray(value[nested])) return value[nested] as AnyRecord[];
      }
    }
  }
  return [];
}

function candidateFromHit(hit: AnyRecord, runId: string, index: number, backend: string): PaperCandidate | null {
  const source = record(hit.source ?? hit.metadata);
  const title = text(hit.title ?? hit.paper_title ?? hit.name);
  if (!title) return null;
  const arxivId = text(hit.arxiv_id ?? hit.arxivId);
  const paperId = text(hit.paper_id ?? hit.paperId ?? hit.id ?? hit.local_paper_id);
  const doi = text(hit.doi);
  const publishedAt = text(hit.published_at ?? hit.publicationDate ?? source.published_at);
  const derivedYear = publishedAt && /^\d{4}/u.test(publishedAt) ? Number(publishedAt.slice(0, 4)) : undefined;
  const candidateRef = `candidate://${runId}/${index + 1}`;
  return {
    candidateRef,
    title,
    sourceMode: (text(hit.source_mode) as SourceMode | undefined) ?? "arxiv",
    paperId,
    arxivId,
    doi,
    abstract: text(hit.abstract ?? hit.summary),
    url: text(hit.url ?? hit.pdf_url ?? hit.abs_url),
    pdfPath: text(hit.pdf_path ?? hit.pdfPath ?? source.pdf_path),
    metadata: {
      ...source,
      ...hit,
      year: hit.year ?? source.year ?? derivedYear,
      published_at: publishedAt,
      paper_type: hit.paper_type ?? source.paper_type,
      backend,
      registeredAt: new Date().toISOString()
    }
  };
}

function orderedCandidates(candidates: PaperCandidate[], input: {
  online?: boolean;
  sortBy?: "relevance" | "year" | "created_at";
  order?: "asc" | "desc";
  sort?: "relevance" | "latest" | "oldest" | "citation_count";
}, exactPublicationDates = false): PaperCandidate[] {
  const mode = input.online ? input.sort ?? "relevance" : input.sortBy ?? "relevance";
  if (mode === "relevance") return candidates;

  const value = (candidate: PaperCandidate): number | undefined => {
    const metadata = record(candidate.metadata);
    if (mode === "citation_count") {
      const citations = Number(metadata.citation_count);
      return Number.isFinite(citations) ? citations : undefined;
    }
    if (mode === "created_at") {
      const raw = metadata.created_at;
      if (typeof raw === "number" && Number.isFinite(raw)) return raw;
      const parsed = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
      return Number.isNaN(parsed) ? undefined : parsed;
    }
    const year = Number(metadata.year ?? String(metadata.published_at ?? metadata.publicationDate ?? "").slice(0, 4));
    if (mode === "year" && !exactPublicationDates) return Number.isFinite(year) ? year : undefined;
    const parsed = Date.parse(String(metadata.published_at ?? metadata.publicationDate ?? ""));
    return Number.isNaN(parsed) ? (Number.isFinite(year) ? year : undefined) : parsed;
  };
  const descending = mode === "latest" || mode === "citation_count" || (mode !== "oldest" && input.order !== "asc");
  const present = candidates.filter((candidate) => value(candidate) !== undefined);
  const missing = candidates.filter((candidate) => value(candidate) === undefined);
  present.sort((left, right) => descending
    ? value(right)! - value(left)!
    : value(left)! - value(right)!);
  return present.concat(missing);
}

function uniqueCandidates(candidates: PaperCandidate[]): PaperCandidate[] {
  const unique = new Map<string, PaperCandidate>();
  for (const candidate of candidates) {
    const key = candidate.arxivId ? `arxiv:${candidate.arxivId.toLowerCase().replace(/v\d+$/u, "")}`
      : candidate.doi ? `doi:${candidate.doi.toLowerCase()}`
      : candidate.paperId ? `id:${candidate.paperId}`
      : `title:${candidate.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()}`;
    if (!unique.has(key)) unique.set(key, candidate);
  }
  return [...unique.values()];
}

export class LiteratureHub {
  constructor(private readonly config: RuntimeConfig) {}

  private async call(path: string, body: AnyRecord, timeoutMs = this.config.literatureHubTimeoutMs, signal?: AbortSignal): Promise<AnyRecord> {
    if (!this.config.literatureHubUrl) throw new Error("literature_hub_not_configured");
    const url = `${this.config.literatureHubUrl.replace(/\/+$/u, "")}${path}`;
    const deadline = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline
    });
    const raw = await response.text();
    let payload: AnyRecord = {};
    try {
      payload = record(raw ? JSON.parse(raw) : {});
    } catch {
      throw new Error(`literature_hub_invalid_json:${response.status}`);
    }
    if (!response.ok) {
      const detail = text(payload.error) ?? text(payload.message) ?? (
        Array.isArray(payload.detail) ? JSON.stringify(payload.detail).slice(0, 2000) : text(payload.detail)
      ) ?? "request_failed";
      throw new Error(`literature_hub_http_${response.status}:${detail}`);
    }
    return payload;
  }

  private offlineBody(input: SearchInput, query: string, page: number, perPage: number): AnyRecord {
    return {
      query,
      mode: input.mode ?? "hybrid",
      page,
      per_page: perPage,
      discipline: input.discipline,
      filters: input.filters,
      search_scope: input.searchScope,
      sort_by: input.sortBy ?? "relevance",
      order: input.order ?? "desc",
      enqueue_missing_markdown: false
    };
  }

  private async searchByDate(input: SearchInput, runId: string, queries: string[], plan: NonNullable<ReturnType<typeof planDateSearch>>) {
    const topK = input.topK ?? 20;
    const timeoutMs = Math.min(40_000, this.config.literatureHubTimeoutMs);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    const endpoint = "/api/v1/search/offline";
    const fieldLookup = input.searchScope?.every(field => field === "arxiv_id" || field === "doi")
      || (input.searchScope?.length === 1 && input.searchScope[0] === "authors");
    const shortPublicationWindow = plan.dateKeys.length === 2
      && Date.parse(plan.to) - Date.parse(plan.from) <= 92 * 86_400_000;
    const adaptiveTopicSearch = shortPublicationWindow && !input.mode && !input.searchScope
      && (!input.sortBy || input.sortBy === "relevance")
      && !plan.filters.authors_include && !plan.filters.authors_exclude;
    const preferSemantic = adaptiveTopicSearch && topK <= 10;
    const defaultMode = preferSemantic ? "semantic" : "hybrid";
    const firstMode = input.mode ?? (fieldLookup ? "keyword" : defaultMode);
    const retrieval: SearchInput = { ...input, filters: plan.filters, mode: firstMode };
    // A larger first keyword window can avoid executing the same lexical
    // search again to get the next page. Keep the hybrid/vector window smaller.
    const perPage = retrieval.mode === "keyword"
      ? Math.max(40, Math.min(100, topK * 7))
      : Math.max(40, Math.min(80, topK * 6));
    const attempts = queries.slice(0, 2).map(query => ({ query, page: 1 }));
    if (attempts.length === 1 && retrieval.mode === "keyword") attempts.push({ query: attempts[0]!.query, page: 2 });
    else if (attempts.length === 1 && adaptiveTopicSearch) attempts.push({ ...attempts[0]! });
    const candidates: PaperCandidate[] = [];
    const perQuery: NonNullable<SearchRun["perQuery"]> = [];
    const receipts: AnyRecord[] = [];
    let scanned = 0;
    let candidateLimit = 0;
    let moreHits = true;
    if (!plan.empty) {
      for (const [index, attempt] of attempts.entries()) {
        const { query, page } = attempt;
        if (signal.aborted || (page > 1 && !moreHits)) break;
        const retryEmptyTopic = index === 1 && adaptiveTopicSearch && !candidates.length;
        if (index === 1 && adaptiveTopicSearch && queries.length === 1 && !retryEmptyTopic) break;
        const mode = retryEmptyTopic ? "semantic" : firstMode;
        // Search a different supplied phrase first. Widen the primary phrase
        // only when there is no alternate and the first window missed the date.
        const windowSize = adaptiveTopicSearch && mode === "semantic" ? (retryEmptyTopic && queries.length === 1 ? 64 : 20) : perPage;
        candidateLimit += windowSize;
        try {
          const body = this.offlineBody({ ...retrieval, mode }, query, page, windowSize);
          const payload = await this.call(endpoint, body, Math.min(24_000, timeoutMs), signal);
          if (text(payload.error)) throw new Error(`literature_hub_search_failed:${payload.error}`);
          const pageHits = hits(payload).slice(0, windowSize);
          moreHits = Number(payload.total) > page * windowSize || pageHits.length === windowSize;
          let matched = 0;
          for (const hit of pageHits) {
            const candidate = candidateFromHit(hit, runId, scanned++, "literatureHub");
            const date = publicationDate(candidate?.metadata.published_at);
            if (!candidate || !date || date < plan.from || date > plan.to) continue;
            candidates.push(candidate);
            matched++;
          }
          receipts.push({ query, page, mode, constraints: record(payload.constraints) });
          perQuery.push({ query, backend: "literatureHub", status: "success", count: matched });
          if ((!input.sortBy || input.sortBy === "relevance") && uniqueCandidates(candidates).length >= topK) break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          perQuery.push({ query, backend: endpoint, status: "failed", count: 0, error: message });
          const trySemanticAfterTimeout = index === 0 && adaptiveTopicSearch && mode === "hybrid"
            && error instanceof Error && error.name === "TimeoutError" && !signal.aborted;
          if (!trySemanticAfterTimeout) break;
        }
      }
    }
    input.signal?.throwIfAborted();
    const matched = orderedCandidates(uniqueCandidates(candidates), input, true).slice(0, topK);
    const run: SearchRun = {
      searchRunId: runId,
      createdAt: new Date().toISOString(),
      query: input.query,
      candidates: matched,
      perQuery,
      constraints: {
        requested: input.filters ?? {},
        backend: {
          coverage: plan.empty ? "empty_filter_intersection" : "bounded_post_filter",
          post_filtered: plan.dateKeys,
          candidate_limit: candidateLimit,
          candidate_count: scanned,
          matched_result_count: matched.length,
          per_query: receipts
        }
      }
    };
    return { run, raw: { hits: matched.map(item => item.metadata), total: matched.length, constraints: run.constraints } };
  }

  async search(input: {
    query: string;
    searchQueries?: string[];
    topK?: number;
    online?: boolean;
    sourceMode?: SourceMode;
    filters?: Record<string, unknown>;
    discipline?: string;
    keywords?: string[];
    ingest?: boolean;
    download?: boolean;
    mode?: "keyword" | "semantic" | "hybrid";
    searchScope?: string[];
    sortBy?: "relevance" | "year" | "created_at";
    order?: "asc" | "desc";
    sort?: "relevance" | "latest" | "oldest" | "citation_count";
    signal?: AbortSignal;
  }): Promise<{ run: SearchRun; raw: AnyRecord }> {
    const runId = randomUUID();
    const additionalQueries = input.searchQueries ?? [];
    if (additionalQueries.length > 2) throw new Error("search_queries_max_2_additional");
    const queries = [...new Set([input.query, ...additionalQueries].map((item) => item.trim()).filter(Boolean))];
    const useOnline = Boolean(input.online);
    const datePlan = useOnline ? undefined : planDateSearch(input.filters);
    if (datePlan) return this.searchByDate(input, runId, queries, datePlan);
    const endpoint = useOnline ? "/api/v1/search/online" : "/api/v1/search/offline";
    const results = await Promise.allSettled(queries.map(async (query) => {
      const payload = await this.call(endpoint, useOnline ? {
        query,
        // This request is already one member of the bounded fan-out. Sending
        // the full query set here would make LiteratureHub execute every query
        // once per request, multiplying S2 and acquisition work.
        search_queries: [query],
        limit: input.topK ?? 20,
        top_k: input.topK ?? 20,
        save_to_library: staticSnapshotMode() ? false : (input.ingest ?? true),
        download: staticSnapshotMode() ? false : (input.download ?? true),
        download_pdf: staticSnapshotMode() ? false : (input.download ?? true),
        ingest: staticSnapshotMode() ? false : (input.ingest ?? true),
        discipline: input.discipline,
        keywords: input.keywords,
        filters: input.filters,
        sort: input.sort ?? "relevance"
      } : this.offlineBody(input, query, 1, input.topK ?? 20),
      useOnline ? this.config.literatureHubOnlineTimeoutMs : this.config.literatureHubTimeoutMs,
      useOnline ? undefined : input.signal);
      return { query, payload };
    }));

    if (!useOnline) input.signal?.throwIfAborted();
    const candidates: PaperCandidate[] = [];
    const perQuery: SearchRun["perQuery"] = [];
    const constraintReceipts: Array<{ query: string; constraints: AnyRecord }> = [];
    let firstRaw: AnyRecord = {};
    for (const result of results) {
      if (result.status === "fulfilled") {
        if (!Object.keys(firstRaw).length) firstRaw = result.value.payload;
        const queryItems = hits(result.value.payload)
          .map((hit, index) => candidateFromHit(hit, runId, candidates.length + index, useOnline ? "literatureHub-online" : "literatureHub"))
          .filter((item): item is PaperCandidate => Boolean(item));
        candidates.push(...queryItems);
        constraintReceipts.push({ query: result.value.query, constraints: record(result.value.payload.constraints) });
        perQuery.push({ query: result.value.query, backend: useOnline ? "literatureHub-online" : "literatureHub", status: "success", count: queryItems.length });
      } else {
        const error = result.reason instanceof Error ? result.reason.message : String(result.reason);
        perQuery.push({ query: queries[perQuery.length] ?? "unknown", backend: endpoint, status: "failed", count: 0, error });
      }
    }

    const unique = [...new Map(candidates.map((item) => [
      `${item.arxivId ?? ""}|${item.doi ?? ""}|${item.title.toLowerCase().replace(/\W+/gu, " ").trim()}`,
      item
    ])).values()];
    const deduped = orderedCandidates(unique, input).slice(0, input.topK ?? 20);
    const run: SearchRun = {
      searchRunId: runId,
      createdAt: new Date().toISOString(),
      query: input.query,
      candidates: deduped,
      perQuery,
      constraints: {
        requested: input.filters ?? {},
        backend: { per_query: constraintReceipts }
      }
    };
    return { run, raw: firstRaw };
  }

}
