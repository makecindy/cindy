// D5 seed/resume worker. Driver exits the seed Node/native processes before a fresh resume Node starts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, readdir, lstat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import {observeD5Result} from "./cde-d5-result-observation.mjs";
const [engine, outArg, sizeArg, phase] = process.argv.slice(2);
const resultBytes=sizeArg?Number(sizeArg):65536;assert([4096,65536].includes(resultBytes),"4096|65536 fixture bytes only");
assert(["codex", "claude"].includes(engine) && outArg, "codex|claude NEW_OUTPUT [4096|65536]");
const root = process.cwd(), profile = path.resolve(outArg), out=path.join(profile,phase), codex = engine === "codex";
assert(["seed","resume"].includes(phase),"seed|resume worker phase");
await mkdir(out);
const home = path.join(profile, "native-home"), work = path.join(profile, "work");
if(phase==="seed"){await mkdir(home);await mkdir(work);}
const seed=phase==="resume"?JSON.parse(await readFile(path.join(profile,"seed","report.json"),"utf8")):null;
if(seed){assert(seed.passed&&seed.nativeProcessesExited&&seed.stdioProcessesExited);for(const p of seed.processes){assert.throws(()=>process.kill(p.pid,0),e=>e.code==="ESRCH");}}
const basics = new Set(["PATH","SYSTEMROOT","SYSTEMDRIVE","WINDIR","TEMP","TMP","COMSPEC","PATHEXT","PROCESSOR_ARCHITECTURE"]);
for (const key of Object.keys(process.env)) if (!basics.has(key.toUpperCase())) delete process.env[key];
for (const key of ["HOME","USERPROFILE","APPDATA","LOCALAPPDATA","XDG_CONFIG_HOME","XDG_DATA_HOME","CODEX_HOME","CLAUDE_CONFIG_DIR"]) process.env[key] = home;
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
process.env.DISABLE_TELEMETRY = "1";
process.env.NO_PROXY = "127.0.0.1,localhost";
const binary = path.resolve(codex ? "apps/codex-package-bin/win32-x64/bin/codex.exe" : "apps/claude-code-bin/win32-x64/claude.exe");
const fixture = fileURLToPath(new URL("./cde-native-d5-stdio.mjs", import.meta.url));
const evidence = path.join(out, "stdio-events.jsonl");
const sha = value => createHash("sha256").update(value).digest("hex"), now = () => performance.now();
const files = [fileURLToPath(import.meta.url),fileURLToPath(new URL("./cde-d5-result-observation.mjs",import.meta.url)),fixture,binary,"packages/maker-core/src/session.ts","packages/maker-core/src/agents/base-agent.ts",
  "packages/maker-core/src/agents/"+(codex?"codex":"claude-code")+"/index.ts","packages/maker-core/src/agents/"+(codex?"codex":"claude-code")+"/translator.ts"];
async function fingerprints() { const result = {}; for (const f of files) result[path.relative(root,f)] = sha(await readFile(f)); return result; }
async function bounded(promise, label) { let timer; try { return await Promise.race([promise, new Promise((_,reject) => {
  timer = setTimeout(() => reject(new Error("timeout-" + label)), 20000);
})]); } finally { clearTimeout(timer); } }
const report = { purpose: "functional-native-D5-process-cold-worker",phase,observerPid:process.pid,physicalDiskCacheFlushed:false,resultBytes,providerUsageSource:"synthetic-only",snapshots:[],stages:[],unknown:{historyRestoreMs:null,messageProjectionMs:null,requestPayloadReadyMs:null,internalReconstructionMs:null,fsync:null,storageReadProof:null}, engine, actualAgentExecution: true,
  desktopHttpBridge: false, quantitativeValidation: "not-run", providerUsage: null, toolRoundtripMs: null,
  callbackOutcomeIsRtt: false, samples: [], processes: [], requests: [], passed: false, hashBefore: await fingerprints() };
const marker="CDE_D5_"+engine+"_";
const payloadText=marker+"BEGIN\n"+("synthetic-read-only-"+engine+"-0123456789abcdef\n").repeat(4096);
const toolText=payloadText.slice(0,resultBytes-marker.length-3)+marker+"END";
assert.equal(Buffer.byteLength(toolText),resultBytes);
const fixturePayload=path.join(profile,"fixture-result.txt");
if(phase==="seed")await writeFile(fixturePayload,toolText,{flag:"wx"});else assert.equal(await readFile(fixturePayload,"utf8"),toolText);
report.fixture={textBytes:Buffer.byteLength(toolText),textSha256:sha(toolText),marker,path:"../fixture-result.txt"};
let active;const requestFiles=[];
const projection=value=>observeD5Result(value,toolText,marker);
async function persistence(label){
 const entries=[];async function walk(dir){for(const e of await readdir(dir,{withFileTypes:true})){const file=path.join(dir,e.name);if(e.isSymbolicLink())continue;if(e.isDirectory())await walk(file);else if(e.isFile()&&e.name.endsWith('.jsonl')){
  const data=await readFile(file),relative=path.relative(profile,file).replaceAll('\\','/');
  const copy='snapshot-'+label+'-'+entries.length+'.jsonl';await writeFile(path.join(out,copy),data,{flag:'wx'});
  const rows=data.toString('utf8').split('\n').filter(Boolean);let invalid=0;const contents=[];
  for(const line of rows){try{contents.push(JSON.parse(line));}catch{invalid++;}}
  entries.push({path:relative,copy,bytes:data.length,sha256:sha(data),lines:rows.length,invalidJsonLines:invalid,...projection(contents)});
 }}}await walk(home);await walk(work);
 const snapshot={label,observedAt:now(),files:entries};report.snapshots.push(snapshot);return snapshot;
}

function sse(events) { return events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""); }
function reply(call, tool, input = {callId:call.callId,scenario:call.scenario}, id = call.callId) {
  const msg = "msg_" + call.callId + "_" + call.model.length, response = "resp_" + msg;
  if (codex) {
    const item = tool ? { type: "custom_tool_call", id: "fc_" + id, call_id: call.modelCallId,
      name: "exec", input: "text(await tools.mcp__cde_fixture__fixture(" + JSON.stringify(input) + "));", status: "completed" }
      : {type:"message",id:msg,role:"assistant",status:"completed",content:[{type:"output_text",text:"Fixture finished",annotations:[]}]};
    return sse([{type:"response.created",response:{id:response,status:"in_progress",output:[]}},
      {type:"response.output_item.done",output_index:0,item},
      {type:"response.completed",response:{id:response,status:"completed",output:[item],
        usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}]);
  }
  return sse([
    {type:"message_start",message:{id:msg,type:"message",role:"assistant",model:"claude-sonnet-4-5-20250929",
      content:[],stop_reason:null,usage:{input_tokens:100,output_tokens:0}}},
    {type:"content_block_start",index:0,content_block:tool ? {type:"tool_use",id,name:tool,input:{}} : {type:"text",text:""}},
    {type:"content_block_delta",index:0,delta:tool ? {type:"input_json_delta",partial_json:JSON.stringify(input)}
      : {type:"text_delta",text:"Fixture finished"}},
    {type:"content_block_stop",index:0},
    {type:"message_delta",delta:{stop_reason:tool ? "tool_use" : "end_turn",stop_sequence:null},usage:{output_tokens:5}},
    {type:"message_stop"},
  ]);
}
const server = createServer(async (req,res) => {
  try {
    const parts=[]; for await (const chunk of req) parts.push(chunk);
    const raw=Buffer.concat(parts), payload=JSON.parse(raw.toString() || "{}");
    if (req.url.includes("count_tokens")) {
      report.requests.push({kind:"synthetic-token-count",bytes:raw.length});
      res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({input_tokens:100})); return;
    }
    if (!active || !req.url.includes(codex ? "/responses" : "/messages")) {
      report.requests.push({kind:"unexpected",bytes:raw.length}); res.writeHead(404).end("{}"); return;
    }
    const shape = tools => (tools ?? []).map(t=>({
      type:t.type ?? null,name:t.name ?? t.function?.name ?? null,
      ...(t.tools ? {tools:shape(t.tools)} : {}),
      ...(t.functions ? {functions:shape(t.functions)} : {}),
    }));
    const toolShape=shape(payload.tools);
    const names=[];
    const collect = tools => {for(const t of tools){if(t.name)names.push(t.name);collect(t.tools ?? t.functions ?? []);}};
    collect(toolShape);
    const row={step:active.model.length,path:req.url,payloadKeys:Object.keys(payload),toolsType:typeof payload.tools,bytes:raw.length,sha256:sha(raw),toolNames:names,toolShape,receivedAt:now(),upstreamHttpRequestId:null};
    active.model.push(row);
    row.phase=active.phase;
    const requestFile='request-'+report.samples.indexOf(active)+'-'+row.step+'.json';
    await writeFile(path.join(out,requestFile),raw,{flag:'wx'});row.rawFile=requestFile;row.resultProjection=projection(payload);
    row.receivedRequestResultVisibilityOnly=true;
    let tool, input, responseCallId=active.callId;
    if (active.phase!=="next" && !active.toolIssued) {
      tool=names.find(name=>name.includes("cde_fixture") && name.endsWith("fixture"));
      if (codex && report.mcpInventory?.tools?.some(t=>t.name==="fixture")) {
        tool="mcp__cde_fixture__fixture"; active.toolExposureSource="native MCP inventory + exec custom_tool_call";
        active.modelCallId=active.callId+"-exec";
      }
      if (!tool && !codex && names.includes("ToolSearch") && !active.discoveryIssued) {
        tool="ToolSearch"; input={query:"select:mcp__cde_fixture__fixture"};
        responseCallId=active.callId+"-discover"; active.discoveryIssued=true;
      } else {
        assert(tool,"No advertised cde_fixture tool");
        active.advertisedToolName=tool; active.toolIssued=true;
      }
    } else if(active.phase!=="next") {
      assert(!active.finalIssued,"Unexpected extra model request");
      active.finalIssued=true;
      const results=codex ? (payload.input ?? []).filter(v=>v.type==="custom_tool_call_output" && v.call_id===active.modelCallId)
        : (payload.messages ?? []).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(v=>v.type==="tool_result" && v.tool_use_id===active.callId);
      assert.equal(results.length,1,"Same model call ID must return exactly once");
      assert(JSON.stringify(results[0]).includes(active.callId),"Fixture result identity missing");
      active.returnedToolResult=results[0];
      if (!codex) assert.equal(results[0].is_error===true,active.scenario==="failure");
    }
    const body=reply(active,tool,input,responseCallId);
    res.once("finish",()=>{row.writtenAt=now();row.serverWrittenBodyBytes=Buffer.byteLength(body);});
    res.writeHead(200,{"content-type":"text/event-stream",connection:"close"}).end(body);
  } catch(error) {
    report.gatewayError={name:error.name,message:error.message};
    (report.gatewayErrors ??= []).push(report.gatewayError);
    res.writeHead(400,{"content-type":"application/json"}).end(JSON.stringify({error:{message:"synthetic fixture rejected request"}}));
  }
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const endpoint="http://127.0.0.1:"+server.address().port;
const vite=await createViteServer({root,configFile:false,cacheDir:path.join(out,"vite-cache"),
  optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,hmr:false,ws:false},appType:"custom",ssr:{noExternal:[/^@cindy\//]}});
let agent, handle, session;
const log={trace(){},debug(){},info(){},warn(){},error(){},fatal(){},child(){return log;}};
const register=({pid,role})=>{const entry={pid,role,unregistered:false};report.processes.push(entry);return ()=>{entry.unregistered=true;};};
try {
  const adapter=await vite.ssrLoadModule("/packages/maker-core/src/agents/"+(codex?"codex":"claude-code")+"/index.ts");
  const {Session}=await vite.ssrLoadModule("/packages/maker-core/src/session.ts");
  const Agent=codex?adapter.CodexAgent:adapter.ClaudeCodeAgent;
  const env={...process.env,OPENAI_API_KEY:"",CODEX_API_KEY:"",ANTHROPIC_API_KEY:"synthetic-loopback-key"};
  agent=new Agent({binaryPath:binary,logger:log,runtimeConfig:codex?{}:{endpoint},
    auth:{getState:async()=>({authenticated:true,authSource:"api-key"}),getAuthEnv:async()=>env,triggerLogin:async()=>({authenticated:true}),logout:async()=>{}},
    registerLocalAgentProcess:register,registerLocalCodexAppServerProcess:register,
    mcpProviders:codex?[]:[{name:"cde_fixture",toClaudeSdkConfig:()=>({type:"stdio",command:process.execPath,args:[fixture,evidence,fixturePayload],cwd:work,env})}],
    ...(codex?{disableCodexPluginRuntime:true,resolveCodexLocalAuthPolicy:()=>"isolated",prepareCodexExtraSpawnConfig:async()=>({
      extraArgs:["-c",'model_provider="fixture"',"-c",'model_providers.fixture={name="Local tool fixture",base_url="'+endpoint+'/v1",wire_api="responses",requires_openai_auth=false,request_max_retries=0,supports_websockets=false}',
        "-c","check_for_update_on_startup=false","-c","analytics.enabled=false",
        "-c",'mcp_servers.cindy_memory={command="false",enabled=false}',"-c","mcp_servers.cde_fixture="+JSON.stringify({command:process.execPath,args:[fixture,evidence,fixturePayload],cwd:work}).replace(/"([^"]+)":/g,"$1=")],
      extraEnv:{}})}:{})});
  await persistence("before-open");
  report.openInvocation={startAt:now(),requestedResumeId:seed?.nativeHandleId??null,requireNativeResume:!!seed};
  handle=await bounded(agent.startSession({sessionId:"cde-native-d5-cold-"+engine,sessionInstanceId:"cde-native-d5-cold-instance-"+phase+"-"+engine,
    ...(seed?{resumeSessionId:seed.nativeHandleId,vendorOptions:{_cindyRequireNativeResume:true}}:{}),model:codex?"gpt-6-astra":"claude-sonnet-4-5-20250929",
    workingDir:work,permissionMode:"bypassPermissions",makerMemoryEnabled:false}),"start");
  report.openInvocation.endAt=now();report.nativeHandleId=handle.id;
  if(seed)assert.equal(handle.id,seed.nativeHandleId,"Native resume silently changed session ID");
  await persistence("after-open");
  if(codex) {
    report.mcpInventory=await bounded(handle.readMcpServerTools("cde_fixture"),"native-mcp-inventory");
    assert(report.mcpInventory?.tools?.some(t=>t.name==="fixture"),"Native MCP inventory lacks fixture");
  }
  session=new Session({id:"cde-native-d5-cold-"+engine,sessionInstanceId:"cde-native-d5-cold-instance-"+phase+"-"+engine,agentKind:codex?"codex":"claude-code",workDir:work,handle,capabilities:{},logger:log,turnStallMs:0});
  session.setTurnLifecycleObserver({
    beforeProviderStart(generation){report.stages.push({stage:"session-before-provider-start",generation,at:now()});},
    onDispatching(){report.stages.push({stage:"session-dispatch",at:now()});},
    onPreparationStage(generation,stage,outcome){report.stages.push({stage,generation,outcome,at:now()});},
    onUndispatched(generation){report.stages.push({stage:"undispatched",generation,at:now()});},
    onTerminal({turnGeneration,event}){report.stages.push({stage:"session-terminal",generation:turnGeneration,type:event.type,at:now()});},
  });
  session.onEvent(event=>{

    if(active && ["tool_use","tool_result_full","done","error"].includes(event.type)) {
      active.events.push({type:event.type,data:event.data,at:now(),generation:event.sessionTurnGeneration,sessionInstanceId:event.sessionInstanceId});
    }
  });

  await persistence("before-send");
  const onceTerminal=()=>{let unsub;const promise=new Promise((resolve,reject)=>{unsub=session.onEvent(event=>{
    if(event.type==="error"&&event.data?.isTerminal!==false){unsub();reject(new Error("Agent terminal error"));}
    if(event.type==="done"){unsub();resolve(event);}
  });});return {promise,dispose:()=>unsub?.()};};
  const baseCallId="cde-native-d5-cold-"+engine;
  active={scenario:"success",phase:phase==="seed"?"tool":"next",callId:baseCallId+(phase==="resume"?"-resume":""),model:[],events:[]};
  report.samples.push(active);const terminal=onceTerminal();
  report.sentUserMessage=phase==="seed"?"Run the fixed read-only result fixture once.":"CDE_D5_COLD_RESUME_INPUT_"+engine+"_"+resultBytes+": continue this resumed session without calling tools.";
  try{active.sendAt=now();active.sendResult=await bounded(session.send(report.sentUserMessage),"send");
    active.terminal=await bounded(terminal.promise,"terminal");}finally{terminal.dispose();}
  assert.equal(active.terminal.sessionInstanceId,"cde-native-d5-cold-instance-"+phase+"-"+engine);
  assert.equal(active.terminal.sessionTurnGeneration,1,"A new Session instance must own generation 1");
  const data=active.terminal.data;assert(data.is_error!==true&&data.cancelled!==true&&data.raw?.status!=="interrupted"&&data.status!=="failed");
  if(phase==="seed"){
    const uses=active.events.filter(e=>e.type==="tool_use"&&e.data.input?.callId===active.callId);assert.equal(uses.length,1);
    active.nativeToolUseId=uses[0].data.toolUseId;active.instanceId=uses[0].sessionInstanceId;active.generation=uses[0].generation;
    const results=active.events.filter(e=>e.type==="tool_result_full"&&e.data.toolUseId===active.nativeToolUseId);assert.equal(results.length,1);
    active.resultReceipt={at:results[0].at,bytes:Buffer.byteLength(results[0].data.fullText??""),sha256:sha(results[0].data.fullText??""),...projection(results[0].data)};
    active.stdio=(await readFile(evidence,"utf8")).trim().split("\n").map(JSON.parse);
    const sent=active.stdio.filter(r=>r.stage==="tool-result-write-called");assert.equal(sent.length,1);assert.equal(sent[0].textBytes,resultBytes);assert.equal(sent[0].textSha256,report.fixture.textSha256);
    await persistence("after-tool-turn");
  }else{
    assert.equal(active.model.length,1);assert(!active.events.some(e=>e.type==="tool_use"),"Resume validation unexpectedly executed a new tool");
    const request=JSON.parse(await readFile(path.join(out,active.model[0].rawFile),"utf8"));
    const callId=codex?seed.samples[0].modelCallId:seed.samples[0].callId;
    const blocks=codex?(request.input??[]).filter(v=>v.type==="custom_tool_call_output"&&v.call_id===callId):
      (request.messages??[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(v=>v.type==="tool_result"&&v.tool_use_id===callId);
    assert.equal(blocks.length,1,"Resumed request lost or duplicated the historical tool result identity");
    report.resumedResult={callId,nativeToolUseId:seed.samples[0].nativeToolUseId,...projection(blocks[0])};assert(report.resumedResult.markerVisible);
    if(resultBytes===4096)assert(report.resumedResult.fullFixtureVisible);
    else if(codex)assert(report.resumedResult.explicitTruncationSignal);else assert(report.resumedResult.externalizedPreview);
    report.sameNativeSession={requested:seed.nativeHandleId,restored:handle.id,seedInstance:seed.samples[0].instanceId,
      resumeInstance:active.terminal.sessionInstanceId,seedGeneration:1,resumeGeneration:1,requireNativeResume:true};
    await persistence("after-resumed-turn");
  }
  report.validationStatus=phase==="seed"?"seed-tool-history-collected":report.resumedResult.visibility+"-after-process-cold-resume";
  report.passed=true;
} catch(error) {report.error={name:error.name,message:error.message};}
finally {

  const cleanup=await Promise.allSettled([session?.close(),...(!session?[handle?.close()]:[])]);
  cleanup.push(...await Promise.allSettled([agent?.dispose()]));
  report.cleanupSucceeded=cleanup.every(r=>r.status==="fulfilled");
  const exitDeadline=now()+5000;
  const exited=()=>report.processes.length>0 && report.processes.every(p=>{try{process.kill(p.pid,0);return false;}catch(e){return e.code==="ESRCH" && p.unregistered;}});
  while(!exited() && now()<exitDeadline) await new Promise(resolve=>setTimeout(resolve,25));
  report.nativeProcessesExited=exited();
  let stdio=[];try{stdio=(await readFile(evidence,"utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);}catch(e){if(e.code!=="ENOENT")throw e;}
  const pids=[...new Set(stdio.map(r=>r.pid))];
  const stdioExited=()=>pids.every(pid=>{try{process.kill(pid,0);return false;}catch(e){return e.code==="ESRCH";}});
  const stdioDeadline=now()+5000;while(!stdioExited()&&now()<stdioDeadline)await new Promise(r=>setTimeout(r,20));
  report.stdioExitChecks=pids.map(pid=>({pid,absent:stdioExited()}));report.stdioProcessesExited=stdioExited();
  await persistence("after-close");
  await vite.close(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  report.hashAfter=await fingerprints();
  report.passed=report.passed && report.cleanupSucceeded && report.nativeProcessesExited && report.stdioProcessesExited && JSON.stringify(report.hashBefore)===JSON.stringify(report.hashAfter);
  await writeFile(path.join(out,"report.json"),JSON.stringify(report,null,2));
}
console.log(JSON.stringify({engine,passed:report.passed,samples:report.samples.length,error:report.error,gatewayError:report.gatewayError}));
if(!report.passed)process.exitCode=1;
