import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ChatService } from "../src/reading-chat/service.js";
import { ChatStore } from "../src/reading-chat/store.js";
import { buildReadingChatApp } from "../src/reading-chat/app.js";
const cleanup: Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0))await fn();});
async function setup(execute: ConstructorParameters<typeof ChatService>[1]) {
 const root=await mkdtemp(join(tmpdir(),"reading-mcp-"));const store=new ChatStore(root),service=new ChatService(store,execute);
 const app=buildReadingChatApp(service,{allowAnonymous:true,tokens:{alice:"alice",bob:"bob"}});
 cleanup.push(()=>app.close(),()=>rm(root,{recursive:true,force:true}));
 const rpc=async(method:string,params:unknown={},who="alice")=>(await app.inject({method:"POST",url:"/mcp",headers:{authorization:`Bearer ${who}`},payload:{jsonrpc:"2.0",id:1,method,params}})).json();
 return {app,service,store,root,rpc};
}
it("supports initialize, tools and notifications; requires Bearer even when HTTP allows anonymous",async()=>{
 const h=await setup(async()=>({answer:"done"}));
 expect((await h.app.inject({method:"POST",url:"/mcp",payload:{jsonrpc:"2.0",id:1,method:"initialize"}})).statusCode).toBe(401);
 const initialized=await h.rpc("initialize",{protocolVersion:"2025-06-18"});expect(initialized.result.serverInfo.name).toBe("reading-agent-refactor");
 expect((await h.rpc("tools/list")).result.tools.map((t:{name:string})=>t.name)).toContain("reading_agent");
 expect((await h.app.inject({method:"POST",url:"/mcp",headers:{authorization:"Bearer alice"},payload:{jsonrpc:"2.0",method:"notifications/initialized"}})).statusCode).toBe(202);
 expect((await h.app.inject({url:"/mcp",headers:{authorization:"Bearer alice"}})).statusCode).toBe(405);
 expect((await h.app.inject({method:"POST",url:"/mcp",headers:{authorization:"Bearer alice",origin:"https://evil.example"},payload:{jsonrpc:"2.0",id:1,method:"ping"}})).statusCode).toBe(403);
 expect((await h.rpc("not-a-method")).error.code).toBe(-32601);
});
it("deduplicates concurrent first turns durably, continues conversations and isolates owners",async()=>{
 let calls=0;const h=await setup(async input=>{calls++;input.emit("tool.call",{toolName:"test_tool",args:{query:"test"}});return {answer:input.session.messages.length===1?"first":"followup"};});
 const args={message:"question",request_id:"once",wait_seconds:1};
 const responses=await Promise.all([h.rpc("tools/call",{name:"reading_agent",arguments:args}),h.rpc("tools/call",{name:"reading_agent",arguments:args})]);
 const first=responses[0].result.structuredContent;expect(first.status).toBe("succeeded");expect(responses[1].result.structuredContent.run_id).toBe(first.run_id);expect(calls).toBe(1);
 const replayService=new ChatService(new ChatStore(h.root),async()=>{throw Error("must not execute");});
 expect((await replayService.startRequest("account:alice","question","once")).id).toBe(first.run_id);await replayService.close();
 expect((await h.rpc("tools/call",{name:"reading_agent",arguments:{...args,message:"changed"}})).result.isError).toBe(true);
 const follow=await h.rpc("tools/call",{name:"reading_agent",arguments:{...args,request_id:"two",session_id:first.session_id}});expect(follow.result.structuredContent.answer).toBe("followup");
 expect((await h.rpc("tools/call",{name:"get_reading_run",arguments:{run_id:first.run_id,wait_seconds:0}},"bob")).result.isError).toBe(true);
 expect((await h.rpc("tools/call",{name:"list_reading_sessions"},"bob")).result.structuredContent.sessions).toEqual([]);
 expect((await h.rpc("tools/call",{name:"get_reading_session",arguments:{session_id:first.session_id}})).result.structuredContent.messages.length).toBe(4);
 const cursor=first.next_sequence;const view=await h.rpc("tools/call",{name:"get_reading_run",arguments:{run_id:first.run_id,after_sequence:cursor,wait_seconds:0}});expect(view.result.structuredContent.events).toEqual([]);
});
it("returns pending work immediately and only cancels explicitly",async()=>{
 const h=await setup(async input=>{await new Promise<void>(resolve=>{if(input.signal.aborted)resolve();else input.signal.addEventListener("abort",()=>resolve(),{once:true});});return {answer:"cancelled"};});
 const response=await h.rpc("tools/call",{name:"reading_agent",arguments:{message:"long",request_id:"long",wait_seconds:0}});const run=response.result.structuredContent;expect(run.finished).toBe(false);
 await new Promise(r=>setTimeout(r,20));expect((await h.service.run("account:alice",run.run_id)).status).toBe("running");
 await h.rpc("tools/call",{name:"cancel_reading_run",arguments:{run_id:run.run_id}});
 await new Promise(r=>setTimeout(r,20));expect((await h.service.run("account:alice",run.run_id)).status).toBe("cancelled");
});
it("delivers immutable report resources and bounded text without leaking server paths",async()=>{
 const h=await setup(async input=>{const dir=join(h.store.runDir(input.run.id),"outputs","report.md");await mkdir(join(h.store.runDir(input.run.id),"outputs"),{recursive:true});await writeFile(dir,"# Report\nDetailed evidence.");return {answer:"Report ready",attachments:[{filePath:dir,fileName:"report.md",mimeType:"text/markdown"}]};});
 const result=(await h.rpc("tools/call",{name:"reading_agent",arguments:{message:"report",request_id:"report",wait_seconds:1}})).result;
 const link=result.content.find((c:{type:string})=>c.type==="resource_link");expect(link.uri).toMatch(/^reading:\/\/runs\//);expect(JSON.stringify(result)).not.toContain(h.root);
 expect((await h.rpc("resources/read",{uri:link.uri})).result.contents[0].text).toContain("Detailed evidence");
 const download=await h.app.inject({url:link.uri.replace("reading://runs/","/api/runs/"),headers:{authorization:"Bearer alice"}});expect(download.statusCode).toBe(200);expect(download.body).toBe("# Report\nDetailed evidence.");
 expect((await h.rpc("resources/read",{uri:link.uri},"bob")).error).toBeDefined();
 const bounded=await h.rpc("tools/call",{name:"get_reading_artifact",arguments:{uri:link.uri,max_chars:8}});expect(bounded.result.structuredContent.content).toHaveLength(8);expect(bounded.result.structuredContent.next_offset).toBe(8);
 expect((await h.rpc("resources/read",{uri:"file:///etc/passwd"})).error).toBeDefined();
});
it("preserves existing anonymous HTTP invoke, SSE and Bearer API interoperability",async()=>{
 const h=await setup(async input=>{input.emit("tool.call",{toolName:"existing_api_tool"});return {answer:"HTTP unchanged"};});
 const created=await h.app.inject({method:"POST",url:"/api/sessions",payload:{}});expect(created.statusCode).toBe(201);
 const cookie=String(created.headers["set-cookie"]).split(";")[0]!;
 const submitted=await h.app.inject({method:"POST",url:`/api/sessions/${created.json().id}/runs`,headers:{cookie},payload:{text:"HTTP question",requestId:"http-existing"}});expect(submitted.statusCode).toBe(202);
 let response=submitted;
 for(let i=0;i<100;i++){response=await h.app.inject({url:`/api/runs/${submitted.json().id}`,headers:{cookie}});if(response.json().status==="succeeded")break;await new Promise(r=>setTimeout(r,5));}
 expect(response.json().answer).toBe("HTTP unchanged");
 const sse=await h.app.inject({url:`/api/runs/${submitted.json().id}/events`,headers:{cookie}});expect(sse.body).toContain("existing_api_tool");expect(sse.body).toContain("run.succeeded");
 expect((await h.rpc("tools/call",{name:"get_reading_run",arguments:{run_id:submitted.json().id,wait_seconds:0}})).result.isError).toBe(true);
 const mcp=(await h.rpc("tools/call",{name:"reading_agent",arguments:{message:"MCP question",request_id:"mcp-api",wait_seconds:1}})).result.structuredContent;
 const api=await h.app.inject({url:`/api/runs/${mcp.run_id}`,headers:{authorization:"Bearer alice"}});expect(api.statusCode).toBe(200);expect(api.json().answer).toBe("HTTP unchanged");
 expect((await h.app.inject({url:"/health"})).json()).toEqual({ok:true,agent:"reading",transport:"http"});
});
it("keeps a long research run alive when its waiting MCP connection disconnects",async()=>{
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const h=await setup(async input=>{await Promise.race([gate,new Promise<void>(resolve=>{if(input.signal.aborted)resolve();else input.signal.addEventListener("abort",()=>resolve(),{once:true});})]);return {answer:"continued after disconnect"};});
 const url=await h.app.listen({host:"127.0.0.1",port:0});const abort=new AbortController();
 const waiting=fetch(url+"/mcp",{method:"POST",headers:{authorization:"Bearer alice","Content-Type":"application/json",accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{_meta:{progressToken:"disconnect-stream"},name:"reading_agent",arguments:{message:"long disconnect",request_id:"disconnect",wait_seconds:25}}}),signal:abort.signal}).catch(()=>null);
 let runId="";
 try{
  for(let i=0;i<100;i++){const sessions=await h.store.sessions();if(sessions[0]?.runIds[0]){runId=sessions[0].runIds[0];break;}await new Promise(r=>setTimeout(r,5));}
  expect(runId).not.toBe("");abort.abort();await waiting;await new Promise(r=>setTimeout(r,30));
  expect((await h.service.run("account:alice",runId)).status).toBe("running");
 }finally{release();abort.abort();}
 const result=await h.rpc("tools/call",{name:"get_reading_run",arguments:{run_id:runId,wait_seconds:1}});expect(result.result.structuredContent.answer).toBe("continued after disconnect");
});
it("isolates clients sharing a Hub service token, including after server reconstruction",async()=>{
 const root=await mkdtemp(join(tmpdir(),"reading-mcp-isolated-"));const store=new ChatStore(root);const service=new ChatService(store,async input=>{const dir=join(store.runDir(input.run.id),"outputs");await mkdir(dir,{recursive:true});const path=join(dir,"private.md");await writeFile(path,"private report");return {answer:"private",attachments:[{filePath:path,fileName:"private.md",mimeType:"text/markdown"}]};});
 const auth={allowAnonymous:true,tokens:{hub:"scion-hub"}};const settings={isolatedAccounts:["scion-hub"]};const app=buildReadingChatApp(service,auth,settings);
 cleanup.push(()=>app.close(),()=>rm(root,{recursive:true,force:true}));
 const call=async(method:string,params:unknown,session?:string)=>app.inject({method:"POST",url:"/mcp",headers:{authorization:"Bearer hub",...(session?{"mcp-session-id":session}:{})},payload:{jsonrpc:"2.0",id:1,method,params}});
 const a=String((await call("initialize",{})).headers["mcp-session-id"]),b=String((await call("initialize",{})).headers["mcp-session-id"]);expect(a).not.toBe(b);
 const first=(await call("tools/call",{name:"reading_agent",arguments:{message:"private question",request_id:"same-client-request",wait_seconds:1}},a)).json().result.structuredContent;
 expect((await call("tools/call",{name:"list_reading_sessions"},b)).json().result.structuredContent.sessions).toEqual([]);
 expect((await call("resources/read",{uri:first.artifacts[0].uri},b)).json().error).toBeDefined();
 expect((await call("resources/read",{uri:first.artifacts[0].uri},a)).json().result.contents[0].text).toBe("private report");
 for(const name of ["get_reading_run","get_reading_session"]){const args=name==="get_reading_run"?{run_id:first.run_id,wait_seconds:0}:{session_id:first.session_id};expect((await call("tools/call",{name,arguments:args},b)).json().result.isError).toBe(true);}
 expect((await call("tools/list",{},a.slice(0,-2)+"xx")).statusCode).toBe(404);expect((await call("tools/list",{})).statusCode).toBe(400);
 const recovered=new ChatService(new ChatStore(root),async()=>({answer:"unused"}));const restored=buildReadingChatApp(recovered,auth,settings);cleanup.unshift(()=>restored.close());
 const replay=await restored.inject({method:"POST",url:"/mcp",headers:{authorization:"Bearer hub","mcp-session-id":a},payload:{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"get_reading_run",arguments:{run_id:first.run_id,wait_seconds:0}}}});expect(replay.json().result.structuredContent.answer).toBe("private");
 const closed=await restored.inject({method:"DELETE",url:"/mcp",headers:{authorization:"Bearer hub","mcp-session-id":a,"content-type":"application/json"}});expect(closed.statusCode).toBe(204);
 expect((await call("tools/list",{},a)).statusCode).toBe(404);
 expect((await call("tools/list",{},b)).statusCode).toBe(200);
});
