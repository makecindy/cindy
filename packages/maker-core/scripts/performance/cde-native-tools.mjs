// Functional real Agent/native MCP chain. Fixed loopback model and read-only fixture only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { verifyClaudeToolOutcomes } from "./cde-claude-tool-outcomes.mjs";
const [engine, outArg] = process.argv.slice(2);
assert(["codex", "claude"].includes(engine) && outArg, "codex|claude NEW_OUTPUT");
const root = process.cwd(), out = path.resolve(outArg), codex = engine === "codex";
await mkdir(out);
const home = path.join(out, "native-home"), work = path.join(out, "work");
await mkdir(home); await mkdir(work);
const basics = new Set(["PATH","SYSTEMROOT","SYSTEMDRIVE","WINDIR","TEMP","TMP","COMSPEC","PATHEXT","PROCESSOR_ARCHITECTURE"]);
for (const key of Object.keys(process.env)) if (!basics.has(key.toUpperCase())) delete process.env[key];
for (const key of ["HOME","USERPROFILE","APPDATA","LOCALAPPDATA","XDG_CONFIG_HOME","XDG_DATA_HOME","CODEX_HOME","CLAUDE_CONFIG_DIR"]) process.env[key] = home;
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
process.env.DISABLE_TELEMETRY = "1";
process.env.NO_PROXY = "127.0.0.1,localhost";
const binary = path.resolve(codex ? "apps/codex-package-bin/win32-x64/bin/codex.exe" : "apps/claude-code-bin/win32-x64/claude.exe");
const fixture = fileURLToPath(new URL("./cde-native-stdio.mjs", import.meta.url));
const evidence = path.join(out, "stdio-events.jsonl");
const sha = value => createHash("sha256").update(value).digest("hex"), now = () => performance.now();
const files = [fileURLToPath(import.meta.url), fixture, fileURLToPath(new URL("./cde-full-stdio.mjs",import.meta.url)),
  fileURLToPath(new URL("./cde-claude-tool-outcomes.mjs",import.meta.url)), binary, "packages/maker-core/src/session.ts",
  "packages/maker-core/src/agents/base-agent.ts", "packages/maker-core/src/agents/" + (codex ? "codex" : "claude-code") + "/index.ts",
  "packages/maker-core/src/agents/" + (codex ? "codex" : "claude-code") + "/translator.ts",
  "apps/desktop/src/main/performance-trace/task-chain.ts", "apps/desktop/src/main/performance-trace/otel.ts"];
async function fingerprints() { const result = {}; for (const f of files) result[path.relative(root,f)] = sha(await readFile(f)); return result; }
async function bounded(promise, label) { let timer; try { return await Promise.race([promise, new Promise((_,reject) => {
  timer = setTimeout(() => reject(new Error("timeout-" + label)), 20000);
})]); } finally { clearTimeout(timer); } }
const report = { purpose: "functional-native-agent-tool-chain", engine, actualAgentExecution: true,
  desktopHttpBridge: false, quantitativeValidation: "not-run", providerUsage: null, toolRoundtripMs: null,
  callbackOutcomeIsRtt: false, samples: [], processes: [], requests: [], passed: false, hashBefore: await fingerprints() };
let active;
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
    let tool, input, responseCallId=active.callId;
    if (!active.toolIssued) {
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
    } else {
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
let agent, handle, session, recording;
const log={trace(){},debug(){},info(){},warn(){},error(){},fatal(){},child(){return log;}};
const register=({pid,role})=>{const entry={pid,role,unregistered:false};report.processes.push(entry);return ()=>{entry.unregistered=true;};};
try {
  const adapter=await vite.ssrLoadModule("/packages/maker-core/src/agents/"+(codex?"codex":"claude-code")+"/index.ts");
  const {Session}=await vite.ssrLoadModule("/packages/maker-core/src/session.ts");
  const trace=await vite.ssrLoadModule("/apps/desktop/src/main/performance-trace/task-chain.ts");
  const {beginLocalTrace}=await vite.ssrLoadModule("/apps/desktop/src/main/performance-trace/otel.ts");
  const Agent=codex?adapter.CodexAgent:adapter.ClaudeCodeAgent;
  const env={...process.env,OPENAI_API_KEY:"",CODEX_API_KEY:"",ANTHROPIC_API_KEY:"synthetic-loopback-key"};
  agent=new Agent({binaryPath:binary,logger:log,runtimeConfig:codex?{}:{endpoint},
    auth:{getState:async()=>({authenticated:true,authSource:"api-key"}),getAuthEnv:async()=>env,triggerLogin:async()=>({authenticated:true}),logout:async()=>{}},
    registerLocalAgentProcess:register,registerLocalCodexAppServerProcess:register,
    mcpProviders:codex?[]:[{name:"cde_fixture",toClaudeSdkConfig:()=>({type:"stdio",command:process.execPath,args:[fixture,evidence],cwd:work,env})}],
    ...(codex?{disableCodexPluginRuntime:true,resolveCodexLocalAuthPolicy:()=>"isolated",prepareCodexExtraSpawnConfig:async()=>({
      extraArgs:["-c",'model_provider="fixture"',"-c",'model_providers.fixture={name="Local tool fixture",base_url="'+endpoint+'/v1",wire_api="responses",requires_openai_auth=false,request_max_retries=0,supports_websockets=false}',
        "-c","check_for_update_on_startup=false","-c","analytics.enabled=false",
        "-c",'mcp_servers.cindy_memory={command="false",enabled=false}',"-c","mcp_servers.cde_fixture="+JSON.stringify({command:process.execPath,args:[fixture,evidence],cwd:work}).replace(/"([^"]+)":/g,"$1=")],
      extraEnv:{}})}:{})});
  handle=await bounded(agent.startSession({sessionId:"cde-native-"+engine,model:codex?"gpt-6-astra":"claude-sonnet-4-5-20250929",
    workingDir:work,permissionMode:"bypassPermissions",makerMemoryEnabled:false}),"start");
  if(codex) {
    report.mcpInventory=await bounded(handle.readMcpServerTools("cde_fixture"),"native-mcp-inventory");
    assert(report.mcpInventory?.tools?.some(t=>t.name==="fixture"),"Native MCP inventory lacks fixture");
  }
  session=new Session({id:"cde-native-"+engine,agentKind:codex?"codex":"claude-code",workDir:work,handle,capabilities:{},logger:log,turnStallMs:0});
  recording=beginLocalTrace("task-chain");
  session.setTurnLifecycleObserver({
    beforeProviderStart(generation){trace.prepareTaskTrace(session,generation);},
    onDispatching(){trace.dispatchTaskTrace(session);},
    captureLocalToolResultObserver(generation){return trace.captureTaskToolResultObserver(session,generation);},
    onUndispatched(generation){trace.finishTaskTrace(session,generation);},
    onTerminal({turnGeneration,event}){trace.finishTaskTrace(session,turnGeneration,event);},
  });
  session.onEvent(event=>{
    trace.observeTaskTraceEvent(session,event);
    if(active && ["tool_use","tool_result_full","done","error"].includes(event.type)) {
      active.events.push({type:event.type,data:event.data,at:now(),generation:event.sessionTurnGeneration});
    }
  });
  for(const scenario of ["success","failure"]) {
    active={scenario,callId:"cde-native-"+engine+"-"+scenario,model:[],events:[]};report.samples.push(active);
    const terminal=new Promise((resolve,reject)=>{
      const unsub=session.onEvent(event=>{
        if(event.type==="error"){unsub();reject(new Error("Agent error event"));}
        if(event.type==="done"){unsub();resolve(event);}
      });
    });
    await bounded(session.send("Run the fixed read-only "+scenario+" fixture."),"send");
    active.terminal=(await bounded(terminal,"terminal")).data;
    assert.equal(active.model.length,active.discoveryIssued ? 3 : 2);
    const uses=active.events.filter(e=>e.type==="tool_use" && e.data.input?.callId===active.callId);
    assert.equal(uses.length,1);
    active.nativeToolUseId=uses[0].data.toolUseId;
    if(codex) assert.equal(active.toolExposureSource,"native MCP inventory + exec custom_tool_call");
    const results=active.events.filter(e=>e.type==="tool_result_full" && e.data.toolUseId===active.nativeToolUseId);
    assert.equal(results.length,1);
    active.normalizedResultIsError=typeof results[0].data.isError==="boolean"?results[0].data.isError:null;
    if(codex) {
      const inner=active.returnedToolResult.output.map(v=>{try{return JSON.parse(v.text);}catch{return null;}})
        .filter(v=>v && Array.isArray(v.content) && typeof v.isError==="boolean");
      assert.equal(inner.length,1);assert.equal(inner[0].isError,scenario==="failure");
      active.returnedInnerMcpIsError=inner[0].isError;
    }
    const stdio=(await readFile(evidence,"utf8")).trim().split("\n").map(JSON.parse).filter(e=>e.callId===active.callId);
    assert.deepEqual(stdio.map(e=>e.stage),["received","sent"]);
    assert.equal(stdio[0].rpcId,stdio[1].rpcId);
    assert.equal(stdio[1].isError,scenario==="failure");
    active.stdio=stdio;
    active.fixtureResultIsError=stdio[1].isError;
    active.normalizedErrorMatchesFixture=active.normalizedResultIsError===null?null:active.normalizedResultIsError===stdio[1].isError;
    active.observedToolUseToResultMs=results[0].at-uses[0].at;
    assert(active.observedToolUseToResultMs>=0);
  }
  report.stdioLifecycle=(await readFile(evidence+".lifecycle.jsonl","utf8")).trim().split("\n").map(JSON.parse);
  for(const method of ["initialize","tools/list","tools/call"]) {
    const incoming=report.stdioLifecycle.filter(r=>r.stage==="received" && r.method===method);
    assert(incoming.length>0,"Missing native stdio "+method);
    for(const req of incoming) assert(report.stdioLifecycle.some(r=>r.stage==="write-called" && r.method===method && r.rpcId===req.rpcId && r.pid===req.pid));
  }
  report.trace=recording.finish();
  const spans=report.trace.resourceSpans[0].scopeSpans[0].spans;
  if(!codex) verifyClaudeToolOutcomes(report.samples,spans);
  report.passed=true;
} catch(error) {report.error={name:error.name,message:error.message};}
finally {
  recording?.finish();
  const cleanup=await Promise.allSettled([session?.close(),...(!session?[handle?.close()]:[])]);
  cleanup.push(...await Promise.allSettled([agent?.dispose()]));
  report.cleanupSucceeded=cleanup.every(r=>r.status==="fulfilled");
  const exitDeadline=now()+5000;
  const exited=()=>report.processes.length>0 && report.processes.every(p=>{try{process.kill(p.pid,0);return false;}catch(e){return e.code==="ESRCH" && p.unregistered;}});
  while(!exited() && now()<exitDeadline) await new Promise(resolve=>setTimeout(resolve,25));
  report.nativeProcessesExited=exited();
  await vite.close(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  report.hashAfter=await fingerprints();
  report.passed=report.passed && report.cleanupSucceeded && report.nativeProcessesExited && JSON.stringify(report.hashBefore)===JSON.stringify(report.hashAfter);
  await writeFile(path.join(out,"report.json"),JSON.stringify(report,null,2));
}
console.log(JSON.stringify({engine,passed:report.passed,samples:report.samples.length,error:report.error,gatewayError:report.gatewayError}));
if(!report.passed)process.exitCode=1;
