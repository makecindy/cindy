// Contract clauses6/9/10: actual interpreter entry must reject absent/misowned/partial proof.
// Existing suite tests do not distinguish the four workload ledgers or physical JSONL refs.
// Unit protocol tier: isolated temp originals and fake budget clock; these are not client coverage.
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';
import {planWorkloads,workloadWindows,bindWorkloadEventSubset} from './workload-plan.mjs';
import {assessLocalCandidateJoint} from './workload-acceptance.mjs';
import {withDelivery,readDeliveries} from '../suite-deliveries.mjs';
import {registeredCollect} from '../suite.mjs';
import {writeObservationIndex} from '../collection-observations.mjs';
import {collectStandaloneSdk,buildWorkloadSdkIndex,auditWorkloadOutput} from './workload-index.mjs';
import {actionReceipt,encodeActionReferences,decodeActionReferences,safeWorkloadReason} from './workload-contract.mjs';
import {mapDesktopObservations,retainDesktopGenerationProofs} from './desktop-workload-evidence.mjs';
import {readWorkloadFieldAuthority,resolveWorkloadEvidence,analysisV2Evidence,assessWorkloadAction,assessJourneyEvidence,assessWorkloadCleanup,assessWorkloadRecovery,createWorkloadEvidenceSession} from './workload-evidence.mjs';
import {runWorkloadBatch,collectWorkloadScene,finalizeWorkloadRun,validateAccountWorkloadProfile,finalizeSharedDesktopRuntime} from './workload-runner.mjs';
const identity={runId:'run',operationId:'product-op',attemptId:'product-attempt',processInstanceId:'product-process'};
const raw={...identity,ownerId:'product-owner',confirmed:true,activityCount:1,outcome:'success',released:true};
const expected={pointId:'engine-tool-result',required:true,fields:['duration','resultTextBytes','outcome'],roles:['main'],clockPrefixes:['monotonic:'],associationScope:'operation'};
const journey={id:'proof',driver:'engine',expectedSdk:[expected],defaultStep:{requiredIdentity:Object.keys(identity),terminalRequired:true,activityRequired:true}};
async function save(root,name,value,extra={}){const bytes=typeof value==='string'?value:JSON.stringify(value);await writeFile(path.join(root,name),bytes);return {uri:name,sha256:createHash('sha256').update(bytes).digest('hex'),locator:{kind:'json',pointer:''},runId:identity.runId,operationId:identity.operationId,attemptId:identity.attemptId,...extra};}
async function fixture(root){
 const ref=await save(root,'product.json',raw),activity={...ref,confirmation:{kind:'tool-completed',confirmedPointer:'/confirmed',countPointer:'/activityCount'}},terminal={...ref,confirmation:{kind:'product-terminal',confirmedPointer:'/confirmed',outcomePointer:'/outcome'}};
 const event={schemaVersion:'collection-v1',eventName:'tool.result',capability:'D12',source:'engine',...identity,processRole:'main',clockDomain:'monotonic:product-process',monotonicMs:2,wallClockAnchor:{unixMs:0,monotonicMs:0,uncertaintyMs:null},sequence:1,attributes:{sequenceScope:'engine',outcome:'completed'},measurements:[{name:'duration',value:2,unit:'ms',status:'collected'},{name:'resultTextBytes',value:4,unit:'bytes',status:'collected'}],quality:{status:'collected',tier:'fixture'}};
 const sdk=await save(root,'sdk.jsonl','\n'+JSON.stringify(event)+'\n',{locator:{kind:'jsonl',line:2,pointer:''}});
 const action=actionReceipt({driverActionId:'driver-action',kind:'project-read',productOutcome:'success',activityCount:1,triggerObserved:true,identity,identityEvidence:[ref],evidenceRefs:[activity],terminal:{confirmed:true,evidenceRefs:[terminal]},observations:[{pointId:expected.pointId,status:'collected',evidenceRefs:[sdk]}],tier:'fixture'},{runId:'run'});
 return {ref,activity,terminal,sdk,event,action};
}
const inTemp=async fn=>{const root=await mkdtemp(path.join(os.tmpdir(),'cindy-workload-proof-'));try{return await fn(root);}finally{await rm(root,{recursive:true,force:true});}};
test('plan binds exact variants, all warmups and long-tail total dataset without clamping',async()=>{
 const plan=await planWorkloads({profile:'representative-first',journeys:['engine-project'],variants:[{engine:'pi',route:'direct',mode:'ordinary'},{engine:'codex',route:'proxy',mode:'buddy'}]});
 const windows=[...workloadWindows(plan)],warm=windows.filter(w=>w.phase==='warmup');assert.equal(warm.length,2);assert.deepEqual(warm.map(w=>w.variant),plan.config.variants);
 const h=plan.config.dataset.history;assert.equal(h.rowsPerSession.reduce((a,b)=>a+b,0),h.totalRows);assert.equal(h.rowsPerSession[0],5000);assert.equal(h.sessionCount,24);
 for(const input of [{parameters:{turns:2}},{parameters:{historyRows:140001}},{parameters:{historySessions:1001}},{variants:[{engine:'unknown',route:'direct',mode:'ordinary'}]}])await assert.rejects(planWorkloads(input));
 const long=await planWorkloads({profile:'soak-24h'});assert.equal(long.config.parameters.durationMs,86400000);assert.equal(long.config.parameters.reuseMode,'persistent');assert.equal(long.coverage.find(c=>c.capability==='D13').currentTrigger,'not-executed');
});

test('entry observation budget is bounded and only entry execution must confirm it',()=>inTemp(async root=>{
 assert.equal((await planWorkloads()).config.parameters.entryObservationMs,0);
 for(const value of [-1,60001,0.5])await assert.rejects(planWorkloads({parameters:{entryObservationMs:value}}),/entryObservationMs/);
 for(const [id,actual,missing]of [['desktop-entry',30000,false],['desktop-entry',0,true],['desktop-history',undefined,false]]){
  const plan=await planWorkloads({adapter:'isolated-native',journeys:[id],parameters:{entryObservationMs:30000,durationMs:270000,stepTimeoutMs:60000}}),out=path.join(root,id+'-'+String(actual));await mkdir(out);
  const window={phase:'measured',variant:plan.config.variants[0],parameters:plan.config.parameters};
  const parameters={...plan.config.parameters,entryObservationMs:actual};
  const state={runId:'run',gaps:[],cleanup:[],handoff:{complete:false,windows:[]},windows:[{id:'w',status:'executed',receipt:{journey:plan.journeys[0],window,actions:[],cleanup:[],failures:[],execution:{requestedVariant:window.variant,actualVariant:{...window.variant,engine:null,route:null},parameters}}}]};
  await finalizeWorkloadRun({out,state,plan});const ledger=JSON.parse(await readFile(path.join(out,'workload-ledgers.json'),'utf8'));
  assert.equal(ledger.analyzability.gaps.some(g=>g.kind==='executed-entry-observation-unconfirmed'),missing);
 }
}));
test('raw byte hash and physical JSONL line are required; analysis adaptation resolves root and keeps null identity explicit',()=>inTemp(async root=>{
 const f=await fixture(root);assert.equal((await resolveWorkloadEvidence(root,f.sdk)).selected.eventName,'tool.result');
 await assert.rejects(resolveWorkloadEvidence(root,{...f.sdk,locator:{...f.sdk.locator,line:1}}));
 await assert.rejects(resolveWorkloadEvidence(root,{...f.sdk,sha256:'0'.repeat(64)}),/hash/);
 const adapted=await analysisV2Evidence(root,f.sdk);assert.match(adapted.evidence.uri,/^file:\/\//);assert.equal(adapted.evidence.locator.line,2);
 assert.equal((await analysisV2Evidence(root,{...f.sdk,attemptId:null})).evidence,null);
}));
test('journey aggregate accepts distinct step evidence without demanding every point per action; fixtures never claim real client',()=>inTemp(async root=>{
 const f=await fixture(root),first=await assessWorkloadAction({root,action:f.action,journey,runId:'run'});
 assert.equal(first.analyzability.complete,true);assert.equal(first.analyzability.realClient,false);
 const second=await assessWorkloadAction({root,action:{...f.action,observations:[]},journey,runId:'run'});assert.equal(second.analyzability.complete,true);
 assert.equal((await assessJourneyEvidence({root,journey,actions:[first,second],runId:'run'})).complete,true);
 assert.equal((await assessJourneyEvidence({root,journey,actions:[second],runId:'run'})).complete,false);
 const ui=await assessWorkloadAction({root,action:{...f.action,identity:{...identity,attemptId:null}},journey:{...journey,defaultStep:{...journey.defaultStep,requiredIdentity:['runId','operationId','processInstanceId']}},runId:'run'});
 assert.equal(ui.analyzability.gaps.some(g=>g.field==='attemptId'),false);
}));
test('zero or identity-only raw activity and another owner cannot prove a claimed action',()=>inTemp(async root=>{
 const f=await fixture(root);
 for(const [name,row]of [['zero',{...raw,activityCount:0}],['identity-only',identity],['wrong-owner',{...raw,processInstanceId:'different-owner'}]]){
  const ref=await save(root,name+'.json',row,{confirmation:f.activity.confirmation});
  const judged=await assessWorkloadAction({root,action:{...f.action,evidenceRefs:[ref]},journey,runId:'run'});
  assert.equal(judged.trigger.proven,false,name);assert.equal(judged.analyzability.complete,false,name);
 }
}));
test('missing terminal, wrong SDK owner, partial fields and driver self-proof all remain incomplete',()=>inTemp(async root=>{
 const f=await fixture(root);
 const noTerminal=await assessWorkloadAction({root,action:{...f.action,terminal:{confirmed:false,evidenceRefs:[]}},journey,runId:'run'});assert.ok(noTerminal.analyzability.gaps.some(g=>g.kind==='terminal-unconfirmed'));
 const wrong=await save(root,'wrong-sdk.json',{...f.event,operationId:'other'});
 const judged=await assessWorkloadAction({root,action:{...f.action,observations:[{pointId:expected.pointId,status:'collected',evidenceRefs:[wrong]}]},journey,runId:'run'});assert.equal(judged.analyzability.complete,false);
 const partial=await save(root,'partial-sdk.json',{...f.event,measurements:[]});
 const partialAction=await assessWorkloadAction({root,action:{...f.action,observations:[{pointId:expected.pointId,status:'collected',evidenceRefs:[partial]}]},journey,runId:'run'});
 assert.equal((await assessJourneyEvidence({root,journey,actions:[partialAction],runId:'run'})).complete,false);
 await mkdir(path.join(root,'workload-ledger'));const self=await save(root,'workload-ledger/actions.jsonl',JSON.stringify(raw),{locator:{kind:'jsonl',line:1,pointer:''}});
 const spoof=await assessWorkloadAction({root,action:{...f.action,identityEvidence:[self]},journey,runId:'run'});assert.ok(spoof.analyzability.gaps.some(g=>g.kind==='driver-ledger-cannot-prove-product'));
 const checks=await save(root,'workload-journey-checks.json',raw,{confirmation:f.activity.confirmation});
 const derived=await assessWorkloadAction({root,action:{...f.action,evidenceRefs:[checks]},journey,runId:'run'});assert.equal(derived.trigger.proven,false);assert.ok(derived.analyzability.gaps.some(g=>g.kind==='driver-ledger-cannot-prove-product'));
}));

test('complete SDK witnesses are order independent, preserve each null sample, and never upgrade partial exports or union fields',()=>inTemp(async root=>{
 const f=await fixture(root);
 const nullRef=await save(root,'null-sample.json',{...f.event,sequence:2,measurements:f.event.measurements.map(m=>m.name==='duration'?{...m,value:null,status:'unavailable',missingReason:'sample-unavailable'}:m)});
 const onlyDuration=await save(root,'duration-only.json',{...f.event,measurements:f.event.measurements.filter(m=>m.name==='duration')});
 const onlyBytes=await save(root,'bytes-only.json',{...f.event,measurements:f.event.measurements.filter(m=>m.name==='resultTextBytes')});
 for(const refs of [[f.sdk,nullRef],[nullRef,f.sdk]]){
  const result=await assessWorkloadAction({root,runId:'run',journey,action:{...f.action,observations:[{pointId:expected.pointId,status:'collected',evidenceRefs:refs}]}});
  assert.equal(result.collection[0].status,'collected');assert.equal(result.collection[0].reason,null);
  assert.equal(result.collection[0].samples.filter(s=>s.status==='partial').length,1);assert.equal(result.collection[0].refs.length,1);
 }
 const split=await assessWorkloadAction({root,runId:'run',journey,action:{...f.action,observations:[{pointId:expected.pointId,status:'collected',evidenceRefs:[onlyDuration,onlyBytes]}]}});
 assert.equal(split.collection[0].status,'partial');assert.equal(split.collection[0].refs.length,0);
 const partial=await assessWorkloadAction({root,runId:'run',journey,action:{...f.action,observations:[{pointId:expected.pointId,status:'partial',reason:'frozen-export-integrity-partial',evidenceRefs:[f.sdk,nullRef]}]}});
 assert.equal(partial.collection[0].status,'partial');assert.equal(partial.collection[0].reason,'frozen-export-integrity-partial');
}));

test('quota UI applicability needs exact actual IPC false and current collector proof; it never becomes collected or waives another point',()=>inTemp(async root=>{
 const buildId='b'.repeat(64),scenarioId='entry:measured',captureWindowId='window';
 const j={id:'desktop-entry',driver:'desktop',expectedSdk:[{pointId:'desktop-quota.refresh-request',required:true,fields:['requests','force','started']}]};
 const rawReceipt={schemaVersion:'cindy-sdk-applicability-v1',kind:'sdk-applicability',confirmed:true,readStatus:'returned',runId:'run',scenarioId,buildId,processInstanceId:'main-instance',captureWindowId,windowBefore:captureWindowId,windowAfter:captureWindowId,pointId:'desktop-quota.refresh-request',surface:'desktop-ui',api:'electronAPI.windowBehavior.getMenubarState',observed:{available:false,enabled:false},platform:'win32',clockDomain:'driver:123',monotonicMs:10,status:'unsupported',reason:'menubar-api-unavailable-on-this-runtime'};
 const collector={collectorId:'desktop-continuous',runId:'run',scenarioId,buildId,processInstanceId:'main-instance',captureWindowId,platform:'win32',effectivePolicy:{enabled:true,capabilities:{},modules:{}}};
 const context={buildId,scenarioId,driverUnchanged:true,authorizedWindows:[{identity:{runId:'run',buildId,scenarioId},captureWindowId,status:'frozen'}]};
 const ownerRef=await save(root,'collector.json',collector,{operationId:null,attemptId:null});
 const evaluate=async(name,change={},extra={})=>{
  const ref=await save(root,name+'.json',{...rawReceipt,...change},{operationId:null,attemptId:null,confirmation:{kind:'sdk-applicability',confirmedPointer:'/confirmed'}});
  const receipt={pointId:j.expectedSdk[0].pointId,scope:'windows-desktop-ui',required:true,status:'unsupported',reason:rawReceipt.reason,evidenceRefs:[ref],identityEvidence:[ownerRef],...extra};
  return assessJourneyEvidence({root,journey:j,actions:[],runId:'run',applicabilityReceipts:[receipt],applicabilityContext:context});
 };
 const accepted=await evaluate('valid');assert.equal(accepted.complete,true);assert.equal(accepted.applicability[0].required,true);assert.equal(accepted.applicability[0].applicable,false);assert.equal(accepted.applicability[0].collected,false);assert.equal(accepted.applicability[0].triggerObserved,false);
 for(const enabled of [false,true]){
  const available=await evaluate('available-'+enabled,{observed:{available:true,enabled},status:'available',reason:null},{status:'available',reason:null});
  assert.equal(available.complete,false);assert.equal(available.applicability[0].applicabilityConfirmed,true);
  assert.equal(available.applicability[0].applicable,true);assert.equal(available.applicability[0].collected,false);assert.equal(available.applicability[0].triggerObserved,false);
  assert.deepEqual(available.gaps.map(g=>g.kind),['required-sdk-evidence-unavailable']);
 }
 for(const [name,change]of [['available',{observed:{available:true,enabled:false}}],['malformed',{observed:{available:false}}],['failed',{confirmed:false}],['ipc-failed',{readStatus:'ipc-failed'}],['wrong-owner',{processInstanceId:'other'}],['wrong-window',{captureWindowId:'old'}],['window-moved',{windowAfter:'next'}],['wrong-run',{runId:'other'}],['wrong-build',{buildId:'other'}],['wrong-platform',{platform:'darwin'}],['old-top-level-api',{api:'electronAPI.getMenubarState'}],['wrong-api',{api:'other'}]])assert.equal((await evaluate(name,change)).complete,false,name);
 const disabledRef=await save(root,'disabled-collector.json',{...collector,effectivePolicy:{enabled:false}},{operationId:null,attemptId:null});assert.equal((await evaluate('disabled',{}, {identityEvidence:[disabledRef]})).complete,false);
 const broken={...ownerRef,sha256:'0'.repeat(64)};assert.equal((await evaluate('hash',{}, {identityEvidence:[broken]})).complete,false);
 const missing=await assessJourneyEvidence({root,journey:j,actions:[],runId:'run',applicabilityContext:context});assert.equal(missing.complete,false);
 const withOther=await assessJourneyEvidence({root,journey:{...j,expectedSdk:[...j.expectedSdk,{pointId:'desktop-resource.sample',required:true}]},actions:[],runId:'run',applicabilityReceipts:[],applicabilityContext:context});assert.ok(withOther.gaps.some(g=>g.pointId==='desktop-resource.sample'));

 // The real collection/finalizer boundaries must preserve the separate receipt;
 // an unsupported UI surface still cannot turn an empty business run into success.
 const plan=await planWorkloads({journeys:['desktop-entry']}),controller=new AbortController();
 const validRef=await save(root,'driver-applicability.json',rawReceipt,{operationId:null,attemptId:null,confirmation:{kind:'sdk-applicability',confirmedPointer:'/confirmed'}});
 const validReceipt={pointId:rawReceipt.pointId,scope:'windows-desktop-ui',required:true,status:'unsupported',reason:rawReceipt.reason,evidenceRefs:[validRef],identityEvidence:[ownerRef]};
 const ctx={out:root,runId:'run',workloadConfig:plan.config,workloadRoot:root,workloadDeadline:Date.now()+10000,workloadAbort:controller,workloadSignal:controller.signal,workloadResources:new Map()};
 const window={phase:'measured',variant:plan.config.variants[0]},scene={id:'entry',workload:{journey:plan.journeys[0],window}};
 const collected=await collectWorkloadScene(scene,ctx,{}, {driver:async()=>({files:[],workload:{applicability:[validReceipt],execution:{}}})});assert.equal(collected.workloadReceipt.applicability.length,1);
 const state={runId:'run',candidateBuild:{asarSha256:buildId},driverUnchanged:true,gaps:[],cleanup:[],handoff:{complete:true,windows:context.authorizedWindows},windows:[{id:'entry',status:'executed',receipt:{...collected.workloadReceipt,actions:[]}}]};
 await finalizeWorkloadRun({out:root,state,plan});const result=JSON.parse(await readFile(path.join(root,'workload-ledgers.json'),'utf8'));
 assert.equal(result.applicability[0].applicabilityConfirmed,true);assert.equal(result.applicability[0].collected,false);assert.equal(result.analyzability.complete,false);
 assert.ok(!result.analyzability.gaps.some(g=>g.kind==='required-sdk-evidence-unavailable'&&g.pointId===rawReceipt.pointId));
 assert.ok(result.analyzability.gaps.some(g=>g.kind==='required-sdk-evidence-unavailable'&&g.pointId==='desktop-resource.sample'));
 assert.equal(JSON.parse((await readFile(path.join(root,result.ledgerPaths.applicability),'utf8')).trim()).observationStatus,'unsupported');
}));
test('journey diagnostics retain partial SDK evidence across earlier missing descriptors without promoting it to collected',()=>inTemp(async root=>{
 const pointId='desktop-db.result-accepted',j={id:'desktop-history',expectedSdk:[{pointId,required:true}]};
 const actions=['missing','partial','missing'].map(status=>({collection:[{pointId,status}]}));
 const assessed=await assessJourneyEvidence({root,journey:j,actions,runId:'run'});
 assert.equal(assessed.complete,false);assert.equal(assessed.gaps[0].status,'partial');assert.deepEqual(assessed.gaps[0].observedStatuses,['missing','partial']);
 const reversed=await assessJourneyEvidence({root,journey:j,actions:[...actions].reverse(),runId:'run'});assert.equal(reversed.gaps[0].status,'partial');
}));
test('clear and cleanup require real confirmation, correct owner/run and explicit residency instead of undefined equality',()=>inTemp(async root=>{
 const f=await fixture(root),clearJourney={...journey,requiresClearConfirmation:true};
 const first=await assessWorkloadAction({root,action:f.action,journey:clearJourney,runId:'run'});
 assert.equal(first.analyzability.complete,true);assert.equal((await assessJourneyEvidence({root,journey:clearJourney,actions:[first],runId:'run'})).complete,false);
 const row={...raw,released:false,requestOnly:true};const ref=await save(root,'requested.json',row,{confirmation:{kind:'owner-release',confirmedPointer:'/confirmed'}});
 const receipt={runId:'run',confirmed:true,ownerId:raw.ownerId,processInstanceId:identity.processInstanceId,released:true,evidenceRefs:[ref]};
 assert.equal((await assessWorkloadCleanup(root,receipt)).complete,false);
 const ok=await save(root,'released.json',{...raw,requestedAt:1,confirmedAt:2,clockDomain:'product-clock'},{confirmation:ref.confirmation});
 assert.equal((await assessWorkloadCleanup(root,{...receipt,evidenceRefs:[ok]})).complete,true);
 assert.equal((await assessWorkloadCleanup(root,{...receipt,runId:'other',evidenceRefs:[ok]})).complete,false);
 const confirmedAction={...first,lifecycle:[{phase:'clear-confirm',ownerId:raw.ownerId,evidenceRefs:[ok]}]};
 assert.equal((await assessJourneyEvidence({root,journey:clearJourney,actions:[confirmedAction],runId:'run'})).complete,true);
}));
test('measured abort leaves partial receipt and cleanup gets a fresh independent grace signal',async t=>inTemp(async root=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const controller=new AbortController();let started;const ready=new Promise(resolve=>started=resolve);let cleanupSignal,freeze=0;
 const ctx={out:root,runId:'run',workloadRoot:root,workloadConfig:{parameters:{stepTimeoutMs:5,cleanupTimeoutMs:20}},workloadDeadline:Date.now()+10000,workloadAbort:controller,workloadSignal:controller.signal,workloadResources:new Map()};
 const scene={id:'abort',workload:{journey,window:{phase:'measured',variant:{engine:'pi',route:'direct',mode:'ordinary'}}}};
 const pending=collectWorkloadScene(scene,ctx,{}, {driver:async({signal,registerCleanup})=>{
  registerCleanup({ownerId:'owned',freeze:async()=>{freeze++;return {frozen:true};},cleanup:async({signal:s})=>{cleanupSignal=s;return {confirmed:false,missingReason:'fixture-no-product'};}});started();
  return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(Error('stopped'),{code:'ABORT_ERR'})),{once:true}));
 }});
 await ready;t.mock.timers.tick(5);const result=await pending;assert.equal(freeze,1);assert.equal(cleanupSignal.aborted,false);assert.equal(result.workloadReceipt.failures.length,1);assert.equal(result.workloadReceipt.cleanup.length,2);
 assert.equal(JSON.parse(await readFile(path.join(root,'workload-ledger/abort/receipt.json'),'utf8')).failures.length,1);t.mock.timers.reset();
}));
// Production collector must retain preparation cost when the driver throws;
// prior abort tests covered cleanup only. Minimal failure: one saved receipt,
// zero business actions. Node protocol integration, no processes or real waits.
test('preparation evidence survives driver failure without inventing successful actions',()=>inTemp(async root=>{
 const ref=await save(root,'preparation.json',{protocol:'natural-resource-settling-v1',status:'sampling-failed'});
 for(const failed of [false,true]){
  const controller=new AbortController(),id=failed?'prep-failed':'prep-complete';
  const ctx={out:root,runId:'run',workloadRoot:root,workloadConfig:{parameters:{stepTimeoutMs:1000,cleanupTimeoutMs:1000}},workloadDeadline:Date.now()+10000,workloadAbort:controller,workloadSignal:controller.signal,workloadResources:new Map()};
  const scene={id,workload:{journey,window:{phase:'measured',variant:{engine:'pi',route:'direct',mode:'ordinary'}}}};
  const result=await collectWorkloadScene(scene,ctx,{}, {driver:async()=>{
   if(failed)throw Object.assign(Error('preparation-failed'),{resourcePreparationEvidenceRefs:[ref],resourceCycleEvidenceRefs:[ref]});
   return {files:[],workload:{execution:{resourcePreparationEvidenceRefs:[ref],resourceCycleEvidenceRefs:[ref]}}};
  }});
  assert.deepEqual(result.workloadReceipt.resourcePreparationEvidenceRefs,[ref]);
  assert.deepEqual(result.workloadReceipt.resourceCycleEvidenceRefs,[ref]);
  assert.equal(result.workloadReceipt.actions.length,0);assert.equal(result.workloadReceipt.failures.length,failed?1:0);
  assert.deepEqual(JSON.parse(await readFile(path.join(root,'workload-ledger',id,'receipt.json'),'utf8')).resourcePreparationEvidenceRefs,[ref]);
  assert.deepEqual(JSON.parse(await readFile(path.join(root,'workload-ledger',id,'receipt.json'),'utf8')).resourceCycleEvidenceRefs,[ref]);
 }
}));

test('failed interaction references survive a thrown driver without adding actions or execution claims',()=>inTemp(async root=>{
 for(const name of ['valid','wrong-run','wrong-build','wrong-scene','changed-source','budget']){
  const dir=path.join(root,name);await mkdir(dir);const controller=new AbortController(),ctx={out:dir,runId:'run',candidateBuild:{asarSha256:'b'.repeat(64)},workloadRoot:dir,workloadConfig:{parameters:{stepTimeoutMs:1000,cleanupTimeoutMs:1000}},workloadDeadline:Date.now()+10000,workloadAbort:controller,workloadSignal:controller.signal,workloadResources:new Map()},scene={id:'concurrent',workload:{journey:{id:'engine-concurrent',driver:'engine'},window:{phase:'measured',variant:{engine:'pi',route:'direct',mode:'ordinary'}}}};
  const raw={protocol:'concurrent-unproven-interaction-v1',runId:name==='wrong-run'?'foreign':'run',buildId:name==='wrong-build'?'foreign':ctx.candidateBuild.asarSha256,scenarioId:name==='wrong-scene'?'foreign':scene.id,captureWindowId:'capture',ownerId:'owner',processInstanceId:'main',roundIndex:3,phase:'before-cancel',reason:'stream-overlap-unproven',cancelDispatched:false};
  const ref=await save(dir,'failed-interaction.json',raw);if(name==='changed-source')await writeFile(path.join(dir,'failed-interaction.json'),'{}');
  const result=await collectWorkloadScene(scene,ctx,{}, {driver:async()=>{throw Object.assign(Error('failed overlap'),{failedInteractionEvidenceRefs:name==='budget'?Array(9).fill(ref):[ref]});}});
  const receipt=result.workloadReceipt;assert.equal(receipt.actions.length,0);assert.equal(receipt.execution,null);assert(receipt.failures.length>0);
  assert.equal(receipt.failedInteractionEvidenceRefs.length,name==='valid'?1:0,name);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir,'workload-ledger/concurrent/receipt.json'),'utf8')).failedInteractionEvidenceRefs,receipt.failedInteractionEvidenceRefs);
 }
}));

test('typed partial entry contract survives only with exact original and failed quota action identity',()=>inTemp(async root=>{
 const cases=['valid','wrong-run','wrong-build','wrong-window','wrong-actions','wrong-process','wrong-capture','wrong-protocol','forged-declaration','changed-original','missing-quota','declaration-only'];
 for(const name of cases){
  const dir=path.join(root,name);await mkdir(dir);const abort=new AbortController(),variant={engine:'pi',route:'direct',mode:'ordinary'};
  const ctx={out:dir,runId:'run',candidateBuild:{asarSha256:'b'.repeat(64)},workloadRoot:dir,workloadConfig:{adapter:'candidate',parameters:{stepTimeoutMs:1000,cleanupTimeoutMs:1000}},workloadDeadline:Date.now()+10000,workloadAbort:abort,workloadSignal:abort.signal,workloadResources:new Map()};
  const scene={id:'entry',workload:{journey:{id:'desktop-entry',driver:'desktop'},window:{phase:'measured',variant}}};
  const result=await collectWorkloadScene(scene,ctx,{}, {driver:async({record})=>{
   const ids=[],quotaRaw={runId:'run',buildId:ctx.candidateBuild.asarSha256,kind:'quota-refresh',processInstanceId:'sdk-main',captureWindowId:'quota-tail',confirmed:false};
   const ref=await save(dir,'quota.json',quotaRaw);
   for(const kind of name==='missing-quota'?['warm-start','ordinary-open']:['warm-start','ordinary-open','quota-refresh']){
    const row=await record({kind,productOutcome:kind==='quota-refresh'?'failure':'success',activityCount:kind==='quota-refresh'?0:1,triggerObserved:kind!=='quota-refresh',identity:{runId:'run',processInstanceId:'sdk-main'},evidenceRefs:kind==='quota-refresh'?[ref]:[]});ids.push(row.driverActionId);
   }
   const raw={schemaVersion:1,runId:'run',journeyId:'desktop-entry',windowId:scene.id,primaryCompleted:true,failedPhase:'quota',buildId:ctx.candidateBuild.asarSha256,processInstanceId:'sdk-main',captureWindowId:'quota-tail',actionIds:ids,execution:{adapter:'candidate',requestedVariant:variant,actualVariant:{engine:null,route:null,mode:'desktop-navigation'},providerBoundary:'not-invoked',parameters:{entryQuotaProtocol:'after-primary-observation-separate-capture-v1'}},applicability:[{status:'available',required:true}]};
   if(name==='wrong-run')raw.runId='other';if(name==='wrong-build')raw.buildId='c'.repeat(64);if(name==='wrong-window')raw.windowId='other';if(name==='wrong-actions')raw.actionIds=['invented'];if(name==='wrong-process')raw.processInstanceId='foreign';if(name==='wrong-capture')raw.captureWindowId='other';if(name==='wrong-protocol')raw.execution.parameters.entryQuotaProtocol='old';
   const evidenceRef=await save(dir,'partial.json',raw),partial={...structuredClone(raw),evidenceRef};
   if(name==='forged-declaration')partial.applicability=[];if(name==='changed-original')await writeFile(path.join(dir,'partial.json'),'{}');if(name==='declaration-only')delete partial.evidenceRef;
   throw Object.assign(Error('primary completed — must not trust exception text'),{partialWorkload:partial});
  }});
  const r=result.workloadReceipt,stored=JSON.parse(await readFile(path.join(dir,'workload-ledger/entry/receipt.json'),'utf8'));
  assert(r.failures.some(f=>f.kind==='driver-failed'));assert.equal(r.cleanup.length,0);assert.deepEqual(result.files,[]);
  if(name==='valid'){assert.equal(r.execution.parameters.entryQuotaProtocol,'after-primary-observation-separate-capture-v1');assert.equal(r.applicability[0].required,true);assert(r.partialWorkloadEvidenceRef);assert.deepEqual(stored.execution,r.execution);assert.deepEqual(stored.applicability,r.applicability);}
  else {assert.equal(r.execution,null,name);assert.equal(r.partialWorkloadEvidenceRef,null,name);assert(r.failures.some(f=>f.kind==='partial-workload-evidence-unproven'),name);}
 }
}));

test('finalization rejects wrong executed variant/parameters and an empty activity run',()=>inTemp(async root=>{
 const plan=await planWorkloads({journeys:['engine-project']}),window={phase:'measured',variant:plan.config.variants[0]};
 const state={runId:'run',gaps:[],cleanup:[],handoff:{complete:true,windows:[]},windows:[{id:'wrong',receipt:{journey:plan.journeys[0],window,actions:[],cleanup:[],failures:[],execution:{requestedVariant:window.variant,actualVariant:{...window.variant,engine:'codex'},parameters:{turns:2}}}}]};
 const result=await finalizeWorkloadRun({out:root,state,plan});assert.equal(result.exitCode,2);const ledger=JSON.parse(await readFile(path.join(root,'workload-ledgers.json'),'utf8'));
 for(const kind of ['executed-variant-mismatch','executed-parameters-unconfirmed','empty-activity-run'])assert.ok(ledger.analyzability.gaps.some(g=>g.kind===kind));assert.equal(ledger.analyzability.realFirstRoundAccepted,false);
}));

// Root review: action labels cannot elevate fixture raw SDK; restore requests are not successful recovery.
test('raw fixture tier cannot be raised by real-client action label',()=>inTemp(async root=>{
 const f=await fixture(root);const judged=await assessWorkloadAction({root,action:{...f.action,tier:'real-client'},journey,runId:'run'});
 assert.equal(judged.analyzability.realClient,false);assert.ok(judged.analyzability.evidenceTiers.includes('fixture'));
}));
test('frozen evidence is scanned once, cache limits are explicit and later mutation is rejected',()=>inTemp(async root=>{
 const f=await fixture(root),session=createWorkloadEvidenceSession(root);
 await resolveWorkloadEvidence(root,f.sdk,session);await resolveWorkloadEvidence(root,f.sdk,session);await analysisV2Evidence(root,f.sdk,session);
 assert.equal(session.cost.files,1);assert.equal(session.cost.cacheHits,2);
 const limited=createWorkloadEvidenceSession(root,{maxEvidenceCacheBytes:1});assert.equal((await resolveWorkloadEvidence(root,f.sdk,limited)).selected.eventName,'tool.result');assert.equal(limited.cost.cachedBytes,0);assert.equal(limited.cost.omittedRecords,0);
 await writeFile(path.join(root,f.sdk.uri),'changed');await assert.rejects(session.verifyUnchanged(),/changed/);
}));
// six01: duplicate frozen copies exhausted offsets before a small product proof. Unit, real reader.
test('identical frozen copies share record budget without trusting their physical signatures',()=>inTemp(async root=>{
 const f=await fixture(root),copy={...f.sdk,uri:'sdk-copy.jsonl'};
 await writeFile(path.join(root,copy.uri),await readFile(path.join(root,f.sdk.uri)));
 const session=createWorkloadEvidenceSession(root,{maxEvidenceRecords:2});
 await session.resolve(f.sdk);await session.resolve(copy);
 assert.equal((await session.resolve(f.ref)).selected.confirmed,true);
 assert.equal(session.cost.records,2);assert.equal(session.cost.omittedRecords,0);
 assert.equal(session.cost.duplicateRecords,1);
 const otherKind=createWorkloadEvidenceSession(root,{maxEvidenceRecords:1});
 const dual=await save(root,'dual.json',raw);
 await otherKind.resolve(dual);
 await assert.rejects(otherKind.resolve({...dual,locator:{kind:'jsonl',line:1,pointer:''}}),/record-budget/);
 assert.equal(otherKind.cost.duplicateFiles,0);
 assert.equal(session.cost.bytesRead>=2*(await readFile(path.join(root,f.sdk.uri))).length,true);
 await writeFile(path.join(root,copy.uri),'changed-copy');
 await assert.rejects(session.resolve(copy),/changed/);
 await assert.rejects(session.verifyUnchanged(),/changed/);
 const extra=await save(root,'extra.json',{different:true});
 await assert.rejects(session.resolve(extra),/record-budget/);
 assert.equal(session.cost.omittedRecords,1);
}));

// Future six-journey runs exceed 50k raw rows: unreferenced rows must not exhaust locator memory.
test('sparse evidence checkpoints read tail physical locators without retaining every row',()=>inTemp(async root=>{
 const text=Array.from({length:300},(_,i)=>i%7===0?'':JSON.stringify({row:i})).join('\n')+'\n';
 const ref=await save(root,'many.jsonl',text,{locator:{kind:'jsonl',line:300,pointer:'/row'}});
 const session=createWorkloadEvidenceSession(root,{maxEvidenceRecords:3,maxEvidenceCacheBytes:1});
 assert.equal((await session.resolve(ref)).selected,299);
 assert.ok(session.cost.records<=3);assert.equal(session.cost.omittedRecords,0);
 let count=0;for await(const row of session.records(ref.uri))count++;
 assert.equal(count,257);assert.equal(session.cost.uniqueParsedRecords,257);
 const cached=createWorkloadEvidenceSession(root,{maxEvidenceRecords:3});
 await cached.resolve(ref);const bytesRead=cached.cost.bytesRead;
 assert.equal((await cached.resolve({...ref,locator:{...ref.locator,line:299}})).selected,298);
 assert.equal(cached.cost.bytesRead,bytesRead);assert.equal(cached.cost.rawCacheHits,2);
}));

test('SDK join budgets planned points without dropping full-scan counts or hiding relevant overflow',()=>inTemp(async root=>{
 const f=await fixture(root),other={...f.event,eventName:'main.event-loop',capability:'D03'};
 await writeFile(path.join(root,'mixed.jsonl'),[other,other,f.event,f.event].map(JSON.stringify).join('\n'));
 const sdk=await buildWorkloadSdkIndex({files:['mixed.jsonl'],session:createWorkloadEvidenceSession(root),runId:'run',maxEntries:2,expectedPointIds:[expected.pointId]});
 assert.equal(sdk.cost.events,4);assert.equal(sdk.cost.retainedEntries,2);assert.equal(sdk.cost.notRequested,2);assert.equal(sdk.cost.omitted,0);
 assert.equal((await sdk.join({...f.action,observations:[]},journey)).observations[0].evidenceRefs.length,2);
 const limited=await buildWorkloadSdkIndex({files:['mixed.jsonl'],session:createWorkloadEvidenceSession(root),runId:'run',maxEntries:1,expectedPointIds:[expected.pointId]});
 assert.equal(limited.cost.omitted,1);
}));

// Actual six-journey archive: 131MB of originals were read twice before action
// validation, exhausting the 256MiB budget. The public index+resolve path must
// reuse hash-verified bytes within the cache budget, without skipping records.
test('SDK inventory, indexing and same-file locators share verified bytes under a one-scan read budget',()=>inTemp(async root=>{
 const f=await fixture(root),text=Array.from({length:130},()=>JSON.stringify(f.event)).join('\n')+'\n';
 const ref=await save(root,'single-scan.jsonl',text,{locator:{kind:'jsonl',line:130,pointer:''}}),size=Buffer.byteLength(text);
 const session=createWorkloadEvidenceSession(root,{maxEvidenceBytes:size,maxEvidenceCacheBytes:size,maxEvidenceRecords:1000});
 const sdk=await buildWorkloadSdkIndex({files:[ref.uri],session,runId:'run',expectedPointIds:[expected.pointId]});assert.equal(sdk.cost.events,130);assert.equal(sdk.cost.invalid,0);
 assert.equal((await session.resolve(ref)).selected.eventName,f.event.eventName);assert.equal(session.cost.bytesRead,size);assert.ok(session.cost.cachedBytes<=size);
 await writeFile(path.join(root,ref.uri),text+'\n');await assert.rejects(session.resolve(ref),/evidence-changed-after-freeze/);
}));

// Cross-engine expectations must not require Pi to emit a different collector's point.
// Provider cache unknown remains uncollected, with same-record metadata and build-bound catalog.
test('field authority reads packaged source manifests and legacy arrays without accepting changed hashes, revisions or catalog duplicates',()=>inTemp(async root=>{
 const catalog=await readWorkloadFieldAuthority({}),control=catalog.eventCatalogs['engine-pi-request-control'],revision='d'.repeat(40);
 for(const mode of ['array','packaged','unknown-schema','missing-files','wrong-revision','missing-revision','duplicate-catalog','wrong-catalog','changed-source','changed-build']){
  const entries=[{path:catalog.catalogPath,sha256:mode==='wrong-catalog'?'0'.repeat(64):catalog.catalogSha256},{path:control.catalogPath,sha256:control.sha256}];
  if(mode==='duplicate-catalog')entries.push({...entries[0]});
  const sourceDocument=mode==='array'?entries:{schema:mode==='unknown-schema'?'unknown':'cindy-memory-build-source-v1',sourceRevision:mode==='wrong-revision'?'e'.repeat(40):mode==='missing-revision'?undefined:revision,files:mode==='missing-files'?undefined:entries};
  const source=await save(root,mode+'-sources.json',sourceDocument),manifest={asarSha256:'b'.repeat(64),sourceRevision:revision,buildSourceDigest:source.sha256,sourceFiles:source.uri};
  const build=await save(root,mode+'-candidate.json',manifest),candidateBuild={...manifest,buildInfoSha256:build.sha256};
  if(mode==='changed-source')await writeFile(path.join(root,source.uri),JSON.stringify(sourceDocument)+'\n');
  if(mode==='changed-build')await writeFile(path.join(root,build.uri),JSON.stringify({...manifest,sourceRevision:'f'.repeat(40)}));
  const result=await readWorkloadFieldAuthority({buildFile:path.join(root,build.uri),candidateBuild,driverSha256:'c'.repeat(64),driverUnchanged:true});
  assert.equal(result.verified,['array','packaged'].includes(mode),mode);
  if(result.verified)assert.equal(result.eventCatalogs['engine-pi-request-control'].verified,true,mode);
 }
}));

test('Pi structure limits require actual unknown and build catalog evidence, never configuration or disabled collection',()=>inTemp(async root=>{
 const plan=await planWorkloads({journeys:['engine-project','engine-concurrent','fault-recovery']});
 for(const j of plan.journeys){
  const pi=j.expectedSdk.filter(e=>!e.engines||e.engines.includes('pi'));
  assert.ok(pi.some(e=>e.pointId==='engine-pi-request-usage'&&e.required));assert.ok(pi.some(e=>e.pointId==='engine-pi-request-observer-cost'&&e.required));
  assert.ok(!pi.some(e=>['engine-turn-native-usage','engine-observer-request-cost'].includes(e.pointId)));
  assert.ok(j.expectedSdk.filter(e=>e.engines?.includes('codex')).some(e=>e.pointId==='engine-turn-native-usage'&&e.required));
 }
 const expected=plan.journeys[0].expectedSdk.find(e=>e.pointId==='engine-pi-request-structure');
 const catalog=await readWorkloadFieldAuthority({});
 const source=await save(root,'sources.json',[{path:catalog.catalogPath,sha256:catalog.catalogSha256}]);
 const manifest={asarSha256:'b'.repeat(64),buildSourceDigest:source.sha256,sourceFiles:source.uri};
 const build=await save(root,'candidate.json',manifest),candidateBuild={...manifest,buildInfoSha256:build.sha256};
 const authorityArgs={buildFile:path.join(root,build.uri),candidateBuild,driverSha256:'c'.repeat(64),driverUnchanged:true};
 const authority=await readWorkloadFieldAuthority(authorityArgs);assert.equal(authority.verified,true);
 assert.equal((await readWorkloadFieldAuthority({...authorityArgs,driverUnchanged:false})).verified,false);
 assert.equal((await readWorkloadFieldAuthority({...authorityArgs,candidateBuild:{...candidateBuild,asarSha256:'d'.repeat(64)}})).verified,false);
 for(const mode of ['valid','wrong-build','unproven-catalog','missing-unknown','disabled','missing-original','false-hit','unknown-required-field']){
  const f=await fixture(root),attributes={toolsetFingerprint:'a'.repeat(64),modelTransition:'same-model',cacheWarmth:'unknown'};
  if(mode==='missing-unknown')delete attributes.cacheWarmth;
  if(mode==='false-hit')attributes.cacheWarmth='hit';
  if(mode==='unknown-required-field')attributes.modelTransition='unknown';
  const e={...f.event,buildId:mode==='wrong-build'?'wrong':manifest.asarSha256,eventName:'pi.request.structure',capability:'D09',measurements:[],attributes:{...attributes,producerId:'engine:product-process'}};
  const ref=await save(root,'structure.json',e);
  const j={...journey,expectedSdk:[expected]};
  const action={...f.action,observations:[{pointId:expected.pointId,status:mode==='disabled'?'disabled':'collected',evidenceRefs:mode==='missing-original'?[]:[ref]}]};
  const judged=await assessWorkloadAction({root,action,journey:j,runId:'run',fieldAuthority:mode==='unproven-catalog'?undefined:authority}),aggregate=await assessJourneyEvidence({root,journey:j,actions:[judged],runId:'run'});
  assert.equal(aggregate.complete,mode==='valid',mode);
  const limit=aggregate.fieldLimitations[0];assert.equal(limit.collected,false);
  assert.equal(limit.status,mode==='valid'?'unobservable':mode==='disabled'?'disabled':'unconfirmed',mode);
  if(mode==='valid'){assert.equal(limit.rawValue,'unknown');assert.deepEqual(limit.catalogValues,['unknown']);assert.ok(limit.evidenceRefs.length);}
 }
}));

// Failure is one event in a catalog family; headers cannot fulfill a failed request.
test('Pi failed subset binds catalog and rejects headers, unrelated attempts and absent required fields',()=>inTemp(async root=>{
 const plan=await planWorkloads({journeys:['fault-recovery']}),e=plan.journeys[0].expectedSdk.find(e=>e.pointId==='engine-pi-request-control');
 assert.equal(e.required,true);assert.deepEqual(e.engines,['pi']);assert.deepEqual(e.eventNames,['pi.request.failed']);
 assert.deepEqual(plan.journeys[0].expectedSdk.find(e=>e.pointId==='engine-request-failed').engines,['codex','claude-code']);
 for(const eventNames of [[],['pi.request.headers'],['pi.request.failed','pi.request.headers'],['foreign']])await assert.rejects(bindWorkloadEventSubset({...e,eventNames}));
 const catalog=await readWorkloadFieldAuthority({}),source=await save(root,'failure-sources.json',[{path:catalog.catalogPath,sha256:catalog.catalogSha256},{path:e.eventAuthority.catalogPath,sha256:e.eventAuthority.sha256}]);
 const manifest={asarSha256:'b'.repeat(64),buildSourceDigest:source.sha256,sourceFiles:source.uri},build=await save(root,'failure-candidate.json',manifest);
 const authority=await readWorkloadFieldAuthority({buildFile:path.join(root,build.uri),candidateBuild:{...manifest,buildInfoSha256:build.sha256},driverSha256:'c'.repeat(64),driverUnchanged:true});
 for(const mode of ['valid','headers','structure-unavailable','wrong-attempt','missing-required','missing-duration-reason','wrong-catalog','wrong-build','disabled']){
  const f=await fixture(root),event={...f.event,buildId:mode==='wrong-build'?'foreign':manifest.asarSha256,eventName:mode==='headers'?'pi.request.headers':mode==='structure-unavailable'?'pi.request.structure-unavailable':'pi.request.failed',capability:'D06',source:'pi.native-fetch',attemptId:'native-request',parentSpanId:mode==='wrong-attempt'?'foreign':identity.attemptId,attributes:{producerId:'engine:'+identity.processInstanceId,layer:'sdk',logicalRequestId:'logical',parentAttemptId:mode==='wrong-attempt'?'foreign':identity.attemptId,outcome:'cancelled',status:null},measurements:[{name:'duration',value:null,unit:'ms',status:'unavailable',missingReason:mode==='missing-duration-reason'?'unknown':'not-exposed-at-this-boundary'}]};
  if(mode==='missing-required')event.attributes.logicalRequestId=null;
  const ref=await save(root,'failure-event.json',event,{attemptId:event.attemptId});
  const ex=mode==='wrong-catalog'?{...e,eventAuthority:{...e.eventAuthority,sha256:'0'.repeat(64)}}:e;
  const j={...journey,expectedSdk:[ex]},action={...f.action,observations:[{pointId:e.pointId,status:mode==='disabled'?'disabled':'collected',evidenceRefs:[ref],association:{kind:'same-operation-attempt-lineage',evidenceRefs:[f.sdk]}}]};
  const judged=await assessWorkloadAction({root,action,journey:j,runId:'run',fieldAuthority:authority}),aggregate=await assessJourneyEvidence({root,journey:j,actions:[judged],runId:'run'});
  assert.equal(aggregate.complete,mode==='valid',mode);
  if(mode==='valid'){
   for(const limit of aggregate.fieldLimitations){assert.equal(limit.status,'not-exposed-at-failure-boundary');assert.equal(limit.collected,false);assert.equal(limit.rawValue,null);assert.ok(limit.evidenceRefs.length);}
   await save(root,'failure-family.jsonl',[{...event,eventName:'pi.request.headers'},event].map(r=>JSON.stringify(r)).join('\n')+'\n');
   const sdk=await buildWorkloadSdkIndex({files:['failure-family.jsonl'],session:createWorkloadEvidenceSession(root),runId:'run',expectedPointIds:[e.pointId]});
   const joined=await sdk.join({...action,identity:{...identity,attemptId:event.attemptId},observations:[]},j);
   assert.equal(joined.observations[0].evidenceRefs.length,1);assert.equal(joined.observations[0].evidenceRefs[0].locator.line,2);assert.equal(sdk.cost.events,2);
  }
 }
}));

// Queue owner is the creating process; bounded capture samples must not be relabeled as turn cost.
test('queue capture scope requires authorized window and exact owner send bounds',()=>inTemp(async root=>{
 const queueExpected={pointId:'engine-queue-batch',required:true,fields:['depth','enqueue','dequeue','queueId'],roles:['main'],clockPrefixes:['monotonic:'],associationScope:'process-capture-window'};
 for(const mode of ['valid','wrong-owner','wrong-capture','wrong-producer','wrong-clock','outside-bounds','unauthorized','different-point']){
  const f=await fixture(root),buildId='b'.repeat(64),capture='pair',producerId='engine:'+identity.processInstanceId;
  const shared={...f.event,buildId,scenarioId:'pair-scene',attributes:{producerId,captureWindowId:capture,operationWindowId:capture,ownerSessionId:'owner'}};
  const begin={...shared,eventName:'turn.prepare',capability:'D12',monotonicMs:1,measurements:[],attributes:{...shared.attributes,stage:'input_acceptance',outcome:'start'}};
  const end={...shared,eventName:'turn.product-terminal',capability:'D07',monotonicMs:3,measurements:[],attributes:{...shared.attributes,eventType:'done',ownerSessionId:mode==='wrong-owner'?'foreign':'owner'}};
  const first=await save(root,'prepare.json',begin),last=await save(root,'terminal.json',end);
  const queue={...shared,eventName:'queue.batch',capability:'D07',scenarioId:'birth-scene',operationId:null,attemptId:null,monotonicMs:mode==='outside-bounds'?4:2,clockDomain:mode==='wrong-clock'?'monotonic:foreign':shared.clockDomain,
   attributes:{producerId:mode==='wrong-producer'?'engine:foreign':producerId,captureWindowId:mode==='wrong-capture'?'foreign':capture,operationWindowId:'birth',lateFromWindow:true,queueId:'queue'},measurements:['depth','enqueue','dequeue'].map(name=>({name,value:1,unit:'count',status:'collected'}))};
  delete queue.operationId;delete queue.attemptId; // Wire absence is not a fabricated turn identity.
  const ref=await save(root,'queue.json',queue,{operationId:null,attemptId:null});
  const d={pointId:queueExpected.pointId,status:'collected',evidenceRefs:[ref],association:{kind:'main-queue-capture-window',captureWindowId:capture,evidenceRefs:[first,last]}};
  const j={...journey,expectedSdk:[mode==='different-point'?{...expected,associationScope:'process-capture-window'}:queueExpected]};
  if(mode==='different-point'){d.pointId=expected.pointId;d.evidenceRefs=[f.sdk];}
  const action={...f.action,identityEvidence:[first],observations:[d]};
  const associationContext={buildId,authorizedWindows:mode==='unauthorized'?[]:[{identity:{runId:'run',buildId,scenarioId:'pair-scene'},captureWindowId:capture,status:'frozen',eventScopes:[{scenarioId:'birth-scene',operationWindowId:'birth'}]}]};
  const judged=await assessWorkloadAction({root,action,journey:j,runId:'run',associationContext});
  assert.equal(judged.analyzability.complete,mode==='valid',mode+JSON.stringify(judged.analyzability.gaps));
  if(mode==='valid'){assert.equal(judged.collection[0].attributionScope,'journey-process-capture-window');assert.equal(judged.collection[0].perTurnCost,false);}
 }
}));

// Cross-process identity bridge: no main/renderer clock subtraction or durable-write claim.
test('stream bridge requires exact engine owner and renderer message identity in authorized windows',()=>inTemp(async root=>{
 const streamExpected=(await planWorkloads({journeys:['engine-concurrent']})).journeys[0].expectedSdk.find(p=>p.pointId==='desktop-stream.terminal');
 assert.equal(streamExpected.required,true);assert.equal(streamExpected.fields.includes('rangeEnd'),false);
 for(const mode of ['valid','late','cross-capture-late','late-unapproved-anchor','late-unapproved-bridge','late-unapproved-recv','late-wrong-owner','late-wrong-birth','late-wrong-terminal-capture','false-terminal','wrong-owner','wrong-message','wrong-domain','wrong-producer','wrong-clock','wrong-capture','unknown-scope','null-terminal','unbound','wrong-generation','wrong-birth','reversed-renderer','missing-bridge','different-point']){
  const crossCapture=mode==='cross-capture-late'||mode.startsWith('late-');
  const f=await fixture(root),buildId='b'.repeat(64),capture='pair',birth=mode==='late'||crossCapture?'previous':'pair',scenario=mode==='late'||crossCapture?'previous-scene':'pair-scene';
  const common={...f.event,buildId,scenarioId:scenario,measurements:[],attributes:{producerId:'engine:'+identity.processInstanceId,operationWindowId:birth,captureWindowId:capture,ownerSessionId:'owner',sessionInstanceId:'session-instance',turnGeneration:2,eventType:'done'}};
  const anchor={...common,eventName:'turn.product-terminal',source:'session.terminal',capability:'D07',monotonicMs:9000,attributes:{...common.attributes,captureWindowId:crossCapture?'previous':capture}};
  if(mode==='late-unapproved-anchor')anchor.attributes.captureWindowId='unauthorized';
  const ownerRef=await save(root,'stream-owner.json',anchor);
  const bridge={...common,eventName:'stream.owner-binding',capability:'D11',source:'desktop',monotonicMs:8000,attributes:{...common.attributes,producerId:'desktop-main:'+identity.processInstanceId,bindingStatus:mode==='unbound'?'unknown':'bound',sessionFingerprint:'a'.repeat(64),messageFingerprint:'c'.repeat(64),fingerprintDomain:identity.processInstanceId,turnAttemptToken:null,turnGeneration:mode==='wrong-generation'?3:2}};
  if(crossCapture)bridge.attributes.captureWindowId='previous';
  if(mode==='late-unapproved-bridge')bridge.attributes.captureWindowId='unauthorized';
  if(mode==='late-wrong-birth')bridge.attributes.operationWindowId='other-birth';
  if(['wrong-owner','late-wrong-owner'].includes(mode))bridge.operationId='foreign-op';
  const bridgeRef=await save(root,'stream-bridge.json',bridge,{operationId:bridge.operationId});
  const renderer='renderer:1:1234567890000.5',streamOp='stream:1234567890000:1';
  const recv={...common,eventName:'stream.recv',capability:'D11',source:'desktop',processInstanceId:renderer,processRole:'renderer',clockDomain:renderer,operationId:streamOp,monotonicMs:1,attributes:{producerId:renderer,sequenceScope:'producer',operationWindowId:birth,captureWindowId:capture,sessionFingerprint:'a'.repeat(64),messageFingerprint:'c'.repeat(64),fingerprintDomain:identity.processInstanceId}};
  delete recv.attemptId;
  const terminal={...recv,eventName:'stream.terminal',monotonicMs:mode==='reversed-renderer'?0:2,attributes:{...recv.attributes,terminal:true}};
  if(crossCapture)recv.attributes.captureWindowId='previous';
  if(mode==='late-unapproved-recv')recv.attributes.captureWindowId='unauthorized';
  if(mode==='late-wrong-terminal-capture')terminal.attributes.captureWindowId='previous';
  if(mode==='null-terminal')delete terminal.operationId;
  if(mode==='false-terminal')terminal.attributes.terminal=false;
  if(mode==='wrong-message')terminal.attributes.messageFingerprint='d'.repeat(64);
  if(mode==='wrong-domain')terminal.attributes.fingerprintDomain='foreign';
  if(mode==='wrong-producer')terminal.attributes.producerId='renderer:foreign';
  if(mode==='wrong-clock')terminal.clockDomain='renderer:foreign';
  if(mode==='wrong-capture')terminal.attributes.captureWindowId='foreign';
  if(mode==='wrong-birth')terminal.attributes.operationWindowId='foreign';
  const recvRef=await save(root,'stream-recv.json',recv,{operationId:streamOp,attemptId:null}),endRef=await save(root,'stream-end.json',terminal,{operationId:terminal.operationId??null,attemptId:null});
  const point=mode==='different-point'?expected.pointId:streamExpected.pointId;
  const action={...f.action,identityEvidence:[ownerRef],observations:[{pointId:point,status:'collected',evidenceRefs:mode==='different-point'?[f.sdk]:[endRef],association:{kind:'engine-message-stream-binding',captureWindowId:capture,ownerSessionId:'owner',evidenceRefs:[ownerRef,...(mode==='missing-bridge'?[]:[bridgeRef]),recvRef]}}]};
  const associationContext={buildId,authorizedWindows:mode==='unknown-scope'?[]:[{identity:{runId:'run',buildId,scenarioId:'pair-scene'},captureWindowId:capture,status:'frozen',eventScopes:[{scenarioId:scenario,operationWindowId:birth}]}]};
  if(crossCapture)associationContext.authorizedWindows.push({identity:{runId:'run',buildId,scenarioId:scenario},captureWindowId:'previous',status:'frozen',eventScopes:[{scenarioId:scenario,operationWindowId:birth},...(mode==='late-wrong-birth'?[{scenarioId:scenario,operationWindowId:'other-birth'}]:[])]});
  const judged=await assessWorkloadAction({root,action,journey:{...journey,expectedSdk:[mode==='different-point'?{...expected,associationScope:'engine-message-stream'}:streamExpected]},runId:'run',associationContext});
  assert.equal(judged.analyzability.complete,['valid','late','cross-capture-late'].includes(mode),mode+JSON.stringify(judged.analyzability.gaps));
  if(['valid','late','cross-capture-late'].includes(mode)){
   assert.equal(judged.collection[0].crossClockDuration,false);assert.equal(judged.collection[0].durableWriteConfirmed,false);
   const aggregate=await assessJourneyEvidence({root,journey:{...journey,expectedSdk:[streamExpected]},actions:[judged],runId:'run'});
   assert.equal(aggregate.fieldLimitations[0].status,'not-emitted-at-terminal');assert.equal(aggregate.fieldLimitations[0].collected,false);
  }
 }
}));

test('standalone SDK registration joins exact product identity and never invents missing native product IDs',()=>inTemp(async root=>{
 const f=await fixture(root),session=createWorkloadEvidenceSession(root),delivery=await collectStandaloneSdk({out:root,runId:'run',files:[{file:path.join(root,f.sdk.uri)}],session});
 assert.equal(delivery.files.length,1);assert.equal(delivery.files[0].runtimeManifest,false);
 const index=await buildWorkloadSdkIndex({files:delivery.files.map(f=>f.file),session,runId:'run'});
 const joined=await index.join({...f.action,observations:[]},journey);assert.equal(joined.observations[0].evidenceRefs[0].locator.line,2);
 assert.equal((await index.join({...f.action,identity:{...identity,operationId:null},observations:[]},journey)).observations.length,0);
 assert.equal(session.cost.files,1);
}));
test('recovery requires actual restoration followed by successful same-owner same-clock terminal',()=>inTemp(async root=>{
 const common={...raw,clockDomain:'native-clock',monotonicMs:2};
 const restored=await save(root,'restore.json',{...common,restored:true},{confirmation:{kind:'fault-restored',confirmedPointer:'/confirmed'}});
 const success=await save(root,'success.json',{...common,monotonicMs:3},{confirmation:{kind:'native-terminal',confirmedPointer:'/confirmed',outcomePointer:'/outcome'}});
 const receipt={runId:'run',ownerId:raw.ownerId,processInstanceId:identity.processInstanceId,confirmed:true,evidenceRefs:[restored,success]};
 assert.equal((await assessWorkloadRecovery(root,receipt,'run')).complete,true);
 assert.equal((await assessWorkloadRecovery(root,{...receipt,evidenceRefs:[success]},'run')).complete,false);
 assert.equal((await assessWorkloadRecovery(root,{...receipt,processInstanceId:'other'},'run')).complete,false);
 const early=await save(root,'early.json',{...common,monotonicMs:1},{confirmation:success.confirmation});
 assert.equal((await assessWorkloadRecovery(root,{...receipt,evidenceRefs:[restored,early]},'run')).complete,false);
}));
test('deferred cleanup resolves every registered owner against final aggregate originals',()=>inTemp(async root=>{
 const f=await fixture(root),plan=await planWorkloads({journeys:['engine-project'],adapter:'isolated-native'}),window={phase:'measured',variant:plan.config.variants[0]};
 const release={...f.ref,confirmation:{kind:'owner-release',confirmedPointer:'/confirmed'}};
 const owner={runId:'run',ownerId:raw.ownerId,processInstanceId:identity.processInstanceId,confirmed:true,released:true,evidenceRefs:[release]};
 const state={runId:'run',gaps:[],cleanup:[{phase:'cleanup',receipt:{ownerId:'cache',owners:[owner]}}],handoff:{complete:true,windows:[]},windows:[{id:'w',receipt:{journey,window,actions:[f.action],cleanup:[{phase:'deferred',receipt:{ownerId:'cache',owners:[{ownerId:owner.ownerId,processInstanceId:owner.processInstanceId}]}}],failures:[],execution:{requestedVariant:window.variant,actualVariant:window.variant,parameters:plan.config.parameters}}}]};
 await finalizeWorkloadRun({out:root,state,plan});const result=JSON.parse(await readFile(path.join(root,'workload-ledgers.json'),'utf8'));
 assert.equal(result.cleanup.length,1);assert.equal(result.cleanup[0].complete,true);assert.equal(result.analyzability.gaps.some(g=>g.kind==='deferred-owner-final-receipt-missing'),false);
}));
test('split plan has independent anonymous/account/fault contexts and rejects impossible concurrency without clamping',async()=>{
 const plan=await planWorkloads();assert.equal(plan.config.parameters.concurrency,2);
 assert.equal(plan.executionContexts.find(c=>c.journeyId==='desktop-history').clientProfile,'anonymous');assert.equal(plan.executionContexts.find(c=>c.journeyId==='engine-project').clientProfile,'account');assert.equal(plan.executionContexts.find(c=>c.journeyId==='fault-recovery').adapter,'isolated-native');
 await assert.rejects(planWorkloads({parameters:{concurrency:1}}),/concurrency/);
 assert.equal((await planWorkloads({journeys:['engine-project'],parameters:{concurrency:1}})).config.parameters.concurrency,1);
 await assert.rejects(planWorkloads({suite:{workloadIsolatedClient:true}}),/suite option/);
});

// Missing semantic steps used to pass after one tool.result; labels alone are insufficient proof.
test('a retained SDK event cannot fill omitted required project actions or forged step labels',()=>inTemp(async root=>{
 const f=await fixture(root),j={...journey,requiredSteps:[{id:'project-read',rawKinds:['project-read']},{id:'project-search',rawKinds:['project-search']}]};
 const ref=await save(root,'read-proof.json',{...raw,kind:'project-read'},{confirmation:f.activity.confirmation});
 const first=await assessWorkloadAction({root,action:{...f.action,evidenceRefs:[ref]},journey:j,runId:'run'});
 const forged=await assessWorkloadAction({root,action:{...f.action,kind:'project-search',fulfilledSteps:['project-search'],evidenceRefs:[ref]},journey:j,runId:'run'});
 const result=await assessJourneyEvidence({root,journey:j,actions:[first,forged],runId:'run'});
 assert.equal(first.collection[0].status,'collected');assert.equal(result.complete,false);assert.ok(result.gaps.some(g=>g.kind==='required-action-not-proven'&&g.stepId==='project-search'));
 const search=await save(root,'search-proof.json',{...raw,kind:'project-search'},{confirmation:f.activity.confirmation});
 const second=await assessWorkloadAction({root,action:{...f.action,kind:'project-search',evidenceRefs:[search]},journey:j,runId:'run'});
 assert.equal((await assessJourneyEvidence({root,journey:j,actions:[first,second],runId:'run'})).complete,true);
}));
test('action byte budget interrupts through normal freeze and independent cleanup',()=>inTemp(async root=>{
 const abort=new AbortController();let closed=0;
 const ctx={out:root,runId:'run',workloadRoot:root,workloadConfig:{parameters:{maxActionBytes:1024,maxLedgerBytes:2048,maxActions:5,stepTimeoutMs:1000,cleanupTimeoutMs:1000}},workloadDeadline:Date.now()+10000,workloadAbort:abort,workloadSignal:abort.signal,workloadResources:new Map()};
 const result=await collectWorkloadScene({id:'bytes',workload:{journey,window:{phase:'measured'}}},ctx,{}, {driver:async({record,registerCleanup})=>{
  registerCleanup({ownerId:'owned',freeze:async()=>({frozen:true}),cleanup:async({signal})=>{assert.equal(signal.aborted,false);closed++;return {confirmed:false};}});
  await record({kind:'project-read',productOutcome:'success',triggerObserved:true,activityCount:1,payload:'x'.repeat(2048)});
 }});
 assert.equal(abort.signal.aborted,true);assert.equal(closed,1);assert.equal(result.workloadReceipt.actions.length,0);assert.equal(result.workloadReceipt.failures[0].kind,'action-byte-budget');
}));
test('dedicated account validation is separate from anonymous profile and never reads credentials',()=>inTemp(async root=>{
 const id='00000000-0000-4000-8000-000000000001',dir=path.join(root,'receipts');await mkdir(dir);const home=path.join(root,'work',id);await mkdir(path.join(home,'profile'),{recursive:true});
 await writeFile(path.join(home,'profile','invalid-test-credential'),'never-copy-this-fixture');
 const file=path.join(dir,id+'-launch.json'),build={exeSha256:'exe',asarSha256:'asar'};await writeFile(file,JSON.stringify({id,mode:'open',accountHome:home,...build}));
 assert.equal((await validateAccountWorkloadProfile({'account-profile':file,candidateBuild:build})).credentialContentCopied,false);
 await assert.rejects(validateAccountWorkloadProfile({'account-profile':'fresh',candidateBuild:build}));
 await assert.rejects(validateAccountWorkloadProfile({'account-profile':file,candidateBuild:{...build,asarSha256:'other'}}));
 await writeFile(file,JSON.stringify({id,mode:'open-local',accountHome:home,...build}));await assert.rejects(validateAccountWorkloadProfile({'account-profile':file,candidateBuild:build}));
 const plan=await planWorkloads({clientProfile:'account-owned',dataset:{ownedSyntheticOnly:true}});
 assert.equal(plan.executionContexts.find(c=>c.journeyId==='desktop-history').id,plan.executionContexts.find(c=>c.journeyId==='engine-project').id);
 await assert.rejects(planWorkloads({clientProfile:'account-owned'}),/ownedSyntheticOnly/);
}));

// smoke-02: shared lineage was repeated per point and exceeded the unchanged 64KiB action budget.
test('lineage reference interning preserves every locator within the original byte budget',()=>{
 const refs=Array.from({length:60},(_,i)=>({uri:'engine-project-0/owner-0-round-0-sdk.json',sha256:'a'.repeat(64),runId:'run',operationId:'native-op',attemptId:'attempt-'+i,locator:{kind:'json',pointer:'/events/'+i}}));
 const row={kind:'project-read',evidenceRefs:[refs[0]],identityEvidence:[refs[0]],observations:Array.from({length:12},(_,i)=>({pointId:'point-'+i,evidenceRefs:refs.slice(i,i+1),association:{kind:'same-operation-attempt-lineage',evidenceRefs:refs}}))};
 assert.ok(Buffer.byteLength(JSON.stringify(row))>65536);
 const encoded=encodeActionReferences(row);assert.equal(encoded.referenceTable.length,60);assert.ok(Buffer.byteLength(JSON.stringify(encoded))<65536);assert.deepEqual(decodeActionReferences(encoded),row);
 assert.equal(safeWorkloadReason(Object.assign(Error('ledger-byte-budget'),{code:'ABORT_ERR'})),'ledger-byte-budget');
 assert.equal(safeWorkloadReason(Object.assign(Error('do-not-copy-private-error'),{code:'ABORT_ERR'})),'budget-or-cancellation');
 assert.throws(()=>decodeActionReferences({...encoded,evidenceRefs:[{reference:60}]}),/reference-index/);
});

// Shared account release must follow every owner receipt; callback can replace the final close function.
test('shared runtime callback follows verified owner release and runs before the new close handler',()=>inTemp(async root=>{
 const f=await fixture(root),order=[];
 const receipt={...raw,evidenceRefs:[{...f.ref,confirmation:{kind:'owner-release',confirmedPointer:'/confirmed'}}]};
 const ctx={runId:'run',desktopRuntimeLifecycle:{ownerId:'desktop',afterOwnerRelease:async()=>{order.push('reopen');ctx.closeAccount=async()=>order.push('new-close');return {confirmed:true};}}};
 const bad=await finalizeSharedDesktopRuntime({ctx,out:root,ownedReceipts:[{...receipt,evidenceRefs:[]}],grace:Date.now()+1000});assert.equal(bad.completed,false);assert.deepEqual(order,[]);
 const good=await finalizeSharedDesktopRuntime({ctx,out:root,ownedReceipts:[{owners:[receipt]}],grace:Date.now()+1000});assert.equal(good.completed,true);await ctx.closeAccount();assert.deepEqual(order,['reopen','new-close']);
}));
test('cold start requirement can use proven prior startup but never an unobserved reused flag',()=>inTemp(async root=>{
 const j={...journey,expectedSdk:[],requiredSteps:[{id:'cold-start',scope:'run'},{id:'warm-start'}]},f=await fixture(root);
 const ref=await save(root,'warm.json',{...raw,kind:'warm-start'},{confirmation:f.activity.confirmation});
 const warm=await assessWorkloadAction({root,action:{...f.action,kind:'warm-start',evidenceRefs:[ref],observations:[]},journey:j,runId:'run'});
 assert.equal((await assessJourneyEvidence({root,journey:j,actions:[warm],runId:'run'})).complete,false);
 assert.equal((await assessJourneyEvidence({root,journey:j,actions:[warm],runId:'run',priorSteps:[{id:'cold-start',ownerId:'owner',ref:f.ref,index:-1}]})).complete,true);
}));

// Actual suite publishing used to discard JSONL from workload result.files, despite preserving the raw file.
test('registeredCollect retains workload raw SDK descriptors while keeping legacy metricFiles JSON-only',()=>inTemp(async root=>{
 const f=await fixture(root),scene={id:'scene',receipts:[]},dest=path.join(root,scene.id);await mkdir(dest);
 const file=path.join(dest,'engine-observations.jsonl');await writeFile(file,JSON.stringify(f.event)+'\n');
 const result=await registeredCollect(scene,{out:root,runId:'run'},{},async()=>({files:[{file}],workloadReceipt:{sceneId:'scene'}}),async()=>{});
 assert.deepEqual(result.files,[]);assert.equal(result.registeredFiles.length,1);
 const session=createWorkloadEvidenceSession(root),delivery=await collectStandaloneSdk({out:root,runId:'run',files:result.registeredFiles,session});
 const index=await writeObservationIndex({raw:root,out:root,runId:'run',files:delivery.files.map(f=>f.file)});
 assert.equal(index.files.length,1);assert.equal(index.files[0].observationRecords,1);assert.equal(index.capabilities.find(c=>c.capability==='D12').records,1);
}));

// A final shared-runtime action is an OS receipt, not a DOM gesture or a close request.
test('OS-exit activity requires actual exit generation and rejects request-only or non-exited receipts',()=>inTemp(async root=>{
 const f=await fixture(root),confirmation={kind:'os-exit',confirmedPointer:'/confirmed',countPointer:'/activityCount'};
 for(const [name,native,requestOnly,expected]of [['exited',{exited:true,processInstanceId:'os-generation'},false,true],['running',{exited:false,processInstanceId:'os-generation'},false,false],['pid-only',{exited:true,pid:42},false,false],['requested',{exited:true,processInstanceId:'os-generation'},true,false]]){
  const ref=await save(root,name+'.json',{...raw,kind:'close',native,requestOnly},{confirmation});
  const judged=await assessWorkloadAction({root,action:{...f.action,kind:'close',evidenceRefs:[ref]},journey,runId:'run'});assert.equal(judged.trigger.proven,expected,name);
 }
}));

// Joint03 DB events legitimately have no provider attempt; sparse physical-line reads
// must survive tiny cache and multibyte CRLF without accepting foreign attempts.
test('SDK join admits exact DB operation without attempt and preserves partial receipt',()=>inTemp(async root=>{
 const f=await fixture(root),event={...f.event,attemptId:undefined,attributes:{...f.event.attributes,label:'姹夊瓧'}};
 const ref=await save(root,'sparse.jsonl','\r\n'+JSON.stringify(event)+'\r\n',{locator:{kind:'jsonl',line:2,pointer:''},attemptId:null});
 const session=createWorkloadEvidenceSession(root,{maxEvidenceCacheBytes:1});
 assert.equal((await session.resolve(ref)).selected.attributes.label,'姹夊瓧');assert.equal(session.cost.cachedBytes,0);
 const index=await buildWorkloadSdkIndex({files:['sparse.jsonl'],session,runId:'run'});
 const action={...f.action,identity:{...identity,attemptId:null},observations:[]};
 assert.equal((await index.join(action,journey)).observations[0].evidenceRefs[0].attemptId,null);
 assert.equal((await index.join({...action,identity:{...identity,attemptId:'foreign'}},journey)).observations.length,0);
 assert.equal((await index.join({...action,observations:[{pointId:expected.pointId,status:'partial',reason:'renderer-not-drained',evidenceRefs:[]}]},journey)).observations[0].status,'partial');
}));

// Subject/producer regression: Electron appMetrics child generation differs from main.
// Actual raw generation+producer+window are necessary; another owner or reused PID fails.
test('resource subject generation is joined through proven producer and exact window',()=>inTemp(async root=>{
 const f=await fixture(root),attributes={producerId:'desktop-main:'+identity.processInstanceId,operationWindowId:'window',captureWindowId:'window',pid:42,startTimeUnixMs:10,identityStatus:'collected'};
 const base={...f.event,source:'desktop',buildId:'build',processInstanceId:'42:10',processRole:'Tab',attributes,operationId:undefined,attemptId:undefined};
 const owner=await save(root,'collector.json',{collectorId:'desktop-continuous',runId:'run',buildId:'build',processInstanceId:identity.processInstanceId});
 const start=await save(root,'observed.json',{...base,eventName:'process.observed',capability:'D02',monotonicMs:1,measurements:[]});
 const end=await save(root,'bound.json',{...base,eventName:'main.event-loop',capability:'D03',monotonicMs:3});
 const sample={...base,eventName:'resource.sample',capability:'D01',measurements:[{name:'workingSet',unit:'bytes',value:123,status:'collected'}]};
 const exp={pointId:'desktop-resource.sample',required:true,fields:['workingSet'],roles:['Tab'],clockPrefixes:['monotonic:'],associationScope:'process-window'};
 for(const [name,event,good]of [['valid',sample,true],['producer',{...sample,attributes:{...attributes,producerId:'desktop-main:other'}},false],['generation',{...sample,processInstanceId:'42:11'},false],['window',{...sample,attributes:{...attributes,captureWindowId:'other'}},false]]){
  const ref=await save(root,name+'.json',event);
  const action={...f.action,identityEvidence:[f.ref,owner],observations:[{pointId:exp.pointId,status:'collected',evidenceRefs:[ref],association:{evidenceRefs:[start,end]}}]};
  const assessed=await assessWorkloadAction({root,action,journey:{...journey,expectedSdk:[exp]},runId:'run'});
  assert.equal(assessed.collection[0].status==='collected',good,name);
 }
}));
test('late resource samples retain exact earlier generation proof without joining old-window samples or foreign runtimes',()=>inTemp(async root=>{
 const f=await fixture(root),instance=identity.processInstanceId,attributes={producerId:'desktop-main:'+instance,operationWindowId:'startup',captureWindowId:'startup',pid:42,startTimeUnixMs:10,identityStatus:'collected'};
 const base={...f.event,source:'desktop',buildId:'build',processInstanceId:'42:10',processRole:'Tab',attributes,operationId:undefined,attemptId:undefined};
 const owner=await save(root,'collector.json',{collectorId:'desktop-continuous',runId:'run',buildId:'build',processInstanceId:instance});
 const row=async(name,event)=>({event,pointId:'desktop-'+event.eventName,ref:await save(root,name+'.json',event)});
 const generation=await row('early-generation',{...base,eventName:'process.observed',capability:'D02',monotonicMs:1,measurements:[]});
 const sampleEvent={...base,eventName:'resource.sample',capability:'D01',monotonicMs:30,attributes:{...attributes,operationWindowId:'release',captureWindowId:'release'},measurements:[{name:'workingSet',unit:'bytes',value:123,status:'collected'}]};
 const sample=await row('late-resource',sampleEvent),end=await row('late-bound',{...sampleEvent,eventName:'main.event-loop',capability:'D03',monotonicMs:31});
 const exp={pointId:'desktop-resource.sample',required:true,fields:['workingSet'],roles:['Tab'],clockPrefixes:['monotonic:'],associationScope:'process-window'},j={...journey,expectedSdk:[exp]};
 const rawIndex={rows:[sample,end],issues:[]},scope={runId:'run',buildId:'build',processInstanceIds:[instance]};
 for(const [mode,proof,good]of [['same-runtime',generation,true],['foreign-run',{...generation,event:{...generation.event,runId:'foreign'}},false],['foreign-build',{...generation,event:{...generation.event,buildId:'foreign'}},false],['foreign-producer',{...generation,event:{...generation.event,attributes:{...attributes,producerId:'desktop-main:other'}}},false],['reused-pid',{...generation,event:{...generation.event,processInstanceId:'42:11',attributes:{...attributes,startTimeUnixMs:11}}},false]]){
  const index=retainDesktopGenerationProofs(rawIndex,[proof],scope),observations=mapDesktopObservations(index,[exp],{resourceScope:{processInstanceId:instance,captureWindowId:'release'}});
  assert.deepEqual(observations[0].evidenceRefs,[sample.ref]);
  const assessed=await assessWorkloadAction({root,action:{...f.action,identityEvidence:[f.ref,owner],observations},journey:j,runId:'run'});
  assert.equal(assessed.collection[0].status==='collected',good,mode);
 }
 const retained=retainDesktopGenerationProofs(rawIndex,[generation],scope);
 assert.equal(retainDesktopGenerationProofs({rows:[],issues:[]},retained.processProofRows,{...scope,processInstanceIds:['next-runtime']}).processProofRows.length,0);
 assert.throws(()=>retainDesktopGenerationProofs(rawIndex,[generation],{...scope,maxEntries:0}),/proof-budget/);
 const observations=mapDesktopObservations(retained,[exp],{resourceScope:{processInstanceId:instance,captureWindowId:'release'}});
 await save(root,'old-resource.jsonl',JSON.stringify({...sampleEvent,monotonicMs:2,attributes})+'\n',{locator:{kind:'jsonl',line:1,pointer:''}});
 const sdk=await buildWorkloadSdkIndex({files:['old-resource.jsonl'],session:createWorkloadEvidenceSession(root),runId:'run'});
 const joined=await sdk.join({...f.action,observations},j);assert.deepEqual(joined.observations,observations);
 await writeFile(path.join(root,generation.ref.uri),'{}');
 const changed=await assessWorkloadAction({root,action:{...f.action,identityEvidence:[f.ref,owner],observations},journey:j,runId:'run'});assert.notEqual(changed.collection[0].status,'collected');
}));

test('explicit local candidate plan shares all six journeys and retains synthetic provider boundary',async()=>{
 const config={adapter:'candidate',clientProfile:'anonymous',journeyParameters:{'engine-project':{concurrency:1},'fault-recovery':{concurrency:1}},dataset:{engine:{providerBoundary:'synthetic-loopback'}},collectionRetention:{maxBytes:2097152,slots:8}};
 const plan=await planWorkloads(config);assert.equal(plan.journeys.length,6);assert.equal(new Set(plan.executionContexts.map(c=>c.id)).size,1);assert.ok(plan.executionContexts.every(c=>c.adapter==='candidate'&&c.providerBoundary==='synthetic-loopback'));assert.equal(plan.coverage.length,15);
 await assert.rejects(planWorkloads({...config,variants:[{engine:'codex',route:'direct',mode:'ordinary'}]}),/only pi/);
 await assert.rejects(planWorkloads({...config,collectionRetention:{maxBytes:4194304,slots:16}}),/retention/i);
});

// Joint03 bytes include installer/profile payload. Three explicit finite ledgers must
// count everything; crossing one budget does not terminate metadata inventory early.
test('split output guard accounts workspace, staging and unknown directories with independent limits',()=>inTemp(async root=>{
 for(const name of ['work','.collection-staging','unfamiliar'])await mkdir(path.join(root,name));
 await writeFile(path.join(root,'work/cache'),Buffer.alloc(12));await writeFile(path.join(root,'.collection-staging/raw'),Buffer.alloc(3));await writeFile(path.join(root,'unfamiliar/raw'),Buffer.alloc(5));
 const split={maxOutputBytes:8,maxWorkspaceBytes:12,maxTotalBytes:20,maxOutputFiles:10};
 await symlink(path.join(root,'work'),path.join(root,'work-alias'),'junction');
 const ok=await auditWorkloadOutput(root,split);assert.equal(ok.linkCount,1);assert.equal(ok.bytes,20);assert.equal(ok.inventoryComplete,true);assert.equal(ok.exceeded,null);assert.equal(ok.categories.evidence.bytes,5);
 for(const [override,kind]of [[{maxOutputBytes:7},'byte-budget'],[{maxWorkspaceBytes:11},'workspace-byte-budget'],[{maxTotalBytes:19},'total-byte-budget']]){const result=await auditWorkloadOutput(root,{...split,...override});assert.ok(result.exceededBudgets.includes(kind));assert.equal(result.bytes,20);assert.equal(result.inventoryComplete,true);}
 const legacy=await auditWorkloadOutput(root,{maxOutputBytes:8,maxOutputFiles:10});assert.equal(legacy.chargedOutputBytes,20);assert.ok(legacy.exceededBudgets.includes('byte-budget'));
 await symlink(path.dirname(root),path.join(root,'external-alias'),'junction');const external=await auditWorkloadOutput(root,split);assert.equal(external.inventoryComplete,false);
}));
test('registered scene can reference frozen canonical bytes without copying but cannot reference arbitrary siblings',()=>inTemp(async root=>{
 let file;
 await withDelivery({root,runId:'run',sceneId:'old',kind:'runtime-freeze'},async call=>{file=path.join(call.dir,'sdk.jsonl');await writeFile(file,'{}\n');});
 const result=await registeredCollect({id:'scene',receipts:[]},{out:root,runId:'run'},{},async()=>({files:[{file}],workloadReceipt:{sceneId:'scene'}}),async()=>{});
 assert.equal(result.registeredFiles[0].file,file);
 const registry=await readDeliveries(root,'run',root);assert.equal(registry.calls.find(c=>c.sceneId==='scene').artifacts.length,0);
 const other=path.join(root,'unregistered.jsonl');await writeFile(other,'{}\n');
 await assert.rejects(registeredCollect({id:'bad',receipts:[]},{out:root,runId:'run'},{},async()=>({files:[{file:other}],workloadReceipt:{sceneId:'bad'}}),async()=>{}),/without frozen registration/);
}));
// Independent review cannot be fabricated by a passing runtime data gate.
test('local candidate gate rejects missing journey, synthetic-only evidence and loss without changing real-account scope',async()=>{
 const plan=await planWorkloads({clientProfile:'anonymous',journeyParameters:{'engine-project':{concurrency:1},'fault-recovery':{concurrency:1}},dataset:{engine:{providerBoundary:'synthetic-loopback'}},environment:{platform:'win32'}});
 const state={windows:plan.journeys.map(j=>({status:'executed',receipt:{journey:j,window:{phase:'measured'}}})),outputBudget:{inventoryComplete:true,exceeded:null},handoff:{complete:true},driverUnchanged:true};
 const index={continuity:{receipts:[{status:'verified',frozen:true,drops:{count:0},retentionReceipt:{data:{evictedBytes:0}},collectionIntegrity:{invalid:0,transitionDropped:0,failed:false,rendererDrained:true,rendererCoverage:{mainRequired:true,mainReady:true},sdkDiagnostics:{},engineSdkDiagnostics:{totals:{invalid:0,failed:0}},recorderSdkDiagnostics:{}}}]},observer:{rawRecordsFullyScanned:true},aggregation:{complete:true},files:[{invalid:0,state:'scanned'}],lossEvidence:{positiveCounters:0},timestampOrder:{otherInversions:0},collectionIssuesByKind:{}};
 const input={plan,state,index,analyzable:true,totals:{measured:6},cleanup:[{complete:true}],layeredRealPaths:true,journeyChecks:plan.journeys.map(j=>({journeyId:j.id,complete:true}))};
 const ok=assessLocalCandidateJoint(input);assert.equal(ok.localCandidateJointDataComplete,true);assert.equal(ok.localCandidateJointAccepted,false);assert.equal(ok.independentReview.status,'required');
 for(const bad of [{...input,layeredRealPaths:false},{...input,state:{...state,windows:state.windows.slice(1)}},{...input,index:{...index,lossEvidence:{positiveCounters:1}}},{...input,index:{...index,aggregation:{complete:false}}}])assert.equal(assessLocalCandidateJoint(bad).localCandidateJointDataComplete,false);
});

// Scope: report the six primary results when the quota safety stop failed the
// entry window. One failed auxiliary window is enough to keep strict acceptance
// false. Missing and conflicting primary receipts must remain incomplete.
test('joint workload summary separates primary completion from an auxiliary quota stop',async()=>{
 const plan=await planWorkloads({clientProfile:'anonymous',parameters:{warmup:0,cycles:1},journeyParameters:{'engine-project':{concurrency:1},'fault-recovery':{concurrency:1}},dataset:{engine:{providerBoundary:'synthetic-loopback'}},environment:{platform:'win32'}});
 const windows=[...workloadWindows(plan)].map(({journey,phase},index)=>({
  id:journey.id+'-'+index,executed:true,status:journey.id==='desktop-entry'?'failed':'executed',
  receipt:{journey,window:{phase},...(journey.id==='desktop-entry'?{partialWorkloadEvidenceRef:{uri:'entry-partial.json'}}:{})},
 }));
 const journeyChecks=windows.map(({id,receipt})=>({
  windowId:id,journeyId:receipt.journey.id,phase:receipt.window.phase,complete:true,
  auxiliaryAcceptance:receipt.journey.id==='desktop-entry'?[{pointId:'desktop-quota.refresh-request',status:'missing'}]:[],
 }));
 const input={plan,state:{windows},totals:{measured:6},cleanup:[],journeyChecks};
 const result=assessLocalCandidateJoint(input);
 assert.equal(result.journeyCoverage.executed,6);
 assert.equal(result.journeyCoverage.primaryComplete,6);
 assert.equal(result.journeyCoverage.successfulWindow,5);
 assert.deepEqual(result.journeyCoverage.journeys[0].auxiliaryStopExamples,[{windowId:'desktop-entry-0',pointId:'desktop-quota.refresh-request'}]);
 assert.equal(result.runtimeChecks.allSixJourneys,false);
 assert.equal(result.localCandidateJointDataComplete,false);
 for(const checks of [journeyChecks.slice(1),[...journeyChecks,{...journeyChecks[0],complete:false}]]){
  const incomplete=assessLocalCandidateJoint({...input,journeyChecks:checks});
  assert.equal(incomplete.journeyCoverage.primaryComplete,5);
 }
 assert.equal(assessLocalCandidateJoint({...input,state:{windows:windows.slice(1)}}).journeyCoverage.executed,5);
});

// Reopen is actual OS generation replacement, not fault-restored in the old process.
test('desktop release plan really invokes recovery validation in finalization',()=>inTemp(async root=>{
 const plan=await planWorkloads({adapter:'isolated-native',journeys:['desktop-release']});
 // Isolate the recovery dispatch, so valid control must actually be analyzable.
 // Keep requiresRecovery from the real journey instead of enabling it in the fixture.
 const j={...plan.journeys[0],requiredSteps:[],requiredOrder:[],requiresClearConfirmation:false,expectedSdk:[]};
 for(const mode of ['valid','missing','same-generation']){
  const out=path.join(root,mode);await mkdir(out);const f=await fixture(out);
  const old={processInstanceId:'os-old',pid:42,createdUtc:'2026-11-27T00:00:00Z'},next={processInstanceId:'os-new',pid:43,createdUtc:'2026-11-27T00:00:01Z'};
  const common={runId:'run',ownerId:'owned-driver',dataOwnerId:'owned-session',clockDomain:'driver:123',confirmed:true};
  const exit=await save(out,'exit.json',{...common,processInstanceId:'sdk-old',native:{...old,exited:true},monotonicMs:1},{operationId:null,attemptId:null,confirmation:{kind:'os-exit',confirmedPointer:'/confirmed'}});
  const success=await save(out,'reopen.json',{...common,processInstanceId:'sdk-new',before:old,reopened:mode==='same-generation'?old:next,reopenedOwner:{id:'owned-session'},productOutcome:'success',monotonicMs:2},{operationId:null,attemptId:null,confirmation:{kind:'product-terminal',confirmedPointer:'/confirmed',outcomePointer:'/productOutcome'}});
  const recovery=mode==='missing'?null:{kind:'process-reopen',confirmed:true,ownerId:common.ownerId,dataOwnerId:common.dataOwnerId,oldProcessInstanceId:'sdk-old',newProcessInstanceId:'sdk-new',evidenceRefs:[exit,success]};
  const window={phase:'measured',variant:plan.config.variants[0]},execution={requestedVariant:window.variant,actualVariant:{engine:null,route:null,mode:'desktop-navigation'},variantApplicability:'No provider dispatched',providerBoundary:'not-invoked',parameters:plan.config.parameters};
  const cleanup={phase:'cleanup',receipt:{...raw,evidenceRefs:[{...f.ref,confirmation:{kind:'owner-release',confirmedPointer:'/confirmed'}}]}};
  const state={runId:'run',gaps:[],cleanup:[],handoff:{complete:true,windows:[]},windows:[{id:'release',status:'executed',receipt:{journey:j,window,actions:[{...f.action,observations:[]}],cleanup:[cleanup],failures:[],execution,recovery}}]};
  await finalizeWorkloadRun({out,state,plan});const result=JSON.parse(await readFile(path.join(out,'workload-ledgers.json'),'utf8'));
  assert.equal(result.analyzability.complete,mode==='valid',mode);
  if(mode!=='valid')assert.ok(result.analyzability.gaps.some(g=>g.kind.includes('recovery')||g.kind==='process-reopen-unconfirmed'),mode);
 }
}));

test('process-reopen requires old OS exit and same owned DB success in a distinct generation',()=>inTemp(async root=>{
 const old={processInstanceId:'os-old',pid:42,createdUtc:'2026-11-27T00:00:00Z'},next={processInstanceId:'os-new',pid:43,createdUtc:'2026-11-27T00:00:01Z'};
 const common={runId:'run',ownerId:'owned-driver',dataOwnerId:'owned-session',clockDomain:'driver:123',confirmed:true};
 const exit=await save(root,'exit.json',{...common,processInstanceId:'sdk-old',native:{...old,exited:true},monotonicMs:1},{confirmation:{kind:'os-exit',confirmedPointer:'/confirmed'}});
 const receipt={kind:'process-reopen',confirmed:true,ownerId:common.ownerId,dataOwnerId:common.dataOwnerId,oldProcessInstanceId:'sdk-old',newProcessInstanceId:'sdk-new'};
 for(const [name,overrides,ok]of [['valid',{},true],['same-os',{reopened:old},false],['wrong-owner',{reopenedOwner:{id:'other-session'}},false],['earlier',{monotonicMs:0},false],['request-only',{requestOnly:true},false]]){
  const success=await save(root,name+'.json',{...common,processInstanceId:'sdk-new',before:old,reopened:next,reopenedOwner:{id:'owned-session'},productOutcome:'success',monotonicMs:2,...overrides},{confirmation:{kind:'product-terminal',confirmedPointer:'/confirmed',outcomePointer:'/productOutcome'}});
  assert.equal((await assessWorkloadRecovery(root,{...receipt,evidenceRefs:[exit,success]},'run')).complete,ok,name);
 }
}));

// Actual batch finalizer used to discard closeAccount return: verified OS cleanup and
// final raw descriptors must survive even when no model work succeeded.
test('batch persists actual closeAccount receipt and files without fabricating action success',()=>inTemp(async root=>{
 const out=path.join(root,'batch'),plan=await planWorkloads({adapter:'isolated-native',journeys:['engine-project'],parameters:{durationMs:5000,stepTimeoutMs:1000,cleanupTimeoutMs:1000}});
 const bridge={root,driverIdentity:async()=>({sha256:'stable'}),inspect:async selection=>selection,registeredCollect};
 await runWorkloadBatch({plan,out,bridge,drivers:{engine:async({ctx})=>{
  const ref=await save(out,'closed.json',{...raw,native:{exited:true,processInstanceId:'os-instance'}},{confirmation:{kind:'os-exit',confirmedPointer:'/confirmed'}});
  const receipt={confirmed:true,released:true,ownerId:raw.ownerId,processInstanceId:identity.processInstanceId,runId:ctx.runId,evidenceRefs:[{...ref,runId:ctx.runId}],files:[{file:path.join(out,'closed.json')}]};
  // Replace fixture run identity with this actual batch's identity.
  const body={...raw,runId:ctx.runId,native:{exited:true,processInstanceId:'os-instance'}};const exact=await save(out,'final-closed.json',body,{runId:ctx.runId,confirmation:ref.confirmation});receipt.evidenceRefs=[exact];receipt.files=[{file:path.join(out,'final-closed.json')}];
  ctx.closeAccount=async()=>receipt;return {files:[],workload:{execution:{}}};
 }}});
 const state=JSON.parse(await readFile(path.join(out,'run.json'))),ledger=JSON.parse(await readFile(path.join(out,'workload-ledgers.json')));
 assert.equal(state.cleanup.find(c=>c.name==='closeAccount').receipt.confirmed,true);assert.ok(state.driverFiles.some(f=>f.file.endsWith('final-closed.json')));
 assert.equal(ledger.cleanup[0].complete,true);assert.equal(ledger.analyzability.complete,false);assert.equal(ledger.totals.actions,0);
 assert.equal(ledger.finalOutputBudget.bytes,(await auditWorkloadOutput(out,plan.config.parameters)).bytes);
}));
