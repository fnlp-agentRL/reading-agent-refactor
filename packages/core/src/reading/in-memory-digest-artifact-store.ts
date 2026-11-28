import { createHash, randomUUID } from "node:crypto";

import {
  normalizeDigestKey,
  serializeDigestKey,
  type DigestKey,
  type ReadingDigestArtifactStore,
  type SessionArtifactLink,
  type StoredDigest,
  type StoredReadingArtifact
} from "./digest-artifact-contract.js";

function nowIso(): string {
  return new Date().toISOString();
}

function digestArtifactRef(key: DigestKey): string {
  const hash = createHash("sha256").update(serializeDigestKey(key), "utf8").digest("hex");
  return `reading://digests/${hash}`;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * In-process reference implementation. It intentionally has no filesystem or
 * Mongo dependency; the runtime can choose a persistent Store separately.
 */
export class InMemoryDigestArtifactStore implements ReadingDigestArtifactStore {
  readonly persistence = "memory" as const;
  private readonly digestsByKey = new Map<string, StoredDigest>();
  private readonly artifactsByRef = new Map<string, StoredReadingArtifact>();
  private readonly linksBySession = new Map<string, SessionArtifactLink[]>();

  async getDigest(input: DigestKey): Promise<StoredDigest | null> {
    const key = normalizeDigestKey(input);
    const record = this.digestsByKey.get(serializeDigestKey(key));
    return record ? clone(record) : null;
  }

  async putDigest(input: { key: DigestKey; digest: unknown; createdAt?: string }): Promise<StoredDigest> {
    const key = normalizeDigestKey(input.key);
    const record: StoredDigest = {
      artifactRef: digestArtifactRef(key),
      key,
      digest: clone(input.digest),
      createdAt: input.createdAt?.trim() || nowIso()
    };
    this.digestsByKey.set(serializeDigestKey(key), record);
    this.artifactsByRef.set(record.artifactRef, {
      artifactRef: record.artifactRef,
      kind: "digest",
      paperEntity: key.paperEntity,
      focus: key.focus,
      payload: clone(record.digest),
      createdAt: record.createdAt
    });
    return clone(record);
  }

  async putArtifact(
    input: Omit<StoredReadingArtifact, "artifactRef" | "createdAt"> & { artifactRef?: string; createdAt?: string }
  ): Promise<StoredReadingArtifact> {
    const artifact: StoredReadingArtifact = {
      ...input,
      artifactRef: input.artifactRef?.trim() || `reading://${input.kind}/${randomUUID()}`,
      createdAt: input.createdAt?.trim() || nowIso()
    };
    this.artifactsByRef.set(artifact.artifactRef, clone(artifact));
    return clone(artifact);
  }

  async getArtifact(artifactRef: string): Promise<StoredReadingArtifact | null> {
    const artifact = this.artifactsByRef.get(artifactRef.trim());
    return artifact ? clone(artifact) : null;
  }

  async linkSession(input: Omit<SessionArtifactLink, "createdAt"> & { createdAt?: string }): Promise<SessionArtifactLink> {
    const link: SessionArtifactLink = {
      ...input,
      sessionId: input.sessionId.trim(),
      artifactRef: input.artifactRef.trim(),
      createdAt: input.createdAt?.trim() || nowIso()
    };
    const links = this.linksBySession.get(link.sessionId) ?? [];
    links.push(clone(link));
    this.linksBySession.set(link.sessionId, links);
    return clone(link);
  }

  async listSessionArtifacts(sessionId: string): Promise<SessionArtifactLink[]> {
    return (this.linksBySession.get(sessionId.trim()) ?? []).map(clone);
  }
}


