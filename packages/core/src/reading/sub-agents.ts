import { DIGEST_EXTRACTION_VERSION, evidenceText, isCurrentResearchDigest, mergePaperMetadata, normalizeResearchNotes, parseResearchOutput } from "./digest-v2.js";
import type { ReadingCacheObservation } from "./types.js";
import { createHash } from "node:crypto";
import { mkdir,readFile,realpath,writeFile } from "node:fs/promises";
import { basename,delimiter,dirname,extname,isAbsolute,relative,resolve,sep } from "node:path";

import { traceLlmGenerate } from "../llm/llm-call-trace.js";
import { recordAgentTrace } from "../llm/agent-trace.js";
import { staticSnapshotMode } from "./remote-assets.js";
import type { LlmChatClient } from "../llm/openai-compatible-client.js";
import type { ReadingServices } from "../types.js";
import type {
ReadingPaperCandidate,
ReadingAgentBackend,
ReadingPaperDigest,
ReadingPaperFailure,
ReadingSourceMode,
ReadingSummarizeInput,
ReadingSummary
} from "./types.js";

function nowIso(): string {
  return new Date().toISOString();
}

const PAPER_DIGEST_CACHE_VERSION = DIGEST_EXTRACTION_VERSION;

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function safeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const dedup = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      continue;
    }
    const normalized = item.trim();
    if (!normalized) {
      continue;
    }
    dedup.add(normalized);
  }
  return [...dedup];
}

function safeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function parsePositiveYear(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  const parsed = Number.parseInt(safeString(value), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function safeParagraphs(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function safeJsonObject(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  if (!text) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    const first = text.indexOf("{");
    const last = text.lastIndexOf("}");
    if (first < 0 || last <= first) {
      return null;
    }
    try {
      const parsed = JSON.parse(text.slice(first, last + 1)) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
}

function normalizeSectionName(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gu, " ");
}

function flattenSectionNode(node: Record<string, unknown>, limit = 8): string {
  const paragraphs = safeParagraphs(node.paragraphs).slice(0, limit);
  if (paragraphs.length > 0) {
    return paragraphs.join("\n");
  }
  const subsections = safeRecord(node.subsections);
  const nested: string[] = [];
  for (const child of Object.values(subsections)) {
    if (!child || typeof child !== "object") {
      continue;
    }
    const text = flattenSectionNode(child as Record<string, unknown>, limit);
    if (text) {
      nested.push(text);
    }
    if (nested.length >= limit) {
      break;
    }
  }
  return nested.join("\n");
}

function matchSectionText(
  sectionDict: Record<string, unknown>,
  aliases: string[],
  excludeAliases: string[] = []
): string {
  const matchesAlias = (title: string, aliasRaw: string): boolean => {
    const alias = aliasRaw.trim().toLowerCase();
    if (!alias) {
      return false;
    }
    const hasAsciiWord = /[a-z0-9]/u.test(alias);
    const hasCjk = /[\u4e00-\u9fff]/u.test(alias);
    if (hasAsciiWord && !hasCjk) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
      const pattern = new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "u");
      return pattern.test(title);
    }
    return title.includes(alias);
  };
  const normalizedAliases = aliases.map((item) => normalizeSectionName(item));
  const normalizedExcludes = excludeAliases.map((item) => normalizeSectionName(item));
  for (const [title, node] of Object.entries(sectionDict)) {
    if (!node || typeof node !== "object") {
      continue;
    }
    const normalizedTitle = normalizeSectionName(title);
    if (normalizedExcludes.some((alias) => matchesAlias(normalizedTitle, alias))) {
      continue;
    }
    if (normalizedAliases.some((alias) => matchesAlias(normalizedTitle, alias))) {
      const text = flattenSectionNode(node as Record<string, unknown>);
      if (text) {
        return text;
      }
    }
    const subsections = safeRecord((node as Record<string, unknown>).subsections);
    if (Object.keys(subsections).length > 0) {
      const text = matchSectionText(subsections, aliases, excludeAliases);
      if (text) {
        return text;
      }
    }
  }
  return "";
}

function firstMeaningfulLine(markdown: string): string {
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    return line.replace(/^#+\s*/u, "").trim();
  }
  return "";
}

function truncateText(value: string, maxLength = 1600): string {
  const text = value.trim().replace(/\n{3,}/gu, "\n\n");
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength).trim()}...`;
}

function buildKeyTermsFromText(value: string): string[] {
  const seen = new Set<string>();
  for (const token of value
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/gu)
    .map((item) => item.trim())
    .filter((item) => item.length > 2)) {
    if (seen.has(token)) {
      continue;
    }
    seen.add(token);
    if (seen.size >= 8) {
      break;
    }
  }
  return [...seen];
}

function isWithinTrustedRoot(filePath: string, rootDir: string): boolean {
  const fileResolved = resolve(filePath);
  const rootResolved = resolve(rootDir);
  const diff = relative(rootResolved, fileResolved);
  return diff === "" || (!isAbsolute(diff) && diff !== ".." && !diff.startsWith(`..${sep}`));
}

async function canonicalizePath(pathValue: string): Promise<string> {
  try {
    return await realpath(pathValue);
  } catch {
    return resolve(pathValue);
  }
}

async function canonicalizeUniquePaths(paths: string[]): Promise<string[]> {
  const normalized = await Promise.all(paths.map((pathValue) => canonicalizePath(pathValue)));
  const dedup = new Set<string>();
  for (const item of normalized) {
    dedup.add(item);
  }
  return [...dedup];
}

interface ArtifactReadPolicy {
  trustedRoots: string[];
  trustedOutputDir: string | null;
}

async function buildArtifactReadPolicy(artifacts: Record<string, unknown>): Promise<ArtifactReadPolicy> {
  const staticRoots = new Set<string>();
  const configuredRoots = (process.env.READING_FILE_TOOL_ROOTS ?? "")
    .split(delimiter)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  for (const rootDir of configuredRoots) {
    staticRoots.add(resolve(rootDir));
  }

  const canonicalStaticRoots = await canonicalizeUniquePaths([...staticRoots]);
  const roots = new Set<string>(canonicalStaticRoots);
  let trustedOutputDir: string | null = null;
  const outputDir = safeString(artifacts.output_dir);
  if (outputDir) {
    const canonicalOutputDir = await canonicalizePath(resolve(outputDir));
    if (canonicalStaticRoots.some((rootDir) => isWithinTrustedRoot(canonicalOutputDir, rootDir))) {
      roots.add(canonicalOutputDir);
      trustedOutputDir = canonicalOutputDir;
    }
  }
  return {
    trustedRoots: [...roots],
    trustedOutputDir
  };
}

function buildArtifactReadCandidates(filePath: string, policy: ArtifactReadPolicy): string[] {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return [];
  }
  if (isAbsolute(trimmed)) {
    return [resolve(trimmed)];
  }
  // Relative artifact paths must resolve from trusted output_dir first to avoid cross-session leakage.
  if (policy.trustedOutputDir) {
    return [resolve(policy.trustedOutputDir, trimmed)];
  }
  return [];
}

async function readArtifactFile(filePath: string | undefined, policy: ArtifactReadPolicy): Promise<string> {
  if (!filePath) {
    return "";
  }
  const candidates = buildArtifactReadCandidates(filePath, policy);
  for (const candidatePath of candidates) {
    const canonicalCandidate = await canonicalizePath(candidatePath);
    if (!policy.trustedRoots.some((rootDir) => isWithinTrustedRoot(canonicalCandidate, rootDir))) {
      continue;
    }
    try {
      return await readFile(canonicalCandidate, "utf8");
    } catch {
      continue;
    }
  }
  return "";
}

async function readMarkdownTextForDigest(input: {
  backend: NonNullable<ReadingServices["reading"]>;
  markdownPath?: string;
  artifacts: Record<string, unknown>;
}): Promise<string> {
  const markdownPath = safeString(input.markdownPath || input.artifacts.markdown_path || input.artifacts.markdownPath);
  if (!markdownPath) {
    return "";
  }
  if (input.backend.readTextFile) {
    const result = await input.backend.readTextFile({
      filePath: markdownPath,
      encoding: "utf8"
    });
    const status = safeString(result.status).toLowerCase();
    const content = typeof result.content === "string" ? result.content : "";
    if ((status === "success" || !status) && content) {
      return content;
    }
  }
  const readPolicy = await buildArtifactReadPolicy(input.artifacts);
  return readArtifactFile(markdownPath, readPolicy);
}

type PaperDigestLlmFields = Partial<ReadingPaperDigest>;

function paperDigestCachePath(markdownPath: string): string | null {
  const trimmed = markdownPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    return null;
  }
  const ext = extname(trimmed);
  const base = ext ? basename(trimmed, ext) : basename(trimmed);
  return resolve(dirname(trimmed), `${base}.reading-digest.json`);
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function extractLlmFieldsFromDigest(digest: ReadingPaperDigest): PaperDigestLlmFields {
  return { ...digest };
}

function parseCachedDigestFields(input: {
  raw: string;
  markdownHash: string;
}): PaperDigestLlmFields | null {
  const parsed = safeJsonObject(input.raw);
  if (!parsed) {
    return null;
  }
  if (safeString(parsed.version) !== PAPER_DIGEST_CACHE_VERSION) {
    return null;
  }
  if (safeString(parsed.markdownHash ?? parsed.markdown_hash) !== input.markdownHash) {
    return null;
  }
  const fields = safeRecord(parsed.fields) as unknown as ReadingPaperDigest;
  return isCurrentResearchDigest(fields) ? fields : null;
}

async function readPaperDigestCache(input: {
  cachePath: string | null;
  markdownHash: string;
}): Promise<PaperDigestLlmFields | null> {
  if (!input.cachePath) {
    return null;
  }
  try {
    const raw = await readFile(input.cachePath, "utf8");
    return parseCachedDigestFields({
      raw,
      markdownHash: input.markdownHash
    });
  } catch {
    return null;
  }
}

async function writePaperDigestCache(input: {
  cachePath: string | null;
  markdownPath: string;
  markdownHash: string;
  digest: ReadingPaperDigest;
}): Promise<boolean> {
  if (!input.cachePath) {
    return false;
  }
  try {
    await mkdir(dirname(input.cachePath), { recursive: true });
    await writeFile(
      input.cachePath,
      `${JSON.stringify(
        {
          version: PAPER_DIGEST_CACHE_VERSION,
          markdownPath: input.markdownPath,
          markdownHash: input.markdownHash,
          paper: {
            candidateId: input.digest.candidateId,
            paperId: input.digest.paperId,
            title: input.digest.title,
            arxivId: input.digest.arxivId,
            doi: input.digest.doi
          },
          fields: extractLlmFieldsFromDigest(input.digest),
          cachedAt: nowIso()
        },
        null,
        2
      )}\n`,
      "utf8"
    );
    return true;
  } catch {
    return false;
  }
}

async function runSinglePaperDigestLlm(input: {
  llm: LlmChatClient;
  candidate: ReadingPaperCandidate;
  digest: ReadingPaperDigest;
  markdownText: string;
  traceId?: string;
  sessionKey: string;
  projectId?: string;
}): Promise<ReadingPaperDigest | null> {
  const customPrompt = safeString(input.candidate.metadata?.reading_prompt);
  const focus = safeString(input.candidate.metadata?.reading_focus);
  const extractionSchema = safeRecord(input.candidate.metadata?.extraction_schema);
  const raw = await traceLlmGenerate({
    llm: input.llm,
    request: {
      temperature: 0,
      maxCompletionTokens: 48000,
      messages: [
        {
          role: "system",
          content: [
            "You are the specialist reader of ONE academic paper. Produce complete research notes and a traceable evidence library for later cross-paper synthesis, not a short abstract or a fixed five-field summary.",
            "Use only the supplied metadata and full Markdown. Never invent identities, sections, locators, experimental settings, claims or numbers. Preserve original technical terms and formulas. Prefer Chinese explanations unless the request indicates another language.",
            "Return one complete, valid JSON object only. Markdown, equations, algorithms and tables ARE allowed inside JSON string values. Escape newlines and backslashes correctly. Do not surround the JSON with fences.",
            "Required top-level keys: overview, sections, evidence, keyTerms. Do not spend tokens duplicating these notes into abstract/contribution/method/experiments/limitations.",
            'overview: {paper_type: string[], research_question: string, core_findings: string[], reading_summary: string}. The reading_summary is a short navigational overview, not a replacement for the full notes. Core findings must retain their key qualifications.',
            'sections: an object keyed by meaningful unique section IDs. Each value: {title: string, kind: string, summary: string, content: string, evidence_ids: string[]}. Choose sections based on THIS paper; no fixed number or universal template. Summary describes what a reader can find there. Content contains the full substantive notes.',
            "For a method paper explain problem, notation, assumptions, equations, algorithm, components, implementation, experimental protocol, results, ablations, failure cases. For theory preserve assumptions, theorem statements, proof ideas and counterexamples. For empirical work preserve controls and alternative explanations. For surveys preserve taxonomy, inclusion scope, historical development and disputes. Mixed types are allowed.",
            "Finish the complete JSON within the output budget. Avoid repeating the same evidence in prose and evidence records. In long surveys, preserve the taxonomy and detailed representative evidence, rather than transcribing every secondary result. Reserve output space for closing all JSON structures.",
            "Do not paraphrase only the abstract. Read the relevant methods, experiments, appendices, tables and discussion. Preserve enough detail to understand, reproduce, compare and challenge the findings. Length follows useful content, not a target summary length. Avoid repetition; no need to reproduce an entire paper.",
            'evidence: an object keyed E001, E002, etc. Each record has {claim: string, conditions: object, result: object, locators: object[], limitations: string[], attribution: "author_reported"|"reader_inference"|"secondary_source"}. Add other useful fields when necessary. Keep model pair, data, benchmark, metric, sampling/training budget, comparator and actual results bound together. Do not write unknown details as facts; mark them not_reported.',
            "Each important result, theory statement or central claim should have source locators (actual section heading, Table/Figure/Equation number, or a short identifying excerpt). If unlocatable, leave locators empty and explain why. Do not fabricate page/line numbers. Link sections only to evidence IDs actually defined in the evidence object. Do not generate placeholder ID lists, ranges, or planned future records. Leave evidence_ids empty when no record is available. Background paragraphs need not duplicate evidence records.",
            "Distinguish author assertion, demonstrated result and your inference. A survey describing another paper is secondary evidence, not direct verification of that original paper. Distinguish not reported, text extraction missing, and not established. Keep negative results and caveats, not only best scores.",
            "keyTerms: short useful technical names. All overview fields have the types specified above. Section content and summary are strings; lists and tables may be written inside content. Evidence conditions/results may be structured objects, with arbitrary paper-specific keys.",
            ...(focus ? [`USER_REQUESTED_READING_FOCUS: ${focus}`] : []),
            ...(customPrompt ? [`Additional user reading instructions: ${customPrompt}`] : []),
            ...(Object.keys(extractionSchema).length ? [`Additional requested extraction content (preserve within notes/evidence): ${JSON.stringify(extractionSchema)}`] : [])
          ].join("\n")
        },
        {
          role: "user",
          content: JSON.stringify({
            paper: {
              candidateId: input.candidate.candidateId,
              paperId: input.digest.paperId,
              title: input.digest.title,
              arxivId: input.digest.arxivId,
              doi: input.digest.doi,
              abstract: input.digest.abstract
            },
            sourceConversion: { method: input.digest.artifacts?.conversion_method, quality: input.digest.artifacts?.conversion_quality },
            markdown: input.markdownText
          })
        }
      ]
    },
    trace: input.traceId
      ? {
          traceId: input.traceId,
          agentId: "reading",
          agentKind: "reading",
          projectId: input.projectId,
          sessionKey: input.sessionKey,
          callSite: "reading_single_paper_digest"
        }
      : undefined
  });
  const parsed = parseResearchOutput(raw);
  return normalizeResearchNotes(parsed.value, mergePaperMetadata(input.digest, input.candidate), {
    text: input.markdownText, raw, ...(parsed.recovered ? { warning: "invalid_or_truncated_reader_json_recovered_complete_fragments_only" } : {})
  });
}

async function enhanceDigestWithMarkdownLlm(input: {
  onDigestCache?: (observation: ReadingCacheObservation) => void;
  backend: NonNullable<ReadingServices["reading"]>;
  llm?: LlmChatClient;
  candidate: ReadingPaperCandidate;
  digest: ReadingPaperDigest;
  attemptedPdfPaths: Set<string>;
  payload?: Record<string, unknown>;
  traceId?: string;
  sessionKey: string;
  projectId?: string;
}): Promise<ReadingPaperDigest> {
  input.onDigestCache?.({ status: "unavailable", reason: "no_readable_markdown" });
  let artifacts = {
    ...safeRecord(input.digest.artifacts),
    ...safeRecord(input.payload)
  };
  let markdownPath = safeString(artifacts.markdown_path ?? artifacts.markdownPath);
  let markdownText = "";
  const loadMarkdown = async () => {
    if (!markdownPath) return "";
    try {
      return await readMarkdownTextForDigest({ backend: input.backend, markdownPath, artifacts });
    } catch { return ""; }
  };
  markdownText = await loadMarkdown();
  if (!markdownText.trim()) {
    const pdfPath = safeString(artifacts.pdf_path ?? artifacts.pdfPath ?? input.candidate.pdfPath ?? input.candidate.metadata?.pdf_path);
    const converted = pdfPath
      ? await preparePdfText(input.backend, input.candidate, pdfPath, input.attemptedPdfPaths)
      : null;
    if (converted) {
      artifacts = { ...artifacts, pdf_text_conversion: converted };
      if (converted.status === "success" && safeString(converted.markdown_path)) {
        artifacts = { ...artifacts, ...converted };
        markdownPath = safeString(converted.markdown_path);
        markdownText = await loadMarkdown();
      }
      input = { ...input, digest: { ...input.digest, artifacts } };
    }
  }
  if (!markdownText.trim()) {
    return normalizeResearchNotes(null, mergePaperMetadata(input.digest, input.candidate), { text: markdownText, warning: "reader_unavailable", readerStatus: "unavailable" });
  }

  /* The conversion quality is source metadata, separate from digest extraction completeness. */
  input = { ...input, digest: { ...input.digest, artifacts } };

  const markdownHash = sha256Text(markdownText);
  const policy = safeString(input.candidate.metadata?.digest_cache_policy);
  const custom = Boolean(safeString(input.candidate.metadata?.reading_focus) || safeString(input.candidate.metadata?.reading_prompt) || Object.keys(safeRecord(input.candidate.metadata?.extraction_schema)).length);
  // Specialized digests are stored in the unified Store; never contaminate the default sidecar.
  const cachePath = custom || policy === "none" ? null : paperDigestCachePath(markdownPath);
  const cachedFields = policy === "refresh" ? null : await readPaperDigestCache({ cachePath, markdownHash });
  input.onDigestCache?.({
    status: cachedFields ? "hit" : !cachePath || policy === "refresh" ? "bypassed" : "miss",
    reason: cachedFields ? "matching_markdown_hash" : policy === "refresh" || policy === "none" ? `policy_${policy}` : custom ? "custom_reading" : "absent_or_incompatible_cache",
    ...(cachePath ? { path: resolve(cachePath) } : {})
  });
  if (cachedFields) {
    const cachedDigest = mergePaperMetadata({ ...input.digest, ...cachedFields, candidateId: input.candidate.candidateId } as ReadingPaperDigest, input.candidate);
    return cachedDigest;
  }

  if (!input.llm) {
    return normalizeResearchNotes(null, mergePaperMetadata(input.digest, input.candidate), { text: markdownText, warning: "reader_unavailable", readerStatus: "unavailable" });
  }

  try {
    const enhanced = await runSinglePaperDigestLlm({
      llm: input.llm,
      candidate: input.candidate,
      digest: input.digest,
      markdownText,
      traceId: input.traceId,
      sessionKey: input.sessionKey,
      projectId: input.projectId
    });
    if (!enhanced) {
      return normalizeResearchNotes(null, mergePaperMetadata(input.digest, input.candidate), { text: markdownText, warning: "reader_not_completed", readerStatus: "failed", error: "invalid_reader_output" });
    }
    if (isCurrentResearchDigest(enhanced)) await writePaperDigestCache({
      cachePath,
      markdownPath,
      markdownHash,
      digest: enhanced
    });
    return enhanced;
  } catch (error) {
    const code = error instanceof Error ? error.message.split(":", 1)[0]!.slice(0, 160) : "reader_error";
    return normalizeResearchNotes(null, mergePaperMetadata(input.digest, input.candidate), { text: markdownText, warning: "reader_not_completed", readerStatus: "failed", error: code });
  }
}

async function enrichMineruPayloadFromArtifacts(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!hasMineruArtifacts(payload)) {
    return payload;
  }

  const artifacts = collectArtifactPaths(payload);
  const readPolicy = await buildArtifactReadPolicy(artifacts);
  const structuredRaw = await readArtifactFile(safeString(artifacts.structured_path), readPolicy);
  const markdownRaw = await readArtifactFile(safeString(artifacts.markdown_path), readPolicy);
  const metaRaw = await readArtifactFile(safeString(artifacts.meta_path), readPolicy);
  const hasReadableArtifactContent = Boolean(structuredRaw || markdownRaw || metaRaw);
  const structured = safeJsonObject(structuredRaw);
  const meta = safeJsonObject(metaRaw) ?? safeRecord(payload.meta);
  const sectionDict = safeRecord(structured?.section ?? structured?.section_dict ?? structured?.sections);

  const inferredTitle = firstMeaningfulLine(markdownRaw);
  const abstract =
    matchSectionText(sectionDict, ["abstract", "summary", "overview"]) ||
    matchSectionText(sectionDict, ["front matter"]) ||
    safeString(payload.abstract);
  const method = matchSectionText(sectionDict, ["method", "methodology", "approach", "framework", "model", "algorithm"]);
  const experiments = matchSectionText(
    sectionDict,
    ["experiment", "evaluation", "result", "results", "analysis", "benchmark", "ablation"]
  );
  const conclusion = matchSectionText(sectionDict, ["conclusion", "discussion", "final remarks"]);
  const limitations = matchSectionText(sectionDict, ["limitation", "limitations", "future work"], ["conclusion"]);
  const introduction = matchSectionText(sectionDict, ["introduction", "background", "motivation"]);
  const contribution = safeString(payload.contribution) || introduction || abstract || conclusion;
  const experimentsOrConclusion = experiments || conclusion;
  const combinedKeyTerms = buildKeyTermsFromText(
    [safeString(payload.title), inferredTitle, abstract, method, experimentsOrConclusion].join(" ")
  );

  return {
    ...payload,
    title: safeString(payload.title) || inferredTitle || safeString(meta.title) || safeString(meta.doc_id),
    abstract: truncateText(abstract, 1800),
    contribution: truncateText(contribution, 1600),
    method: truncateText(method, 1600),
    experiments: truncateText(experimentsOrConclusion, 1600),
    limitations: truncateText(limitations, 1200),
    key_terms:
      safeStringList(payload.keyTerms ?? payload.key_terms).length > 0
        ? payload.keyTerms ?? payload.key_terms
        : combinedKeyTerms,
    meta: {
      ...meta,
      semantic_enriched: true,
      artifact_content_loaded: hasReadableArtifactContent
    }
  };
}

function hasReadableArtifactContent(payload: Record<string, unknown>): boolean {
  const meta = safeRecord(payload.meta);
  return meta.artifact_content_loaded === true;
}

function hasReadableArtifactPath(payload: Record<string, unknown>): boolean {
  const artifacts = collectArtifactPaths(payload);
  return Boolean(safeString(artifacts.markdown_path) || safeString(artifacts.structured_path) || safeString(artifacts.meta_path));
}

function collectArtifactPaths(payload: Record<string, unknown>): Record<string, unknown> {
  const meta = safeRecord(payload.meta);
  const markdownPath = safeString(payload.markdownPath ?? payload.markdown_path ?? meta.markdownPath ?? meta.markdown_path);
  const structuredPath = safeString(
    payload.structuredPath ?? payload.structured_path ?? meta.structuredPath ?? meta.structured_path
  );
  const referencesPath = safeString(
    payload.referencesPath ?? payload.references_path ?? meta.referencesPath ?? meta.references_path
  );
  const metaPath = safeString(payload.metaPath ?? payload.meta_path ?? meta.metaPath ?? meta.meta_path);
  const outputDir = safeString(payload.outputDir ?? payload.output_dir ?? meta.outputDir ?? meta.output_dir);
  const docId = safeString(payload.docId ?? payload.doc_id ?? meta.docId ?? meta.doc_id);

  return {
    ...(markdownPath ? { markdown_path: markdownPath } : {}),
    ...(structuredPath ? { structured_path: structuredPath } : {}),
    ...(referencesPath ? { references_path: referencesPath } : {}),
    ...(metaPath ? { meta_path: metaPath } : {}),
    ...(outputDir ? { output_dir: outputDir } : {}),
    ...(docId ? { doc_id: docId } : {})
  };
}

function hasMineruArtifacts(payload: Record<string, unknown>): boolean {
  const artifacts = collectArtifactPaths(payload);
  return Boolean(
    safeString(artifacts.markdown_path) ||
      safeString(artifacts.structured_path) ||
      safeString(artifacts.references_path) ||
      safeString(artifacts.meta_path)
  );
}

function isSuccessfulMineruPayload(payload: Record<string, unknown>): boolean {
  const status = safeString(payload.status).toLowerCase();
  if (status && status !== "success" && status !== "ok") {
    return false;
  }

  return Boolean(
    safeString(payload.title) ||
      safeString(payload.abstract) ||
      safeString(payload.contribution) ||
      safeString(payload.method) ||
      safeString(payload.experiments) ||
      safeString(payload.limitations) ||
      hasMineruArtifacts(payload) ||
      safeStringList(payload.keyTerms ?? payload.key_terms).length > 0
  );
}

export interface ReadingPaperReaderJobState {
  mineruAvailability?: "unknown" | "available" | "unavailable";
  mineruUnavailableReason?: string;
  mineruFailureCount?: number;
  mineruProbe?: Promise<void>;
}

function mineruFailureReason(value: unknown): string {
  if (value instanceof Error) {
    return value.message.trim();
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return safeString(record.error ?? record.message ?? record.reason);
  }
  return safeString(value);
}

function isMineruBackendUnavailableFailure(value: unknown): boolean {
  const reason = mineruFailureReason(value).toLowerCase();
  if (!reason) {
    return false;
  }
  return (
    reason.includes("mineru_service_not_configured") ||
    reason.includes("fetch failed") ||
    reason.includes("failed to fetch") ||
    reason.includes("econnrefused") ||
    reason.includes("connection refused") ||
    reason.includes("connection reset") ||
    reason.includes("socket hang up") ||
    reason.includes("network") ||
    reason.includes("unavailable") ||
    reason.includes("timeout")
  );
}

function startMineruJobProbe(state: ReadingPaperReaderJobState | undefined): (() => void) | undefined {
  if (!state || state.mineruAvailability === "available" || state.mineruProbe) {
    return undefined;
  }
  state.mineruAvailability ??= "unknown";
  let release!: () => void;
  state.mineruProbe = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    state.mineruProbe = undefined;
    release();
  };
}

function markMineruAvailable(state: ReadingPaperReaderJobState | undefined): void {
  if (state && state.mineruAvailability !== "unavailable") {
    state.mineruAvailability = "available";
  }
}

function markMineruUnavailable(state: ReadingPaperReaderJobState | undefined, value: unknown): void {
  if (!state) {
    return;
  }
  state.mineruAvailability = "unavailable";
  state.mineruFailureCount = (state.mineruFailureCount ?? 0) + 1;
  state.mineruUnavailableReason = mineruFailureReason(value) || "mineru_backend_unavailable";
}

function digestFromServicePayload(input: {
  candidate: ReadingPaperCandidate;
  payload: Record<string, unknown>;
}): ReadingPaperDigest | null {
  const { candidate, payload } = input;
  const artifacts = collectArtifactPaths(payload);
  const candidateMetadata = safeRecord(candidate.metadata);
  const payloadMetadata = safeRecord(payload.metadata);
  const payloadMeta = safeRecord(payload.meta);
  const payloadSource = safeRecord(payload.source);
  const artifactBacked = hasMineruArtifacts(payload);
  const title = safeString(payload.title) || candidate.title;
  if (!title) {
    return null;
  }
  const abstract = safeString(payload.abstract) || candidate.abstract || "";
  const contribution = safeString(payload.contribution);
  const method = safeString(payload.method);
  const experiments = safeString(payload.experiments);
  const limitations = safeString(payload.limitations);
  const keyTerms = safeStringList(payload.keyTerms ?? payload.key_terms);
  const resolvedPaperId =
    safeString(payload.paperId ?? payload.paper_id) || safeString(artifacts.doc_id) || candidate.paperId;
  const resolvedArxivId = safeString(payload.arxivId ?? payload.arxiv_id) || candidate.arxivId;
  const authors = safeStringList(
    payload.authors ??
      payloadMetadata.authors ??
      payloadMeta.authors ??
      payloadSource.authors ??
      candidateMetadata.authors
  );
  const year = parsePositiveYear(
    payload.year ??
      payload.publishedYear ??
      payload.published_year ??
      payload.published_at ??
      payloadMetadata.year ??
      payloadMetadata.publishedYear ??
      payloadMetadata.published_year ??
      payloadMetadata.published_at ??
      payloadMeta.year ??
      payloadMeta.publishedYear ??
      payloadMeta.published_year ??
      payloadMeta.published_at ??
      payloadSource.year ??
      payloadSource.publishedYear ??
      payloadSource.published_year ??
      payloadSource.published_at ??
      candidateMetadata.year ??
      candidateMetadata.published_at
  );
  const venue =
    safeString(
      payload.venue ??
        payload.journal ??
        payloadMetadata.venue ??
        payloadMetadata.journal ??
        payloadMeta.venue ??
        payloadMeta.journal ??
        payloadSource.venue ??
        payloadSource.journal ??
        candidateMetadata.venue ??
        candidateMetadata.journal
    ) || undefined;
  const artifactSummary =
    artifactBacked && !abstract
      ? `MinerU completed PDF parsing for ${title} and produced structured reading artifacts.`
      : abstract;

  return {
    candidateId: candidate.candidateId,
    paperId: resolvedPaperId,
    title,
    sourceMode:
      safeString(payload.sourceMode ?? payload.source_mode) === "scipapers"
        ? "scipapers"
        : candidate.sourceMode,
    arxivId: resolvedArxivId,
    doi: safeString(payload.doi) || candidate.doi,
    authors: authors.length > 0 ? authors : undefined,
    year,
    venue,
    abstract: artifactSummary,
    contribution:
      contribution ||
      artifactSummary ||
      (artifactBacked
        ? `Full-text parsing completed for ${title}; use the generated structured artifacts for downstream summarization.`
        : `Provides a focused contribution around ${title}.`),
    method:
      method ||
      (artifactBacked
        ? "PDF parsing produced readable artifacts; method details require semantic reading."
        : "Method details require paper-reader parsing output."),
    experiments:
      experiments ||
      (artifactBacked
        ? "Experiment details were not normalized into digest fields yet, but parser artifacts are available."
        : "Experiments details require paper-reader parsing output."),
    limitations:
      limitations ||
      (artifactBacked
        ? "This digest currently reflects parser artifact availability more than a curated semantic summary."
        : "Limitations need full-text parser output."),
    keyTerms: keyTerms.length > 0 ? keyTerms : safeStringList([title, resolvedPaperId, resolvedArxivId, "mineru"]),
    referencesPath: safeString(artifacts.references_path) || undefined,
    artifacts: {
      ...payload,
      ...artifacts,
      parser_status: artifactBacked ? "artifact_backed_success" : undefined
    },
    updatedAt: nowIso()
  };
}

function toArtifactPayloadFromSource(input: {
  source: Record<string, unknown>;
  candidate: ReadingPaperCandidate;
}): Record<string, unknown> | null {
  const source = input.source;
  const candidate = input.candidate;
  const pdfPath = safeString(source.pdf_path ?? source.pdfPath);
  const markdownPath = safeString(source.markdown_path ?? source.markdownPath);
  const referencesPath = safeString(source.references_path ?? source.referencesPath);
  const structuredPath = safeString(source.structured_path ?? source.structuredPath);
  const metaPath = safeString(source.meta_path ?? source.metaPath);
  const outputDir = safeString(source.output_dir ?? source.outputDir);
  const hasAnyArtifacts = Boolean(markdownPath || referencesPath || structuredPath || metaPath);
  if (!hasAnyArtifacts && !pdfPath) {
    return null;
  }
  return {
    title: safeString(source.title) || candidate.title,
    paper_id: safeString(source.paper_id ?? source.paperId ?? source.id) || candidate.paperId,
    arxiv_id: safeString(source.arxiv_id ?? source.arxivId) || candidate.arxivId,
    abstract: safeString(source.abstract) || candidate.abstract || "",
    authors: source.authors, year: source.year, published_at: source.published_at, venue: source.venue, doi: source.doi,
    source_mode: candidate.sourceMode,
    ...(pdfPath ? { pdf_path: pdfPath } : {}),
    ...(markdownPath ? { markdown_path: markdownPath } : {}),
    ...(referencesPath ? { references_path: referencesPath } : {}),
    ...(structuredPath ? { structured_path: structuredPath } : {}),
    ...(metaPath ? { meta_path: metaPath } : {}),
    ...(outputDir ? { output_dir: outputDir } : {}),
    ...(typeof source.has_full_text === "boolean" ? { has_full_text: source.has_full_text } : {}),
    source: {
      ...(safeRecord(source.source)),
      ...(pdfPath ? { pdf_path: pdfPath } : {}),
      ...(markdownPath ? { markdown_path: markdownPath } : {}),
      ...(referencesPath ? { references_path: referencesPath } : {}),
      ...(structuredPath ? { structured_path: structuredPath } : {}),
      ...(metaPath ? { meta_path: metaPath } : {}),
      ...(outputDir ? { output_dir: outputDir } : {}),
      ...(typeof source.has_full_text === "boolean" ? { has_full_text: source.has_full_text } : {})
    }
  };
}

async function preparePdfText(
  backend: ReadingAgentBackend,
  candidate: ReadingPaperCandidate,
  pdfPath: string,
  attemptedPaths: Set<string>
): Promise<Record<string, unknown> | null> {
  const key = resolve(pdfPath);
  if (!backend.pdfToMarkdown || attemptedPaths.has(key)) return null;
  attemptedPaths.add(key);
  recordAgentTrace("paper.pdf_text.start", { candidateId: candidate.candidateId, pdfPath });
  let result: Record<string, unknown>;
  try { result = await backend.pdfToMarkdown({ pdfPath }); }
  catch (error) { result = { status: "error", error: error instanceof Error ? error.message : String(error) }; }
  recordAgentTrace("paper.pdf_text.result", { candidateId: candidate.candidateId, pdfPath, result });
  return result;
}

export async function runPaperReaderSubAgent(input: {
  onDigestCache?: (observation: ReadingCacheObservation) => void;
  backend: NonNullable<ReadingServices["reading"]>;
  llm?: LlmChatClient;
  candidate: ReadingPaperCandidate;
  sessionKey: string;
  projectId?: string;
  traceId?: string;
  timeoutMs?: number;
  jobState?: ReadingPaperReaderJobState;
}): Promise<ReadingPaperDigest> {
  const startedAt = Date.now();
  let currentStage: ReadingPaperFailure["stage"] = "unknown";
  const execute = async (): Promise<ReadingPaperDigest> => {
    let workingCandidate = input.candidate;
    const fetchState: { assets?: Record<string, unknown> } = {};
    let readFirstDigest: ReadingPaperDigest | null = null;
    let readFirstError: unknown;
    let skipMineru = false;
    let fetchArxivAssetsAttempted = false;
    const attemptedPdfPaths = new Set<string>();
    const resolveSnapshotAssetsFirst = staticSnapshotMode() && workingCandidate.sourceMode === "arxiv";
    if (resolveSnapshotAssetsFirst) {
      // Search hits carry paths from the source host. The backend resolves
      // those assets into this reader's cache through the replica API.
      workingCandidate = {
        ...workingCandidate,
        pdfPath: undefined,
        metadata: { ...workingCandidate.metadata, pdf_path: undefined, pdfPath: undefined }
      };
    }

    const tryCpuPdfRead = async (): Promise<ReadingPaperDigest | null> => {
      if (!workingCandidate.pdfPath) return null;
      const converted = await preparePdfText(input.backend, workingCandidate, workingCandidate.pdfPath, attemptedPdfPaths);
      if (converted?.status !== "success" || !safeString(converted.markdown_path)) return null;
      const payload = { ...converted, title: workingCandidate.title, abstract: workingCandidate.abstract, authors: workingCandidate.metadata?.authors, year: workingCandidate.metadata?.year };
      const digest = digestFromServicePayload({ candidate: workingCandidate, payload });
      if (!digest) return null;
      return enhanceDigestWithMarkdownLlm({
        ...input, candidate: workingCandidate, digest, payload, attemptedPdfPaths
      });
    };

    const metadataPayload = resolveSnapshotAssetsFirst ? null : toArtifactPayloadFromSource({
      source: safeRecord(workingCandidate.metadata),
      candidate: workingCandidate
    });
    if (metadataPayload) {
      const metadataPdfPath = safeString(metadataPayload.pdf_path ?? metadataPayload.pdfPath);
      const metadataMarkdownPath = safeString(metadataPayload.markdown_path ?? metadataPayload.markdownPath);
      const metadataStructuredPath = safeString(metadataPayload.structured_path ?? metadataPayload.structuredPath);
      if (metadataPdfPath && !workingCandidate.pdfPath) {
        workingCandidate = {
          ...workingCandidate,
          pdfPath: metadataPdfPath
        };
      }
      if (metadataMarkdownPath || metadataStructuredPath) {
        skipMineru = true;
      }
      if (hasMineruArtifacts(metadataPayload)) {
        const hydratedAssets = await enrichMineruPayloadFromArtifacts(metadataPayload);
        const hydratedDigest = digestFromServicePayload({
          candidate: workingCandidate,
          payload: hydratedAssets
        });
        if (hydratedDigest) {
          workingCandidate = {
            ...workingCandidate,
            title: hydratedDigest.title || workingCandidate.title,
            paperId: hydratedDigest.paperId || workingCandidate.paperId,
            arxivId: hydratedDigest.arxivId || workingCandidate.arxivId,
            abstract: hydratedDigest.abstract || workingCandidate.abstract
          };
        }
      }
    }

    const fetchArxivAssetsForCandidate = async (reason: string): Promise<boolean> => {
      if (!workingCandidate.arxivId || !input.backend.fetchArxivAssets || fetchArxivAssetsAttempted) {
        return false;
      }
      fetchArxivAssetsAttempted = true;
      currentStage = "fetch_assets";
      const fetchStartedAt = Date.now();
      try {
        const assets = await input.backend.fetchArxivAssets({
          arxivId: workingCandidate.arxivId
        });
        if (assets && typeof assets === "object") {
          fetchState.assets = assets as Record<string, unknown>;
        }
        const fetchedArxivId = safeString(
          fetchState.assets?.arxiv_id ?? fetchState.assets?.arxivId
        );
        const fetchedMarkdownPath = safeString(fetchState.assets?.markdown_path ?? fetchState.assets?.markdownPath);
        const fetchedStructuredPath = safeString(fetchState.assets?.structured_path ?? fetchState.assets?.structuredPath);
        const pdfPath = safeString(assets.pdf_path ?? assets.pdfPath);
        if (pdfPath) {
          workingCandidate = {
            ...workingCandidate,
            pdfPath
          };
        }
        if (fetchedMarkdownPath || fetchedStructuredPath) {
          skipMineru = true;
        }
        if (fetchedArxivId && !workingCandidate.arxivId) {
          workingCandidate = {
            ...workingCandidate,
            arxivId: fetchedArxivId
          };
        }
        return Boolean(pdfPath || fetchedMarkdownPath || fetchedStructuredPath);
      } catch {
        return false;
      }
    };

    if (!resolveSnapshotAssetsFirst && !workingCandidate.pdfPath?.trim() && workingCandidate.arxivId && input.backend.fetchArxivAssets) {
      await fetchArxivAssetsForCandidate("missing_pdf_path");
    }

    let fetchAssetsDigest: ReadingPaperDigest | null = null;
    let fetchAssetsDigestHasReadableArtifacts = false;
    const fetchedAssetsForDigest = fetchState.assets;
    if (fetchedAssetsForDigest && hasMineruArtifacts(fetchedAssetsForDigest)) {
      const hydratedAssets = await enrichMineruPayloadFromArtifacts({
        ...fetchedAssetsForDigest,
        title: safeString(fetchedAssetsForDigest.title) || workingCandidate.title,
        paper_id: safeString(fetchedAssetsForDigest.paper_id ?? fetchedAssetsForDigest.id) || workingCandidate.paperId,
        arxiv_id: safeString(fetchedAssetsForDigest.arxiv_id ?? fetchedAssetsForDigest.arxivId) || workingCandidate.arxivId,
        abstract: safeString(fetchedAssetsForDigest.abstract) || workingCandidate.abstract || "",
        source_mode: workingCandidate.sourceMode,
        source: {
          ...(safeRecord(fetchedAssetsForDigest.source)),
          ...(safeString(fetchedAssetsForDigest.pdf_path ?? fetchedAssetsForDigest.pdfPath)
            ? { pdf_path: safeString(fetchedAssetsForDigest.pdf_path ?? fetchedAssetsForDigest.pdfPath) }
            : {}),
          ...(safeString(fetchedAssetsForDigest.markdown_path ?? fetchedAssetsForDigest.markdownPath)
            ? { markdown_path: safeString(fetchedAssetsForDigest.markdown_path ?? fetchedAssetsForDigest.markdownPath) }
            : {}),
          ...(safeString(fetchedAssetsForDigest.references_path ?? fetchedAssetsForDigest.referencesPath)
            ? { references_path: safeString(fetchedAssetsForDigest.references_path ?? fetchedAssetsForDigest.referencesPath) }
            : {}),
          ...(safeString(fetchedAssetsForDigest.structured_path ?? fetchedAssetsForDigest.structuredPath)
            ? { structured_path: safeString(fetchedAssetsForDigest.structured_path ?? fetchedAssetsForDigest.structuredPath) }
            : {}),
          ...(typeof fetchedAssetsForDigest.has_full_text === "boolean"
            ? { has_full_text: fetchedAssetsForDigest.has_full_text }
            : {})
        }
      });
      const hydratedDigest = digestFromServicePayload({
        candidate: workingCandidate,
        payload: hydratedAssets
      });
      if (hydratedDigest) {
        fetchAssetsDigestHasReadableArtifacts = hasReadableArtifactContent(hydratedAssets);
        fetchAssetsDigest = hydratedDigest;
        workingCandidate = {
          ...workingCandidate,
          title: hydratedDigest.title || workingCandidate.title,
          paperId: hydratedDigest.paperId || workingCandidate.paperId,
          arxivId: hydratedDigest.arxivId || workingCandidate.arxivId,
          abstract: hydratedDigest.abstract || workingCandidate.abstract
        };
      }
    }

    if (skipMineru && fetchAssetsDigest && fetchAssetsDigestHasReadableArtifacts) {
      const enhancedDigest = await enhanceDigestWithMarkdownLlm({
        onDigestCache: input.onDigestCache,
        backend: input.backend,
        llm: input.llm,
        candidate: workingCandidate,
        attemptedPdfPaths,
        digest: fetchAssetsDigest,
        payload: fetchState.assets,
        traceId: input.traceId,
        sessionKey: input.sessionKey,
        projectId: input.projectId
      });
      return enhancedDigest;
    }

    if (skipMineru && fetchAssetsDigest && !fetchAssetsDigestHasReadableArtifacts) {
    }

    if (skipMineru) {
    }

    // Missing Markdown + an available PDF: cheap CPU preparation first.
    if (!skipMineru) {
      const cpuDigest = await tryCpuPdfRead();
      if (cpuDigest) return cpuDigest;
    }

    const hasStableReadIdentifier = Boolean(
      workingCandidate.arxivId || workingCandidate.doi || (!workingCandidate.pdfPath && workingCandidate.paperId)
    );
    if (!skipMineru && (resolveSnapshotAssetsFirst || hasStableReadIdentifier)) {
      currentStage = "read_paper";
      const readFirstStartedAt = Date.now();
      try {
        const digest = await input.backend.readPaper({
          candidate: workingCandidate,
          sessionKey: input.sessionKey,
          projectId: input.projectId
        });
        readFirstDigest = digest;
        const digestArtifacts = safeRecord(digest.artifacts);
        const readFirstPdfPath = safeString(digestArtifacts.pdf_path ?? digestArtifacts.pdfPath);
        if (readFirstPdfPath) {
          workingCandidate = {
            ...workingCandidate,
            pdfPath: readFirstPdfPath
          };
        }
        const hasReadableArtifacts = hasReadableArtifactContent(digestArtifacts) || hasReadableArtifactPath(digestArtifacts);
        if (!hasReadableArtifacts) {
          const cpuDigest = await tryCpuPdfRead();
          if (cpuDigest) return cpuDigest;
        }
        if (hasReadableArtifacts || (!workingCandidate.pdfPath && workingCandidate.metadata?.require_fulltext !== true)) {
          const enhancedDigest = await enhanceDigestWithMarkdownLlm({
        onDigestCache: input.onDigestCache,
            backend: input.backend,
            llm: input.llm,
            candidate: workingCandidate,
            attemptedPdfPaths,
            digest,
            payload: digestArtifacts,
            traceId: input.traceId,
            sessionKey: input.sessionKey,
            projectId: input.projectId
          });
          return enhancedDigest;
        }
      } catch (error) {
        readFirstError = error;
      }
    }

    if (readFirstError && !workingCandidate.pdfPath) {
      throw readFirstError;
    }

    const activeMineruProbe = input.jobState?.mineruProbe;
    if (activeMineruProbe) {
      await activeMineruProbe;
    }
    const mineruUnavailableForJob = input.jobState?.mineruAvailability === "unavailable";
    if (!skipMineru && mineruUnavailableForJob) {
    }

    let mineruAttempted = false;
    let mineruSucceeded = false;
    let mineruAttemptedPdfPath: string | undefined;
    if (!skipMineru && !mineruUnavailableForJob && workingCandidate.pdfPath && input.backend.mineruPdfToMarkdown) {
      mineruAttempted = true;
      mineruAttemptedPdfPath = workingCandidate.pdfPath;
      currentStage = "mineru";
      const mineruStartedAt = Date.now();
      const finishMineruProbe = startMineruJobProbe(input.jobState);
      try {
        const mineruResult = await input.backend.mineruPdfToMarkdown({
          pdfPath: workingCandidate.pdfPath,
          arxivId: workingCandidate.arxivId
        });
        if (mineruResult && typeof mineruResult === "object" && isSuccessfulMineruPayload(mineruResult as Record<string, unknown>)) {
          markMineruAvailable(input.jobState);
          const enrichedPayload = await enrichMineruPayloadFromArtifacts(mineruResult as Record<string, unknown>);
          const digest = digestFromServicePayload({
            candidate: workingCandidate,
            payload: enrichedPayload
          });
          if (digest) {
            mineruSucceeded = true;
            const enhancedDigest = await enhanceDigestWithMarkdownLlm({
        onDigestCache: input.onDigestCache,
              backend: input.backend,
              llm: input.llm,
              candidate: workingCandidate,
              attemptedPdfPaths,
              digest,
              payload: enrichedPayload,
              traceId: input.traceId,
              sessionKey: input.sessionKey,
              projectId: input.projectId
            });
            return enhancedDigest;
          }
        } else {
          const reason = mineruFailureReason(mineruResult) || "mineru_payload_not_usable";
          if (isMineruBackendUnavailableFailure(mineruResult)) {
            markMineruUnavailable(input.jobState, reason);
          } else {
            markMineruAvailable(input.jobState);
          }
        }
      } catch (error) {
        if (isMineruBackendUnavailableFailure(error)) {
          markMineruUnavailable(input.jobState, error);
        } else {
          markMineruAvailable(input.jobState);
        }
      } finally {
        finishMineruProbe?.();
      }
    }

    if (
      !skipMineru &&
      mineruAttempted &&
      !mineruSucceeded &&
      input.jobState?.mineruAvailability !== "unavailable" &&
      workingCandidate.arxivId &&
      input.backend.fetchArxivAssets &&
      input.backend.mineruPdfToMarkdown
    ) {
      const fetched = await fetchArxivAssetsForCandidate("mineru_failed_retry_with_fetched_arxiv_pdf");
      const retryPdfPath = workingCandidate.pdfPath?.trim();
      if (fetched && retryPdfPath && retryPdfPath !== mineruAttemptedPdfPath) {
        const cpuDigest = await tryCpuPdfRead();
        if (cpuDigest) return cpuDigest;
        currentStage = "mineru";
        const retryStartedAt = Date.now();
        try {
          const mineruResult = await input.backend.mineruPdfToMarkdown({
            pdfPath: retryPdfPath,
            arxivId: workingCandidate.arxivId
          });
          if (mineruResult && typeof mineruResult === "object" && isSuccessfulMineruPayload(mineruResult as Record<string, unknown>)) {
            markMineruAvailable(input.jobState);
            const enrichedPayload = await enrichMineruPayloadFromArtifacts(mineruResult as Record<string, unknown>);
            const digest = digestFromServicePayload({
              candidate: workingCandidate,
              payload: enrichedPayload
            });
            if (digest) {
              const enhancedDigest = await enhanceDigestWithMarkdownLlm({
        onDigestCache: input.onDigestCache,
                backend: input.backend,
                llm: input.llm,
                candidate: workingCandidate,
                attemptedPdfPaths,
                digest,
                payload: enrichedPayload,
                traceId: input.traceId,
                sessionKey: input.sessionKey,
                projectId: input.projectId
              });
              return enhancedDigest;
            }
          } else if (isMineruBackendUnavailableFailure(mineruResult)) {
            markMineruUnavailable(input.jobState, mineruResult);
          }
        } catch (error) {
          if (isMineruBackendUnavailableFailure(error)) {
            markMineruUnavailable(input.jobState, error);
          }
        }
      }
    }

    if (readFirstDigest) {
      const enhancedDigest = await enhanceDigestWithMarkdownLlm({
        onDigestCache: input.onDigestCache,
        backend: input.backend,
        llm: input.llm,
        candidate: workingCandidate,
        attemptedPdfPaths,
        digest: readFirstDigest,
        payload: safeRecord(readFirstDigest.artifacts),
        traceId: input.traceId,
        sessionKey: input.sessionKey,
        projectId: input.projectId
      });
      return enhancedDigest;
    }

    currentStage = "read_paper";
    const readPaperStartedAt = Date.now();
    try {
      const digest = await input.backend.readPaper({
        candidate: workingCandidate,
        sessionKey: input.sessionKey,
        projectId: input.projectId
      });
      const enhancedDigest = await enhanceDigestWithMarkdownLlm({
        onDigestCache: input.onDigestCache,
        backend: input.backend,
        llm: input.llm,
        candidate: workingCandidate,
        attemptedPdfPaths,
        digest,
        payload: safeRecord(digest.artifacts),
        traceId: input.traceId,
        sessionKey: input.sessionKey,
        projectId: input.projectId
      });
      return enhancedDigest;
    } catch (error) {
      throw error;
    }
  };

  if (!input.timeoutMs || input.timeoutMs <= 0) {
    return execute();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      execute(),
      new Promise<ReadingPaperDigest>((_, reject) => {
        timer = setTimeout(() => {
          const stageEvent =
            currentStage === "fetch_assets"
              ? "paper_reader.fetch_assets.timeout"
              : currentStage === "mineru"
                ? "paper_reader.mineru.timeout"
                : currentStage === "read_paper"
                  ? "paper_reader.fallback_read_paper.timeout"
                  : "paper_reader.timeout";
          reject(new Error("paper_reader_timeout"));
        }, input.timeoutMs);
      })
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function buildPaperReadFailure(input: {
  candidate: ReadingPaperCandidate;
  error: unknown;
  durationMs: number;
}): ReadingPaperFailure {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  const normalized = message.trim() || "paper_reader_failed";
  let stage: ReadingPaperFailure["stage"] = "unknown";
  let timeout = false;
  if (normalized === "paper_reader_timeout" || normalized === "reading_backend_http_timeout") {
    stage = "timeout";
    timeout = true;
  } else if (normalized.includes("fetch")) {
    stage = "fetch_assets";
  } else if (normalized.includes("mineru")) {
    stage = "mineru";
  } else if (normalized.includes("read_paper") || normalized.includes("paper_reader")) {
    stage = "read_paper";
  }

  return {
    candidateId: input.candidate.candidateId,
    paperId: input.candidate.paperId,
    title: input.candidate.title,
    sourceMode: input.candidate.sourceMode,
    arxivId: input.candidate.arxivId,
    pdfPath: input.candidate.pdfPath,
    stage,
    error: normalized,
    timeout,
    durationMs: input.durationMs
  };
}

export async function runSummarySubAgent(input: {
  backend: NonNullable<ReadingServices["reading"]>;
  userQuery: string;
  sourceMode: ReadingSourceMode;
  papers: ReadingPaperDigest[];
  sessionKey: string;
  projectId?: string;
  traceId?: string;
  invocationId?: string;
  chatId?: string;
}): Promise<ReadingSummary> {
  // Isolated refactor switch: a digest already contains the structured fields
  // needed for a compact answer.  Bypassing the second LLM hand-off lets us
  // measure whether the legacy digest -> summary model call adds useful
  // synthesis or merely latency.  The default production path is unchanged.
  if (process.env.READING_AGENT_SUMMARY_MODE === "deterministic") {
    // Keep the deterministic path materially smaller than the legacy
    // digest->summary hand-off while retaining each evidence category.
    const compact = (value: string | undefined, max = 240) => {
      const normalized = value?.trim() ?? "";
      return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
    };
    const limitationItems = (value: string | undefined) => {
      const normalized = value?.replace(/\r\n?/gu, "\n").trim() ?? "";
      if (!normalized) return [] as string[];
      const parts = normalized
        .split(/\n+|(?<=[。！？；;])\s*/u)
        .map((item) => item.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/u, "").trim())
        .filter(Boolean)
        .map((item) => compact(item));
      return [...new Set(parts)].slice(0, 8);
    };
    const paperSummaries = input.papers.map((paper) => ({
      paperId: paper.paperId,
      title: paper.title,
      oneLine:
        [paper.contribution, paper.method, paper.experiments]
          .filter((field): field is string => Boolean(field?.trim()))
          .slice(0, 3)
          .map((field) => compact(field, 180))
          .join("；") ||
        compact(paper.abstract, 180) ||
        `${paper.title} 的结构化阅读结果。`
    }));
    const themes = [...new Set(input.papers.flatMap((paper) => paper.keyTerms ?? []))].slice(0, 8);
    const overview =
      input.papers.length === 1
        ? [
            `${input.papers[0]?.title ?? "该论文"} 已完成阅读。`,
            input.papers[0]?.contribution ? `核心贡献：${compact(input.papers[0].contribution)}` : "",
            input.papers[0]?.method ? `方法：${compact(input.papers[0].method)}` : "",
            input.papers[0]?.experiments ? `实验：${compact(input.papers[0].experiments)}` : ""
          ]
            .filter(Boolean)
            .join(" ")
        : `已完成 ${input.papers.length} 篇论文的结构化阅读：${input.papers
            .slice(0, 3)
            .map((paper) => paper.title)
            .join("、")}。`;
    return {
      overview,
      themes,
      openQuestions: input.papers.flatMap((paper) => limitationItems(paper.limitations)).slice(0, 8),
      paperSummaries
    };
  }
  const payload: ReadingSummarizeInput = {
    userQuery: input.userQuery,
    sourceMode: input.sourceMode,
    papers: input.papers,
    sessionKey: input.sessionKey,
    projectId: input.projectId,
    traceId: input.traceId,
    invocationId: input.invocationId,
    chatId: input.chatId
  };
  return input.backend.summarize(payload);
}
