// Held read-only MCP fixture. Only real cancellation notifications cancel a request.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, watch } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const [evidence,releaseFile]=process.argv.slice(2);
assert(evidence && releaseFile && !existsSync(releaseFile));
const pending=new Map();
const phase=()=>existsSync(releaseFile)?"cleanup":"observation";
const record=(stage,fields={})=>appendFileSync(evidence,JSON.stringify({stage,...fields,pid:process.pid,childMs:performance.now(),phase:phase()})+"\n");
const send=(id,value)=>{record("response_write_called",{rpcId:id});process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,...value})+"\n");};
const control=evidence+".control.json";
function controlledRelease(){
  if(!existsSync(control))return;
  let value;try{value=JSON.parse(readFileSync(control,"utf8"));}catch{return;}
  if(value.pid!==process.pid)return;
  const key=JSON.stringify(value.rpcId),call=pending.get(key);
  if(!call||call.callId!==value.callId)return;
  record("controlled_tool_result_write_called",{rpcId:call.id,callId:call.callId});
  send(call.id,{result:{content:[{type:"text",text:JSON.stringify({callId:call.callId,synthetic:true})}],isError:false}});
  pending.delete(key);
}
function release(){
  controlledRelease();
  if(!existsSync(releaseFile))return;
  for(const [key,call] of pending){
    record("diagnostic_cleanup_release",{rpcId:call.id,callId:call.callId});
    send(call.id,{error:{code:-32099,message:"Diagnostic cleanup release; not a cancellation receipt"}});
    pending.delete(key);
  }
}
const watcher=watch(path.dirname(releaseFile),{persistent:false},release);
const lines=createInterface({input:process.stdin});
lines.on("line",line=>{
  const request=JSON.parse(line),{id,method,params}=request;
  record("request_received",{method,rpcId:id ?? null,cancelTarget:params?.requestId ?? null});
  if(method==="notifications/cancelled"){
    const target=params?.requestId,call=pending.get(JSON.stringify(target));
    record("cancel_notification_received",{cancelTarget:target ?? null,matched:!!call,callId:call?.callId ?? null});
    if(call){
      record("cancelled_tool_error_write_called",{rpcId:call.id,callId:call.callId});
      send(call.id,{error:{code:-32800,message:"Fixture received cancellation for this tool request"}});
      pending.delete(JSON.stringify(target));
    }
    return;
  }
  if(id===undefined)return;
  if(method==="initialize")return send(id,{result:{protocolVersion:params.protocolVersion,capabilities:{tools:{}},
    serverInfo:{name:"cde-cancel-stdio",version:"1"}}});
  if(method==="tools/list")return send(id,{result:{tools:[{name:"fixture",description:"Held synthetic read-only cancellation fixture",
    annotations:{readOnlyHint:true},inputSchema:{type:"object",properties:{callId:{type:"string"},scenario:{type:"string",enum:["cancel"]}},
      required:["callId","scenario"]}}]}});
  if(method!=="tools/call")return send(id,{error:{code:-32601,message:"Fixture method not supported"}});
  assert.equal(params.name,"fixture");assert.equal(params.arguments.scenario,"cancel");
  pending.set(JSON.stringify(id),{id,callId:params.arguments.callId});
  record("tool_received_and_held",{rpcId:id,callId:params.arguments.callId});
  release();
});
lines.on("close",()=>{record("stdin_closed",{pendingCalls:pending.size});watcher.close();});
process.on("exit",()=>record("process_exit",{pendingCalls:pending.size}));
