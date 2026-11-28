import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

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

function clone<T>(value: T): T {
  return structuredClone(value);
}

function keyHash(key: DigestKey): string {
  return createHash("sha256").update(serializeDigestKey(key), "utf8").digest("hex");
}

function digestRef(key: DigestKey): string {
  return `reading://digests/${keyHash(key)}`;
}

/** Small JSON-file Store for the local experiment. Writes are atomic. */
export class FileDigestArtifactStore implements ReadingDigestArtifactStore {
  private readonly sessionWrites = new Map<string, Promise<unknown>>();
  readonly persistence = "durable" as const;
  constructor(private readonly rootDir: string) {}

  private digestPath(key: DigestKey): string {
    return join(this.rootDir, "digests", `${keyHash(key)}.json`);
  }

  private artifactPath(ref: string): string {
    const safe = createHash("sha256").update(ref, "utf8").digest("hex");
    return join(this.rootDir, "artifacts", `${safe}.json`);
  }

  getArtifactFilePath(artifactRef: string): string {
    return resolve(this.artifactPath(artifactRef.trim()));
  }

  private sessionPath(sessionId: string): string {
    const safe = createHash("sha256").update(sessionId.trim(), "utf8").digest("hex");
    return join(this.rootDir, "sessions", `${safe}.json`);
  }

  private async readJson<T>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(value, null, 2), "utf8");
    await rename(temp, path);
  }

  async getDigest(input: DigestKey): Promise<StoredDigest | null> {
    const key = normalizeDigestKey(input);
    const value = await this.readJson<StoredDigest>(this.digestPath(key));
    return value ? clone(value) : null;
  }

  async putDigest(input: { key: DigestKey; digest: unknown; createdAt?: string }): Promise<StoredDigest> {
    const key = normalizeDigestKey(input.key);
    const record: StoredDigest = {
      artifactRef: digestRef(key),
      key,
      digest: clone(input.digest),
      createdAt: input.createdAt?.trim() || nowIso()
    };
    const artifact: StoredReadingArtifact = {
      artifactRef: record.artifactRef,
      kind: "digest",
      paperEntity: key.paperEntity,
      focus: key.focus,
      payload: clone(record.digest),
      createdAt: record.createdAt
    };
    await this.writeJson(this.digestPath(key), record);
    await this.writeJson(this.artifactPath(record.artifactRef), artifact);
    return clone(record);
  }

  async putArtifact(input: Omit<StoredReadingArtifact, "artifactRef" | "createdAt"> & { artifactRef?: string; createdAt?: string }): Promise<StoredReadingArtifact> {
    const artifact: StoredReadingArtifact = {
      ...input,
      artifactRef: input.artifactRef?.trim() || `reading://${input.kind}/${randomUUID()}`,
      createdAt: input.createdAt?.trim() || nowIso()
    };
    await this.writeJson(this.artifactPath(artifact.artifactRef), artifact);
    return clone(artifact);
  }

  async getArtifact(artifactRef: string): Promise<StoredReadingArtifact | null> {
    const value = await this.readJson<StoredReadingArtifact>(this.artifactPath(artifactRef.trim()));
    return value ? clone(value) : null;
  }

  async linkSession(input: Omit<SessionArtifactLink, "createdAt"> & { createdAt?: string }): Promise<SessionArtifactLink> {
    const link: SessionArtifactLink = {
      ...input,
      sessionId: input.sessionId.trim(),
      artifactRef: input.artifactRef.trim(),
      createdAt: input.createdAt?.trim() || nowIso()
    };
    const path = this.sessionPath(link.sessionId);
    const pending = (this.sessionWrites.get(path) ?? Promise.resolve()).then(async () => {
      const links = (await this.readJson<SessionArtifactLink[]>(path)) ?? [];
      links.push(clone(link));
      await this.writeJson(path, links);
      return clone(link);
    });
    this.sessionWrites.set(path, pending);
    try { return await pending; } finally { if (this.sessionWrites.get(path) === pending) this.sessionWrites.delete(path); }
  }

  async listSessionArtifacts(sessionId: string): Promise<SessionArtifactLink[]> {
    return clone((await this.readJson<SessionArtifactLink[]>(this.sessionPath(sessionId))) ?? []);
  }
}
