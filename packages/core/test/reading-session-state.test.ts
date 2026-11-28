import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createReadingState } from "../src/reading/orchestrator.js";
import { restoreReadingState, snapshotReadingState } from "../src/reading/session-state.js";
import { FileDigestArtifactStore } from "../src/reading/file-digest-artifact-store.js";

describe("persistent Reading session state", () => {
  it("round-trips opaque candidate handles, search order and completed requests without TTL or 32-paper truncation", () => {
    const state = createReadingState();
    for (let i = 0; i < 60; i++) {
      const ref = `candidate://search_session/${i}`;
      state.candidateRegistry.set(ref, { candidateId: `paper-${i}`, title: `Paper ${i}`, sourceMode: "arxiv" });
      state.candidateRefsByKey.set(`paper-${i}`, ref); state.completedReadRequests.add(`request-${i}`);
    }
    state.searchRuns.set("search_session", [...state.candidateRegistry.keys()]);
    const restored = restoreReadingState(JSON.parse(JSON.stringify(snapshotReadingState(state))));
    expect(restored.candidateRegistry.size).toBe(60); expect(restored.searchRuns.get("search_session")?.[45]).toBe("candidate://search_session/45"); expect(restored.completedReadRequests.size).toBe(60);
    restored.candidateRegistry.clear(); expect(state.candidateRegistry.size).toBe(60);
  });
  it("retains all artifact links from 20 concurrent readers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reading-links-"));
    try { const store = new FileDigestArtifactStore(dir); await Promise.all(Array.from({ length: 20 }, (_, i) => store.linkSession({ sessionId: "session-one", artifactRef: `reading://digests/${i}`, kind: "digest" })));
      expect((await new FileDigestArtifactStore(dir).listSessionArtifacts("session-one"))).toHaveLength(20);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
