export type SourceMode = "arxiv" | "scipapers";
export type EvidenceLevel = "candidate_only" | "bibliographic" | "abstract" | "fulltext";
export type ReadStatus = "reader_succeeded" | "fulltext" | "abstract_only" | "reader_failed" | "needs_fulltext";

export interface PaperCandidate {
  candidateRef: string;
  title: string;
  sourceMode: SourceMode;
  paperId?: string;
  arxivId?: string;
  doi?: string;
  abstract?: string;
  url?: string;
  pdfPath?: string;
  metadata: Record<string, unknown>;
}

export interface SearchRun {
  searchRunId: string;
  createdAt: string;
  query: string;
  candidates: PaperCandidate[];
  perQuery?: Array<{
    query: string;
    backend: string;
    status: "success" | "failed";
    count: number;
    error?: string;
  }>;
  constraints?: {
    requested: Record<string, unknown>;
    backend?: Record<string, unknown>;
  };
}

export interface RuntimeConfig {
  literatureHubUrl?: string;
  literatureHubTimeoutMs: number;
  literatureHubOnlineTimeoutMs: number;
}
export type SearchInput = Parameters<import("./literature-hub.js").LiteratureHub["search"]>[0];
export type SearchResult = Awaited<ReturnType<import("./literature-hub.js").LiteratureHub["search"]>>;
