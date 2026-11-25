import test, { after } from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withLocalModel } from "./localModelQueue.js";
const dir=mkdtempSync(join(tmpdir(),"recap-queue-"));Object.assign(process.env,{DATA_DIR:dir,YAMAGARA_SKIP_ENV_FILE:"1",LLAMA_SERVER_BIN:join(dir,"no-llama-server")});
const {warmRecapModel,recap}=await import("./recap.js");const {db}=await import("./db.js");after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
const latch=()=>{let release!:()=>void;const promise=new Promise<void>(r=>release=r);return {promise,release};};
test("Recap warm-up only starts llama-server and never calls the network when it is not installed",async()=>{
 const old=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return new Response("");};
 try{await warmRecapModel();assert.equal(calls,0);}finally{globalThis.fetch=old;}
});
test("actual Recap inference is also queued and preserves response",async()=>{
 db.prepare("INSERT INTO meetings(id,title,started_at,status) VALUES('m','mock',datetime('now'),'done')").run();
 db.prepare("INSERT INTO transcript_segments(meeting_id,start_ms,end_ms,text) VALUES('m',0,500,'合成会議で予算を検討する')").run();
 const block=latch(),holding=withLocalModel(async()=>{await block.promise;});const proto=OpenAI.prototype as any;const old=proto.post;let calls=0;
 proto.post=async()=>{calls++;return ({id:"test",object:"chat.completion",created:0,model:"gemma4:e2b",choices:[{index:0,message:{role:"assistant",content:JSON.stringify({now:"予算を検討する",flow:["予算を確認する"],outcome:""})},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}});};
 try{const result=recap("m");await new Promise(r=>setImmediate(r));assert.equal(calls,0);block.release();await holding;const response=await result;assert.equal(calls,1);assert.equal(response.recap!.now,"予算を検討する");}
 finally{proto.post=old;}
});
