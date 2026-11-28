import { describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeDigestKey, normalizeFocus, serializeDigestKey } from "../src/reading/digest-artifact-contract.js";
import { InMemoryDigestArtifactStore } from "../src/reading/in-memory-digest-artifact-store.js";
import { FileDigestArtifactStore } from "../src/reading/file-digest-artifact-store.js";

describe("shared digest and artifact contract", () => {
  it("uses empty focus as the reusable default digest", () => {
    expect(normalizeDigestKey({ paperEntity: " arxiv:1810.04805 " })).toEqual({
      paperEntity: "arxiv:1810.04805",
      focus: ""
    });
  });

  it("keeps different focus values as independent digest keys", () => {
    expect(normalizeDigestKey({ paperEntity: "paper-a", focus: "实验设计" })).toEqual({
      paperEntity: "paper-a",
      focus: "实验设计"
    });
    expect(normalizeDigestKey({ paperEntity: "paper-a", focus: "局限性" })).not.toEqual(
      normalizeDigestKey({ paperEntity: "paper-a", focus: "实验设计" })
    );
  });

  it("only normalizes surrounding and repeated whitespace in focus", () => {
    expect(normalizeFocus("  method\t details  ")).toBe("method details");
    expect(normalizeFocus(undefined)).toBe("");
  });

  it("serializes keys without delimiter ambiguity", () => {
    expect(serializeDigestKey({ paperEntity: "paper:a", focus: "b" })).toBe('["paper:a","b"]');
  });

  it("stores default and focused digests independently and links them to a session", async () => {
    const store = new InMemoryDigestArtifactStore();
    const defaultDigest = await store.putDigest({ key: { paperEntity: "paper-a", focus: "" }, digest: { contribution: "general" } });
    const focusedDigest = await store.putDigest({ key: { paperEntity: "paper-a", focus: "实验设计" }, digest: { contribution: "experiments" } });

    expect((await store.getDigest({ paperEntity: "paper-a", focus: "" }))?.digest).toEqual({ contribution: "general" });
    expect((await store.getDigest({ paperEntity: "paper-a", focus: "实验设计" }))?.digest).toEqual({ contribution: "experiments" });
    expect(defaultDigest.artifactRef).not.toBe(focusedDigest.artifactRef);

    await store.linkSession({ sessionId: "session-a", artifactRef: focusedDigest.artifactRef, kind: "digest", paperEntity: "paper-a", focus: "实验设计" });
    expect(await store.listSessionArtifacts("session-a")).toHaveLength(1);
    expect((await store.getArtifact(defaultDigest.artifactRef))?.kind).toBe("digest");
  });

  it("preserves digests, artifacts, and session links across store instances", async () => {
    const root = await mkdtemp(join(tmpdir(), "reading-artifacts-"));
    try {
      const first = new FileDigestArtifactStore(root);
      const stored = await first.putDigest({ key: { paperEntity: "paper-persisted", focus: "" }, digest: { method: "durable" } });
      await first.linkSession({ sessionId: "session-persisted", artifactRef: stored.artifactRef, kind: "digest", paperEntity: "paper-persisted", focus: "" });

      const second = new FileDigestArtifactStore(root);
      expect((await second.getDigest({ paperEntity: "paper-persisted", focus: "" }))?.digest).toEqual({ method: "durable" });
      expect((await second.getArtifact(stored.artifactRef))?.kind).toBe("digest");
      const file = second.getArtifactFilePath(stored.artifactRef);
      expect(file.startsWith("/")).toBe(true);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ artifactRef: stored.artifactRef, kind: "digest", payload: { method: "durable" } });
      expect(await second.listSessionArtifacts("session-persisted")).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

