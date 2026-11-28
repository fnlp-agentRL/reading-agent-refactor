import {afterEach,expect,it,vi} from "vitest";
import {OpenAiCompatibleLlmClient,type LlmDelta} from "../src/llm/openai-compatible-client.js";
afterEach(()=>vi.unstubAllGlobals());
const encoder=new TextEncoder();const frame=(value:unknown)=>`data: ${JSON.stringify(value)}\r\n\r\n`;
const client=()=>new OpenAiCompatibleLlmClient({model:"deepseek-test",baseUrl:"https://unused/v1",apiKey:"test",timeoutMs:5000});
it("emits thinking before completion, decodes split UTF-8/CRLF and preserves usage",async()=>{
 let release!:()=>void;const gate=new Promise<void>(r=>release=r);let body:Record<string,unknown>={};
 vi.stubGlobal("fetch",vi.fn(async(_url,init)=>{body=JSON.parse(init.body);return new Response(new ReadableStream({async start(c){
  const bytes=encoder.encode(frame({choices:[{delta:{reasoning:"思考",reasoning_details:[{text:"思考"}]}}]}));for(const b of bytes)c.enqueue(new Uint8Array([b]));await gate;
  c.enqueue(encoder.encode(frame({choices:[{delta:{content:"答案"},finish_reason:"stop"}]})));c.enqueue(encoder.encode(frame({choices:[],usage:{prompt_tokens:4,completion_tokens:3,total_tokens:7}})));c.enqueue(encoder.encode("data: [DONE]\r\n\r\n"));c.close();
 }}),{headers:{"content-type":"text/event-stream"}});}));
 const deltas:LlmDelta[]=[];let finished=false;const result=client().complete({messages:[{role:"user",content:"test"}],thinking:true,onDelta:d=>deltas.push(d)}).then(r=>{finished=true;return r;});
 try{await vi.waitFor(()=>expect(deltas).toHaveLength(1));expect(finished).toBe(false);}finally{release();}
 const output=await result;expect(output.content).toBe("答案");expect(output.reasoning).toBe("思考");expect(output.usage?.totalTokens).toBe(7);expect(body).toMatchObject({stream:true,thinking:{type:"enabled"}});
});
it("assembles interleaved tool argument fragments only after a complete stream",async()=>{
 const data=[{choices:[{delta:{tool_calls:[{index:1,id:"b",function:{name:"two",arguments:'{"b":'}},{index:0,id:"a",function:{name:"one",arguments:'{"a":'}}]}}]}, {choices:[{delta:{tool_calls:[{index:0,function:{arguments:'1}'}},{index:1,function:{arguments:'2}'}}]},finish_reason:"tool_calls"}]}].map(frame).join("")+"data: [DONE]\n\n";
 vi.stubGlobal("fetch",async()=>new Response(data,{headers:{"content-type":"text/event-stream"}}));
 const r=await client().complete({messages:[{role:"user",content:"test"}],onDelta:()=>{}});expect(r.toolCalls.map(t=>[t.id,t.function.arguments])).toEqual([["a",'{"a":1}'],["b",'{"b":2}']]);
});
it("rejects a cut-off stream instead of returning an executable partial tool call",async()=>{
 vi.stubGlobal("fetch",async()=>new Response(frame({choices:[{delta:{tool_calls:[{index:0,id:"a",function:{name:"write",arguments:'{"file":'}}]}}]}),{headers:{"content-type":"text/event-stream"}}));
 await expect(client().complete({messages:[{role:"user",content:"test"}],onDelta:()=>{}})).rejects.toThrow("llm_stream_incomplete");
});
it("supports JSON-only providers and propagates cancellation during SSE",async()=>{
 vi.stubGlobal("fetch",async()=>Response.json({choices:[{message:{content:"ok",reasoning_content:"api thought"},finish_reason:"stop"}]}));const deltas:LlmDelta[]=[];
 expect((await client().complete({messages:[{role:"user",content:"test"}],onDelta:d=>deltas.push(d)})).content).toBe("ok");expect(deltas.map(d=>d.channel)).toEqual(["reasoning","content"]);
 vi.stubGlobal("fetch",async(_url:unknown,init:RequestInit)=>new Response(new ReadableStream({start(c){init.signal?.addEventListener("abort",()=>c.error(new DOMException("Aborted","AbortError")));}}),{headers:{"content-type":"text/event-stream"}}));
 const abort=new AbortController();const request=client().complete({messages:[{role:"user",content:"test"}],signal:abort.signal,onDelta:()=>{}});await new Promise(r=>setTimeout(r,5));abort.abort();await expect(request).rejects.toMatchObject({name:"AbortError"});
});
it("keeps old non-thinking tool history valid without inventing reasoning text",async()=>{
 let body:any;vi.stubGlobal("fetch",async(_url:unknown,init:RequestInit)=>{body=JSON.parse(String(init.body));return Response.json({choices:[{message:{content:"ok"},finish_reason:"stop"}]});});
 const deltas:LlmDelta[]=[];await client().complete({thinking:true,onDelta:d=>deltas.push(d),messages:[{role:"user",content:"old turn"},{role:"assistant",content:null,tool_calls:[{id:"old",type:"function",function:{name:"lookup",arguments:"{}"}}]},{role:"tool",tool_call_id:"old",content:"result"},{role:"user",content:"follow up"}]});
 expect(body.messages[1].reasoning_content).toBe("");expect(deltas.every(d=>d.channel!=="reasoning")).toBe(true);
});
it("uses the verified gateway disable parameter for extraction while preserving main thinking and native DeepSeek",async()=>{
 const bodies:any[]=[];vi.stubGlobal("fetch",async(_url:unknown,init:RequestInit)=>{bodies.push(JSON.parse(String(init.body)));return Response.json({choices:[{message:{content:"ok"},finish_reason:"stop"}]});});
 const gateway=new OpenAiCompatibleLlmClient({model:"deepseek-v4.1-flash",baseUrl:"https://example.invalid/v1",apiKey:"test"});
 await gateway.generate({thinking:false,messages:[{role:"user",content:"extract JSON"}]});
 await gateway.complete({thinking:true,messages:[{role:"user",content:"research"}],onDelta:()=>{}});
 await new OpenAiCompatibleLlmClient({model:"deepseek-chat",baseUrl:"https://api.deepseek.com/v1",apiKey:"test"}).generate({thinking:false,messages:[{role:"user",content:"extract"}]});
 expect(bodies[0]).toMatchObject({thinking:{type:"disabled"},reasoning_effort:"none"});expect(bodies[1]).toMatchObject({thinking:{type:"enabled"}});expect(bodies[1]).not.toHaveProperty("reasoning_effort");expect(bodies[2]).toMatchObject({thinking:{type:"disabled"}});expect(bodies[2]).not.toHaveProperty("reasoning_effort");
});
