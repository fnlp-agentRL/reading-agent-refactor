import { V2_SEARCH_DEFINITIONS } from "./definitions.js";
import { publicationDate } from "./offline-date-search.js";
import type { LlmToolDefinition } from "../../llm/openai-compatible-client.js";
import type { SearchInput, SearchResult, SearchRun } from "./types.js";

const COMMON_SEARCH_FILTER_KEYS = new Set(Object.keys(V2_SEARCH_DEFINITIONS[1]!.inputSchema.properties.filters.properties));
const OFFLINE_SEARCH_FILTER_KEYS = new Set(Object.keys(V2_SEARCH_DEFINITIONS[0]!.inputSchema.properties.filters.properties));
function asObject(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}
const SENSITIVE_KEY = /(?:api[_-]?key|authorization|cookie|password|secret|token|credential)/iu;

export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
    key,
    SENSITIVE_KEY.test(key) ? "[REDACTED_SECRET]" : redactSecrets(item)
  ]));
}

function normalizedSearchFilters(value: unknown, offline: boolean): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("search_filters_must_be_object");
  const input = value as Record<string, unknown>;
  const allowed = offline ? OFFLINE_SEARCH_FILTER_KEYS : COMMON_SEARCH_FILTER_KEYS;
  const unknown = Object.keys(input).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`unsupported_search_constraints:${unknown.sort().join(",")}`);
  const result: Record<string, unknown> = { ...input };
  for (const key of ["authors_include", "authors_exclude", "categories"] as const) {
    if (result[key] === undefined) continue;
    if (!Array.isArray(result[key]) || (result[key] as unknown[]).some((item) => typeof item !== "string" || !item.trim())) {
      throw new Error(`invalid_search_constraint:${key}`);
    }
    result[key] = [...new Set((result[key] as string[]).map((item) => item.trim()))];
    if ((result[key] as string[]).length > 20) throw new Error(`invalid_search_constraint:${key}`);
  }
  const yearFrom = result.year_from;
  const yearTo = result.year_to;
  if (yearFrom !== undefined && (!Number.isInteger(yearFrom) || Number(yearFrom) < 1800 || Number(yearFrom) > 2200)) throw new Error("invalid_search_constraint:year_from");
  if (yearTo !== undefined && (!Number.isInteger(yearTo) || Number(yearTo) < 1800 || Number(yearTo) > 2200)) throw new Error("invalid_search_constraint:year_to");
  if (typeof yearFrom === "number" && typeof yearTo === "number" && yearFrom > yearTo) throw new Error("invalid_search_constraint:year_range");
  for (const key of ["published_from", "published_to"] as const) {
    const item = result[key];
    if (item !== undefined && !publicationDate(item)) {
      throw new Error(`invalid_search_constraint:${key}`);
    }
  }
  if (typeof result.published_from === "string" && typeof result.published_to === "string" && result.published_from > result.published_to) {
    throw new Error("invalid_search_constraint:publication_date_range");
  }
  if (result.author_match !== undefined && result.author_match !== "any" && result.author_match !== "all") throw new Error("invalid_search_constraint:author_match");
  for (const key of ["has_full_text", "include_legacy"] as const) {
    if (result[key] !== undefined && typeof result[key] !== "boolean") throw new Error(`invalid_search_constraint:${key}`);
  }
  for (const key of ["paper_type", "venue", "collection_key", "collection_path"] as const) {
    if (result[key] !== undefined && (typeof result[key] !== "string" || !result[key].trim())) throw new Error(`invalid_search_constraint:${key}`);
  }
  if (result.collection_subdir !== undefined && result.collection_subdir !== "own" && result.collection_subdir !== "relatework") {
    throw new Error("invalid_search_constraint:collection_subdir");
  }
  return result;
}

function normalizedSearchScope(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const allowed = new Set(["title", "abstract", "keywords", "authors", "doi", "arxiv_id"]);
  if (!Array.isArray(value) || !value.length || value.some((item) => typeof item !== "string" || !allowed.has(item))) {
    throw new Error("invalid_search_scope");
  }
  return [...new Set(value as string[])];
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function additionalSearchQueries(value: unknown): string[] {
  const queries = asStrings(value);
  if (queries.length > 2) throw new Error("search_queries_max_2_additional");
  return queries;
}

export function candidateDto(candidate: any): Record<string, unknown> {
  const metadata = asObject(candidate.metadata);
  return {
    candidate_ref: candidate.candidateRef,
    title: candidate.title,
    source_mode: candidate.sourceMode,
    paper_id: candidate.paperId,
    arxiv_id: candidate.arxivId,
    doi: candidate.doi,
    abstract: candidate.abstract,
    authors: metadata.authors,
    year: metadata.year ?? (typeof metadata.published_at === "string" && /^\d{4}/u.test(metadata.published_at) ? Number(metadata.published_at.slice(0, 4)) : undefined),
    published_at: metadata.published_at ?? metadata.publicationDate,
    venue: metadata.venue,
    paper_type: metadata.paper_type ?? metadata.publication_types,
    has_full_text: metadata.has_full_text ?? Boolean(candidate.pdfPath),
    citation_count: metadata.citation_count,
    url: candidate.url,
    pdf_path: candidate.pdfPath,
    metadata: redactSecrets(metadata)
  };
}


export const v2SearchToolDefinitions: LlmToolDefinition[] = V2_SEARCH_DEFINITIONS.map(tool => ({
  type: "function", function: { name: tool.name, description: tool.description, parameters: structuredClone(tool.inputSchema) }
}));

export async function executeV2Search(name: string, args: Record<string, any>, search: (input: SearchInput) => Promise<SearchResult>, onRun: (run: SearchRun) => void | Promise<void>): Promise<Record<string, unknown>> {
  try {
    switch(name) {
        case "search_literature_offline": {
          if (args.constraint_mode !== undefined && args.constraint_mode !== "strict") throw new Error("unsupported_constraint_mode");
          if (args.mode !== undefined && !["keyword", "semantic", "hybrid"].includes(args.mode)) throw new Error("invalid_search_mode");
          if (args.sort_by !== undefined && !["relevance", "year", "created_at"].includes(args.sort_by)) throw new Error("invalid_search_sort_by");
          if (args.order !== undefined && args.order !== "asc" && args.order !== "desc") throw new Error("invalid_search_order");
          const filters = normalizedSearchFilters(args.filters, true);
          const topK = args.top_k ?? 10;
          if (!Number.isInteger(topK) || topK < 1 || topK > 50) throw new Error("invalid_search_top_k");
          const result = await search({
            query: String(args.query ?? ""),
            searchQueries: additionalSearchQueries(args.search_queries),
            topK,
            online: false,
            mode: args.mode === "keyword" || args.mode === "semantic" || args.mode === "hybrid" ? args.mode : undefined,
            discipline: typeof args.discipline === "string" ? args.discipline : undefined,
            filters,
            searchScope: normalizedSearchScope(args.search_scope),
            sortBy: args.sort_by === "year" || args.sort_by === "created_at" ? args.sort_by : "relevance",
            order: args.order === "asc" ? "asc" : "desc"
          });
          await onRun(result.run);
          return ({ status: result.run.perQuery?.some((item) => item.status === "failed") ? "partial" : "complete", search_run_id: result.run.searchRunId, constraints: result.run.constraints, candidates: result.run.candidates.map(candidateDto), per_query: result.run.perQuery, executed_query_count: result.run.perQuery?.length ?? 0 });
        }
        case "search_literature_online": {
          if (args.constraint_mode !== undefined && args.constraint_mode !== "strict") throw new Error("unsupported_constraint_mode");
          if (args.sort !== undefined && !["relevance", "latest", "oldest", "citation_count"].includes(args.sort)) throw new Error("invalid_search_sort");
          const filters = normalizedSearchFilters(args.filters, false);
          const result = await search({
            query: String(args.query ?? ""),
            searchQueries: additionalSearchQueries(args.search_queries),
            topK: Number(args.top_k ?? 10),
            online: true,
            discipline: typeof args.discipline === "string" ? args.discipline : undefined,
            keywords: asStrings(args.keywords),
            ingest: args.ingest !== false,
            download: args.download !== false,
            filters,
            sort: args.sort === "latest" || args.sort === "oldest" || args.sort === "citation_count" ? args.sort : "relevance"
          });
          await onRun(result.run);
          return ({ status: result.run.perQuery?.some((item) => item.status === "failed") ? "partial" : "complete", search_run_id: result.run.searchRunId, constraints: result.run.constraints, candidates: result.run.candidates.map(candidateDto), per_query: result.run.perQuery, executed_query_count: result.run.perQuery?.length ?? 0 });
        }
      default: throw new Error("unknown_search_tool");
    }
  } catch (error) {
    return { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}
