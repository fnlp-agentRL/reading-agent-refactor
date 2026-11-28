import { randomUUID } from "node:crypto";
import type { LlmMessage } from "../llm/openai-compatible-client.js";
import type { RecoveryReference, TranscriptMessageEntry } from "./types.js";

/** Original messages remain intact; only active context advances at a checkpoint. */
export class ToolLoopTranscriptStore {
  private readonly original: TranscriptMessageEntry[] = [];
  private active: TranscriptMessageEntry[] = [];
  private readonly skills = new Map<string, LlmMessage[]>();
  private summary = "";
  private references: RecoveryReference[] = [];
  private usageScale = 1;

  appendMessages(messages: LlmMessage[], round: number): void {
    const entries = messages.map((message) => ({ id: `msg_${randomUUID()}`, rawMessage: structuredClone(message), round }));
    this.original.push(...entries);
    this.active.push(...entries);
  }

  listEntries(): TranscriptMessageEntry[] { return structuredClone(this.active); }
  getSummary(): string { return this.summary; }
  getSkills(): Map<string, LlmMessage[]> { return structuredClone(this.skills); }
  getSkillMessages(): LlmMessage[] { return structuredClone([...this.skills.values()].flat()); }
  getUsageScale(): number { return this.usageScale; }
  getReferences(): RecoveryReference[] { return structuredClone(this.references); }

  observeUsage(estimatedTokens: number, actualTokens: number | undefined): void {
    if (actualTokens && actualTokens > 0 && estimatedTokens > 0) {
      this.usageScale = Math.max(this.usageScale, actualTokens / estimatedTokens);
    }
  }

  checkpoint(input: { retainedIds: Set<string>; summary: string; skills: Map<string, LlmMessage[]>; references: RecoveryReference[] }): void {
    this.active = this.active.filter((entry) => input.retainedIds.has(entry.id));
    this.summary = input.summary;
    this.references = structuredClone(input.references);
    for (const [key, message] of input.skills) this.skills.set(key, structuredClone(message));
  }
}
