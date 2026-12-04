// Functional protocol test: actual child fixture receipts, no Agent/model or latency sampling.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root=path.resolve(fileURLToPath(new URL("../../../..",import.meta.url)));
const raw=path.resolve(root,"../../outputs/cindy-performance-benchmark");
for(const fixtureName of ["cde-cancel-stdio.mjs","cde-ownership-stdio.mjs"])
test("held MCP fixture separates real same-ID cancellation from diagnostic release: "+fixtureName,async t=>{
  const dir=await mkdtemp(path.join(raw,".cde-cancel-test-")),evidence=path.join(dir,"stdio.jsonl"),release=path.join(dir,"release.json");
  const child=spawn(process.execPath,[fileURLToPath(new URL("./"+fixtureName,import.meta.url)),evidence,release],
    {cwd:root,windowsHide:true,stdio:["pipe","pipe","pipe"]});
  const exited=once(child,"close");let stderr="";child.stderr.on("data",c=>{stderr+=c;});
  t.after(async()=>{child.stdin.end();await exited;assert(path.dirname(dir)===raw&&path.basename(dir).startsWith(".cde-cancel-test-"));await rm(dir,{recursive:true,force:true});});
  const replies=new Map(),waiters=new Map();let buffer="";
  child.stdout.on("data",chunk=>{buffer+=chunk;let newline;while((newline=buffer.indexOf("\n"))>=0){
    const value=JSON.parse(buffer.slice(0,newline));buffer=buffer.slice(newline+1);replies.set(value.id,value);waiters.get(value.id)?.(value);
  }});
  const send=message=>child.stdin.write(JSON.stringify({jsonrpc:"2.0",...message})+"\n");
  async function reply(id){if(replies.has(id))return replies.get(id);let timer;try{
    return await Promise.race([new Promise(r=>waiters.set(id,r)),new Promise((_,reject)=>{
      // real-wait: failure deadline for a real stdio child; healthy execution resolves on its response event.
      timer=setTimeout(()=>reject(new Error("fixture response deadline: "+stderr)),3000);
    })]);
  }finally{clearTimeout(timer);waiters.delete(id);}}
  async function held(id){
    let timer;const watcher=watch(dir);let resolve,reject;
    const promise=new Promise((r,j)=>{resolve=r;reject=j;});
    const check=async()=>{try{const rows=(await readFile(evidence,"utf8")).trim().split("\n").map(JSON.parse);
      if(rows.some(r=>r.stage==="tool_received_and_held"&&r.rpcId===id))resolve();}catch(e){if(e.code!=="ENOENT")reject(e);}};
    watcher.on("change",()=>{void check();});
    // real-wait: failure deadline for the child-produced file receipt; no delay on the healthy event path.
    timer=setTimeout(()=>reject(new Error("held receipt deadline")),3000);
    try{await check();await promise;}finally{clearTimeout(timer);watcher.close();}
  }
  send({id:1,method:"initialize",params:{protocolVersion:"2024-11-05"}});assert.equal((await reply(1)).result.serverInfo.name,"cde-cancel-stdio");
  send({id:2,method:"tools/list",params:{}});assert.equal((await reply(2)).result.tools[0].name,"fixture");
  send({id:3,method:"tools/call",params:{name:"fixture",arguments:{callId:"actual-cancel",scenario:"cancel"}}});await held(3);
  assert(!replies.has(3));send({method:"notifications/cancelled",params:{requestId:3}});
  assert.equal((await reply(3)).error.code,-32800);
  if(fixtureName==="cde-ownership-stdio.mjs"){
    // A matching controlled success is a separate fixture action, never a cancellation receipt.
    send({id:5,method:"tools/call",params:{name:"fixture",arguments:{callId:"controlled-current",scenario:"cancel"}}});await held(5);
    await writeFile(evidence+".control.json",JSON.stringify({pid:child.pid,rpcId:5,callId:"controlled-current"}));
    const value=await reply(5);assert.equal(value.result.isError,false);assert(value.result.content[0].text.includes("controlled-current"));
    // The same RPC number in a different process or another logical call must not release this held request.
    send({id:6,method:"tools/call",params:{name:"fixture",arguments:{callId:"still-held",scenario:"cancel"}}});await held(6);
    await writeFile(evidence+".control.json",JSON.stringify({pid:child.pid+1,rpcId:6,callId:"still-held"}));
    send({id:7,method:"tools/list",params:{}});await reply(7);
    assert(!replies.has(6));
  }
  send({id:4,method:"tools/call",params:{name:"fixture",arguments:{callId:"cleanup-only",scenario:"cancel"}}});await held(4);
  assert(!replies.has(4));await writeFile(release,"diagnostic cleanup");
  assert.equal((await reply(4)).error.code,-32099);
  const rows=(await readFile(evidence,"utf8")).trim().split("\n").map(JSON.parse);
  const actual=rows.filter(r=>r.stage==="cancel_notification_received"&&r.matched);
  assert.equal(actual.length,1);assert.equal(actual[0].cancelTarget,3);assert.equal(actual[0].phase,"observation");
  const cleanup=rows.filter(r=>r.stage==="diagnostic_cleanup_release");
  assert.equal(cleanup.length,fixtureName==="cde-ownership-stdio.mjs"?2:1);
  assert(cleanup.some(row=>row.rpcId===4));assert(cleanup.every(row=>row.phase==="cleanup"));
  if(fixtureName==="cde-ownership-stdio.mjs"){
    assert.equal((await reply(6)).error.code,-32099);
    const controlled=rows.filter(r=>r.stage==="controlled_tool_result_write_called");
    assert.equal(controlled.length,1);assert.equal(controlled[0].rpcId,5);assert.equal(controlled[0].phase,"observation");
  }
});
