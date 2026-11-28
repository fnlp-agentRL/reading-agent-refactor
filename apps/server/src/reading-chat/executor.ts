import { mkdir, realpath, readFile } from "node:fs/promises";
import { resolve, relative, dirname, isAbsolute, join } from "node:path";
import {
  OpenAiCompatibleLlmClient, createCapabilityService,
  createDefaultReadingAgentBackend, FileDigestArtifactStore, runReadingOrchestrator,
  restoreReadingState, snapshotReadingState, withAgentTrace,
  type LlmChatClient, type ReadingServices, type RunView
} from "@reading-agent/core/reading";
import type { ChatConfig } from "./config.js";
import type { Executor } from "./service.js";
import type { ChatStore } from "./store.js";

function within(root: string, path: string) { const part = relative(root, path); return part !== ".." && !part.startsWith("../") && !isAbsolute(part); }
async function canonical(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; const parent = dirname(path); if (parent === path) throw error; return resolve(await canonical(parent), relative(parent, path)); }
}
export function createChatExecutor(config: ChatConfig, store: ChatStore, injectedLlm?: LlmChatClient, backendFactory = createDefaultReadingAgentBackend): Executor {
  const llm = injectedLlm ?? new OpenAiCompatibleLlmClient({ ...config.llm, apiKey: config.llm.apiKey ?? process.env[config.llm.apiKeyEnv] ?? "" });
  const capabilities = createCapabilityService({ profiles: [{ agentId: "reading", toolNames: config.toolNames, skillRoots: config.skillRoots, toolRoots: config.toolRoots }] });
  const cacheDir = config.cacheDir ?? join(store.root, "cache");
  const sharedArtifacts = new FileDigestArtifactStore(cacheDir);
  return async input => {
    const { session, run, signal } = input;
    const state = restoreReadingState(session.readingState);
    const output = join(store.runDir(run.id), "outputs"); await mkdir(output, { recursive: true, mode: 0o700 });
    const privateRoots = await Promise.all(session.runIds.map(async rid => { await mkdir(store.runDir(rid), { recursive: true, mode: 0o700 }); return realpath(store.runDir(rid)); }));
    const publicRoots = [...config.fileRoots, ...config.skillRoots, ...config.toolRoots];
    const boundLlm: LlmChatClient = { generate: request => llm.generate({ ...request, thinking: false, signal }),
      ...(llm.complete ? { complete: (request: Parameters<NonNullable<LlmChatClient["complete"]>>[0]) => llm.complete!({ ...request, thinking: config.llm.thinking ?? false, signal }) } : {}),
      getTraceMetadata: () => llm.getTraceMetadata?.() ?? {}, getContextProfile: () => llm.getContextProfile?.() ?? {} };
    const backend = backendFactory({ llm: boundLlm, fileToolRoots: [output, ...privateRoots, ...publicRoots] });
    // Assets discovered by the trusted paper backend are exact file grants,
    // not a grant to enumerate the shared cache or other users' reports.
    const paperAssets = new Set<string>();
    const rememberAssets = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      for (const [key, item] of Object.entries(value)) {
        if (["markdown_path", "markdownPath", "structured_path", "structuredPath", "pdf_path", "pdfPath", "references_path"].includes(key) && typeof item === "string" && isAbsolute(item)) paperAssets.add(item);
        if (["metadata", "artifacts"].includes(key)) rememberAssets(item);
      }
    };
    for (const candidate of state.candidateRegistry.values()) rememberAssets(candidate);
    for (const digest of state.paperDigests) rememberAssets(digest);
    const readPaper = backend.readPaper;
    backend.readPaper = async args => { rememberAssets(args.candidate); const result = await readPaper(args); rememberAssets(result); return result; };
    const pdfToMarkdown = backend.pdfToMarkdown;
    if (pdfToMarkdown) backend.pdfToMarkdown = async args => { const result = await pdfToMarkdown(args); rememberAssets(result); return result; };
    const readText = backend.readTextFile!;
    backend.readTextFile = async args => {
      const path = await canonical(resolve(output, args.filePath));
      for (const candidate of state.candidateRegistry.values()) rememberAssets(candidate);
      for (const digest of state.paperDigests) rememberAssets(digest);
      const links = await sharedArtifacts.listSessionArtifacts(session.id);
      const grantedFiles = await Promise.all([...paperAssets, ...links.map(link => sharedArtifacts.getArtifactFilePath(link.artifactRef))].map(canonical));
      if (grantedFiles.includes(path)) {
        if (path.toLowerCase().endsWith(".pdf")) return { status: "error", error: "pdf_blocked_use_paper_reader" };
        try { return { status: "success", file_path: path, content: await readFile(path, (args.encoding || "utf8") as BufferEncoding) }; }
        catch (error) { return { status: "error", error: String(error) }; }
      }
      return readText ? readText({ ...args, filePath: path }) : { status: "error", error: "read_text_file_unavailable" };
    };
    const scopeWrite = <T extends { filePath: string }>(original: ((args: T) => Promise<Record<string, unknown>>) | undefined) => original ? async (args: T) => {
        const path = await canonical(resolve(output, args.filePath));
        if (!within(await realpath(output), path)) return { status: "error", error: "file_write_outside_current_run_outputs" };
        return original({ ...args, filePath: path });
      } : undefined;
    backend.writeTextFile = scopeWrite(backend.writeTextFile);
    backend.writeJsonFile = scopeWrite(backend.writeJsonFile);
    const previousRuns = await Promise.all(session.runIds.map(rid => store.run(rid)));
    const getJob = (rid: string): RunView | null => {
      const existing = previousRuns.find(value => value.id === rid); if (!existing) return null;
      return { jobId: existing.id, sessionKey: session.id, traceId: existing.id, taskKind: "long", sourceAgentId: "reading", targetAgentId: "reading", title: existing.text.slice(0, 80), inputText: existing.text,
        status: existing.status === "succeeded" ? "success" : existing.status === "interrupted" ? "failed" : existing.status,
        createdAt: existing.createdAt, updatedAt: existing.updatedAt, resultText: existing.answer, error: existing.error,
        attachments: existing.artifacts.map(a => ({ origin: "runtime_file", resourceType: "file", filePath: a.filePath, fileName: a.name, mimeType: a.mimeType })) };
    };
    const services: ReadingServices = {
      llm: boundLlm, reading: backend, capabilities,
      // Read-only compatibility for the existing get_job_result tool: these are
      // the same persisted runs exposed to the UI, never a second job registry.
      jobs: { getJob },
      readingDigestArtifacts: {
        persistence: "durable", getArtifactFilePath: ref => sharedArtifacts.getArtifactFilePath(ref),
        getDigest: args => sharedArtifacts.getDigest(args), putDigest: args => sharedArtifacts.putDigest(args),
        putArtifact: args => sharedArtifacts.putArtifact(args),
        getArtifact: async ref => (await sharedArtifacts.listSessionArtifacts(session.id)).some(link => link.artifactRef === ref) ? sharedArtifacts.getArtifact(ref) : null,
        linkSession: args => sharedArtifacts.linkSession({ ...args, sessionId: session.id }),
        listSessionArtifacts: sid => sid === session.id ? sharedArtifacts.listSessionArtifacts(sid) : Promise.resolve([])
      }
    };
    const toolStarted = new Map<string, number>();
    const result = await withAgentTrace({ agentId: "reading", traceId: run.id, runId: run.id, sessionKey: session.id }, { text: run.text }, () => runReadingOrchestrator({
      context: { services, now: () => new Date() }, userText: run.text, sessionKey: session.id, senderOpenId: session.ownerId, chatId: session.id, chatType: "p2p",
      traceId: run.id, jobId: run.id, maxRounds: config.maxRounds, sessionState: state, history: session.context, signal,
      onCheckpoint: (messages, nextState) => input.checkpoint(messages, snapshotReadingState(nextState))
    }), (event, payload) => {
      const data = payload as Record<string, unknown>;
      if(event === "llm.delta") {
        const stage=String(data.callSite ?? "").includes("report")?"report":"assistant";
        input.emit(data.channel === "reasoning" ? "thinking.delta" : stage === "report" ? "report.delta" : "assistant.delta", { llmCallId:data.llmCallId, round:data.round, stage, delta:data.text });
      }
      const key = `${data.round ?? ""}:${data.toolCallId}`;
      if (event === "tool.call") {
        toolStarted.set(key, Date.now());
        input.emit(event, { round: data.round, toolName: data.toolName, toolCallId: data.toolCallId, args: data.args });
      }
      if (event === "tool.result" || event === "tool.error") {
        const value = data.result as Record<string, unknown> | undefined;
        const started = toolStarted.get(key);
        input.emit(event, { round: data.round, toolName: data.toolName, toolCallId: data.toolCallId, ok: value?.ok, status: value?.status, count: value?.count, completed: value?.completed, failed: value?.failed, error: data.error ?? value?.error, durationMs: started === undefined ? undefined : Date.now() - started });
        toolStarted.delete(key);
      }
    });
    if (result.status !== "ok") throw new Error(result.replyText || "agent_run_failed");
    const attachments = Array.isArray(result.detail?.attachments) ? result.detail.attachments.filter((a: unknown): a is { filePath: string; fileName?: string; mimeType?: string } => !!a && typeof a === "object" && typeof (a as { filePath?: unknown }).filePath === "string") : [];
    return { answer: result.replyText, attachments };
  };
}
