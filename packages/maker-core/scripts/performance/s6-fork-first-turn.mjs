/** F4 native Codex/Claude growth. One synthetic production session per invocation. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";

const root = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const values = new Map();
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  if (!["--engine", "--out"].includes(args[i]) || !args[i + 1] ||
      args[i + 1].startsWith("--") || values.has(args[i])) throw new Error("Expected --engine codex|claude --turns 1..50 --out NEW_DIRECTORY");
  values.set(args[i], args[i + 1]);
}
const engine = values.get("--engine");

assert(["codex", "claude", "pi"].includes(engine));

assert(values.get("--out"));
const out = path.resolve(values.get("--out"));
await mkdir(out);
const home = path.join(out, "native-home");
const work = path.join(out, "work");
await mkdir(home);
await mkdir(work);
const codex = engine === "codex";
const binary = path.join(root, codex ? "apps/codex-package-bin/win32-x64/bin/codex.exe" : engine === "pi" ? "apps/pi-bin/win32-x64/pi.exe" :
  "apps/claude-code-bin/win32-x64/claude.exe");
const sourceDirectory = path.join(root, "packages/maker-core/src/agents", codex ? "codex" : engine === "pi" ? "pi" : "claude-code");
const sourceFiles = [fileURLToPath(import.meta.url), path.join(sourceDirectory, "index.ts"),
  path.join(sourceDirectory, "translator.ts")];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
async function fingerprint() { return sha(Buffer.concat(await Promise.all(sourceFiles.map(file => readFile(file))))); }
async function filesBelow(directory) {
  let listing;
  try { listing = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const files = [];
  for (const entry of listing) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(file));
    else if (entry.isFile() && file.endsWith(".jsonl")) files.push(file);
  }
  return files;
}
async function bytesAt(file) {
  if (!file) return Buffer.alloc(0);
  try { return await readFile(file); }
  catch (error) { if (error.code === "ENOENT") return Buffer.alloc(0); throw error; }
}
function rows(bytes) {
  const text = bytes.toString("utf8");
  assert(!text || text.endsWith("\n"), "Incomplete native JSONL line");
  return text.trim() ? text.trim().split("\n").map(JSON.parse) : [];
}
function messageOf(row) {
  if (codex) return row.type === "response_item" && row.payload?.type === "message" ? row.payload : null;
  return ["user", "assistant"].includes(row.type) ? row.message : null;
}
function textOf(message) {
  return typeof message.content === "string" ? message.content :
    (message.content ?? []).filter(block => ["text", "input_text", "output_text"].includes(block.type))
      .map(block => block.text).join("");
}
async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout-${label}`)), 20000);
    })]);
  } finally { clearTimeout(timer); }
}
const prompt = "S6 fixed prompt.";
const reply = "S6 fixed reply.";
const requests = [];
const server = createHttpServer(async (req, res) => {
  let bytes = 0;
  for await (const chunk of req) bytes += chunk.length;
  if (req.url?.includes("count_tokens")) {
    requests.push({ kind: "token-count", bytes, status: 200 });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 100 }));
    return;
  }
  if (!req.url?.includes(codex ? "/responses" : "/messages")) {
    requests.push({ kind: "unexpected", bytes, status: 404 });
    res.writeHead(404).end("{}");
    return;
  }
  const index = requests.filter(request => request.kind === "model").length + 1;
  const messageId = `msg_s6_${index}`;
  const responseId = codex ? `resp_s6_${index}` : messageId;
  requests.push({ kind: "model", bytes, status: 200, messageId, responseId });
  const item = { type: "message", id: messageId, role: "assistant", status: "completed",
    content: [{ type: "output_text", text: reply, annotations: [] }] };
  const events = codex ? [
    { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: responseId, status: "completed", output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ] : [
    { type: "message_start", message: { id: messageId, type: "message", role: "assistant",
      model: (engine === "pi" ? "pi-test-model" : "claude-sonnet-4-5-20250929"), content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
  res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;

const report = {schema:"cindy-s6-fork-first-turn",engine,passed:false,phases:[],processes:[],denominator:{forkAttempts:0,firstTurnAttempts:0,completed:0,failed:0,timeouts:0},identity:{appTaskId:null,traceId:null}};
const vite=await createViteServer({root:path.join(root,"packages/maker-core"),configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true},appType:"custom"});
const logger={trace(){},debug(){},info(){},warn(){},error(){},fatal(){},child:()=>logger};
const model=codex?"gpt-6-astra":engine==="pi"?"pi-test-model":"claude-sonnet-4-5-20250929";
function register({pid,role}){const row={pid,role,unregistered:false};report.processes.push(row);return()=>{row.unregistered=true;};}
let Agent,agent,childAgent,handle,childHandle,sourceFile,childFile,sourceBytes;
async function makeAgent(){
  const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home,
    CINDY_PI_API_KEY: "invalid-loopback-fixture-key", OPENAI_API_KEY: "", CODEX_API_KEY: "", ANTHROPIC_API_KEY: "invalid-loopback-fixture-key",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1",
    NO_PROXY: "127.0.0.1,localhost" };
  return new Agent({
    binaryPath: binary, logger, runtimeConfig: codex ? {} : { endpoint, managedExecutablePaths: { ripgrep: path.join(root,"apps/ripgrep-bin/win32-x64/rg.exe") } },
    auth: { getState: async () => ({ authenticated: true, authSource: "api-key" }),
      getAuthEnv: async () => env, triggerLogin: async () => ({ authenticated: true }), logout: async () => {} },
    registerLocalAgentProcess: register, registerLocalCodexAppServerProcess: register,
    ...(engine === "pi" ? { resolvePiAgentHome: () => home, resolvePiGlobalContextHome: () => home, resolvePiGatewayModelApi: () => "anthropic-messages", capabilityAdditions: { availableModels: [{ id:"pi-test-model", displayName:"Synthetic", contextWindow:200000, efforts:[], defaultEffort:null }] } } : {}),
    ...(codex ? {
      disableCodexPluginRuntime: true, resolveCodexLocalAuthPolicy: () => "isolated",
      prepareCodexExtraSpawnConfig: async () => ({
        extraArgs: ["-c", 'model_provider="fixture"', "-c",
          `model_providers.fixture={name="Local F4 fixture",base_url="${endpoint}/v1",wire_api="responses",requires_openai_auth=false,request_max_retries=0,supports_websockets=false}`,
          "-c", "check_for_update_on_startup=false", "-c", "analytics.enabled=false",
          "-c", "features.code_mode=false", "-c", 'mcp_servers.cindy_memory={command="false",enabled=false}'],
        extraEnv: {},
      }),
    } : {}),
  });

}
const mark=(phase,start,extra={})=>report.phases.push({phase,startedAtMs:start,endedAtMs:performance.now(),...extra});
async function turn(handle,label){
 const iterator=handle.events()[Symbol.asyncIterator]();let id=handle.id, terminal, textEvents=0;const eventTypes={};
 const start=performance.now(), before=requests.filter(r=>r.kind==="model").length;
 await bounded(handle.send({type:"user",content:prompt},{throwOnStartFailure:true}),label+"-send");
 while(!terminal){const next=await bounded(iterator.next(),label+"-terminal");assert(!next.done,"premature stream end");const e=next.value;
 eventTypes[e.type]=(eventTypes[e.type]??0)+1;if(e.type==="session_id")id=e.data;if(e.type==="text")textEvents++;
 if(e.type==="error")throw new Error(label+"-native-error");
 if(e.type==="done")terminal=codex?e.data?.raw?.status:engine==="pi"?e.data?.status:e.data?.is_error?"error":e.data?.subtype==="success"?"completed":"unknown";
 }
 assert.equal(terminal,"completed");assert.equal(requests.filter(r=>r.kind==="model").length-before,1);
 mark(label,start,{terminal,eventTypes,textEvents,sdkSessionId:id});return id;
}
try{
 report.sourceBefore=await fingerprint();report.binaryBefore=sha(await readFile(binary));
 const mod=await vite.ssrLoadModule(codex?"/src/agents/codex/index.ts":engine==="pi"?"/src/agents/pi/index.ts":"/src/agents/claude-code/index.ts");
 Agent=codex?mod.CodexAgent:engine==="pi"?mod.PiAgent:mod.ClaudeCodeAgent;
 agent=await makeAgent();
 const common={model,workingDir:work,permissionMode:"bypassPermissions",makerMemoryEnabled:false};
 handle=await bounded(agent.startSession({...common,sessionId:"s6-source"}),"source-start");
 const sourceId=await turn(handle,"source-setup-turn");report.identity.sourceSdkSessionId=sourceId;
 await bounded(handle.close(),"source-close");handle=null;
 if(engine==="claude"){
  await agent.dispose();agent=null;
  const deadline=performance.now()+5000;
  const sourceExited=()=>report.processes.every(p=>{try{process.kill(p.pid,0);return false;}catch(e){return e.code==="ESRCH"&&p.unregistered;}});
  while(!sourceExited()&&performance.now()<deadline)await new Promise(r=>setTimeout(r,25));
  report.sourceProcessExitedBeforeSnapshot=sourceExited();assert(report.sourceProcessExitedBeforeSnapshot,"source CLI still running");agent=await makeAgent();
 }
 const all=await filesBelow(home);
 sourceFile=engine==="pi"?sourceId:all.find(f=>path.basename(f).endsWith(sourceId+".jsonl"));assert(sourceFile);
 sourceBytes=await readFile(sourceFile);report.sourceFile=sourceFile;report.sourceHashBeforeFork=sha(sourceBytes);
 const opts={sourceSdkSessionId:sourceId,workingDir:work};
 if(engine==="claude") {const {NATIVE_SUBSCRIPTION_ACCOUNT}=await vite.ssrLoadModule("/src/interfaces/auth-adapter.ts");opts.providerId="anthropic";opts[NATIVE_SUBSCRIPTION_ACCOUNT]={id:"s6-synthetic",configDir:home,assertCurrent(){},readState:async()=>{throw new Error("unexpected account auth read");}};}
 report.denominator.forkAttempts++;let start=performance.now();const fork=await bounded(agent.forkSdkSession(opts),"clone-method");
 report.identity.childSdkSessionId=fork.newSdkSessionId;mark("clone-method-return",start,{childSdkSessionId:fork.newSdkSessionId});
 assert.notEqual(fork.newSdkSessionId,sourceId);
 start=performance.now();childFile=engine==="pi"?fork.newSdkSessionId:(await filesBelow(home)).find(f=>path.basename(f).endsWith(fork.newSdkSessionId+".jsonl"));assert(childFile);
 const first=await readFile(childFile);assert(first.length>0);report.childFile=childFile;report.childFirstReadSha256=sha(first);await writeFile(path.join(out,"child-first-read.jsonl"),first,{flag:"wx"});mark("child-history-first-read",start,{bytes:first.length});
 await agent.dispose();agent=null;
 childAgent=await makeAgent();start=performance.now();childHandle=await bounded(childAgent.startSession({...common,sessionId:"s6-child",resumeSessionId:fork.newSdkSessionId}),"child-resume");mark("child-start-return",start);
 report.denominator.firstTurnAttempts++;const actualId=await turn(childHandle,"child-first-turn");assert.equal(actualId,fork.newSdkSessionId);report.denominator.completed++;
 report.passed=true;
}catch(error){report.error={name:error.name,message:error.message};if(/timeout/i.test(error.message))report.denominator.timeouts++;else report.denominator.failed++;}
finally{
 const cleanup=await Promise.allSettled([handle?.close(),childHandle?.close()]);cleanup.push(...await Promise.allSettled([agent?.dispose(),childAgent?.dispose()]));report.cleanupSucceeded=cleanup.every(r=>r.status==="fulfilled");
 const deadline=performance.now()+5000;const exited=()=>report.processes.every(p=>{try{process.kill(p.pid,0);return false;}catch(e){return e.code==="ESRCH"&&p.unregistered;}});
 while(!exited()&&performance.now()<deadline)await new Promise(r=>setTimeout(r,25));report.processesExited=exited();
 if(sourceFile&&sourceBytes){const after=await readFile(sourceFile);report.sourceHashAfter=sha(after);report.sourcePrefixPreserved=after.subarray(0,sourceBytes.length).equals(sourceBytes);report.sourceAppendedTypes=rows(after.subarray(sourceBytes.length)).map(r=>r.type);report.sourcePreserved=report.sourcePrefixPreserved&&(engine!=="pi"?after.length===sourceBytes.length:report.sourceAppendedTypes.every(t=>["thinking_level_change","model_change"].includes(t)));}
 if(childFile){const final=await readFile(childFile);report.childFinalSha256=sha(final);report.childFinalBytes=final.length;}
 report.sourceAfter=await fingerprint();report.binaryAfter=sha(await readFile(binary));report.requests=requests;
 report.passed=report.passed&&report.cleanupSucceeded&&report.processesExited&&report.sourcePreserved&&report.sourceBefore===report.sourceAfter&&report.binaryBefore===report.binaryAfter;
 await vite.close();server.closeAllConnections();await new Promise(r=>server.close(r));await writeFile(path.join(out,"report.json"),JSON.stringify(report,null,2)+"\n",{flag:"wx"});
}
console.log(JSON.stringify({engine,passed:report.passed,phases:report.phases,error:report.error,denominator:report.denominator,processesExited:report.processesExited}));if(!report.passed)process.exitCode=1;
