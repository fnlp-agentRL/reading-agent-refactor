import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,vi} from "vitest";
import {createRuntimeAgentEngine} from "./helpers/v2-search-fixture.js";
import type {LlmGenerateInput,LlmCompleteOutput} from "../src/llm/openai-compatible-client.js";
it("reports an extraction failure, blocks synthesis, and retries the same paper rather than skipping it",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"reader-status-"));
 try{
  const path=join(dir,"paper.md");await writeFile(path,"# Paper\nReal methods and results, Table 1.");
  const candidate={candidateId:"paper",paperId:"paper",arxivId:"2606.12345",title:"Paper",sourceMode:"arxiv" as const,abstract:"metadata abstract"};
  const rich={overview:{paper_type:["method"],research_question:"Question",core_findings:["Finding"],reading_summary:"A real method"},sections:{method:{title:"Method",summary:"Protocol",content:"Real protocol and measured result",evidence_ids:["E1"]}},evidence:{E1:{claim:"Finding",locators:[{table:"Table 1"}],attribution:"author_reported"}},keyTerms:["method"]};
  const generate=vi.fn().mockRejectedValueOnce(new Error("llm_empty_response")).mockResolvedValueOnce(JSON.stringify(rich));
  const read=()=>({search_run_id:"search_run_0001",top_k:1,require_fulltext:true});
  const steps:[string,Record<string,unknown>][]=[["search_literature_offline",{query:"paper"}],["read_papers",read()],["write_deep_research_report",{}],["summarize_readings",{}],["read_papers",read()]];
  const requests:LlmGenerateInput[]=[];let round=0;
  const complete=vi.fn(async(request:LlmGenerateInput):Promise<LlmCompleteOutput>=>{requests.push(request);const step=steps[round++];return step?{content:"",finishReason:"tool_calls",toolCalls:[{id:"call-"+round,type:"function",function:{name:step[0],arguments:JSON.stringify(step[1])}}]}:{content:"done",toolCalls:[],finishReason:"stop"};});
  const write=vi.fn();const summarize=vi.fn();
  const engine=createRuntimeAgentEngine({reading:{maxRounds:10},services:{llm:{complete,generate},reading:{searchLiterature:async()=>({query:"paper",sourceMode:"arxiv",backend:"fixture",items:[candidate]}),readPaper:async()=>({...candidate,contribution:"",method:"",experiments:"",limitations:"",keyTerms:[],artifacts:{markdown_path:path},updatedAt:new Date().toISOString()}),readTextFile:async({filePath})=>({status:"success",content:await readFile(filePath,"utf8")}),recallPaper:vi.fn(),summarize,writeDeepResearchReport:write}}});
  const result=await engine.invokeAgent({agentId:"reading",envelope:{traceId:"reader-status",source:"feishu_webhook",accountId:"default",sessionKey:"reader-status",senderOpenId:"test",chat:{chatId:"chat",chatType:"p2p",threadId:null},message:{messageId:"msg",messageType:"text",text:"Read the paper",content:{text:"Read the paper"}},meta:{receivedAt:new Date().toISOString(),locale:"zh-CN",timezone:"UTC",eventType:"test"}}});
  expect(result.status).toBe("ok");expect(generate).toHaveBeenCalledTimes(2);expect(write).not.toHaveBeenCalled();expect(summarize).not.toHaveBeenCalled();
  const messages=requests.at(-1)!.messages;const get=(id:string)=>JSON.parse(String(messages.find(m=>m.role==="tool"&&m.tool_call_id===id)?.content));
  expect(get("call-2")).toMatchObject({ok:false,status:"failed",completed:0,failed:1,reader_failed_count:1,fulltext_available_count:1,fulltext_count:0,fulltext_requirement_met:false,digests_available_to_report:false,items:[{status:"reader_failed",fulltext_available:true,extraction:{reader_status:"failed",error:"llm_empty_response"}}]});
  expect(get("call-3")).toMatchObject({ok:false,error:"paper_reader_failed"});expect(get("call-4")).toMatchObject({ok:false,error:"no_successful_readings_for_summary"});
  expect(get("call-5")).toMatchObject({ok:true,status:"complete",completed:1,failed:0,reader_failed_count:0,fulltext_count:1,fulltext_requirement_met:true,items:[{status:"complete",extraction:{reader_status:"succeeded"}}]});
 }finally{await rm(dir,{recursive:true,force:true});}
});
