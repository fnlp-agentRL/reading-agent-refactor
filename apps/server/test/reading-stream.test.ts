import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,vi} from "vitest";
import {ChatStore} from "../src/reading-chat/store.js";
import {ChatService} from "../src/reading-chat/service.js";
import {buildReadingChatApp} from "../src/reading-chat/app.js";
import {createChatExecutor} from "../src/reading-chat/executor.js";
import type {ChatConfig} from "../src/reading-chat/config.js";
import type {LlmGenerateInput} from "@reading-agent/core";
const auth={allowAnonymous:false,tokens:{alice:"alice",bob:"bob"}};
it("HTTP streams real model deltas before finishing and retains reasoning across tool turns",async()=>{
 const root=await mkdtemp(join(tmpdir(),"reading-stream-"));vi.stubEnv("AGENT_TRACE_DIR",join(root,"traces"));
 const store=new ChatStore(root);let release!:()=>void;const gate=new Promise<void>(r=>release=r);const requests:LlmGenerateInput[]=[];
 const config:ChatConfig={server:{host:"127.0.0.1",port:8080},dataDir:root,cacheDir:join(root,"cache"),auth,llm:{model:"test",baseUrl:"http://unused",apiKeyEnv:"unused",timeoutMs:5000,thinking:true},maxRounds:5,toolNames:["list_reader_candidates"],skillRoots:[],toolRoots:[],fileRoots:[],backendEnv:{}};
 const execute=createChatExecutor(config,store,{generate:async()=>"",complete:async request=>{
  requests.push(request);expect(request.thinking).toBe(true);
  if(requests.length===1){request.onDelta?.({channel:"reasoning",text:"API thinking"});await gate;return {content:"",reasoning:"API thinking",toolCalls:[{id:"call",type:"function",function:{name:"list_reader_candidates",arguments:'{"limit":1}'}}]};}
  request.onDelta?.({channel:"content",text:"Hello "});request.onDelta?.({channel:"content",text:"stream"});return {content:"Hello stream",toolCalls:[]};
 }});
 const service=new ChatService(store,execute);const app=buildReadingChatApp(service,auth);
 try{
  const url=await app.listen({host:"127.0.0.1",port:0});const session=await service.createSession("account:alice");const run=await service.start("account:alice",session.id,"test");
  const stream=await fetch(`${url}/api/runs/${run.id}/events`,{headers:{authorization:"Bearer alice"}});const reader=stream.body!.getReader();let text="";
  for(let i=0;i<20&&!text.includes("thinking.delta");i++){const item=await reader.read();text+=new TextDecoder().decode(item.value);}
  expect(text).toContain("API thinking");expect((await service.run("account:alice",run.id)).status).toBe("running");release();
  while(true){const item=await reader.read();if(item.done)break;text+=new TextDecoder().decode(item.value);}
  expect(text).toContain("assistant.delta");expect(text).toContain("Hello stream");expect(text).toContain("tool.call");expect(text).toContain("run.succeeded");
  expect(requests[1]!.messages.some(m=>m.role==="assistant"&&m.reasoning_content==="API thinking")).toBe(true);
  const events=await store.events(run.id);const lastThinking=events.find(e=>e.type==="thinking.delta")!;
  const replay=await app.inject({url:`/api/runs/${run.id}/events`,headers:{authorization:"Bearer alice","last-event-id":String(lastThinking.sequence)}});expect(replay.body).not.toContain('"delta":"API thinking"');
  expect((await app.inject({url:`/api/runs/${run.id}/events`,headers:{authorization:"Bearer bob"}})).statusCode).toBe(404);
 }finally{release();await app.close();await rm(root,{recursive:true,force:true});vi.unstubAllEnvs();}
},15000);
it("MCP streams progress deltas and offers opt-in delta pagination without changing JSON callers",async()=>{
 const root=await mkdtemp(join(tmpdir(),"reading-mcp-stream-"));const store=new ChatStore(root);const service=new ChatService(store,async input=>{input.emit("thinking.delta",{llmCallId:"m",stage:"assistant",delta:"provider reasoning"});await new Promise(r=>setTimeout(r,50));input.emit("assistant.delta",{llmCallId:"m",stage:"assistant",delta:"answer"});return {answer:"answer"};});const app=buildReadingChatApp(service,auth);
 try{
  const response=await app.inject({method:"POST",url:"/mcp",headers:{authorization:"Bearer alice",accept:"application/json, text/event-stream"},payload:{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"reading_agent",arguments:{message:"test",request_id:"stream",wait_seconds:1},_meta:{progressToken:"progress-1"}}}});
  expect(response.headers["content-type"]).toContain("text/event-stream");const messages=response.body.split("\n\n").filter(s=>s.startsWith("data:")).map(s=>JSON.parse(s.slice(6)));
  const progress=messages.filter(m=>m.method==="notifications/progress");expect(progress.some(m=>m.params._meta.reading_event.type==="thinking.delta")).toBe(true);expect(progress.every(m=>m.params.progressToken==="progress-1")).toBe(true);
  const final=messages.at(-1).result.structuredContent;expect(final.status).toBe("succeeded");expect(final.events.some((e:{type:string})=>e.type.endsWith(".delta"))).toBe(false);
  const polled=await app.inject({method:"POST",url:"/mcp",headers:{authorization:"Bearer alice"},payload:{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"get_reading_run",arguments:{run_id:final.run_id,include_deltas:true,wait_seconds:0}}}});expect(polled.headers["content-type"]).toContain("application/json");expect(polled.json().result.structuredContent.events.some((e:{type:string})=>e.type==="assistant.delta")).toBe(true);
 }finally{await app.close();await rm(root,{recursive:true,force:true});}
});
