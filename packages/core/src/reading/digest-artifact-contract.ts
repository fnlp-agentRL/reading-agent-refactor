/**
 * Minimal cross-version contract for shared reading digests and durable
 * reading artifacts.  This module is deliberately storage-agnostic: the
 * 8080, the legacy runtime, and Reading MCP v2 can implement it without
 * sharing their transport or orchestration code.
 */

export type ReadingArtifactKind =
  | "digest"
  | "evidence"
  | "fulltext"
  | "read_run"
  | "report"
  | "report_section";

export interface DigestKey {
  paperEntity: string;
  focus: string;
}

export interface DigestArtifactRef extends DigestKey {
  artifactRef: string;
  kind: "digest";
}

export interface ReadingArtifactRef {
  artifactRef: string;
  kind: ReadingArtifactKind;
  paperEntity?: string;
  focus?: string;
  sourceArtifactRef?: string;
  readRunId?: string;
  reportRunId?: string;
}

export interface SessionArtifactLink {
  sessionId: string;
  artifactRef: string;
  kind: ReadingArtifactKind;
  paperEntity?: string;
  focus?: string;
  taskId?: string;
  createdAt: string;
}

export interface StoredDigest {
  artifactRef: string;
  key: DigestKey;
  digest: unknown;
  createdAt: string;
}

export interface StoredReadingArtifact extends ReadingArtifactRef {
  payload: unknown;
  createdAt: string;
}

export interface ReadingDigestArtifactStore {
  readonly persistence?: "memory" | "durable";
  /** Absolute path of a local artifact JSON record, when the store uses files. */
  getArtifactFilePath?(artifactRef: string): string;
  getDigest(input: DigestKey): Promise<StoredDigest | null>;
  putDigest(input: { key: DigestKey; digest: unknown; createdAt?: string }): Promise<StoredDigest>;
  putArtifact(input: Omit<StoredReadingArtifact, "artifactRef" | "createdAt"> & { artifactRef?: string; createdAt?: string }): Promise<StoredReadingArtifact>;
  getArtifact(artifactRef: string): Promise<StoredReadingArtifact | null>;
  linkSession(input: Omit<SessionArtifactLink, "createdAt"> & { createdAt?: string }): Promise<SessionArtifactLink>;
  listSessionArtifacts(sessionId: string): Promise<SessionArtifactLink[]>;
}

/** Normalize the logical key without changing the user's focus semantics. */
export function normalizeDigestKey(input: { paperEntity: string; focus?: string }): DigestKey {
  return {
    paperEntity: input.paperEntity.trim(),
    focus: normalizeFocus(input.focus)
  };
}

/** Empty focus is the shared default digest. */
export function normalizeFocus(value: string | undefined): string {
  return (value ?? "").trim().replace(/\s+/gu, " ");
}

/** Stable diagnostic key; JSON avoids delimiter collisions in identifiers. */
export function serializeDigestKey(key: DigestKey): string {
  return JSON.stringify([key.paperEntity, key.focus]);
}

