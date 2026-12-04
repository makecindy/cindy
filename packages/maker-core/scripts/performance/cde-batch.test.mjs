// Runner integration: real plan/ledger/filesystem and a tiny Node subprocess, never Agent benchmarks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, access, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildBatchPlan, runBatchPlan, executeProfile, rebuildSummaries } from "./cde-batch.mjs";
const repo=path.resolve(fileURLToPath(new URL("../../../..",import.meta.url)));
const hash=value=>createHash("sha256").update(value).digest("hex");
async function fixture(t){
  const tempRoot=path.resolve(tmpdir());
  const dir=await mkdtemp(path.join(tempRoot,"cindy-cde-batch-test-"));
  t.after(async()=>{
    assert.equal(path.dirname(dir),tempRoot);
    assert(path.basename(dir).startsWith("cindy-cde-batch-test-"));
    await rm(dir,{recursive:true,force:true});
  });
  const sdk=path.join(dir,"sdk");await mkdir(sdk);
  const packageFile=path.join(sdk,"package.json");await writeFile(packageFile,'{"version":"0.85.1"}');
  const snapshot=async()=>({[packageFile]:hash(await readFile(packageFile))});
  return {dir,evidenceRoot:dir,sdk,packageFile,snapshot,out:path.join(dir,"output")};
}
async function fakeReport(slot,{code=0,missing=false}={}){
  await mkdir(slot.resultDirectory);
  if(!missing)await writeFile(slot.report,JSON.stringify({passed:code===0,samples:[
    {callId:"same-scoped-id",scenario:"success",nativeToolUseId:"native-a",modelCallId:"model-a",terminal:{raw:{status:"completed"}},
      fixtureResultIsError:false,returnedInnerMcpIsError:false,normalizedResultIsError:false,normalizedErrorMatchesFixture:true},
    {callId:"same-scoped-error",scenario:"failure",nativeToolUseId:"native-b",modelCallId:"model-b",terminal:{raw:{status:"completed"}},
      fixtureResultIsError:true,returnedInnerMcpIsError:true,normalizedResultIsError:false,normalizedErrorMatchesFixture:false},
  ]}));
  return {code,signal:null,pid:9000+slot.index};
}
test("plan keeps 36 runnable profiles, 8 contract-only slots and 12 unsupported full S3 slots without dispatch",async t=>{
  const f=await fixture(t);const plan=await buildBatchPlan(f);
  assert.equal(plan.slots.filter(s=>s.state==="planned").length,36);
  assert.equal(plan.slots.filter(s=>s.state==="not-runnable").length,8);
  assert.equal(plan.engineSlots.filter(s=>s.state==="not-runnable").length,12);
  assert.equal(plan.engineSlots.filter(s=>s.state==="planned-reference").length,12);
  assert.equal(new Set(plan.slots.map(s=>s.resultDirectory)).size,44);
  await assert.rejects(access(f.out));
  for(const family of new Set(plan.slots.map(s=>s.family))){
    const slots=plan.slots.filter(s=>s.family===family);
    assert.deepEqual(slots.map(s=>s.role),["warmup","measured-1","measured-2","measured-3"]);
    assert.equal(new Set(slots.map(s=>JSON.stringify(s.args.map(a=>a===s.resultDirectory?"<output>":a)))).size,1);
  }
  // PR #15474: the injected test root still rejects a sibling destination.
  const sibling=path.join(path.dirname(f.dir),path.basename(f.dir)+"-outside");
  await assert.rejects(buildBatchPlan({...f,out:sibling}),/child of the performance evidence root/);
  await assert.rejects(buildBatchPlan({...f,only:["unknown"]}));
  await assert.rejects(buildBatchPlan({...f,only:["host-stdio","host-stdio"]}));
});
test("batch retains partial/missing failures, raw hashes and independent inner MCP error evidence",async t=>{
  const f=await fixture(t);const plan=await buildBatchPlan({...f,only:["codex-native-stdio"]});
  const seen=[];
  const batch=await runBatchPlan(plan,{snapshot:f.snapshot,evidenceRoot:f.evidenceRoot,executeSlot:async slot=>{
    seen.push(slot.resultDirectory);
    return fakeReport(slot,{code:slot.index===1?1:0,missing:slot.index===2});
  }});
  assert.equal(new Set(seen).size,4);assert.equal(batch.status,"completed-with-failures");
  assert.equal(batch.denominators.dispatchedProfiles,4);assert.equal(batch.denominators.failedProfiles,2);
  assert.equal(batch.denominators.collectedProfiles,2);assert.equal(batch.denominators.measuredCollected,1);
  assert(batch.runs[1].reportSha256);assert.equal(batch.runs[2].reportSha256,null);
  for(const run of [batch.runs[0],batch.runs[3]]){
    assert.equal(run.reportSha256,hash(await readFile(path.join(run.resultDirectory,"report.json"))));
    assert.equal(run.operationSummary.denominators.explicitFailureUnits,1);
    const failed=run.operationSummary.units[1];assert.equal(failed.observedIsError,true);
    assert.equal(failed.normalizedResultIsError,false);assert.equal(failed.returnedInnerMcpIsError,true);
  }
  let calls=0;
  await assert.rejects(runBatchPlan(plan,{snapshot:f.snapshot,evidenceRoot:f.evidenceRoot,executeSlot:async()=>{calls++;}}),/already exists/);
  assert.equal(calls,0);
});
test("pinned command tampering is rejected before creating output or dispatching",async t=>{
  const f=await fixture(t);const plan=await buildBatchPlan({...f,only:["claude-native-stdio"]});
  let calls=0;
  const attempt={snapshot:f.snapshot,executeSlot:async()=>{calls++;}};
  await assert.rejects(runBatchPlan({...plan,evidenceRoot:f.evidenceRoot},attempt),/child of the performance evidence root/);
  plan.slots[0].args.push("--unexpected");
  await assert.rejects(runBatchPlan(plan,{...attempt,evidenceRoot:f.evidenceRoot}),/drift/);
  assert.equal(calls,0);await assert.rejects(access(f.out));
});
test("stop between profiles keeps undispatched slots and warmup outside measured denominator",async t=>{
  const f=await fixture(t);const plan=await buildBatchPlan({...f,only:["codex-native-stdio"]});
  let calls=0;
  const batch=await runBatchPlan(plan,{snapshot:f.snapshot,evidenceRoot:f.evidenceRoot,shouldStop:()=>calls>0,executeSlot:async slot=>{
    calls++;return fakeReport(slot);
  }});
  assert.equal(batch.status,"interrupted");assert.equal(calls,1);
  assert.equal(batch.denominators.interruptedBeforeDispatch,3);
  assert.equal(batch.denominators.measuredCollected,0);
});
test("source drift invalidates the batch without relabeling raw profile outcomes",async t=>{
  const f=await fixture(t);const plan=await buildBatchPlan({...f,only:["codex-native-stdio"]});
  const batch=await runBatchPlan(plan,{snapshot:f.snapshot,evidenceRoot:f.evidenceRoot,executeSlot:async slot=>{
    const result=await fakeReport(slot);await writeFile(f.packageFile,'{"version":"0.85.1","changed":true}');return result;
  }});
  assert.equal(batch.status,"source-drift-invalid");assert.equal(batch.sourceUnchanged,false);
  assert.equal(batch.denominators.collectedProfiles,4);assert.notDeepEqual(batch.sourceBefore,batch.sourceAfter);
});
test("real subprocess executor preserves PID, exit status and flushed stdout/stderr without Agents",async t=>{
  const f=await fixture(t);const resultDirectory=path.join(f.dir,"executor","result");
  await mkdir(path.dirname(resultDirectory));
  const program='const fs=require("node:fs");fs.mkdirSync(process.argv[1]);fs.writeFileSync(process.argv[1]+"/report.json",JSON.stringify({pid:process.pid}));process.stdout.write("fixture-stdout");process.stderr.write("fixture-stderr");';
  const result=await executeProfile({executable:process.execPath,args:["-e",program,resultDirectory],cwd:repo,resultDirectory});
  assert.equal(result.code,0);assert.equal(result.signal,null);
  assert.notEqual(result.pid,process.pid);
  assert.equal(JSON.parse(await readFile(path.join(resultDirectory,"report.json"),"utf8")).pid,result.pid);
  assert.equal(await readFile(path.join(f.dir,"executor","stdout.log"),"utf8"),"fixture-stdout");
  assert.equal(await readFile(path.join(f.dir,"executor","stderr.log"),"utf8"),"fixture-stderr");
});


test("SDK child sample identities and actual load receipts retain artifact scope",async t=>{
  const f=await fixture(t);const plan=await buildBatchPlan({...f,only:["sdk-preparation"]});
  const batch=await runBatchPlan(plan,{snapshot:f.snapshot,evidenceRoot:f.evidenceRoot,executeSlot:async slot=>{
    await mkdir(path.join(slot.resultDirectory,"load"),{recursive:true});
    await writeFile(slot.report,JSON.stringify({samples:[{path:"load/sample.json",code:0,target:10000}]}));
    await writeFile(path.join(slot.resultDirectory,"load/sample.json"),JSON.stringify({
      id:"scoped-request",pid:8000+slot.index,terminal:"accepted-by-fixture",inputBytes:40000,inputMessages:20,
      sourceSha256:["fixed-corpus-sha"],serializedBytes:42000,serializedSha256:"wire-sha",
      calls:[{requestId:"same-native-id"}],
    }));
    return {pid:7000+slot.index,code:0,signal:null};
  }});
  assert.equal(batch.status,"collected-not-accepted");
  assert.equal(batch.denominators.measuredCollected,3);
  for(const run of batch.runs){
    assert.equal(run.operationSummary.units[0].load.inputBytes,40000);
    assert.deepEqual(run.operationSummary.units[0].load.sourceSha256,["fixed-corpus-sha"]);
    assert(run.identityReceipts.some(r=>r.artifact==="load/sample.json" && r.key==="requestId" && r.value==="same-native-id"));
  }
});
test("contract-only slots retain null values and never call the executor",async t=>{
  const f=await fixture(t);const plan=await buildBatchPlan({...f,only:["tool-identity-contracts"]});
  let calls=0;
  const batch=await runBatchPlan(plan,{snapshot:f.snapshot,evidenceRoot:f.evidenceRoot,executeSlot:async()=>{calls++;}});
  assert.equal(calls,0);assert.equal(batch.denominators.notRunnable,4);
  assert.equal(batch.denominators.dispatchedProfiles,0);
  assert(batch.runs.every(r=>r.state==="not-runnable" && r.reportSha256===null && r.observedValue===null));
});

test("offline summary repair uses real RPC identities without changing raw outcomes or source SHA",async t=>{
  const f=await fixture(t),base=path.join(f.dir,"source"),out=path.join(f.dir,"rebuilt");await mkdir(base);
  const runs=[];
  for(const family of ["host-stdio","native-compaction"]){
    const dir=path.join(base,family);await mkdir(dir);
    let report,units,artifacts=[];
    if(family==="host-stdio"){
      const sample={server:{pid:55},calls:[{label:"first",requestId:12,replyId:12,status:"ok"}]};
      await writeFile(path.join(dir,"sample.json"),JSON.stringify(sample));
      report={runs:[{file:"sample.json"}]};
      units=[{identity:"first",domain:"stdio-tool",observedTerminal:"ok",observedIsError:false,observedCancelled:false}];
      artifacts.push({path:"sample.json",sha256:hash(await readFile(path.join(dir,"sample.json")))});
    }else{
      report={samples:[{index:0,compactions:[{ordinal:1,rpcId:"4",outcome:"success"}]}]};
      units=[{identity:null,domain:"native-compaction",observedTerminal:"success",observedIsError:false,observedCancelled:false}];
    }
    await writeFile(path.join(dir,"report.json"),JSON.stringify(report));
    const digest=hash(await readFile(path.join(dir,"report.json")));artifacts.push({path:"report.json",sha256:digest});
    runs.push({id:family+"/measured-1",family,role:"measured-1",state:"collected",resultDirectory:dir,
      reportSha256:digest,artifacts,operationSummary:{units}});
  }
  await writeFile(path.join(base,"batch.json"),JSON.stringify({runs}));
  const before=hash(await readFile(path.join(base,"batch.json")));
  const result=await rebuildSummaries(base,out,{evidenceRoot:f.evidenceRoot});
  assert.equal(result.newMeasurementsRun,0);assert.equal(result.agentsStarted,0);
  assert.equal(result.runs[0].operationSummary.units[0].identity,12);
  assert.equal(result.runs[1].operationSummary.units[0].identity,"4");
  assert.equal(result.runs[1].operationSummary.units[0].ordinal,1);
  assert.equal(hash(await readFile(path.join(base,"batch.json"))),before);
  assert.equal(result.sourceBatchSha256,before);
  await assert.rejects(rebuildSummaries(base,out,{evidenceRoot:f.evidenceRoot}),/EEXIST/);
});
