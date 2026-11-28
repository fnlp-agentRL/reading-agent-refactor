import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { readFile, access } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ChatService } from "./service.js";
import { terminal, type Run, type Artifact } from "./store.js";
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const instructions = "Reading is a complete research agent: delegate the user's natural-language research task to reading_agent; do not orchestrate its internal paper tools yourself. Generate a unique request_id for each user turn and preserve it on retries. Omit session_id for a new conversation; retain the returned session_id for follow-up questions. Long work returns queued/running: use get_reading_run with the same run_id, wait_seconds=20 and returned next_sequence until terminal. Never resubmit a running task. Disconnection does not cancel work; cancel_reading_run is explicit. Deliver the returned answer and report resources. Save a generated report verbatim if the client has file tools, rather than rewriting it. Reading credentials identify a user/account: different users require different Bearer tokens. The transport may issue a private MCP connection capability; preserve its Mcp-Session-Id header. There is no separate job registry; conversations and work use the durable session/run store.";
const string = { type: "string" };
const sid = z.string().regex(/^session_[a-f0-9-]{36}$/);
const rid = z.string().regex(/^run_[a-f0-9-]{36}$/);
const wait = z.number().int().min(0).max(25).default(20);
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) => ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } });
const tools = [
  tool("reading_agent", "Delegate a complete paper-reading or deep-research task. Returns answer/report resources when finished, otherwise a durable run_id. Reuse request_id on retries; reuse session_id for follow-ups. It runs the ordinary Reading agent, not a separate workflow.", { message: string, request_id: string, session_id: string, wait_seconds: { type: "integer", minimum: 0, maximum: 25, default: 20 } }, ["message", "request_id"]),
  tool("get_reading_run", "Wait for an existing run, obtain its answer/report resources, and read incremental tool progress. Never creates work. Pass next_sequence back as after_sequence; continue until terminal.", { run_id: string, after_sequence: { type: "integer", minimum: 0, default: 0 }, wait_seconds: { type: "integer", minimum: 0, maximum: 25, default: 20 }, include_deltas: {type:"boolean",default:false,description:"Include incremental assistant/thinking/report text for client rendering. Default omits text deltas to keep outer-agent context compact."} }, ["run_id"]),
  tool("cancel_reading_run", "Explicitly request cancellation of an owned run. Pending non-abortable tool work may still settle before the run reaches cancelled.", { run_id: string }, ["run_id"]),
  tool("list_reading_sessions", "Find your existing Reading conversations for continuation, newest first. Only this account's sessions are visible.", { limit: { type: "integer", minimum: 1, maximum: 50, default: 20 } }),
  tool("get_reading_session", "Retrieve recent user/assistant turns and run IDs from an owned conversation. Does not expose model prompts or internal context.", { session_id: string, limit: { type: "integer", minimum: 1, maximum: 20, default: 6 } }, ["session_id"]),
  tool("get_reading_artifact", "Read a bounded text slice of an owned report/reference attachment when the client cannot read MCP resources. Use resources/read for the full file. Copy original report text without rewriting.", { uri: string, start_offset: { type: "integer", minimum: 0, default: 0 }, max_chars: { type: "integer", minimum: 1, maximum: 100000, default: 20000 } }, ["uri"])
];
const uriFor = (run: Run, artifact: Artifact) => `reading://runs/${run.id}/artifacts/${artifact.id}`;
async function ownedArtifact(service: ChatService, owner: string, uri: string) {
  const match = /^reading:\/\/runs\/(run_[a-f0-9-]{36})\/artifacts\/(artifact_[a-f0-9-]{36})$/.exec(uri);
  if (!match) throw new Error("invalid_reading_resource_uri");
  const run = await service.run(owner, match[1]!);
  const artifact = run.artifacts.find(a => a.id === match[2]);
  if (!artifact) throw new Error("artifact_not_found");
  return artifact;
}
async function viewRun(service: ChatService, owner: string, run: Run, after = 0, includeDeltas = false) {
  const available = (await service.store.events(run.id)).filter(e => e.sequence > after);
  const page = available.slice(0,256);
  const events = includeDeltas ? page : page.filter(e=>!e.type.endsWith(".delta"));
  return { run_id: run.id, session_id: run.sessionId, status: run.status, finished: terminal(run.status), answer: run.answer, error: run.error,
    next_sequence: page.at(-1)?.sequence ?? after, has_more_events: available.length>page.length,
    events: events.map(e => ({ sequence: e.sequence, type: e.type, timestamp: e.timestamp, data: e.type === "assistant.message" ? { message: "Answer available in answer field" } : e.data })),
    artifacts: run.artifacts.map(a => ({ uri: uriFor(run, a), name: a.name, mimeType: a.mimeType, bytes: a.bytes })),
    next_action: available.length>page.length ? "Call get_reading_run with next_sequence and wait_seconds=0 to drain remaining events." : terminal(run.status) ? "Deliver answer and report resources; do not resubmit." : "Call get_reading_run with this run_id and next_sequence. Work continues after disconnection." };
}
export function registerReadingMcp(app: FastifyInstance, service: ChatService, settings: { isolatedAccounts?: string[] } = {}) {
  // Some MCP gateways attach JSON Content-Type to an empty DELETE. There is
  // no JSON-RPC body on session termination; avoid Fastify's empty-JSON error.
  app.addHook("onRequest",async request=>{
    if(request.method==="DELETE" && request.url.split("?")[0]==="/mcp" && !request.headers["transfer-encoding"] && (!request.headers["content-length"] || request.headers["content-length"]==="0")) delete request.headers["content-type"];
  });
  app.get("/mcp", async (_request, reply) => reply.code(405).header("allow", "POST").send({ error: "use_streamable_http_post" }));
  const revokedPath = (session: string) => join(service.store.root,"mcp-revoked",createHash("sha256").update(session).digest("hex")+".json");
  const validateConnection = (request: {headers: Record<string,unknown>}, baseOwner: string) => {
    const header=request.headers["mcp-session-id"],key=String(request.headers.authorization).slice(7);
    const match=typeof header==="string"?/^reading_([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(header):null;
    const signature=match?createHmac("sha256",key).update(JSON.stringify([baseOwner,match[1]])).digest("base64url"):"";
    return match&&timingSafeEqual(Buffer.from(match[2]!),Buffer.from(signature))?header as string:null;
  };
  app.delete("/mcp", async (request, reply) => {
    const baseOwner=(request as typeof request & {readingOwner:string}).readingOwner;
    if(!settings.isolatedAccounts?.some(account=>baseOwner===`account:${account}`))return reply.code(405).header("allow","POST").send({error:"stateless_transport"});
    const session=validateConnection(request,baseOwner);
    if(!session)return reply.code(404).send({error:"MCP connection is not available"});
    await service.store.write(revokedPath(session),{revokedAt:new Date().toISOString()});
    return reply.code(204).send();
  });
  app.post("/mcp", async (request, reply) => {
    let owner = (request as typeof request & { readingOwner: string }).readingOwner;
    const body = request.body as Record<string, unknown> | null;
    const id = body && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
    const error = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (!body || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") return reply.code(400).send(error(-32600, "Invalid JSON-RPC request"));
    const protocol = request.headers["mcp-protocol-version"];
    if (protocol && !versions.includes(String(protocol))) return reply.code(400).send(error(-32602, "Unsupported MCP protocol version"));
    if (Object.hasOwn(body, "id") && body.id !== null && typeof body.id !== "string" && typeof body.id !== "number") return reply.code(400).send(error(-32600, "Invalid request ID"));
    const isolated = settings.isolatedAccounts?.some(account => owner === `account:${account}`);
    if (isolated) {
      const key = request.headers.authorization!.slice(7);
      const baseOwner = owner;
      const signature = (nonce: string) => createHmac("sha256", key).update(JSON.stringify([baseOwner, nonce])).digest("base64url");
      let session: string;
      if (body.method === "initialize") {
        const nonce = randomBytes(32).toString("base64url");
        session = `reading_${nonce}.${signature(nonce)}`;
        reply.header("mcp-session-id", session);
      } else {
        const header = request.headers["mcp-session-id"];
        const match = typeof header === "string" ? /^reading_([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(header) : null;
        if (!header) return reply.code(400).send(error(-32000,"Initialize this MCP connection first"));
        if (!match || !timingSafeEqual(Buffer.from(match[2]!),Buffer.from(signature(match[1]!)))) return reply.code(404).send(error(-32000,"MCP connection is not available"));
        session = header as string;
        try { await access(revokedPath(session)); return reply.code(404).send(error(-32000,"MCP connection is closed")); }
        catch (caught) { if((caught as NodeJS.ErrnoException).code!=="ENOENT")throw caught; }
      }
      owner = `${baseOwner}:connection:${createHash("sha256").update(session).digest("hex")}`;
    }
    if (!Object.hasOwn(body, "id")) return reply.code(202).send(); // Notifications never cancel durable jobs implicitly.
    const params = (body.params ?? {}) as Record<string, unknown>;
    const meta=(params._meta ?? {}) as Record<string,unknown>;
    const progressToken=meta.progressToken;
    const streaming=body.method==="tools/call" && ["reading_agent","get_reading_run"].includes(String(params.name)) && (typeof progressToken==="string" || typeof progressToken==="number") && request.headers.accept?.includes("text/event-stream");
    let progress=0,progressCursor=0;
    if(streaming){reply.hijack();reply.raw.writeHead(200,{"content-type":"text/event-stream; charset=utf-8","cache-control":"no-cache, no-transform","x-accel-buffering":"no"});}
    const send=async(message:unknown)=>{
      if(reply.raw.destroyed)return;
      if(!reply.raw.write(`data: ${JSON.stringify(message)}\n\n`))await new Promise<void>(resolve=>{const finish=()=>{reply.raw.off("drain",finish);reply.raw.off("close",finish);resolve();};reply.raw.once("drain",finish);reply.raw.once("close",finish);});
    };
    const sendProgress=async(run:Run)=>{
      if(!streaming||reply.raw.destroyed)return;
      for(const event of (await service.store.events(run.id)).filter(e=>e.sequence>progressCursor)){
        progressCursor=event.sequence;
        const data=event.data as Record<string,unknown>;
        const message=event.type.endsWith(".delta")?`${event.type}: ${data.delta ?? ""}`:event.type==="tool.call"?`调用 ${data.toolName}`:event.type;
        await send({jsonrpc:"2.0",method:"notifications/progress",params:{progressToken,progress:++progress,message,_meta:{reading_event:event}}});
      }
    };
    const respond=async(message:unknown)=>{if(streaming){await send(message);reply.raw.end();return reply;}return message;};
    try {
      let result: unknown;
      switch (body.method) {
        case "initialize": result = { protocolVersion: versions.includes(String(params.protocolVersion)) ? params.protocolVersion : "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "reading-agent-refactor", version: "1.0.0" }, instructions }; break;
        case "ping": result = {}; break;
        case "tools/list": result = { tools }; break;
        case "resources/list": result = { resources: [] }; break;
        case "resources/templates/list": result = { resourceTemplates: [{ uriTemplate: "reading://runs/{run_id}/artifacts/{artifact_id}", name: "Reading report attachment", description: "Use an artifact URI returned by reading_agent/get_reading_run; ownership is checked." }] }; break;
        case "resources/read": {
          const uri = z.string().parse(params.uri); const artifact = await ownedArtifact(service, owner, uri);
          const bytes = await readFile(artifact.filePath);
          result = { contents: [{ uri, mimeType: artifact.mimeType, ...(/^(text\/|application\/(?:json|x-bibtex))/.test(artifact.mimeType) ? { text: bytes.toString("utf8") } : { blob: bytes.toString("base64") }) }] }; break;
        }
        case "tools/call": {
          try {
            const args = params.arguments ?? {}; let data: Record<string, unknown>;
            const waitRun = async (run: Run, seconds: number) => {
              const until = Date.now() + seconds * 1000;
              while (!terminal(run.status) && Date.now() < until && !reply.raw.destroyed) { await sendProgress(run); await delay(Math.max(1,Math.min(200, until - Date.now()))); run = await service.run(owner, run.id); }
              await sendProgress(run);return run;
            };
            switch (params.name) {
              case "reading_agent": {
                const a = z.object({ message: z.string().trim().min(1).max(100000), request_id: z.string().min(1).max(120), session_id: sid.optional(), wait_seconds: wait }).strict().parse(args);
                const run = await service.startRequest(owner, a.message, a.request_id, a.session_id);
                data = await viewRun(service, owner, await waitRun(run, a.wait_seconds)); break;
              }
              case "get_reading_run": {
                const a = z.object({ run_id: rid, after_sequence: z.number().int().nonnegative().default(0), wait_seconds: wait, include_deltas: z.boolean().default(false) }).strict().parse(args);
                progressCursor=a.after_sequence;
                data = await viewRun(service, owner, await waitRun(await service.run(owner, a.run_id), a.wait_seconds), a.after_sequence, a.include_deltas); break;
              }
              case "cancel_reading_run": { const a = z.object({ run_id: rid }).strict().parse(args); data = await viewRun(service, owner, await service.cancel(owner, a.run_id)); break; }
              case "list_reading_sessions": {
                const a = z.object({ limit: z.number().int().min(1).max(50).default(20) }).strict().parse(args);
                const sessions = (await service.store.sessions()).filter(s => s.ownerId === owner).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
                data = { sessions: sessions.slice(0,a.limit).map(s => ({ session_id: s.id, title: s.title, active_run_id: s.activeRunId, updated_at: s.updatedAt })) }; break;
              }
              case "get_reading_session": {
                const a = z.object({ session_id: sid, limit: z.number().int().min(1).max(20).default(6) }).strict().parse(args); const s = await service.session(owner, a.session_id);
                data = { session_id: s.id, active_run_id: s.activeRunId, messages: s.messages.slice(-a.limit).map(m => ({ role: m.role, content: m.content, run_id: m.runId })) }; break;
              }
              case "get_reading_artifact": {
                const a = z.object({ uri: z.string(), start_offset: z.number().int().nonnegative().default(0), max_chars: z.number().int().min(1).max(100000).default(20000) }).strict().parse(args);
                const artifact = await ownedArtifact(service, owner, a.uri);
                if (!/^(text\/|application\/(?:json|x-bibtex))/.test(artifact.mimeType)) throw new Error("binary_artifact_use_resources_read");
                const text = await readFile(artifact.filePath, "utf8"), end = Math.min(text.length, a.start_offset + a.max_chars);
                data = { uri: a.uri, content: text.slice(a.start_offset,end), total_chars: text.length, next_offset: end < text.length ? end : null }; break;
              }
              default: throw new Error("unknown_tool");
            }
            if(streaming && data.run_id){data.next_sequence=Math.max(Number(data.next_sequence ?? 0),progressCursor);data.has_more_events=false;}
            const artifacts = (data.artifacts ?? []) as Array<{ uri: string; name: string; mimeType: string; bytes: number }>;
            result = { content: [{ type: "text", text: JSON.stringify(data) }, ...artifacts.map(a => ({ type: "resource_link", uri: a.uri, name: a.name, mimeType: a.mimeType, size: a.bytes }))], structuredContent: data, ...(data.status === "failed" || data.status === "interrupted" ? { isError: true } : {}) };
          } catch (caught) { result = { isError: true, content: [{ type: "text", text: caught instanceof z.ZodError ? "invalid_tool_arguments" : (caught as Error).message }] }; }
          break;
        }
        default: return error(-32601, "Method not found");
      }
      return await respond({ jsonrpc: "2.0", id, result });
    } catch (caught) { return await respond(error(-32602, caught instanceof z.ZodError ? "Invalid parameters" : (caught as Error).message)); }
  });
}
