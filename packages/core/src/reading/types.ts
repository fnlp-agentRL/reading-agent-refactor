import type { ResearchNotes } from "./digest-v2.js";
/** Observation of digest-cache decisions for one read call, not asset/download caches. */
export interface ReadingCacheObservation {
  status: "hit" | "miss" | "bypassed" | "unavailable";
  reason: string;
  path?: string;
}
export interface ReadingPaperCacheTrace {
  unifiedStore: ReadingCacheObservation;
  markdownSidecar?: ReadingCacheObservation;
  readerInvoked: boolean;
}

export type ReadingSourceMode = "arxiv" | "scipapers";
export type ReadingSearchPolicy =
  | "offline_only"
  | "offline_then_online_fallback"
  | "online_allowed"
  | "online_only"
  | "offline_and_online";
export type ReadingSearchIntent = "paper_title" | "broad_topic" | "exact_identifier" | "mixed";
export type ReadingPaperEvidenceLevel = "candidate_only" | "bibliographic" | "abstract" | "fulltext";

export interface ReadingPaperCandidate {
  candidateId: string;
  paperId?: string;
  title: string;
  sourceMode: ReadingSourceMode;
  arxivId?: string;
  doi?: string;
  pdfPath?: string;
  abstract?: string;
  url?: string;
  score?: number;
  metadata?: Record<string, unknown>;
}

export interface ReadingPaperDigest extends Partial<ResearchNotes> {
  candidateId: string;
  paperId?: string;
  title: string;
  sourceMode: ReadingSourceMode;
  arxivId?: string;
  doi?: string;
  authors?: string[];
  year?: number;
  venue?: string;
  abstract: string;
  contribution: string;
  method: string;
  experiments: string;
  limitations: string;
  keyTerms: string[];
  referencesPath?: string;
  artifacts?: Record<string, unknown>;
  evidenceLevel?: ReadingPaperEvidenceLevel;
  updatedAt: string;
}

export interface ReadingPaperFailure {
  candidateId: string;
  paperId?: string;
  title: string;
  sourceMode: ReadingSourceMode;
  arxivId?: string;
  pdfPath?: string;
  stage: "fetch_assets" | "mineru" | "read_paper" | "timeout" | "unknown";
  error: string;
  timeout: boolean;
  durationMs: number;
}

export interface ReadingSummary {
  overview: string;
  themes: string[];
  openQuestions: string[];
  paperSummaries: Array<{
    paperId?: string;
    title: string;
    oneLine: string;
  }>;
}

export interface ReadingDeepResearchReport {
  title: string;
  reportMarkdown: string;
  generationMode?: "llm" | "llm_compact_retry" | "deterministic_fallback";
  generationError?: string;
  quality?: "complete" | "partial";
  targetCoverage?: {
    requested: string[];
    resolved: string[];
    unresolved: string[];
  };
  briefConclusion?: string;
  outputDir?: string;
  reportPath?: string;
  reportFileName?: string;
  resultPath?: string;
  mimeType?: string;
  executiveSummary: string[];
  sections: Array<{
    title: string;
    summary: string;
    paperIds: string[];
  }>;
  comparisonTables: Array<{
    title: string;
    markdown: string;
  }>;
  consensus: string[];
  disagreements: string[];
  limitations: string[];
  openQuestions: string[];
  references: Array<{
    id: number;
    citationKey?: string;
    evidenceLevel?: Exclude<ReadingPaperEvidenceLevel, "candidate_only">;
    title: string;
    paperId?: string;
    arxivId?: string;
    doi?: string;
    url?: string;
    authors?: string[];
    year?: number;
    venue?: string;
  }>;
  bibContent?: string;
  bibPath?: string;
  bibFileName?: string;
  citationCheck?: ReadingCitationCheckSummary;
  citationMap?: Record<string, string>;
  unverifiedCandidates?: Array<{
    title: string;
    candidateId?: string;
    reason: string;
  }>;
}

export interface ReadingSearchInput {
  query: string;
  sourceMode?: ReadingSourceMode;
  topK: number;
  sessionKey: string;
  projectId?: string;
  intent?: ReadingSearchIntent;
  searchQueries?: string[];
  keywords?: string[];
  relatedPapers?: Array<{
    title?: string;
    doi?: string;
    arxivId?: string;
  }>;
  filters?: {
    yearFrom?: number;
    yearTo?: number;
    categories?: string[];
  };
  discipline?: string;
  explicitPaperTarget?: boolean;
  searchPolicy?: ReadingSearchPolicy;
  requireReadableArtifacts?: boolean;
  onlineFallbackHint?: {
    eligible: boolean;
    reason?: string;
  };
}

export interface ReadingSearchResult {
  query: string;
  sourceMode: ReadingSourceMode;
  backend: string;
  items: ReadingPaperCandidate[];
}

export interface ReadingSearchHistoryEntry {
  sequence: number;
  searchedAt: string;
  query: string;
  backend: string;
  sourceMode: ReadingSourceMode;
  intent?: ReadingSearchIntent;
  searchPolicy?: ReadingSearchPolicy;
  searchQueries?: string[];
  keywords?: string[];
  filters?: {
    yearFrom?: number;
    yearTo?: number;
    categories?: string[];
  };
  discipline?: string;
  resultCount: number;
  accumulatedCandidateCount: number;
  selectedCount: number;
  clearlyFailed: boolean;
  candidateIds: string[];
}

export interface ReadingSimilarPapersInput {
  pdfPath?: string;
  title?: string;
  topK?: number;
  online?: boolean;
  mode?: "keyword" | "semantic" | "hybrid";
  sessionKey?: string;
  projectId?: string;
}

export interface ReadingCitationEdge {
  s2PaperId: string;
  doi?: string;
  arxivId?: string;
  title: string;
  authors: string[];
  year?: number;
  venue?: string;
  isInfluential: boolean;
  contexts?: string[] | null;
  intents?: string[] | null;
}

export interface ReadingCitationListResult {
  status: "success" | "error";
  direction: "references" | "citations";
  identifier: string;
  identifierType?: string;
  externalId?: string | null;
  total: number;
  count: number;
  offset: number;
  limit: number;
  cacheHit?: boolean;
  results: ReadingCitationEdge[];
  error?: string;
}

export interface ReadingCitationInput {
  identifier?: string;
  paperId?: string;
  arxivId?: string;
  doi?: string;
  s2Id?: string;
  limit?: number;
  offset?: number;
  influentialOnly?: boolean;
  includeContexts?: boolean;
  fresh?: boolean;
}

export interface ReadingCitationCheckInput {
  filePath?: string;
  fileText?: string;
  filename?: string;
  main?: string;
  llmUrl?: string;
  llmApiKey?: string;
  model?: string;
  dryRun?: boolean;
  limit?: number;
  timeoutS?: number;
}

export interface ReadingCitationCheckSummary {
  status: "success" | "skipped" | "failed";
  summary?: {
    total: number;
    high: number;
    medium: number;
    unknown: number;
    low: number;
  };
  results?: Array<Record<string, unknown>>;
  elapsedSeconds?: number;
  checkedFilename?: string;
  highRiskKeys?: string[];
  warningText?: string;
  error?: string;
}

export interface ReadingReadInput {
  candidate: ReadingPaperCandidate;
  sessionKey: string;
  projectId?: string;
}

export interface ReadingRecallInput {
  candidate: ReadingPaperDigest;
  followupQuestion: string;
  sessionKey: string;
  projectId?: string;
}

export interface ReadingSummarizeInput {
  userQuery: string;
  sourceMode: ReadingSourceMode;
  papers: ReadingPaperDigest[];
  sessionKey: string;
  projectId?: string;
  traceId?: string;
  invocationId?: string;
  chatId?: string;
}

export interface ReadingDeepResearchReportInput extends ReadingSummarizeInput {
  title?: string;
  candidateRefs?: string[];
  evidenceArtifactRefs?: string[];
  language?: string;
  researchQuestion?: string;
  resumeReportRunId?: string;
  previousReport?: { runId: string; markdown: string };
  evidenceArtifacts?: Array<{ artifactRef: string; paperEntity?: string; kind: string; payload: unknown }>;
  skillName?: string;
  skillContent?: string;
  searchHistory?: ReadingSearchHistoryEntry[];
}

export interface ReadingSessionCandidate {
  candidateId: string;
  paperId?: string;
  title: string;
  sourceMode: ReadingSourceMode;
  arxivId?: string;
  updatedAt: string;
  oneLine?: string;
}

export interface ReadingAgentBackend {
  getPaperMetadata?(candidate: ReadingPaperCandidate): Promise<Record<string, unknown>>;
  searchPapers?(input: import("./v2-search/types.js").SearchInput): Promise<import("./v2-search/types.js").SearchResult>;
  searchLiterature(input: ReadingSearchInput): Promise<ReadingSearchResult>;
  findSimilarPapers?(input: ReadingSimilarPapersInput): Promise<ReadingSearchResult>;
  readPaper(input: ReadingReadInput): Promise<ReadingPaperDigest>;
  recallPaper(input: ReadingRecallInput): Promise<ReadingPaperDigest>;
  summarize(input: ReadingSummarizeInput): Promise<ReadingSummary>;
  writeDeepResearchReport?(input: ReadingDeepResearchReportInput): Promise<ReadingDeepResearchReport>;
  qdrantSearch?(input: { query: string; topK?: number; scoreThreshold?: number }): Promise<ReadingSearchResult>;
  fetchArxivAssets?(input: { arxivId: string; timeoutS?: number }): Promise<Record<string, unknown>>;
  /** Internal CPU-only PDF text preparation; not an agent-callable tool. */
  pdfToMarkdown?(input: { pdfPath: string }): Promise<Record<string, unknown>>;
  mineruPdfToMarkdown?(input: {
    pdfPath: string;
    arxivId?: string;
    backend?: string;
    startPageId?: number;
    endPageId?: number;
    useCache?: boolean;
  }): Promise<Record<string, unknown>>;
  extractRefsFromMineruMiddleJson?(input: { middleJsonPath: string }): Promise<Record<string, unknown>>;
  convertLatexSrcToMarkdown?(input: {
    archivePath: string;
    arxivId?: string;
    outputRootDir?: string;
    useCache?: boolean;
  }): Promise<Record<string, unknown>>;
  unpackLatexSrc?(input: { archivePath: string; outputDir?: string }): Promise<Record<string, unknown>>;
  globFiles?(input: { pattern: string; cwd?: string; limit?: number }): Promise<Record<string, unknown>>;
  readTextFile?(input: { filePath: string; encoding?: string }): Promise<Record<string, unknown>>;
  writeTextFile?(input: { filePath: string; content: string; encoding?: string }): Promise<Record<string, unknown>>;
  writeJsonFile?(input: { filePath: string; data: unknown; pretty?: boolean }): Promise<Record<string, unknown>>;
  webSearch?(input: { query: string; topK?: number }): Promise<Record<string, unknown>>;
  webRead?(input: { url: string; maxChars?: number }): Promise<Record<string, unknown>>;
  nexdrResearch?(input: { topic: string; objective?: string }): Promise<Record<string, unknown>>;
  checkCitations?(input: ReadingCitationCheckInput): Promise<ReadingCitationCheckSummary>;
  getPaperReferences?(input: ReadingCitationInput): Promise<ReadingCitationListResult>;
  getPaperCitations?(input: ReadingCitationInput): Promise<ReadingCitationListResult>;
}
