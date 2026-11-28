import { createHash } from "node:crypto";
import type { ReadingPaperCandidate, ReadingPaperDigest } from "./types.js";

export const DIGEST_SCHEMA_VERSION = "reading_digest.v2";
export const DIGEST_EXTRACTION_VERSION = "research-notes-20261029.1";
type Data = Record<string, unknown>;
export interface ResearchSection extends Data {
  title: string;
  summary: string;
  content: string;
  evidence_ids: string[];
}
export interface ResearchEvidence extends Data {
  claim: string;
  locators: Array<Data>;
  attribution: string;
}
export interface ResearchNotes {
  schema_version: typeof DIGEST_SCHEMA_VERSION;
  extraction_version: string;
  overview: {
    paper_type: string[];
    research_question: string;
    core_findings: string[];
    reading_summary: string;
  };
  sections: Record<string, ResearchSection>;
  evidence: Record<string, ResearchEvidence>;
  extraction: {
    status: "complete" | "partial";
    reader_status?: "succeeded" | "failed" | "unavailable";
    error?: string;
    warnings: string[];
    source_chars: number;
    reader_input_chars: number;
    fulltext_hash?: string;
    invalid_evidence_refs?: Record<string, string[]>;
  };
  /** Preserved for local recovery/audit; never sent to the report writer. */
  raw_extraction?: string;
}
export function data(value: unknown): Data { return value && typeof value === "object" && !Array.isArray(value) ? value as Data : {}; }
/** Keep arrays/objects instead of silently deleting a model's useful output. */
export function evidenceText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(evidenceText).filter(Boolean).map((item, index) => `${index + 1}. ${item}`).join("\n");
  if (value && typeof value === "object") return JSON.stringify(value, null, 2);
  return value === undefined || value === null ? "" : String(value);
}
function strings(value: unknown): string[] { return Array.isArray(value) ? value.map(evidenceText).filter(Boolean) : evidenceText(value) ? [evidenceText(value)] : []; }
const pointerToken = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");

export function mergePaperMetadata(digest: ReadingPaperDigest, candidate: ReadingPaperCandidate): ReadingPaperDigest {
  const meta = data(candidate.metadata);
  const authors = Array.isArray(meta.authors) ? meta.authors.map(author => typeof author === "string" ? author.trim() : evidenceText(data(author).name)).filter(Boolean) : [];
  const year = Number(meta.year ?? String(meta.published_at ?? "").slice(0, 4));
  return { ...digest, candidateId: candidate.candidateId, title: digest.title || candidate.title,
    paperId: digest.paperId || candidate.paperId, arxivId: digest.arxivId || candidate.arxivId, doi: digest.doi || candidate.doi,
    authors: digest.authors?.length ? digest.authors : authors.length ? authors : undefined,
    year: digest.year ?? (Number.isInteger(year) && year > 1800 && year < 2201 ? year : undefined),
    venue: digest.venue || evidenceText(meta.venue) || undefined };
}

/** Normalize known shapes while retaining extra model fields and original output. */
export function normalizeResearchNotes(value: unknown, base: ReadingPaperDigest, source: { text: string; raw?: string; warning?: string; readerStatus?: "succeeded" | "failed" | "unavailable"; error?: string }): ReadingPaperDigest {
  const input = data(value), overview = data(input.overview);
  const warnings: string[] = source.warning ? [source.warning] : [];
  const sections: Record<string, ResearchSection> = Object.create(null);
  const incoming = data(input.sections);
  for (const [id, value] of Object.entries(incoming)) {
    const section = data(value);
    if (!Object.keys(section).length) warnings.push(`normalized_section:${id}`);
    const content = evidenceText(section.content ?? value);
    if (!content) warnings.push(`empty_section:${id}`);
    sections[id] = { ...section, title: evidenceText(section.title) || id, summary: evidenceText(section.summary), content, evidence_ids: strings(section.evidence_ids) };
  }
  // Preserve non-v2 extraction content without claiming that it is a complete v2 read.
  if (!Object.keys(sections).length) {
    warnings.push("legacy_or_unstructured_extraction");
    for (const key of ["abstract", "contribution", "method", "experiments", "limitations"]) {
      const content = evidenceText(input[key] ?? base[key as keyof ReadingPaperDigest]);
      if (content) sections[key] = { title: key, summary: "", content, evidence_ids: [] };
    }
  }
  const evidence: Record<string, ResearchEvidence> = Object.create(null);
  for (const [id, value] of Object.entries(data(input.evidence))) {
    const item = data(value);
    const claim = evidenceText(item.claim);
    if (!claim) warnings.push(`missing_claim:${id}`);
    const locators = Array.isArray(item.locators) ? item.locators.map(locator => typeof locator === "string" ? { description: locator } : data(locator)) : [];
    if (!locators.some(locator => Object.values(locator).some(value => evidenceText(value)))) warnings.push(`missing_locator:${id}`);
    evidence[id] = { ...item, claim, locators, attribution: evidenceText(item.attribution) || "unspecified" };
    if (!item.attribution) warnings.push(`missing_attribution:${id}`);
  }
  const invalidEvidenceRefs: Record<string, string[]> = Object.create(null);
  for (const [id, section] of Object.entries(sections)) {
    const invalid = section.evidence_ids.filter(ref => !Object.hasOwn(evidence, ref));
    if (invalid.length) {
      invalidEvidenceRefs[id] = invalid;
      warnings.push(`unknown_evidence_refs:${id}:${invalid.length}`);
      section.evidence_ids = section.evidence_ids.filter(ref => Object.hasOwn(evidence, ref));
    }
  }
  if (!Object.keys(evidence).length) warnings.push("no_structured_evidence");
  if (!evidenceText(overview.reading_summary)) warnings.push("missing_overview");
  if (!Object.values(sections).some(section => section.content)) warnings.push("no_research_notes");
  if (!source.text) warnings.push("no_fulltext_input");
  // Preserve unknown top-level extraction content explicitly rather than discarding it.
  const extra = Object.fromEntries(Object.entries(input).filter(([key]) => !["schema_version", "overview", "sections", "evidence", "keyTerms", "key_terms", "abstract", "contribution", "method", "experiments", "limitations"].includes(key)));
  let extraId = "additional_extraction";
  while (Object.hasOwn(sections, extraId)) extraId += "_";
  if (Object.keys(extra).length) sections[extraId] = { title: "Additional extracted material", summary: "Other fields returned by the reader", content: evidenceText(extra), evidence_ids: [] };
  const parsedSections = data(input.sections);
  const hasParsedNotes = Object.values(parsedSections).some(value => Boolean(evidenceText(data(value).content)));
  const readerStatus = source.readerStatus ?? (source.raw !== undefined ? hasParsedNotes ? "succeeded" : "failed" : undefined);
  const notes: ResearchNotes = {
    schema_version: DIGEST_SCHEMA_VERSION, extraction_version: DIGEST_EXTRACTION_VERSION,
    overview: { paper_type: strings(overview.paper_type), research_question: evidenceText(overview.research_question), core_findings: strings(overview.core_findings), reading_summary: evidenceText(overview.reading_summary) || evidenceText(input.abstract) || base.abstract },
    sections, evidence,
    extraction: { status: warnings.length || readerStatus === "failed" || readerStatus === "unavailable" ? "partial" : "complete", ...(readerStatus ? { reader_status: readerStatus } : {}), ...(source.error || readerStatus === "failed" ? { error: source.error || "invalid_reader_output" } : {}), warnings: [...new Set(warnings)], ...(Object.keys(invalidEvidenceRefs).length ? { invalid_evidence_refs: invalidEvidenceRefs } : {}), source_chars: source.text.length, reader_input_chars: source.text.length,
      ...(source.text ? { fulltext_hash: createHash("sha256").update(source.text).digest("hex") } : {}) },
    ...(source.raw ? { raw_extraction: source.raw } : {})
  };
  const legacy = (kind: string, original: string) => evidenceText(input[kind]) || Object.values(sections).filter(section => `${section.title} ${section.kind ?? ""}`.match(new RegExp(kind === "experiments" ? "experiment|evaluation|result|benchmark|实验|评测|结果" : kind === "method" ? "method|algorithm|mechanism|formal|theor|方法|机制|算法|理论" : kind === "limitations" ? "limitation|caveat|threat|局限|限制" : "contribution|finding|贡献|发现", "iu"))).map(section => section.content).join("\n\n") || original;
  return { ...base, ...notes, abstract: evidenceText(input.abstract) || notes.overview.reading_summary || base.abstract,
    contribution: evidenceText(input.contribution) || notes.overview.core_findings.join("\n") || legacy("contribution", base.contribution),
    method: legacy("method", base.method), experiments: legacy("experiments", base.experiments), limitations: legacy("limitations", base.limitations),
    keyTerms: strings(input.keyTerms ?? input.key_terms).length ? strings(input.keyTerms ?? input.key_terms) : base.keyTerms };
}

/** Read failures remain inspectable artifacts, never successfully read report evidence. */
export function hasReaderFailure(digest: ReadingPaperDigest): boolean {
  const extraction = digest.extraction;
  return extraction?.reader_status === "failed" || (!extraction?.reader_status && Boolean(Array.isArray(extraction?.warnings) && extraction.warnings.includes("reader_not_completed")));
}
export function isCompleteReading(digest: ReadingPaperDigest): boolean {
  return !hasReaderFailure(digest) && digest.extraction?.status !== "partial";
}
export function isCurrentResearchDigest(digest: ReadingPaperDigest): boolean {
  return !hasReaderFailure(digest) && digest.schema_version === DIGEST_SCHEMA_VERSION && digest.extraction_version === DIGEST_EXTRACTION_VERSION && digest.extraction?.status === "complete" &&
    Boolean(digest.sections && Object.values(digest.sections).some(section => section.content)) && Boolean(digest.evidence && Object.keys(digest.evidence).length);
}

export function digestManifest(digest: ReadingPaperDigest) {
  const clipped = (value: string, max: number) => value.length > max ? value.slice(0, max) + "…" : value;
  const overview = digest.overview ? { ...digest.overview, reading_summary: clipped(digest.overview.reading_summary, 600), research_question: clipped(digest.overview.research_question, 300), core_findings: digest.overview.core_findings.slice(0, 4).map(finding => clipped(finding, 220)) } : { reading_summary: clipped(digest.abstract, 600) };
  return {
    digest_schema: digest.schema_version ?? "legacy",
    ...(digest.artifacts?.conversion_method ? { source_conversion: { method: digest.artifacts.conversion_method, quality: digest.artifacts.conversion_quality, markdown_path: digest.artifacts.markdown_path } } : {}),
    overview,
    overview_is_compact_view: true,
    outline: Object.entries(digest.sections ?? {}).map(([id, section]) => ({ title: section.title, summary: clipped(section.summary, 180), path: `/sections/${pointerToken(id)}`, chars: section.content.length, evidence_ids: section.evidence_ids })),
    evidence_count: Object.keys(digest.evidence ?? {}).length,
    evidence_path: digest.evidence ? "/evidence" : undefined,
    extraction: digest.extraction ? { status: digest.extraction.status, reader_status: digest.extraction.reader_status, error: digest.extraction.error, warnings: digest.extraction.warnings, source_chars: digest.extraction.source_chars, reader_input_chars: digest.extraction.reader_input_chars } : { status: "partial", warnings: ["legacy_digest"] }
  };
}

/** The full research notes, not the compact manifest or old five-field projection. */
export function reportResearchNotes(digest: ReadingPaperDigest) {
  return { schema_version: digest.schema_version, extraction_version: digest.extraction_version, overview: digest.overview,
    ...(digest.artifacts?.conversion_method ? { source_conversion: { method: digest.artifacts.conversion_method, quality: digest.artifacts.conversion_quality } } : {}),
    sections: digest.sections, evidence: digest.evidence, extraction: digest.extraction ? { status: digest.extraction.status, reader_status: digest.extraction.reader_status, error: digest.extraction.error, warnings: digest.extraction.warnings, source_chars: digest.extraction.source_chars, reader_input_chars: digest.extraction.reader_input_chars } : undefined };
}

/** Keep only syntactically complete values from an interrupted container.
 * Never invent the tail of a string or a missing evidence record.
 */
function recoverContainer(raw: string, start: number): unknown {
  const closer = raw[start] === "{" ? "}" : "]";
  let depth = 0, quoted = false, escaped = false;
  const ends: number[] = [];
  for (let i = start; i < raw.length; i++) {
    const char = raw[i]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') { quoted = false; if (depth === 1) ends.push(i + 1); }
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) { try { return JSON.parse(raw.slice(start, i + 1)); } catch { return undefined; } }
      if (depth === 1) ends.push(i + 1);
    } else if (char === "," && depth === 1) ends.push(i);
  }
  for (const end of ends.reverse()) {
    try { return JSON.parse(raw.slice(start, end) + closer); } catch { /* Try an earlier complete child. */ }
  }
  return undefined;
}
export function parseResearchOutput(raw: string): { value: unknown; recovered: boolean } {
  const clean = raw.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
  try { return { value: JSON.parse(clean), recovered: false }; } catch { /* Recover complete object-valued root fields only. */ }
  const result: Data = Object.create(null);
  let depth = 0, quoted = false, escaped = false, stringStart = 0;
  for (let i = 0; i < clean.length; i++) {
    const char = clean[i]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') {
        quoted = false;
        if (depth === 1) {
          let next = i + 1;
          while (/\s/u.test(clean[next] ?? "") && next < clean.length) next++;
          if (clean[next] === ":") {
            next++;
            while (/\s/u.test(clean[next] ?? "") && next < clean.length) next++;
            if (clean[next] === "{" || clean[next] === "[") {
              try {
                const key = JSON.parse(clean.slice(stringStart, i + 1)) as string;
                const value = recoverContainer(clean, next);
                if (value !== undefined) result[key] = value;
              } catch { /* Original raw text remains in the digest. */ }
            }
          }
        }
      }
      continue;
    }
    if (char === '"') { quoted = true; stringStart = i; }
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
  }
  return { value: Object.keys(result).length ? result : null, recovered: true };
}

/** Raw model text is retained locally for audit, not duplicated into model tool results. */
export function publicResearchDigest(digest: ReadingPaperDigest) {
  const { raw_extraction: _raw, ...visible } = digest;
  return visible;
}
