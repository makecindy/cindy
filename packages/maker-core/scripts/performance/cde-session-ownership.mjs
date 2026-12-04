// Functional native two-Session cancellation ownership. No quantitative benchmark or product mutation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { explicitCancellation } from "./cde-cancel-observation.mjs";
import { rename } from "node:fs/promises";
const [engine,outArg]=process.argv.slice(2);
assert(["pi","codex","claude"].includes(engine)&&outArg,"pi|codex|claude NEW_OUTPUT");
const root=process.cwd(),batchOut=path.resolve(outArg);
await mkdir(batchOut);
const sandbox=path.join(batchOut,"sandbox");await mkdir(sandbox);
const basics=new Set(["PATH","SYSTEMROOT","SYSTEMDRIVE","WINDIR","TEMP","TMP","COMSPEC","PATHEXT","PROCESSOR_ARCHITECTURE"]);
for(const key of Object.keys(process.env))if(!basics.has(key.toUpperCase()))delete process.env[key];
for(const key of ["HOME","USERPROFILE","APPDATA","LOCALAPPDATA","XDG_CONFIG_HOME","XDG_DATA_HOME","CODEX_HOME","CLAUDE_CONFIG_DIR"])process.env[key]=sandbox;
Object.assign(process.env,{CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_TELEMETRY:"1",PI_OFFLINE:"1",PI_SKIP_VERSION_CHECK:"1",NO_PROXY:"127.0.0.1,localhost"});
async function createParticipant(label){
const out=path.join(batchOut,label),pi=engine==="pi",codex=engine==="codex";
await mkdir(out);const home=path.join(out,"home"),work=path.join(out,"work");await mkdir(home);await mkdir(work);
const binary=path.resolve(pi?"apps/pi-bin/win32-x64/pi.exe":codex?"apps/codex-package-bin/win32-x64/bin/codex.exe":"apps/claude-code-bin/win32-x64/claude.exe");
const fixture=fileURLToPath(new URL("./cde-ownership-stdio.mjs",import.meta.url));
const hostScopeSignal=false; // Keep the previously measured baseline glue so a late backend reply can be observed separately.
const evidence=path.join(out,"stdio.jsonl"),releaseFile=path.join(out,"diagnostic-cleanup.json");
const now=()=>performance.now(),digest=v=>createHash("sha256").update(v).digest("hex");
async function hash(file){const h=createHash("sha256");for await(const chunk of createReadStream(file))h.update(chunk);return h.digest("hex");}
async function fingerprints(){
  const files=[fileURLToPath(import.meta.url),fixture,fileURLToPath(new URL("./cde-cancel-observation.mjs",import.meta.url)),binary,"packages/maker-core/src/session.ts","packages/maker-core/src/agents/base-agent.ts",
    "packages/maker-core/src/agents/"+(pi?"pi":codex?"codex":"claude-code")+"/index.ts",
    "packages/maker-core/src/agents/"+(pi?"pi":codex?"codex":"claude-code")+"/translator.ts"];
  if(pi)files.push("packages/maker-core/src/agents/pi/cindy-bridge-source.ts","apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts",
    "apps/desktop/src/main/bot-import/connections.ts","apps/desktop/src/main/bot-import/connectionProvider.ts","apps/desktop/src/main/mcp-integrations/codexBuiltinToolPolicy.ts");
  files.push(fileURLToPath(new URL("./sdk.d.ts",import.meta.resolve("@anthropic-ai/claude-agent-sdk"))));
  files.push(fileURLToPath(import.meta.resolve("@modelcontextprotocol/sdk/client/stdio.js")),
    fileURLToPath(import.meta.resolve("@modelcontextprotocol/sdk/shared/protocol.js")));
  const result={};for(const file of files)result[path.relative(root,file)]=await hash(file);return result;
}
async function lines(){try{return(await readFile(evidence,"utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);}catch(e){if(e.code==="ENOENT")return[];throw e;}}
async function bounded(promise,label,ms=30000){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{
  timer=setTimeout(()=>reject(new Error("observation-deadline-"+label)),ms);
})]);}finally{clearTimeout(timer);}}
async function waitFor(check,label,ms){const deadline=now()+ms;while(now()<deadline){const result=await check();if(result)return result;await new Promise(r=>setTimeout(r,20));}throw new Error("observation-deadline-"+label);}
const businessId="cde-ownership-"+engine+"-"+label,instanceId="isolated-ownership-"+engine+"-"+label;
let callId=label+"-1";const nativeId="held-tool-reused";
const report={purpose:"functional-native-session-ownership",label,businessId,instanceId,rounds:[],providerUsageSource:"synthetic-not-provider",engine,actualAgentExecution:true,desktopHttpBridge:pi,
  phase:"observation",callId,hostScopeSignal,productionConnectionProviderExecuted:false,sourceKind:pi?"PiAgent -> Desktop HTTP -> production stdio client":"real Agent -> native MCP stdio",
  quantitativeValidation:"not-run",providerUsage:null,cancelSuccess:null,events:[],rawEvents:[],modelRequests:[],http:[],host:[],
  adapterAbort:null,sessionAbort:null,terminal:null,fixtureCancellation:null,processes:[],
  unknownBoundaries:{tcpTlsMs:null,internalReconstructionMs:null,cancellationCpuMs:null,nativeInterruptRpcId:null,
    notificationAcknowledgement:null,clientResponseReadAt:null},hashBefore:await fingerprints()};
const logger={trace(){},debug(){},info(){},warn(){},error(){},fatal(){},child(){return logger;}};
let toolIssued=false,discoveryIssued=false,handle,agent,session,bridge,vite;
const nativeObjects=new WeakMap();let nativeOrdinal=0;
function eventReceipt(event){return JSON.parse(JSON.stringify({type:event.type,source:event.source,data:event.data,
  sessionInstanceId:event.sessionInstanceId ?? null,generation:event.sessionTurnGeneration ?? null,turnScope:event.turnScope ?? null,phase:report.phase,at:now()}));}
function sse(events){return events.map(e=>"event: "+e.type+"\ndata: "+JSON.stringify(e)+"\n\n").join("");}
function message(tool,input,id){
  const msg="msg_"+id;
  if(codex){
    const item=tool?{type:"custom_tool_call",id:"fc_"+id,call_id:nativeId+"-exec",name:"exec",
      input:"text(await tools.mcp__cde_fixture__fixture("+JSON.stringify(input)+"));",status:"completed"}:
      {type:"message",id:msg,role:"assistant",status:"completed",content:[{type:"output_text",text:"Fixture observation finished",annotations:[]}]};
    return sse([{type:"response.created",response:{id:"resp_"+id,status:"in_progress",output:[]}},
      {type:"response.output_item.done",output_index:0,item},
      {type:"response.completed",response:{id:"resp_"+id,status:"completed",output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}]);
  }
  return sse([{type:"message_start",message:{id:msg,type:"message",role:"assistant",model:pi?"pi-test-model":"claude-sonnet-4-5-20250929",
    content:[],stop_reason:null,usage:{input_tokens:100,output_tokens:0}}},
    {type:"content_block_start",index:0,content_block:tool?{type:"tool_use",id,name:tool,input:{}}:{type:"text",text:""}},
    {type:"content_block_delta",index:0,delta:tool?{type:"input_json_delta",partial_json:JSON.stringify(input)}:{type:"text_delta",text:"Fixture observation finished"}},
    {type:"content_block_stop",index:0},{type:"message_delta",delta:{stop_reason:tool?"tool_use":"end_turn",stop_sequence:null},usage:{output_tokens:5}},
    {type:"message_stop"}]);
}
const gateway=createServer(async(req,res)=>{
  try{
    const parts=[];for await(const chunk of req)parts.push(chunk);const raw=Buffer.concat(parts),payload=JSON.parse(raw.toString()||"{}");
    if(req.url.includes("count_tokens")){res.writeHead(200,{"content-type":"application/json"}).end('{"input_tokens":100}');return;}
    if(!req.url.includes(codex?"/responses":"/messages")){res.writeHead(404).end("{}");return;}
    const row={at:now(),phase:report.phase,bytes:raw.length,sha256:digest(raw),ordinal:report.modelRequests.length+1,upstreamHttpRequestId:null};
    report.modelRequests.push(row);
    let tool,input,id=nativeId;
    if(!toolIssued){
      const names=(payload.tools??[]).map(t=>t.name??t.function?.name).filter(Boolean);
      if(pi && !discoveryIssued){tool="cindy_mcp_list_tools";input={server:"cde_fixture",tool:"fixture"};id=nativeId+"-discover";discoveryIssued=true;}
      else if(!pi && !codex && !names.includes("mcp__cde_fixture__fixture") && !discoveryIssued){
        assert(names.includes("ToolSearch"));tool="ToolSearch";input={query:"select:mcp__cde_fixture__fixture"};id=nativeId+"-discover";discoveryIssued=true;
      }else{
        tool=pi?"cindy_mcp_call_tool":"mcp__cde_fixture__fixture";
        input=pi?{server:"cde_fixture",tool:"fixture",args:{callId,scenario:"cancel"}}:{callId,scenario:"cancel"};
        toolIssued=true;
      }
    }else{
      const results=codex?(payload.input??[]).filter(r=>r.type==="custom_tool_call_output"&&r.call_id===nativeId+"-exec"):
        (payload.messages??[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(r=>r.type==="tool_result"&&r.tool_use_id===callId);
      row.returnedToolResults=results;
    }
    const body=message(tool,input,id);res.once("finish",()=>{row.finishAt=now();row.serverWrittenBytes=Buffer.byteLength(body);});
    res.writeHead(200,{"content-type":"text/event-stream",connection:"close"}).end(body);
  }catch(e){report.gatewayError={name:e.name,message:e.message,phase:report.phase};res.writeHead(400).end('{"error":{"message":"Fixture protocol rejected"}}');}
});
const httpChannel=channel("http.server.request.start");
function observeHttp({request:req,response:res}){
  if(!req.url.startsWith("/mcp/"))return;
  const url=new URL(req.url,"http://127.0.0.1");if(url.searchParams.get("session")!==businessId)return;
  const row={receivedAt:now(),phase:report.phase,path:req.url.split("?")[0],requestSessionId:url.searchParams.get("session"),requestInstanceId:url.searchParams.get("instance"),method:null,rpcId:null,cancelTarget:null};
  report.http.push(row);const chunks=[];
  req.on("data",c=>chunks.push(c));req.on("end",()=>{const raw=Buffer.concat(chunks);row.bytes=raw.length;row.sha256=digest(raw);
    try{const p=JSON.parse(raw);row.method=p.method;row.rpcId=p.id??null;row.cancelTarget=p.params?.requestId??null;row.callId=p.params?.arguments?.callId??null;}catch{}});
  res.once("finish",()=>{row.finishAt=now();row.status=res.statusCode;});
  res.once("close",()=>{row.closeAt=now();row.finishedAtClose=res.writableFinished;row.closePhase=report.phase;});
}
httpChannel.subscribe(observeHttp);
const register=({pid,role})=>{const row={pid,role,unregistered:false};report.processes.push(row);return()=>{row.unregistered=true;};};

async function sendRound(round){
  callId=label+"-"+round;toolIssued=false;discoveryIssued=false;
  const receipt={round,callId,instanceId,businessId,sendAt:now(),eventStart:report.events.length};report.rounds.push(receipt);
  receipt.sendResult=await bounded(session.send("Run the fixed held read-only tool for "+callId+"."),"send-"+callId);
  const held=await waitFor(async()=>{const rows=await lines();return rows.find(e=>e.stage==="tool_received_and_held"&&e.callId===callId);},"held-"+callId,30000);
  const use=await waitFor(async()=>report.events.slice(receipt.eventStart).find(e=>e.type==="tool_use"&&e.data.input?.callId===callId),"tool-use-"+callId,3000);
  receipt.barrier={observedAt:now(),stdioPid:held.pid,stdioRpcId:held.rpcId,nativeToolUseId:use.data.toolUseId,generation:use.generation,
    eventInstanceId:use.sessionInstanceId,rawObjectOrdinal:use.rawObjectOrdinal,control:session.getTurnControlSnapshot()};
  return receipt;
}
async function releaseRound(round){
  const r=report.rounds.find(r=>r.round===round);assert(r?.barrier);
  const control=path.join(out,"stdio.jsonl.control.json"),value={callId:r.callId,pid:r.barrier.stdioPid,rpcId:r.barrier.stdioRpcId};
  await writeFile(control+".next",JSON.stringify(value));await rename(control+".next",control);
  const reply=await waitFor(async()=>(await lines()).find(e=>e.stage==="controlled_tool_result_write_called"&&e.callId===r.callId&&e.rpcId===r.barrier.stdioRpcId&&e.pid===r.barrier.stdioPid),"release-"+r.callId,3000);
  r.controlledRelease={at:now(),reply};return reply;
}
async function terminal(round){
  const r=report.rounds.find(r=>r.round===round);assert(r?.barrier);
  const value=await waitFor(async()=>report.events.slice(r.eventStart).find(e=>e.type==="done"&&e.generation===r.barrier.generation&&e.sessionInstanceId===instanceId),"terminal-"+r.callId,10000);
  r.terminal=value;return value;
}
return {report,start:async()=>{
  vite=await createViteServer({root,configFile:false,cacheDir:path.join(out,"vite-cache"),optimizeDeps:{noDiscovery:true,include:[]},
    server:{middlewareMode:true,hmr:false,ws:false},appType:"custom",ssr:{noExternal:[/^@cindy\//]}});
  await new Promise(r=>gateway.listen(0,"127.0.0.1",r));const endpoint="http://127.0.0.1:"+gateway.address().port;
  const adapter=await vite.ssrLoadModule("/packages/maker-core/src/agents/"+(pi?"pi":codex?"codex":"claude-code")+"/index.ts");
  const {Session}=await vite.ssrLoadModule("/packages/maker-core/src/session.ts");
  const env={...process.env,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:home,XDG_DATA_HOME:home,CODEX_HOME:home,CLAUDE_CONFIG_DIR:home,OPENAI_API_KEY:"",CODEX_API_KEY:"",ANTHROPIC_API_KEY:"synthetic-loopback-key",CINDY_PI_API_KEY:"synthetic-loopback-key"};
  const deps={binaryPath:binary,logger,runtimeConfig:codex?{}:{endpoint},auth:{getState:async()=>({authenticated:true,authSource:"api-key"}),
    getAuthEnv:async()=>env,triggerLogin:async()=>({authenticated:true}),logout:async()=>{}},
    registerLocalAgentProcess:register,registerLocalCodexAppServerProcess:register};
  if(pi){
    const runtime=await vite.ssrLoadModule("/apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts");
    const {withImportedConnection,listImportedTools}=await vite.ssrLoadModule("/apps/desktop/src/main/bot-import/connections.ts");
    const runtimeOwner=runtime.createCodexHttpBridgeRuntime({appServerIds:()=>[]});
    const live=await runtimeOwner.startCodexHttpBridge({logger,serverFactories:{cde_fixture:()=>{
      const server=new McpServer({name:"cde_fixture",version:"1"});
      server.tool("fixture","Held read-only cancellation fixture",{callId:z.string(),scenario:z.literal("cancel")},{readOnlyHint:true},async(args,extra)=>{
        const row={callId:args.callId,enteredAt:now(),phase:report.phase,rpcId:extra.requestId??null,
          signalInitiallyAborted:extra.signal.aborted,signalForwardedToStdio:false,signalForwardedToConnectionScope:hostScopeSignal};report.host.push(row);
        extra.signal.addEventListener("abort",()=>{row.signalAbortedAt=now();row.signalAbortPhase=report.phase;},{once:true});
        try{
          // Baseline preserves prior glue; optional scope mirrors the existing production API call.
          const result=await withImportedConnection({name:"fixture",command:process.execPath,args:[fixture,evidence,releaseFile],cwd:work},
            {},()=>{},async client=>{await listImportedTools(client);return client.callTool({name:"fixture",arguments:args});},
            hostScopeSignal?{identity:instanceId,signal:extra.signal}:undefined);
          row.returnedAt=now();row.returnPhase=report.phase;return result;
        }catch(e){row.errorAt=now();row.errorPhase=report.phase;row.errorName=e.name;throw e;}
      });return server;
    }}});
    bridge=live;
    deps.runtimeConfig.managedExecutablePaths={ripgrep:path.resolve("apps/ripgrep-bin/win32-x64/rg.exe")};
    live.registerSessionCtx(businessId,{agentKind:"pi",sessionId:businessId,sessionInstanceId:instanceId,workingDir:work});
    const token="synthetic-cancel-session-token";live.registerSessionToken(businessId,token);
    deps.capabilityAdditions={availableModels:[{id:"pi-test-model",displayName:"Fixture",contextWindow:200000,efforts:[],defaultEffort:null}]};
    deps.resolvePiAgentHome=()=>home;deps.resolvePiGlobalContextHome=()=>home;deps.resolvePiGatewayModelApi=()=>"anthropic-messages";
    deps.preparePiExtraSpawnConfig=async()=>({mcpBridge:{token,servers:[{name:"cde_fixture",
      url:live.url("cde_fixture")+"?session="+businessId+"&instance="+instanceId}]}});
  }else if(codex){
    deps.disableCodexPluginRuntime=true;deps.resolveCodexLocalAuthPolicy=()=>"isolated";
    deps.prepareCodexExtraSpawnConfig=async()=>({extraArgs:["-c",'model_provider="fixture"',"-c",
      'model_providers.fixture={name="Cancel fixture",base_url="'+endpoint+'/v1",wire_api="responses",requires_openai_auth=false,request_max_retries=0,supports_websockets=false}',
      "-c","check_for_update_on_startup=false","-c","analytics.enabled=false","-c",'mcp_servers.cindy_memory={command="false",enabled=false}',
      "-c","mcp_servers.cde_fixture="+JSON.stringify({command:process.execPath,args:[fixture,evidence,releaseFile],cwd:work}).replace(/"([^"]+)":/g,"$1=")],extraEnv:{}});
  }else deps.mcpProviders=[{name:"cde_fixture",toClaudeSdkConfig:()=>({type:"stdio",command:process.execPath,args:[fixture,evidence,releaseFile],cwd:work,env})}];
  const Agent=pi?adapter.PiAgent:codex?adapter.CodexAgent:adapter.ClaudeCodeAgent;agent=new Agent(deps);
  handle=await bounded(agent.startSession({sessionId:businessId,sessionInstanceId:instanceId,workingDir:work,
    model:pi?"pi-test-model":codex?"gpt-6-astra":"claude-sonnet-4-5-20250929",permissionMode:"bypassPermissions",makerMemoryEnabled:false}),"start");
  if(codex){report.inventory=await bounded(handle.readMcpServerTools("cde_fixture"),"inventory");assert(report.inventory.tools.some(t=>t.name==="fixture"));}
  const originalEvents=handle.events.bind(handle);
  handle.events=async function*(){for await(const event of originalEvents()){
    nativeObjects.set(event,++nativeOrdinal);
    if(["tool_use","tool_result_full","done","error"].includes(event.type))report.rawEvents.push({...eventReceipt(event),ordinal:nativeOrdinal});
    yield event;
  }};
  const originalAbort=handle.abort.bind(handle);
  handle.abort=async()=>{report.adapterAbort={enteredAt:now(),phase:report.phase,returnedAt:null,error:null};
    try{await originalAbort();report.adapterAbort.returnedAt=now();report.adapterAbort.returnPhase=report.phase;}
    catch(e){report.adapterAbort.error={name:e.name,message:e.message};report.adapterAbort.errorPhase=report.phase;throw e;}};
  session=new Session({id:businessId,sessionInstanceId:instanceId,agentKind:pi?"pi":codex?"codex":"claude-code",workDir:work,
    handle,capabilities:{},logger,turnStallMs:0});
  session.onEvent(event=>{if(["tool_use","tool_result_full","done","error"].includes(event.type))
    report.events.push({...eventReceipt(event),rawObjectOrdinal:nativeObjects.get(event)??null});});

},sendRound,releaseRound,terminal,rows:lines,
  snapshot:()=>({at:now(),instanceId,control:session.getTurnControlSnapshot(),running:session.isTurnRunning(),abortCalls:report.adapterAbort?1:0,events:report.events.length}),
  abort:async()=>{report.sessionAbort={calledAt:now(),phase:report.phase};await bounded(session.abort(),"abort",5000);report.sessionAbort.settledAt=now();},
  close:async()=>{
  report.phase="cleanup";report.cleanupStartedAt=now();
  await writeFile(releaseFile,JSON.stringify({purpose:"diagnostic cleanup only",at:report.cleanupStartedAt}),{flag:"wx"});
  const results=await Promise.allSettled([session?.close(),...(!session?[handle?.close()]:[])]);
  results.push(...await Promise.allSettled([agent?.dispose()]));
  report.cleanupErrors=results.filter(r=>r.status==="rejected").map(r=>String(r.reason?.message??r.reason));
  if(bridge){try{await bridge.shutdown();}catch(e){report.cleanupErrors.push(e.message);}}
  report.allStdio=await lines();
  const deadline=now()+5000;
  const exited=()=>report.processes.length>0&&report.processes.every(p=>{try{process.kill(p.pid,0);return false;}catch(e){return e.code==="ESRCH"&&p.unregistered;}});
  while(!exited()&&now()<deadline)await new Promise(r=>setTimeout(r,25));
  report.nativeProcessesExited=exited();
  const stdioPids=[...new Set((await lines()).map(row=>row.pid))];
  const stdioExited=()=>stdioPids.every(pid=>{try{process.kill(pid,0);return false;}catch(e){return e.code==="ESRCH";}});
  const stdioDeadline=now()+5000;
  while(!stdioExited()&&now()<stdioDeadline)await new Promise(r=>setTimeout(r,20));
  report.stdioProcessesExited=stdioExited();report.allStdio=await lines();
  httpChannel.unsubscribe(observeHttp);
  await vite?.close();gateway.closeAllConnections();await new Promise(r=>gateway.close(r));
  report.hashAfter=await fingerprints();report.sourceUnchanged=JSON.stringify(report.hashBefore)===JSON.stringify(report.hashAfter);
  await writeFile(path.join(out,"report.json"),JSON.stringify(report,null,2),{flag:"wx"});

}};
}
const participants=[],summary={purpose:"functional-native-two-session-ownership",engine,quantitativeSamples:0,providerUsage:null,
  sourceLayers:["actual Session","actual native Agent","synthetic local model","read-only controlled stdio fixture"],
  stages:[],assertions:{},cancelledTerminal:null,explicitCancellation:null,unknown:{notificationAck:null,nativeInterruptRpcId:null,nativeLateReceiptAt:null,fullDesktopRecorder:null,internalReconstructionMs:null}};
try{
  const A=await createParticipant("A");participants.push(A);await A.start();
  const B=await createParticipant("B");participants.push(B);await B.start();
  const b1=await B.sendRound(1),a1=await A.sendRound(1);
  summary.stages.push({stage:"both-held",A:A.snapshot(),B:B.snapshot()});
  await A.abort();const cancelled=await A.terminal(1);
  summary.cancelledTerminal=cancelled;summary.explicitCancellation=explicitCancellation(cancelled).value;
  const bAfter=B.snapshot();summary.stages.push({stage:"after-A-cancel",A:A.snapshot(),B:bAfter});
  assert(summary.explicitCancellation,"A native cancellation receipt missing");
  assert.equal(bAfter.running,true);assert.equal(bAfter.abortCalls,0);
  assert(!B.report.events.some(e=>e.type==="done"));
  summary.assertions.BHeldThroughACancel=true;
  const a2=await A.sendRound(2);
  assert.equal(a1.barrier.eventInstanceId,a2.barrier.eventInstanceId);assert(a2.barrier.generation>a1.barrier.generation);
  summary.stages.push({stage:"A-next-held",A:A.snapshot(),B:B.snapshot()});
  summary.nativeToolIdReuse={requested:true,actual:a1.barrier.nativeToolUseId===a2.barrier.nativeToolUseId,
    A1:a1.barrier.nativeToolUseId,A2:a2.barrier.nativeToolUseId,B1:b1.barrier.nativeToolUseId};
  if(engine==="pi"){
    await A.releaseRound(1);summary.lateBackendResult={actual:true,callId:a1.callId,oldGeneration:a1.barrier.generation,nextGeneration:a2.barrier.generation};
    // This is a backend reply barrier, not proof of an upstream/native tool-result receipt.
    summary.stages.push({stage:"old-backend-reply-written",A:A.snapshot(),B:B.snapshot()});
    assert(A.snapshot().running,"old backend reply ended the next held turn");
  }else summary.lateBackendResult={actual:null,reason:"native cancellation already answered or disposed the old request; no late native receipt manufactured"};
  await B.releaseRound(1);await B.terminal(1);
  assert.equal(B.report.adapterAbort,null);summary.assertions.BCompletedWithoutAbort=true;
  await A.releaseRound(2);const a2done=await A.terminal(2);
  assert(!a2done.data?.cancelled&&a2done.data?.raw?.status!=="interrupted"&&a2done.data?.status!=="cancelled"&&a2done.data?.terminal_reason!=="aborted_tools");
  summary.assertions.ANextTurnCompleted=true;
  for(const [participant,round,expected] of [[A,2,"A-2"],[B,1,"B-1"]]){
    const r=participant.report.rounds.find(r=>r.round===round);
    const results=participant.report.events.filter(e=>e.type==="tool_result_full"&&e.generation===r.barrier.generation&&e.data.toolUseId===r.barrier.nativeToolUseId);
    assert.equal(results.length,1);assert(results[0].data.fullText.includes('"callId":"'+expected+'"'));assert(!results[0].data.fullText.includes('"callId":"A-1"'));
  }
  summary.assertions.finalToolContentsMatchOwnRound=true;
  const all=participants.flatMap(p=>p.report.events.filter(e=>["tool_use","tool_result_full","done"].includes(e.type)).map(e=>({label:p.report.label,...e})));
  assert(all.every(e=>e.sessionInstanceId===participants.find(p=>p.report.label===e.label).report.instanceId));
  summary.assertions.eventsMatchOwningInstance=true;summary.identityReceipts=all;
  summary.status="functional-observed";
}catch(e){summary.status="functional-failed";summary.error={name:e.name,message:e.message};process.exitCode=1;}
finally{
  summary.cleanup=[];
  for(const p of participants){try{await p.close();summary.cleanup.push({label:p.report.label,errors:p.report.cleanupErrors,nativeProcessesExited:p.report.nativeProcessesExited,stdioProcessesExited:p.report.stdioProcessesExited,sourceUnchanged:p.report.sourceUnchanged});}catch(e){summary.cleanup.push({label:p.report.label,error:e.message});process.exitCode=1;}}
  summary.denominators={intendedSessions:2,createdSessions:participants.length,intendedCancelAttempts:1,actualCancelAttempts:participants.filter(p=>p.report.sessionAbort).length,
    intendedTurns:3,heldTurns:participants.reduce((n,p)=>n+p.report.rounds.filter(r=>r.barrier).length,0),terminals:participants.reduce((n,p)=>n+p.report.rounds.filter(r=>r.terminal).length,0),probeFailures:summary.error?1:0};
  if(summary.cleanup.some(r=>r.error||r.errors?.length||r.nativeProcessesExited!==true||r.stdioProcessesExited!==true||r.sourceUnchanged!==true)){
    summary.cleanupFailed=true;process.exitCode=1;
  }
  summary.artifacts=[];
  for(const p of participants){const file=path.join(batchOut,p.report.label,"report.json");try{summary.artifacts.push({path:path.relative(batchOut,file),sha256:createHash("sha256").update(await readFile(file)).digest("hex")});}catch{}}
  await writeFile(path.join(batchOut,"report.json"),JSON.stringify(summary,null,2),{flag:"wx"});
}
console.log(JSON.stringify({status:summary.status,engine,denominators:summary.denominators,assertions:summary.assertions,error:summary.error}));
