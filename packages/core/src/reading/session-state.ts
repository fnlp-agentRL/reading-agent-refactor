import { createReadingState, type ReadingState } from "./orchestrator.js";

type Snapshot = Omit<ReadingState, "candidateRegistry" | "candidateRefsByKey" | "searchRuns" | "completedReadRequests"> & {
  version: 1;
  candidateRegistry: Array<[string, ReadingState["searchItems"][number]]>;
  candidateRefsByKey: Array<[string, string]>;
  searchRuns: Array<[string, string[]]>;
  completedReadRequests: string[];
};
export function snapshotReadingState(state: ReadingState): Snapshot {
  return structuredClone({ ...state, version: 1, candidateRegistry: [...state.candidateRegistry],
    candidateRefsByKey: [...state.candidateRefsByKey], searchRuns: [...state.searchRuns], completedReadRequests: [...state.completedReadRequests] });
}
export function restoreReadingState(snapshot?: unknown): ReadingState {
  if (snapshot === undefined) return createReadingState();
  const value = snapshot as Snapshot;
  if (value?.version !== 1 || !Array.isArray(value.candidateRegistry) || !Array.isArray(value.searchRuns) || !Array.isArray(value.paperDigests)) throw new Error("invalid_reading_session_state");
  return { ...structuredClone(value), candidateRegistry: new Map(value.candidateRegistry), candidateRefsByKey: new Map(value.candidateRefsByKey),
    searchRuns: new Map(value.searchRuns), completedReadRequests: new Set(value.completedReadRequests) };
}
