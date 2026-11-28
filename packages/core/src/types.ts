import type { LlmChatClient } from "./llm/openai-compatible-client.js";
import type { CapabilityService } from "./capabilities/capability-service.js";
import type { ReadingAgentBackend } from "./reading/types.js";
import type { ReadingDigestArtifactStore } from "./reading/digest-artifact-contract.js";

export interface AgentTurnContext<TServices = ReadingServices> { services: TServices; now: () => Date }
export interface AgentTurnResult { status: "ok" | "failed"; replyText: string; toolCalls: number; iterations: number; detail?: Record<string, unknown> }
export interface AttachmentRef {
  origin: "runtime_file"; resourceType: "file"; filePath: string; fileName: string;
  mimeType?: string; label?: string; contentText?: string;
}
/** Read-only view of the same run stored by the chat service. */
export interface RunView {
  jobId: string; sessionKey?: string; traceId?: string; projectId?: string;
  taskKind: "short" | "long"; sourceAgentId: string; targetAgentId: string;
  title: string; inputText: string; status: "queued" | "running" | "success" | "failed" | "cancelled";
  createdAt: string; updatedAt: string; initialReplyAckedAt?: string; resultText?: string; error?: string; attachments?: AttachmentRef[];
}
export interface ReadingServices {
  llm?: LlmChatClient;
  reading?: ReadingAgentBackend;
  readingDigestArtifacts?: ReadingDigestArtifactStore;
  capabilities: CapabilityService;
  jobs: { getJob: (id: string) => RunView | null };
}
// Kept as a type alias so existing reader/backend interfaces need no transport-specific names.

