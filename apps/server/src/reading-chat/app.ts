import { sessionPaperPage } from "./papers.js";
import Fastify from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ChatService } from "./service.js";
import { terminal, type Artifact, type Run, type Session } from "./store.js";
import type { ChatConfig } from "./config.js";
import { registerReadingMcp } from "./mcp.js";
import { chatPage } from "./page.js";
const publicArtifact = ({ filePath: _, ...artifact }: Artifact, runId: string) => ({ ...artifact, url: `/api/runs/${runId}/artifacts/${artifact.id}` });
const publicRun = ({ ownerId: _, ...run }: Run) => ({ ...run, artifacts: run.artifacts.map(a => publicArtifact(a, run.id)) });
const publicSession = (session: Session) => ({ id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt, activeRunId: session.activeRunId,
  messages: session.messages.map(message => ({ ...message, artifacts: message.artifacts?.map(a => publicArtifact(a, message.runId)) })) });
export function buildReadingChatApp(service: ChatService, auth: ChatConfig["auth"], mcp: ChatConfig["mcp"] = {}) {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  app.decorateRequest("readingOwner", "");
  app.addHook("preHandler", async (request, reply) => {
    const mcp = request.url.split("?")[0] === "/mcp";
    if (!request.url.startsWith("/api/") && !mcp) return;
    reply.header("cache-control", "no-store");
    const origin = request.headers.origin;
    if (origin && new URL(origin).host !== request.headers.host) return reply.code(403).send({ error: "origin_not_allowed" });
    const token = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    let owner: string;
    if (token) {
      const configured = Object.prototype.hasOwnProperty.call(auth.tokens, token) ? auth.tokens[token] : undefined;
      if (!configured) return reply.code(401).send({ error: "unauthorized" });
      owner = `account:${configured}`;
    } else {
      if (mcp) return reply.code(401).header("www-authenticate", "Bearer").send({ error: "mcp_bearer_required" });
      if (!auth.allowAnonymous) return reply.code(401).send({ error: "unauthorized" });
      let cookie = request.headers.cookie?.match(/(?:^|;\s*)reading_user=([a-f0-9]{64})(?:;|$)/)?.[1];
      if (!cookie) {
        cookie = randomBytes(32).toString("hex");
        reply.header("set-cookie", `reading_user=${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${request.protocol === "https" ? "; Secure" : ""}`);
      }
      owner = `anonymous:${createHash("sha256").update(cookie).digest("hex")}`;
    }
    (request as typeof request & { readingOwner: string }).readingOwner = owner;
  });
  const owner = (request: unknown) => (request as { readingOwner: string }).readingOwner;
  app.setErrorHandler((error, request, reply) => {
    if (request.url.split("?")[0] === "/mcp" && (error as { code?: string }).code === "FST_ERR_CTP_INVALID_JSON_BODY") return reply.code(400).send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "invalid_request", details: error.issues.map(issue => ({ path: issue.path, message: issue.message })) });
    const typed = error as Error & { statusCode?: number };
    return reply.code(typed.statusCode ?? 500).send({ error: typed.message || "internal_error" });
  });
  app.get("/health", async () => ({ ok: true, agent: "reading", transport: "http" }));
  app.get("/", async (_request, reply) => reply.redirect("/ai?agent=reading"));
  app.get("/ai", async (_request, reply) => reply.type("text/html; charset=utf-8").send(chatPage));
  app.post("/api/sessions", async (request, reply) => {
    const body = z.object({ title: z.string().max(200).optional() }).parse(request.body ?? {});
    return reply.code(201).send(publicSession(await service.createSession(owner(request), body.title)));
  });
  app.get("/api/sessions", async request => {
    const query = z.object({ cursor: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(request.query);
    const sessions = (await service.store.sessions()).filter(s => s.ownerId === owner(request)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const items = sessions.slice(query.cursor, query.cursor + query.limit).map(s => ({ id: s.id, title: s.title, updatedAt: s.updatedAt, activeRunId: s.activeRunId }));
    return { items, nextCursor: query.cursor + items.length < sessions.length ? String(query.cursor + items.length) : null };
  });
  app.get<{ Params: { sessionId: string } }>("/api/sessions/:sessionId", async request => publicSession(await service.session(owner(request), request.params.sessionId)));
  app.get<{ Params: { sessionId: string } }>("/api/sessions/:sessionId/papers", async request => {
    const query = z.object({ cursor: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(request.query);
    return sessionPaperPage((await service.session(owner(request), request.params.sessionId)).readingState, query.cursor, query.limit);
  });
  app.get<{ Params: { sessionId: string } }>("/api/sessions/:sessionId/runs", async request => {
    const query = z.object({ cursor: z.coerce.number().int().nonnegative().default(0), limit: z.coerce.number().int().min(1).max(100).default(20), request_id: z.string().max(120).optional() }).parse(request.query);
    const session = await service.session(owner(request), request.params.sessionId);
    const all = await Promise.all([...session.runIds].reverse().map(id => service.run(owner(request), id)));
    const runs = query.request_id ? all.filter(run => run.requestId === query.request_id) : all;
    const items = runs.slice(query.cursor, query.cursor + query.limit).map(publicRun);
    return { items, nextCursor: query.cursor + items.length < runs.length ? query.cursor + items.length : null };
  });
  app.post<{ Params: { sessionId: string } }>("/api/sessions/:sessionId/runs", async (request, reply) => {
    const body = z.object({ text: z.string().trim().min(1).max(100000), requestId: z.string().min(1).max(120).optional() }).parse(request.body);
    return reply.code(202).send(publicRun(await service.start(owner(request), request.params.sessionId, body.text, body.requestId)));
  });
  app.post("/api/runs/status", async request => {
    const body = z.object({ runIds: z.array(z.string().regex(/^run_[a-f0-9-]{36}$/u)).max(100) }).strict().parse(request.body);
    const runs = await Promise.all([...new Set(body.runIds)].map(id => service.run(owner(request), id)));
    return { items: runs.map(({ id, status, createdAt, updatedAt, finishedAt, progress, continuationOf }) => ({ id, status, createdAt, updatedAt, finishedAt, progress, continuationOf })) };
  });
  app.get<{ Params: { runId: string } }>("/api/runs/:runId", async request => publicRun(await service.run(owner(request), request.params.runId)));
  app.post<{ Params: { runId: string } }>("/api/runs/:runId/continue", async (request, reply) => {
    const body = z.object({ requestId: z.string().min(1).max(120) }).strict().parse(request.body);
    return reply.code(202).send(publicRun(await service.continueRun(owner(request), request.params.runId, body.requestId)));
  });
  app.post<{ Params: { runId: string } }>("/api/runs/:runId/cancel", async request => publicRun(await service.cancel(owner(request), request.params.runId)));
  app.get<{ Params: { runId: string }; Querystring: { after?: string } }>("/api/runs/:runId/events", async (request, reply) => {
    const run = await service.run(owner(request), request.params.runId);
    let cursor = z.coerce.number().int().nonnegative().parse(request.headers["last-event-id"] ?? request.query.after ?? 0);
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
    let closed = false; reply.raw.on("close", () => { closed = true; });
    const write = async (text: string) => {
      if (closed) return;
      if (reply.raw.write(text)) return;
      await new Promise<void>(resolve => { const done = () => { reply.raw.off("drain", done); reply.raw.off("close", done); resolve(); }; reply.raw.once("drain", done); reply.raw.once("close", done); });
    };
    let ticks = 0;
    try {
      while (!closed) {
        const events = await service.store.events(run.id);
        for (const event of events.filter(item => item.sequence > cursor)) {
          await write(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify({ ...(event.data as Record<string, unknown>), timestamp: event.timestamp })}\n\n`); cursor = event.sequence;
        }
        if (terminal((await service.store.run(run.id)).status) && events.some(event => /^run\.(succeeded|failed|cancelled|interrupted)$/.test(event.type))) break;
        if (++ticks % 30 === 0) await write(": heartbeat\n\n");
        await delay(500);
      }
    } finally { reply.raw.end(); }
  });
  app.get<{ Params: { runId: string; artifactId: string } }>("/api/runs/:runId/artifacts/:artifactId", async (request, reply) => {
    const run = await service.run(owner(request), request.params.runId);
    const artifact = run.artifacts.find(item => item.id === request.params.artifactId);
    if (!artifact) return reply.code(404).send({ error: "not_found" });
    return reply.type(artifact.mimeType).header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(artifact.name).replace(/['()*]/g, value => '%' + value.charCodeAt(0).toString(16))}`).send(createReadStream(artifact.filePath));
  });
  app.get<{ Params: { runId: string } }>("/api/runs/:runId/trace", async (request, reply) => {
    const run = await service.run(owner(request), request.params.runId);
    const path = join(service.store.root, "traces", run.id, `${run.id}.jsonl`);
    try { await access(path); } catch { return reply.code(404).send({ error: "trace_not_found" }); }
    return reply.type("application/x-ndjson").header("content-disposition", 'attachment; filename="trace.jsonl"').send(createReadStream(path));
  });
  registerReadingMcp(app, service, mcp);
  app.addHook("preClose", async () => service.close());
  return app;
}
