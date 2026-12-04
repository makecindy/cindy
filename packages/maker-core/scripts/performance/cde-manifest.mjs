import { diagnosticScenarios } from "./cde-scenarios.mjs";
// Read-only S3/S4 manifest. No Agent, model, collector or benchmark is dispatched.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const rawRoot = path.resolve(root, process.env.CINDY_EVIDENCE_ROOT ?? "artifacts", "cindy-performance-benchmark");
const scriptRoot = "packages/maker-core/scripts/performance/";
const sourceScopes = {
  "sdk-preparation": ["S3", "production-sdk-functions", false, false, "Pi SDK 0.85.1; heuristic counts; loopback model"],
  "sdk-result-append": ["S4", "production-sdk-functions", false, false, "Pi SDK 0.85.1 SessionManager JSONL"],
  "sdk-next-turn": ["S3", "production-sdk-functions", false, false, "Pi SDK 0.85.1 newly written JSONL"],
  "host-stdio": ["S4", "desktop-production-client", false, false, "Desktop withImportedConnection; fixed stdio wait"],
  "pi-mcp-chain": ["S4", "real-agent-desktop-http-stdio", true, true, "PiAgent + bundled Pi 1.5.2 + Desktop bridge"],
  "upstream-byte-boundaries": ["S4", "adapter-contract", false, false, "Injected fetch, no Agent or task identity"],
  "tool-identity-contracts": ["S4", "translator-contract", false, false, "Synthetic native messages, no tool execution"],
  "native-compaction": ["S3", "native-rpc-operation", false, true, "Bundled Pi 1.5.2 isolated JSONL RPC"],
  "native-compaction-sequence": ["S3", "native-rpc-operation", false, true, "Bundled Pi 1.5.2 continuous native operations"],
};
// Optional local provenance lives outside the public tree.
async function priorEvidence() {
  if (!process.env.CINDY_CDE_PRIOR_INDEX) return [];
  const rows = JSON.parse(await readFile(process.env.CINDY_CDE_PRIOR_INDEX, "utf8"));
  assert(Array.isArray(rows));
  for (const row of rows) {
    assert(Array.isArray(row) && row.length === 2 && row.every(v => typeof v === "string"));
    const relative = path.relative(rawRoot, path.resolve(rawRoot, row[1]));
    assert(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "Expected relative evidence file");
  }
  return rows;
}
async function sha(file) {
  const hash = createHash("sha256"); for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
function relative(file) { return path.relative(root, file).replaceAll("\\", "/"); }
async function catalog(file, kind, scope) {
  const row = {path:kind === "evidence" ? path.relative(rawRoot,file).split(path.sep).join("/") : relative(file),kind,scope,sha256:null,bytes:null,status:"unavailable"};
  try { row.bytes=(await stat(file)).size;row.sha256=await sha(file);row.status="available"; } catch {}
  return row;
}
export async function buildCdeManifest({sdk, scenarios}) {
  assert.equal(scenarios.length,9,"Keep default collector scenarios distinct from supplemental probes");
  const portableScenarios = diagnosticScenarios(".", "SDK_ROOT", "NEW_OUTPUT");
  const files = new Map();
  async function add(file, kind, scope) { const key=path.resolve(file);if(!files.has(key))files.set(key,await catalog(key,kind,scope));return files.get(key); }
  await add(fileURLToPath(import.meta.url),"entry","S3/S4 dry-run");
  await add(path.join(root,scriptRoot,"cde-collect.mjs"),"entry","9-scenario collector");
  for(const file of ["cde-scenarios.mjs","cde-batch.mjs","cde-batch.test.mjs","cde-tool-cancel.mjs","cde-cancel-stdio.mjs",
    "cde-cancel-observation.mjs","cde-review-cancel.mjs","cde-cancel-observation.test.mjs","cde-cancel-stdio.test.mjs",
    "cde-session-ownership.mjs","cde-ownership-stdio.mjs","cde-ownership-recorder.mjs","cde-review-ownership.py",
    "cde-native-d5.mjs","cde-native-d5-stdio.mjs","cde-d5-result-observation.mjs","cde-d5-result-observation.test.mjs","cde-review-native-d5.py",
    "cde-native-d5-cold.mjs","cde-native-d5-cold-worker.mjs","cde-review-d5-cold.py"]) await add(path.join(root,scriptRoot,file),"entry","pinned batch execution and correctness checks");
  const entries=[];
  for(const scenario of scenarios) {
    const [scene,sourceLevel,actualCindyAgentExecution,nativeEngineProcess,applicability]=sourceScopes[scenario.id];
    const source=scenario.args.find(arg=>typeof arg==="string" && arg.endsWith(".mjs"));
    if(source)await add(source,"entry",scenario.id);
    entries.push({...scenario,args:portableScenarios.find(row=>row.id===scenario.id).args,scene,sourceLevel,actualCindyAgentExecution,nativeEngineProcess,applicability,
      timingClaim:sourceLevel.includes("contract")?"none":"only directly observed scenario-specific boundaries",
      dispatched:false,quantitativeValidation:"not-run"});
  }
  for(const [scope,name] of await priorEvidence()) await add(path.join(rawRoot,name),"evidence",scope);
  for(const file of [
    "packages/maker-core/src/agents/base-agent.ts","packages/maker-core/src/session.ts",
    "packages/maker-core/src/agents/pi/index.ts","packages/maker-core/src/agents/codex/index.ts",
    "packages/maker-core/src/agents/claude-code/index.ts","apps/desktop/src/main/performance-trace/task-chain.ts",
    "apps/desktop/src/main/maker-ipc/sessionTurnObserver.ts",
    "apps/desktop/src/main/maker-host/claude-provider-bridge.ts",
    "apps/desktop/src/main/maker-host/pi-provider-transport.ts",
    scriptRoot+"cde-native-tools.mjs",scriptRoot+"cde-native-stdio.mjs",scriptRoot+"cde-full-stdio.mjs",
  ]) await add(path.join(root,file),"source","current implementation; not proof of historical evidence source equality");
  const runtimes=[];
  for(const [engine,file,model,protocol] of [
    ["pi","apps/pi-bin/win32-x64/pi.exe","pi-test-model","anthropic-messages"],
    ["codex","apps/codex-package-bin/win32-x64/bin/codex.exe","gpt-6-astra","responses"],
    ["claude","apps/claude-code-bin/win32-x64/claude.exe","claude-sonnet-4-5-20250929","anthropic-messages"],
  ]) {
    const binary=await add(path.join(root,file),"binary",engine);
    const versionFile=path.join(root,path.dirname(file),...(engine==="codex"?[".."]:[]),"package.json");
    let version=null;
    try {version=JSON.parse(await readFile(versionFile,"utf8")).version;}catch {}
    runtimes.push({engine,version,binary:binary.path,binarySha256:binary.sha256,model,protocol,
      modelType:"deterministic protocol fixture; no model weights or inference",
      provider:"ephemeral loopback only; synthetic credential; no verified real-provider usage",
      tool:{name:"cde_fixture.fixture",transport:"stdio",command:"node",
        script:scriptRoot+(engine==="pi"?"cde-full-stdio.mjs":"cde-native-stdio.mjs"),waitMs:30,resultScenarios:["success","failure"],
        args:["callId","scenario"],permissions:"read-only synthetic fixture; no user files; native harness fixture bypass only"},
      sourceLevel:engine==="pi"?"real Agent -> Desktop HTTP -> production stdio client":
        engine==="claude"?"real Agent -> native CLI -> native MCP stdio; ToolSearch may precede call":
        "real Agent -> native exec custom_tool_call -> native MCP stdio; MCP inventory is direct source",
      formalRequires:["isolated profile and working directory","distinct loopback ports and result directory",
        "same implementation/input fingerprints","per-request and per-tool IDs, failed/cancelled denominators",
        "central scheduling; no automatic formal sampling from this manifest"],
      formalSamplesDispatched:0});
  }
  let sdkVersion=null;
  try {sdkVersion=JSON.parse(await readFile(path.join(sdk,"package.json"),"utf8")).version;}catch {}
  const cdeMetrics=[...new Set(entries.flatMap(s=>s.metrics).filter(m=>m!=="H7"))].sort();
  assert.equal(cdeMetrics.length,13);
  return {schema:"cindy-cde-s3-s4-manifest-v1",purpose:"read-only-dry-run",root:".",plannedOutput:"NEW_OUTPUT",evidencePathBase:"evidence-root",
    execution:{agentsStarted:0,collectorsDispatched:0,formalSamplesDispatched:0},
    metricReferences:{ownedCde:cdeMetrics,shared:["H7"],doesNotAssertWholeMetricCompletion:true},
    sdk:{path:"SDK_ROOT",requiredVersion:"0.85.1",actualVersion:sdkVersion,usable:sdkVersion==="0.85.1"},
    scenarios:entries,runtimes,
    batchEntry:{script:scriptRoot+"cde-batch.mjs",planArgs:["--plan","SDK_ROOT","NEW_OUTPUT"],runArgs:["--run","PINNED_PLAN_JSON"],
      defaultDispatch:false,policy:"one warmup + three separate processes/directories per runnable family; contract-only and missing internal paths not runnable"},
    plannedSlots:runtimes.flatMap(runtime=>["S3","S4"].flatMap(scene=>["warmup","run-1","run-2","run-3"].map(role=>({
      engine:runtime.engine,scene,role,status:"planned-not-dispatched",entryReady:scene==="S4",
      condition:scene==="S3"?"Pi SDK/native RPC separate; Codex/Claude full context/compaction fixture pending":"fixed local native tool chain only; complete Desktop capture pending",
    })))),
    supplemental:[
      {id:"native-D5-process-cold",metrics:["D5"],sceneReferences:["S3","S4"],
        sourceLevel:"new seed Node/native fully exited before new resume Node/native; same persisted native session ID; current production strict-resume option",
        entry:scriptRoot+"cde-native-d5-cold.mjs",engines:["codex","claude"],fixedResultBytes:[4096,65536],defaultDispatch:false,
        result:"4 functional profiles / 4 exact same-ID native resumes: both 4KiB full; Codex64KiB truncation; Claude64KiB externalized preview; no resume tool execution",
        timingScope:"process-cold behavioral resume and byte-identical preopen snapshot; internal read/restore timings unknown",
        nativeProcessCold:true,physicalDiskCacheEvicted:false,directDiskSyscallObserved:false,internalRestoreMs:null,fsync:null,formalSamplesDispatched:0},
      {id:"native-D5-result-recovery",metrics:["D5"],sceneReferences:["S3","S4"],
        sourceLevel:"real Codex/Claude Agent + native process + fixed local provider + read-only stdio tool",
        entry:scriptRoot+"cde-native-d5.mjs",engines:["codex","claude"],fixedResultBytes:[4096,65536],defaultDispatch:false,
        result:"4 functional profiles / 8 turns: both 4KiB complete next-request visibility; Codex64KiB native truncation; Claude64KiB native saved-output preview with verified full sidecar",
        timingScope:"paired Session local input-acceptance/conversion callbacks only; native internal history/project/payload-ready unknown",
        diskReloadExecuted:false,internalRestoreMs:null,fsync:null,formalSamplesDispatched:0},
      {id:"tool-ownership-functional",metrics:["D1"],sceneReferences:["S3","S4"],
        sourceLevel:"3 native engine profiles, 2 simultaneous real Sessions each; separate synthetic production-recorder adversarial replay",
        entry:scriptRoot+"cde-session-ownership.mjs",engines:["pi","codex","claude"],defaultDispatch:false,
        result:"6 Sessions / 9 turns / 3 A Stop attempts: B completes without abort; A generation 2 completes with its own tool result",
        nativeToolIdReuse:{pi:true,claude:true,codex:null},
        staleBoundary:"Pi old backend write after next-turn held; no late native receipt manufactured. Recorder contract rejects old generation/wrong instance/missing generation/background",
        formalSamplesDispatched:0,lateNativeReceipt:null,postCancelReconstructionMs:null},
      {id:"tool-cancellation-functional",metrics:["D1"],sceneReferences:["S3","S4"],
        sourceLevel:"real Agent/native processes; Pi Desktop HTTP glue and production-API scope variants are separate",
        entry:scriptRoot+"cde-tool-cancel.mjs",engines:["pi","codex","claude"],
        result:"4 Stop attempts, 4 same-generation native terminals; 2 MCP notifications, 1 scope disposal, 1 baseline stdio gap",
        scope:"functional only; Claude uses explicit SDK terminal_reason=aborted_tools; no generic-error/timeout inference",
        formalSamplesDispatched:0,cancellationLatencyMs:null,postCancelReconstructionMs:null},
      {id:"claude-symbol-production-path-tests",sourceLevel:"real production adapter with synthetic SDK message stream",
        nativeEngineProcess:false,metrics:["D1"],result:"success/error/duplicate/stale/missing/overlap functional contracts",
        rttMs:null,outcomeReceipt:"agent.tool.callback_outcome: zero duration at original result receipt, never RTT"},
      {id:"claude-native-stdio",sourceLevel:"real Agent plus native engine process",nativeEngineProcess:true,
        metrics:["D1","D2"],entry:scriptRoot+"cde-native-tools.mjs",args:["claude","NEW_OUTPUT/claude-native-stdio"],
        result:"success and business-error functional chain; Desktop HTTP bridge not covered",rttFormalValidation:"not-run"},
      {id:"codex-native-stdio",sourceLevel:"real Agent plus native engine process",nativeEngineProcess:true,metrics:["D1","D2"],
        entry:scriptRoot+"cde-native-tools.mjs",args:["codex","NEW_OUTPUT/codex-native-stdio"],
        result:"success and business-error transport chain; normalized exec script-success differs from inner MCP error",
        errorProvenance:"stdio isError and returned inner MCP result; normalized event isError=false is not business success",rttFormalValidation:"not-run"},
    ],
    fixedLoads:{contextUtf8Bytes:[40000,400000,2000000],tokenLabel:"candidate heuristic tiers only; not actual tokens",
      toolResultBytes:[0,65536,1048576,4194304],nativeSummary:"fixed local response; not model generation",
      nativeCompactionOutcomes:["success","HTTP400","extension-cancel"]},
    formalGaps:{pi:"Cindy Agent MCP chain available; SDK context and native-RPC compaction are separate paths",
      codex:"native exec->MCP stdio chain functional; Desktop HTTP bridge/cancel pending; normalized error provenance differs; internal preparation unknown",
      claude:"native stdio functional chain available; complete Desktop task and HTTP bridge still pending",
      all:"real-provider token usage, DNS/TCP/TLS, compression/on-wire bytes, fsync and physical I/O unknown"},
    boundaries:{reconstructionMs:null,realSummaryGenerationMs:null,providerActualTokenUsage:null,
      tcpTlsMs:null,callbackOutcomeRttMs:null,doNotSumIndependentStages:true},
    files:[...files.values()],unavailable:[...files.values()].filter(f=>f.status!=="available").map(f=>f.path)};
}
export async function verifyCdeManifest(manifest) {
  assert.equal(manifest.schema,"cindy-cde-s3-s4-manifest-v1");
  assert.deepEqual(manifest.execution,{agentsStarted:0,collectorsDispatched:0,formalSamplesDispatched:0});
  assert.equal(manifest.scenarios.length,9);assert.equal(manifest.metricReferences.ownedCde.length,13);
  const results=[];
  for(const file of manifest.files) {
    const resolved=path.resolve(file.kind==="evidence" && manifest.evidencePathBase==="evidence-root" ? rawRoot : root,file.path);
    const inRoot=!path.relative(root,resolved).startsWith("..") && !path.isAbsolute(path.relative(root,resolved));
    const inRaw=!path.relative(rawRoot,resolved).startsWith("..") && !path.isAbsolute(path.relative(rawRoot,resolved));
    const legacyRoot = path.resolve(root, "../../outputs/cindy-performance-benchmark");
    const legacyRel = path.relative(legacyRoot,resolved);
    const inLegacy = !manifest.evidencePathBase && !legacyRel.startsWith("..") && !path.isAbsolute(legacyRel);
    assert(inRoot||inRaw||inLegacy,"Unexpected file outside repository/evidence root");
    const current=await catalog(resolved,file.kind,file.scope);
    const matches=current.status===file.status && current.sha256===file.sha256 && current.bytes===file.bytes;
    results.push({path:file.path,matches});assert(matches,"Manifest source/evidence changed: "+file.path);
  }
  return {passed:true,filesVerified:results.length,agentsStarted:0,formalSamplesDispatched:0};
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  assert.equal(process.argv[2],"--verify","Use cde-collect --manifest or cde-manifest --verify MANIFEST_JSON");
  const input=JSON.parse(await readFile(process.argv[3],"utf8"));
  console.log(JSON.stringify(await verifyCdeManifest(input.manifest ?? input),null,2));
}
