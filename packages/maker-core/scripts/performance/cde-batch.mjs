// Explicitly invoked pinned batch. Planning never launches processes or creates output directories.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { finished } from "node:stream/promises";
import { diagnosticScenarios } from "./cde-scenarios.mjs";
const root=path.resolve(fileURLToPath(new URL("../../../..",import.meta.url)));
const scripts=path.join(root,"packages/maker-core/scripts/performance");
const defaultEvidenceRoot=path.resolve(root,"../../outputs/cindy-performance-benchmark");
const roles=["warmup","measured-1","measured-2","measured-3"];
const contractOnly=new Set(["upstream-byte-boundaries","tool-identity-contracts"]);
const sha=value=>createHash("sha256").update(value).digest("hex");
const inside=(base,target)=>{const rel=path.relative(base,target);return rel!=="" && !rel.startsWith(".."+path.sep) && rel!==".." && !path.isAbsolute(rel);};
async function exists(file){try{await lstat(file);return true;}catch(e){if(e.code==="ENOENT")return false;throw e;}}
async function hash(file){const h=createHash("sha256");for await(const part of createReadStream(file))h.update(part);return h.digest("hex");}
async function sourceSnapshot(sdk){
  const files=(await readdir(scripts)).filter(f=>f.startsWith("cde-") && f.endsWith(".mjs") && !f.endsWith(".test.mjs")).map(f=>path.join(scripts,f));
  files.push(path.join(root,"pnpm-lock.yaml"),...[
    "packages/maker-core/src/session.ts","packages/maker-core/src/agents/base-agent.ts",
    "packages/maker-core/src/agents/pi/index.ts","packages/maker-core/src/agents/codex/index.ts",
    "packages/maker-core/src/agents/claude-code/index.ts","apps/desktop/src/main/performance-trace/task-chain.ts",
    "packages/maker-core/src/agents/codex/translator.ts","packages/maker-core/src/agents/claude-code/translator.ts",
    "packages/maker-core/src/agents/pi/translator.ts","packages/maker-core/src/agents/pi/cindy-bridge-source.ts",
    "packages/maker-core/src/agents/pi/context-estimate.ts",
    "apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts","apps/desktop/src/main/mcp-integrations/codexBuiltinToolPolicy.ts",
    "apps/desktop/src/main/bot-import/connections.ts","apps/desktop/src/main/performance-trace/otel.ts",
    "apps/desktop/src/main/maker-host/pi-provider-transport.ts","apps/desktop/src/main/maker-host/claude-provider-bridge.ts",
    "apps/pi-bin/win32-x64/pi.exe","apps/codex-package-bin/win32-x64/bin/codex.exe","apps/claude-code-bin/win32-x64/claude.exe",
  ].map(f=>path.join(root,f)));
  files.push(...["@modelcontextprotocol/sdk/client/stdio.js","@modelcontextprotocol/sdk/shared/protocol.js"]
    .map(name=>fileURLToPath(import.meta.resolve(name))));
  files.push(...["package.json","dist/core/session-manager.js","dist/core/system-prompt.js",
    "dist/core/messages.js","dist/core/skills.js","dist/core/compaction/compaction.js",
    "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js"].map(f=>path.join(sdk,f)));
  const result={};
  for(const file of files) result[file]=await exists(file)?await hash(file):null;
  return result;
}
function families(sdk,out){
  const standard=diagnosticScenarios(root,sdk,out);
  return [...standard.map(s=>({...s,sourceLevel:s.id.startsWith("sdk-")?"Pi SDK 0.85.1":
    s.id.startsWith("native-compaction")?"bundled Pi native RPC":s.id==="pi-mcp-chain"?"real PiAgent -> Desktop HTTP -> stdio":
    s.id==="host-stdio"?"Desktop production stdio client":"synthetic translator/adapter contract"})),
    ...["codex","claude"].map(engine=>({id:engine+"-native-stdio",metrics:["D1","D2"],
      sourceLevel:"real "+engine+" Agent -> native MCP stdio; no Desktop HTTP bridge",
      args:[path.join(scripts,"cde-native-tools.mjs"),engine,path.join(out,engine+"-native-stdio")]}))];
}
export async function buildBatchPlan({sdk,out,only,snapshot=sourceSnapshot,evidenceRoot=defaultEvidenceRoot}){
  sdk=path.resolve(sdk);out=path.resolve(out);
  assert(!await exists(out),"Output directory already exists; never resume or reuse it");
  assert(inside(path.resolve(evidenceRoot),out),"Batch output must be a new child of the performance evidence root");
  let sdkVersion=null;try{sdkVersion=JSON.parse(await readFile(path.join(sdk,"package.json"),"utf8")).version;}catch{}
  const sources=await snapshot(sdk),all=families(sdk,out);
  const selected=only?.length?all.filter(f=>only.includes(f.id)):all;
  if(only?.length)assert.equal(selected.length,only.length,"Unknown or duplicate family");
  const slots=[];
  for(const family of selected)for(const [index,role] of roles.entries()){
    const output=path.join(out,family.id,role,"result");
    const args=families(sdk,path.join(out,family.id,role)).find(f=>f.id===family.id).args;
    // Primitive scripts own their final directory. Use one diagnostic load per fresh process.
    const oldResult=path.join(out,family.id,role,family.id);
    const commandArgs=args.map(arg=>arg===oldResult?output:arg);
    let reason=contractOnly.has(family.id)?"contract-only; no same-load Agent/network timing path":null;
    if(family.id.startsWith("sdk-") && (sdkVersion!=="0.85.1"
      || Object.entries(sources).some(([file,value])=>inside(sdk,file) && value===null)))reason="Pi SDK 0.85.1 or required production module unavailable";
    const binary=family.id.startsWith("native-compaction")||family.id==="pi-mcp-chain"?"apps/pi-bin/win32-x64/pi.exe":
      family.id==="codex-native-stdio"?"apps/codex-package-bin/win32-x64/bin/codex.exe":
      family.id==="claude-native-stdio"?"apps/claude-code-bin/win32-x64/claude.exe":null;
    if(binary && sources[path.join(root,binary)]===null)reason="Bundled engine binary unavailable";
    slots.push({id:family.id+"/"+role,family:family.id,role,index,metrics:family.metrics,sourceLevel:family.sourceLevel,
      state:reason?"not-runnable":"planned",reason,observedValue:null,resultDirectory:output,
      report:path.join(output,"report.json"),cwd:root,executable:process.execPath,args:commandArgs,
      primitiveMode:"diagnostic single load; outer batch owns warmup/measured designation",independentProcess:true});
  }
  const engineSlots=["pi","codex","claude"].flatMap(engine=>["S3","S4"].flatMap(scene=>roles.map(role=>{
    const family=engine==="pi"?"pi-mcp-chain":engine+"-native-stdio";
    const match=scene==="S4"?slots.find(s=>s.family===family && s.role===role && s.state==="planned"):undefined;
    return {engine,scene,role,state:match?"planned-reference":"not-runnable",slotId:match?.id ?? null,value:null,
      reason:match?null:scene==="S3"?"No equivalent complete Cindy Agent context/compaction load; SDK/native RPC remain separate families":"Family not selected or prerequisite unavailable"};
  })));
  return {schema:"cindy-cde-pinned-batch-v1",root,sdk,out,
    runtime:{node:process.version,platform:process.platform,arch:process.arch,cpu:os.cpus()[0]?.model ?? null},selection:selected.map(f=>f.id),sdkVersion,sources,
    slots,engineSlots,metricGaps:[
      {metric:"E3",scope:"all-engine internal reconstruction start/end",state:"not-runnable",value:null,reason:"No direct paired internal interface"},
      {metric:"C2/C3",scope:"actual provider tokens or exact tokenizer comparison",state:"not-runnable",value:null,reason:"Local fixtures/heuristics only"},
      {metric:"H7",scope:"TCP/TLS, compressed on-wire bytes",state:"not-runnable",value:null,reason:"Application payload boundaries only"},
    ],execution:{profilesDispatched:0,formalSamplesDispatched:0},
    conditions:{sequential:true,roles,primitiveDiagnosticModeRetained:true,automaticRetry:false,
      outputReuse:false,wholeMetricAcceptance:false,requiresCentralSamplingWindow:true,
      sourceCoverage:"bounded declared production/imported modules and lockfile; not vendor internal stages",
      e3ReconstructionMs:null,callbackOutcomeRttMs:null,providerActualTokens:null,
      codexErrorLayers:"keep normalized exec outcome and returned inner MCP error separately"}};
}
export async function validateBatchPlan(plan,{snapshot=sourceSnapshot,evidenceRoot}={}){
  assert.equal(plan.schema,"cindy-cde-pinned-batch-v1");assert.equal(plan.root,root);
  // The caller supplies the evidence root; pinned JSON cannot change the output boundary.
  const expected=await buildBatchPlan({sdk:plan.sdk,out:plan.out,only:plan.selection,snapshot,evidenceRoot});
  assert.deepEqual(plan,expected,"Plan/source/prerequisite drift; generate and review a new plan");
  return true;
}
const identityKeys=new Set(["id","pid","callId","rpcId","requestId","requestIdentity","requestSequence","responseId",
  "returnedResponseId","toolUseId","nativeToolUseId","modelCallId","threadId","turnId","startupTraceId","generation"]);
function identities(value,at="$",rows=[]){
  if(!value||typeof value!=="object"||rows.length>=10000)return rows;
  for(const [key,item] of Object.entries(value)){
    if(identityKeys.has(key) && ["string","number"].includes(typeof item))rows.push({field:at+"."+key,key,value:item});
    if(item && typeof item==="object")identities(item,at+"."+key,rows);
  }
  return rows;
}
function unit(identity,domain,terminal,isError,cancelled,extra={}){
  return {identity,domain,observedTerminal:terminal ?? null,observedIsError:typeof isError==="boolean"?isError:null,
    observedCancelled:typeof cancelled==="boolean"?cancelled:null,...extra};
}
async function summarize(slot,report){
  const units=[],nestedIdentityReceipts=[];
  if(slot.family.startsWith("sdk-")){
    for(const sample of report.samples ?? []){
      assert(typeof sample.path==="string");
      const file=path.resolve(slot.resultDirectory,sample.path);
      assert(inside(slot.resultDirectory,file),"Sample escaped result directory");
      const row=JSON.parse(await readFile(file,"utf8"));
      nestedIdentityReceipts.push(...identities(row).map(receipt=>({artifact:sample.path,...receipt})));
      const accepted=["accepted-by-fixture","append-and-read-verified"].includes(row.terminal);
      units.push(unit(row.id ?? row.entryId ?? sample.path,"sdk-load",row.terminal,
        row.terminal==="error"?true:accepted?false:null,false,{pid:row.pid ?? null,subprocessCode:sample.code ?? null,artifact:sample.path,
          load:{target:row.target ?? null,toolBytes:row.toolBytes ?? null,inputBytes:row.inputBytes ?? null,
            inputMessages:row.inputMessages ?? null,sourceSha256:row.sourceSha256 ?? row.sourceMessageSha256 ?? row.toolSha256 ?? null,
            serializedBytes:row.serializedBytes ?? null,serializedSha256:row.serializedSha256 ?? null}}));
    }
  }else if(slot.family==="host-stdio"){
    for(const descriptor of report.runs ?? []){
      const file=path.resolve(slot.resultDirectory,descriptor.file);assert(inside(slot.resultDirectory,file));
      const row=JSON.parse(await readFile(file,"utf8"));
      nestedIdentityReceipts.push(...identities(row).map(receipt=>({artifact:descriptor.file,...receipt})));
      for(const call of row.calls ?? [])units.push(unit(call.requestId ?? call.id ?? null,"stdio-tool",call.status,
        call.status==="rpc-error"?true:call.status==="ok"?false:null,call.status==="cancelled",
        {label:call.label ?? null,requestId:call.requestId ?? null,replyId:call.replyId ?? null,serverPid:row.server?.pid ?? null,artifact:descriptor.file}));
    }
  }else if(slot.family.startsWith("native-compaction")){
    for(const profile of report.samples ?? [])for(const c of profile.compactions ?? [])
      units.push(unit(c.rpcId ?? null,"native-compaction",c.outcome,
        c.outcome==="fail"?true:c.outcome==="success"?false:null,c.outcome==="cancel",
        {rpcId:c.rpcId ?? null,ordinal:c.ordinal ?? null,profileIndex:profile.index ?? null}));
  }else{
    const calls=slot.family==="pi-mcp-chain"?(report.samples ?? []).flatMap(s=>s.calls ?? []):report.samples ?? [];
    for(const c of calls){
      const isPi=slot.family==="pi-mcp-chain";
      const inner=isPi?c.returnedToolResult?.is_error:c.fixtureResultIsError;
      units.push(unit(c.callId,"actual-agent-tool",c.terminal?.raw?.status ?? c.terminal?.subtype
        ?? c.events?.find(e=>e.type==="done")?.data?.status,inner,null,{
        scenario:c.scenario,nativeToolUseId:c.nativeToolUseId ?? null,modelCallId:c.modelCallId ?? null,
        normalizedResultIsError:typeof c.normalizedResultIsError==="boolean"?c.normalizedResultIsError:null,
        returnedInnerMcpIsError:typeof c.returnedInnerMcpIsError==="boolean"?c.returnedInnerMcpIsError:null,
        fixtureResultIsError:typeof c.fixtureResultIsError==="boolean"?c.fixtureResultIsError:null,
        normalizedErrorMatchesFixture:c.normalizedErrorMatchesFixture ?? null}));
    }
  }
  return {units,nestedIdentityReceipts,denominators:{observedUnits:units.length,
    explicitFailureUnits:units.filter(u=>u.observedIsError===true).length,
    explicitCancellationUnits:units.filter(u=>u.observedCancelled===true).length,
    unknownErrorUnits:units.filter(u=>u.observedIsError===null).length,
    note:"domains and expected fixture errors remain separate; never a product reliability rate"}};
}
async function rawArtifacts(directory){
  const result=[];
  const skip=new Set(["home","native-home","os-home","vite-cache","work","node_modules"]);
  async function walk(dir){
    for(const entry of await readdir(dir,{withFileTypes:true})){
      const file=path.join(dir,entry.name);
      if(entry.isSymbolicLink())continue;
      if(entry.isDirectory()){if(!skip.has(entry.name))await walk(file);}
      else if(entry.isFile() && /\.(json|jsonl)$/.test(entry.name))result.push({
        path:path.relative(directory,file).replaceAll("\\","/"),sha256:await hash(file)});
    }
  }
  await walk(directory);return result;
}
export async function executeProfile(slot){
  const stdout=createWriteStream(path.join(path.dirname(slot.resultDirectory),"stdout.log"),{flags:"wx"});
  const stderr=createWriteStream(path.join(path.dirname(slot.resultDirectory),"stderr.log"),{flags:"wx"});
  const logging=Promise.allSettled([finished(stdout),finished(stderr)]);
  let result;
  try{
    result=await new Promise(resolve=>{
      const child=spawn(slot.executable,slot.args,{cwd:slot.cwd,windowsHide:true,stdio:["ignore","pipe","pipe"]});
      child.stdout.pipe(stdout);child.stderr.pipe(stderr);
      child.once("error",error=>resolve({code:null,signal:null,pid:child.pid ?? null,error:error.message}));
      child.once("close",(code,signal)=>resolve({code,signal,pid:child.pid ?? null}));
    });
  }finally{
    for(const stream of [stdout,stderr])if(!stream.writableEnded)stream.end();
    const results=await logging;
    const failure=results.find(r=>r.status==="rejected");
    if(failure)result={...result,logError:String(failure.reason?.message ?? failure.reason)};
  }
  return result;
}
export async function runBatchPlan(plan,{executeSlot=executeProfile,shouldStop=()=>false,snapshot=sourceSnapshot,evidenceRoot}={}){
  await validateBatchPlan(plan,{snapshot,evidenceRoot});
  await mkdir(plan.out); // Exclusive, nonrecursive: EEXIST includes files and symlinks.
  const planBytes=JSON.stringify(plan,null,2);
  await writeFile(path.join(plan.out,"plan.json"),planBytes,{flag:"wx"});
  const batch={schema:"cindy-cde-pinned-batch-result-v1",planSha256:sha(planBytes),selection:plan.selection,
    status:"running",quantitativeAcceptance:"not-reviewed",startedUtc:new Date().toISOString(),runs:[],
    boundaries:plan.conditions,sourceBefore:plan.sources,sourceAfter:null};
  const save=()=>writeFile(path.join(plan.out,"batch.json"),JSON.stringify(batch,null,2));
  await save();
  for(const slot of plan.slots){
    if(slot.state==="not-runnable"){batch.runs.push({...slot,state:"not-runnable",reportSha256:null});continue;}
    if(shouldStop()){batch.runs.push({...slot,state:"not-dispatched-interrupted",reportSha256:null});continue;}
    const row={id:slot.id,family:slot.family,role:slot.role,resultDirectory:slot.resultDirectory,sourceLevel:slot.sourceLevel,
      dispatchAttempted:false,process:null,state:"dispatching",reportSha256:null,artifacts:[],identityReceipts:[],operationSummary:null};
    batch.runs.push(row);await save();
    try{
      assert(!await exists(slot.resultDirectory),"Refuse existing profile result directory");
      await mkdir(path.dirname(slot.resultDirectory),{recursive:true});
      row.dispatchedUtc=new Date().toISOString();
      row.dispatchAttempted=true;
      row.process=await executeSlot(slot);
      const reportBytes=await readFile(slot.report);
      row.reportSha256=sha(reportBytes);
      const report=JSON.parse(reportBytes.toString("utf8"));
      row.artifacts=await rawArtifacts(slot.resultDirectory);
      row.identityReceipts=identities(report).map(identity=>({artifact:"report.json",...identity}));
      row.operationSummary=await summarize(slot,report);
      row.identityReceipts.push(...row.operationSummary.nestedIdentityReceipts);
      row.identityScope="per profile/artifact/field path; raw IDs may repeat across independent profiles";
      // Preserve process failures even if a partial report exists; expected fixture errors are not process failures.
      const innerCodes=(report.samples ?? []).filter(s=>typeof s.code==="number").map(s=>s.code);
      row.state=row.process.code===0 && !row.process.signal && !row.process.logError && report.passed!==false
        && innerCodes.every(code=>code===0)?"collected":"failed";
    }catch(error){row.state="failed";row.error={name:error.name,message:error.message};}
    row.finishedUtc=new Date().toISOString();await save();
  }
  batch.sourceAfter=await snapshot(plan.sdk);
  batch.sourceUnchanged=JSON.stringify(batch.sourceBefore)===JSON.stringify(batch.sourceAfter);
  const attempted=batch.runs.filter(r=>r.dispatchAttempted===true);
  batch.denominators={plannedProfiles:plan.slots.filter(s=>s.state==="planned").length,
    dispatchedProfiles:attempted.length,processesStarted:attempted.filter(r=>typeof r.process?.pid==="number").length,
    blockedBeforeDispatch:batch.runs.filter(r=>r.state==="failed" && !r.dispatchAttempted).length,collectedProfiles:attempted.filter(r=>r.state==="collected").length,
    failedProfiles:attempted.filter(r=>r.state==="failed").length,
    interruptedBeforeDispatch:batch.runs.filter(r=>r.state==="not-dispatched-interrupted").length,
    notRunnable:batch.runs.filter(r=>r.state==="not-runnable").length,
    measuredCollected:attempted.filter(r=>r.role!=="warmup" && r.state==="collected").length};
  batch.denominators.measuredUsableBySourceCheck=batch.sourceUnchanged?batch.denominators.measuredCollected:null;
  batch.status=!batch.sourceUnchanged?"source-drift-invalid":(batch.denominators.failedProfiles || batch.denominators.blockedBeforeDispatch)?"completed-with-failures":
    batch.denominators.interruptedBeforeDispatch?"interrupted":"collected-not-accepted";
  batch.finishedUtc=new Date().toISOString();await save();return batch;
}
/** Offline repair of summary metadata only. No subprocess, clock or metric is sampled. */
export async function rebuildSummaries(batchDirectory,newOutput,{evidenceRoot=defaultEvidenceRoot}={}){
  const base=path.resolve(batchDirectory),out=path.resolve(newOutput),raw=path.resolve(evidenceRoot);
  assert(inside(raw,base) && inside(raw,out) && !inside(base,out) && base!==out);
  const sourceFile=path.join(base,"batch.json"),sourceSha256=await hash(sourceFile);
  const batch=JSON.parse(await readFile(sourceFile,"utf8"));
  await mkdir(out);
  const review={purpose:"offline-summary-rebuild",newMeasurementsRun:0,agentsStarted:0,
    sourceBatchSha256:sourceSha256,summarySourceSha256:await hash(fileURLToPath(import.meta.url)),runs:[]};
  const affected=new Set(["host-stdio","native-compaction","native-compaction-sequence"]);
  for(const run of batch.runs){
    if(!affected.has(run.family) || run.state!=="collected")continue;
    const directory=path.resolve(run.resultDirectory);assert(inside(base,directory));
    const reportFile=path.join(directory,"report.json");assert.equal(await hash(reportFile),run.reportSha256);
    for(const artifact of run.artifacts){
      const file=path.resolve(directory,artifact.path);assert(inside(directory,file));
      assert.equal(await hash(file),artifact.sha256);
    }
    const summary=await summarize({family:run.family,resultDirectory:directory},JSON.parse(await readFile(reportFile,"utf8")));
    assert.equal(summary.units.length,run.operationSummary.units.length);
    for(let i=0;i<summary.units.length;i++)for(const key of ["domain","observedTerminal","observedIsError","observedCancelled"]){
      assert.deepEqual(summary.units[i][key],run.operationSummary.units[i][key],"Outcome must not change in an identity-only repair");
    }
    review.runs.push({sourceRunId:run.id,role:run.role,sourceReportSha256:run.reportSha256,
      oldIdentities:run.operationSummary.units.map(u=>u.identity),operationSummary:summary});
  }
  assert.equal(await hash(sourceFile),sourceSha256);review.originalBatchUnchanged=true;
  await writeFile(path.join(out,"summary-rebuild.json"),JSON.stringify(review,null,2),{flag:"wx"});
  return review;
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [mode,a,b,...rest]=process.argv.slice(2);
  if(mode==="--rebuild-summary"){
    assert(a&&b&&!rest.length,"--rebuild-summary EXISTING_BATCH NEW_OUTPUT");
    const result=await rebuildSummaries(a,b);
    console.log(JSON.stringify({sourceProfiles:result.runs.length,newMeasurementsRun:0,agentsStarted:0}));
  }else if(mode==="--plan"){
    assert(a&&b && rest.every(s=>s.startsWith("--only=")) && rest.length<=1,
      "--plan SDK_ROOT NEW_OUTPUT [--only=family,family]");
    console.log(JSON.stringify(await buildBatchPlan({sdk:a,out:b,only:rest[0]?.slice(7).split(",")}),null,2));
  }else{
    assert(mode==="--run" && a && !b,"--run PINNED_PLAN_JSON");
    let stop=false;
    const requestStop=()=>{stop=true;process.stderr.write("Stopping after current profile cleanup; remaining profiles will not dispatch.\n");};
    process.on("SIGINT",requestStop);process.on("SIGTERM",requestStop);
    try{
      const batch=await runBatchPlan(JSON.parse(await readFile(a,"utf8")),{shouldStop:()=>stop});
      console.log(JSON.stringify({status:batch.status,denominators:batch.denominators}));
      if(batch.status!=="collected-not-accepted")process.exitCode=1;
    }finally{process.off("SIGINT",requestStop);process.off("SIGTERM",requestStop);}
  }
}
