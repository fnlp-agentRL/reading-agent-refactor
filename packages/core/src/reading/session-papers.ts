import type { ReadingPaperDigest, ReadingSessionCandidate } from "./types.js";

function normalize(text: string): string {
  return text.trim().toLowerCase();
}

function scoreCandidate(input: ReadingPaperDigest, query: string): number {
  const q = normalize(query);
  if (!q) {
    return 0;
  }

  const haystack = [
    input.title,
    input.paperId ?? "",
    input.arxivId ?? "",
    input.abstract,
    input.contribution,
    input.method,
    input.experiments,
    input.limitations,
    ...input.keyTerms
  ]
    .join("\n")
    .toLowerCase();

  if (haystack.includes(q)) {
    return 100;
  }

  const parts = q
    .split(/\s+/gu)
    .map((item) => item.trim())
    .filter((item) => item.length > 1);
  if (parts.length === 0) {
    return 0;
  }

  let hit = 0;
  for (const part of parts) {
    if (haystack.includes(part)) {
      hit += 1;
    }
  }

  return Math.round((hit / parts.length) * 80);
}

export function listSessionCandidates(input: {
  papers: ReadingPaperDigest[];
  sessionKey: string;
  query?: string;
  limit?: number;
}): ReadingSessionCandidate[] {

  const key = input.sessionKey.trim();
  if (!key) {
    return [];
  }

  const session = { items: input.papers };
  if (!session) {
    return [];
  }

  const query = input.query?.trim() ?? "";
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);

  const items = session.items
    .map((item) => ({
      item,
      score: query ? scoreCandidate(item, query) : 0
    }))
    .filter((entry) => (query ? entry.score > 0 : true))
    .sort((left, right) => {
      if (left.score !== right.score) {
        return right.score - left.score;
      }
      return right.item.updatedAt.localeCompare(left.item.updatedAt);
    })
    .slice(0, limit)
    .map(({ item }) => ({
      candidateId: item.candidateId,
      paperId: item.paperId,
      title: item.title,
      sourceMode: item.sourceMode,
      arxivId: item.arxivId,
      updatedAt: item.updatedAt,
      oneLine: item.contribution || item.abstract
    }));

  return items;
}

export function resolveSessionPaper(input: {
  papers: ReadingPaperDigest[];
  sessionKey: string;
  candidateId?: string;
  paperId?: string;
}): ReadingPaperDigest | null {

  const key = input.sessionKey.trim();
  if (!key) {
    return null;
  }
  const session = { items: input.papers };
  if (!session) {
    return null;
  }

  const byCandidate = input.candidateId?.trim();
  if (byCandidate) {
    return session.items.find((item) => item.candidateId === byCandidate) ?? null;
  }

  const byPaper = input.paperId?.trim().toLowerCase();
  if (byPaper) {
    return (
      session.items.find(
        (item) => (item.paperId?.trim().toLowerCase() ?? "") === byPaper || (item.arxivId?.trim().toLowerCase() ?? "") === byPaper
      ) ?? null
    );
  }

  return session.items[0] ?? null;
}
