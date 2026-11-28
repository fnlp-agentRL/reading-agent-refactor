import type { ReadingDigestArtifactStore } from "./digest-artifact-contract.js";
import { FileDigestArtifactStore } from "./file-digest-artifact-store.js";
import { InMemoryDigestArtifactStore } from "./in-memory-digest-artifact-store.js";

let defaultStore: ReadingDigestArtifactStore | undefined;

/**
 * Composition root for the unified artifact mechanism. Runtime code receives
 * the contract and does not choose storage or cache rules.
 */
export function getDefaultReadingDigestArtifactStore(): ReadingDigestArtifactStore {
  defaultStore ??= process.env.READING_AGENT_UNIFIED_ARTIFACT_STORE_DIR?.trim()
    ? new FileDigestArtifactStore(process.env.READING_AGENT_UNIFIED_ARTIFACT_STORE_DIR.trim())
    : new InMemoryDigestArtifactStore();
  return defaultStore;
}
