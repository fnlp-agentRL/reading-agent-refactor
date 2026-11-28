export interface PaperCard { key: string; paperId?: string; title: string; authors: string[]; year?: number; arxivId?: string }
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** A bounded public projection of the existing candidate registry, never a second registry. */
export function sessionPapers(snapshot: unknown): PaperCard[] {
  const entries = record(snapshot).candidateRegistry;
  if (!Array.isArray(entries)) return [];
  const papers: PaperCard[] = [], seen = new Set<string>();
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
    const item = record(entry[1]), metadata = record(item.metadata);
    if (typeof item.title !== 'string' || !item.title.trim()) continue;
    const paperId = [metadata.paper_id, metadata.id, item.paperId, item.candidateId].find(value => typeof value === 'string' && uuid.test(value)) as string | undefined;
    const arxivId = [item.arxivId, metadata.arxiv_id].find(value => typeof value === 'string' && /^\d{4}\.\d{4,5}(?:v\d+)?$/u.test(value)) as string | undefined;
    const title = item.title.slice(0, 600);
    const identity = paperId ?? arxivId ?? title.trim().toLowerCase();
    if (seen.has(identity)) continue;
    seen.add(identity);
    const authors = item.authors ?? metadata.authors, year = item.year ?? metadata.year;
    papers.push({ key: entry[0].slice(0, 200), title, ...(paperId ? { paperId } : {}), ...(arxivId ? { arxivId } : {}),
      authors: Array.isArray(authors) ? authors.filter((value): value is string => typeof value === 'string').slice(0, 20).map(value => value.slice(0, 120)) : [],
      ...(typeof year === 'number' && Number.isInteger(year) && year >= 1000 && year <= 9999 ? { year } : {}) });
  }
  return papers;
}

export function sessionPaperPage(snapshot: unknown, cursor = 0, limit = 20) {
  const papers = sessionPapers(snapshot), items = papers.slice(cursor, cursor + limit);
  return { items, total: papers.length, nextCursor: cursor + items.length < papers.length ? cursor + items.length : null };
}
