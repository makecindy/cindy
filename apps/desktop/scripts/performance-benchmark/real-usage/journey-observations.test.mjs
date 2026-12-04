// Test value: workload export-score and finalizeWorkloadRun persist truthful observation artifacts.
// SDK rule: missing/unknown clocks and failed recovery must not become healthy metrics.
// Existing workload ledger tests predate scoring export and do not cover its production entry.
// Minimal failures: one same-owner DOM timing, one verified fault without recovery, changed raw hash.
// Tier: performance Node protocol integration, synthetic temp files only; no app/network/process.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,appendFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {workloadMain,finalizeWorkloadRun,collectWorkloadScene} from './workload-runner.mjs';
import {planWorkloads} from './workload-plan.mjs';
import {actionReceipt} from './workload-contract.mjs';
import {naturalResourceMeasurements} from './memory-lifecycle-observations.mjs';
import {observeNaturalCycle} from './cycle-resource-observations.mjs';
import {auditWorkloadOutput} from './workload-index.mjs';
import {executionScoreConditions} from './journey-observations.mjs';
import {captureFailedConcurrentInteraction} from './engine-workload-product-concurrent.mjs';
import {concurrentOverlapFailure} from './engine-workload-local.mjs';

const temp=async fn=>{const root=await mkdtemp(path.join(os.tmpdir(),'cindy-score-export-'));try{return await fn(root);}finally{await rm(root,{recursive:true,force:true});}};
const json=v=>JSON.stringify(v)+'\n';
async function fixture(root,{fault=false,ledgers=true,timing={}}={}){
 const journeyId=fault?'fault-recovery':'desktop-history';
 const plan=await planWorkloads({adapter:'isolated-native',journeys:[journeyId],environment:{platform:'win32',measurementMode:'natural',runtime:{electron:'fixture-version'},cache:'declared-protocol-cache',viewport:{width:1280,height:800}}});
 const journey={...plan.journeys[0],expectedSdk:[],requiredSteps:[],requiredOrder:[],requiresRecovery:false,requiresClearConfirmation:false,defaultStep:{requiredIdentity:['runId','processInstanceId'],terminalRequired:true,activityRequired:true}};
 const id={runId:'run-fixture',processInstanceId:'process-fixture',operationId:null,attemptId:null};
 const raw={...id,ownerId:'owner',confirmed:true,activityCount:1,productOutcome:'success',outcome:'success',kind:fault?'fault-hang':'history-load',
  timing:{schemaVersion:1,metricId:'history.firstContent',unit:'ms',start:100,end:135,clockDomain:'renderer:1000',timeOrigin:1000,ownerId:'owner',endpoint:'first-visible-owned-message-dom',confirmed:true,...timing},
  ...(fault?{clockDomain:'driver:1',monotonicMs:200,restoration:{operationId:'provider-op'},providerReceipts:[{boundary:'fault-applied',operationId:'provider-op',clockDomain:'driver:1',monotonicMs:100}]}:{})};
 const rawText=json(raw);await writeFile(path.join(root,'raw.json'),rawText);
 const ref={uri:'raw.json',sha256:createHash('sha256').update(rawText).digest('hex'),locator:{kind:'json',pointer:''},runId:id.runId};
 const action=actionReceipt({driverActionId:'action-1',kind:raw.kind,productOutcome:'success',triggerObserved:true,activityCount:1,identity:id,tier:'fixture',identityEvidence:[ref],evidenceRefs:[{...ref,confirmation:{kind:'dom-read',confirmedPointer:'/confirmed',countPointer:'/activityCount'}}],terminal:{confirmed:true,outcome:'success',evidenceRefs:[{...ref,confirmation:{kind:'product-terminal',confirmedPointer:'/confirmed',outcomePointer:'/outcome'}}]}},{runId:id.runId,journeyId,window:{phase:'measured'}});
 const dir=path.join(root,'workload-ledger','window-1');await mkdir(dir,{recursive:true});const actionFile=path.join(dir,'actions.jsonl');await writeFile(actionFile,json(action));
 const state={schema:'cindy-workload-run-v1',runId:id.runId,finishedUtc:'2026-12-03T00:00:00Z',config:plan.config,datasetSha256:'d'.repeat(64),gaps:[],cleanup:[],driver:{sha256:'e'.repeat(64)},candidateBuild:{sourceRevision:'a'.repeat(40),asarSha256:'b'.repeat(64)},handoff:{complete:false,windows:[]},windows:[{id:'window-1',receipt:{journey,window:{phase:'measured',variant:plan.config.variants[0]},actionFile,failures:[],cleanup:[],execution:{requestedVariant:plan.config.variants[0],actualVariant:plan.config.variants[0],parameters:plan.config.parameters}}}]};
 await writeFile(path.join(root,'run.json'),json(state));await writeFile(path.join(root,'workload-plan.json'),json(plan));
 if(ledgers){await writeFile(path.join(root,'workload-business.jsonl'),json({driverActionId:action.driverActionId,business:{terminalConfirmed:true,productOutcome:'success',provenActivity:1}}));await writeFile(path.join(root,'workload-analyzability.jsonl'),json({driverActionId:action.driverActionId,analyzability:{complete:true}}));}
 return {state,plan};
}

test('production export command emits paired DOM latency with provenance and never fills old host data',()=>temp(async root=>{
 await fixture(root);const dest=path.join(root,'scores-input.json');
 const result=await workloadMain(['export-score','--in',root,'--out',dest]);assert.equal(result.records,1);
 const report=JSON.parse(await readFile(dest,'utf8')),row=report.records[0];
 assert.equal(row.metricId,'history.firstContent');assert.equal(row.value,35);assert.equal(row.recordingId,'run-fixture');assert.equal(row.conditions.hardware,null);assert.equal(row.conditions.model,null);
 assert.equal(row.measurementMode,'natural');assert.equal(row.conditions.runtime,null);assert.equal(row.conditions.cache,'declared-protocol-cache');assert.equal(row.conditions.viewport,null);
 assert.ok(row.origins.some(o=>o.file===path.join(root,'raw.json')&&o.sha256.length===64));assert.ok(report.gaps.some(g=>g.metricId==='release.residualPrivate'));
 await assert.rejects(workloadMain(['export-score','--in',root,'--out',dest]),{code:'EEXIST'});
}));

test('export rejects ambiguous clocks, foreign owner and modified evidence instead of fabricating latency',()=>temp(async root=>{
 for(const [i,change]of [{clockDomain:'other-clock'},{ownerId:'foreign'},{end:99}].entries()){
  const dir=path.join(root,String(i));await mkdir(dir);await fixture(dir,{timing:change});const out=path.join(dir,'result.json');await workloadMain(['export-score','--in',dir,'--out',out]);assert.equal(JSON.parse(await readFile(out)).records.length,0);
 }
 const dir=path.join(root,'changed');await mkdir(dir);await fixture(dir);await writeFile(path.join(dir,'raw.json'),'{}');const out=path.join(dir,'result.json');await workloadMain(['export-score','--in',dir,'--out',out]);const r=JSON.parse(await readFile(out));assert.equal(r.records.length,0);assert.ok(r.gaps.some(g=>g.reason==='product-evidence-unavailable'));
}));

test('verified injection with missing recovery remains in denominator and blocks reliability',()=>temp(async root=>{
 await fixture(root,{fault:true});const out=path.join(root,'result.json');await workloadMain(['export-score','--in',root,'--out',out]);const r=JSON.parse(await readFile(out)),row=r.records[0];
 assert.equal(row.metricId,'fault.successRate');assert.equal(row.denominator,1);assert.equal(row.numerator,0);assert.equal(row.value,0);assert.equal(row.journeyGates.find(g=>g.id==='fault.expected-recovery').status,'unknown');assert.equal(row.gates.find(g=>g.id==='fault.outcome-coverage').status,'unknown');assert.equal(r.records.some(x=>x.metricId==='fault.recover'),false);
}));

test('real finalization entry automatically writes score observations alongside workload ledgers',()=>temp(async root=>{
 const {state,plan}=await fixture(root,{ledgers:false});await finalizeWorkloadRun({out:root,state,plan});
 const ledger=JSON.parse(await readFile(path.join(root,'workload-ledgers.json'))),report=JSON.parse(await readFile(path.join(root,'journey-observations.json')));
 assert.equal(ledger.journeyObservations.status,'exported');assert.equal(report.kind,'cindy-journey-observations');assert.equal(report.records[0].value,35);assert.equal(ledger.journeyObservations.records,1);
 const checkFile=path.join(root,'workload-journey-checks.json'),checkBytes=await readFile(checkFile),checks=JSON.parse(checkBytes);
 assert.equal(checks.journeyChecks[0].windowId,'window-1');assert.equal(checks.journeyChecks[0].phase,'measured');assert.deepEqual(checks.journeyChecks[0].driverActionIds,['action-1']);
 assert.ok(report.records[0].origins.some(o=>o.file===checkFile&&o.sha256===createHash('sha256').update(checkBytes).digest('hex')));
 assert.equal(report.records[0].origins.some(o=>o.file===path.join(root,'workload-ledgers.json')),false);
}));

test('partial history timing coverage cannot promote a measured subset to a formal metric',()=>temp(async root=>{
 await fixture(root);
 const ledger=path.join(root,'workload-ledger','window-1','actions.jsonl'),action=JSON.parse(await readFile(ledger));
 const raw={...JSON.parse(await readFile(path.join(root,'raw.json'))),timing:null};
 const bytes=json(raw),file='untimed.json';await writeFile(path.join(root,file),bytes);
 const ref={uri:file,sha256:createHash('sha256').update(bytes).digest('hex'),locator:{kind:'json',pointer:''},runId:'run-fixture'};
 await appendFile(ledger,json({...action,driverActionId:'action-2',evidenceRefs:[ref],terminal:{...action.terminal,evidenceRefs:[ref]}}));
 await appendFile(path.join(root,'workload-business.jsonl'),json({driverActionId:'action-2',business:{terminalConfirmed:true,productOutcome:'success'}}));
 await appendFile(path.join(root,'workload-analyzability.jsonl'),json({driverActionId:'action-2',analyzability:{complete:true}}));
 const out=path.join(root,'result.json');await workloadMain(['export-score','--in',root,'--out',out]);
 const row=JSON.parse(await readFile(out)).records[0];assert.equal(row.value,35);assert.equal(row.gates.find(g=>g.id==='history.endpoint-coverage').status,'unknown');
}));

test('confirmed failed recovery remains failed; failure is a terminal outcome not absent evidence',()=>temp(async root=>{
 await fixture(root,{fault:true});
 const ledger=path.join(root,'workload-ledger','window-1','actions.jsonl'),action=JSON.parse(await readFile(ledger));
 const prior={...JSON.parse(await readFile(path.join(root,'raw.json'))),sdkOwner:{sessionInstanceId:'session',turnGeneration:1},collectionWindow:{windowId:'pair'},restoration:{runId:'run-fixture',ownerId:'owner',processInstanceId:'process-fixture',clockDomain:'driver:1',monotonicMs:150,operationId:'provider-op',restored:true,confirmed:true,requestOnly:false,boundary:'fault-restored'}};
 const current={...prior,kind:'recovery-success',confirmed:true,outcome:'failure',sdkOwner:{sessionInstanceId:'session',turnGeneration:2}};
 const actions=[];
 for(const [i,raw]of [prior,current].entries()){
  const name=`pair-${i}.json`,bytes=json(raw);await writeFile(path.join(root,name),bytes);
  const ref={uri:name,sha256:createHash('sha256').update(bytes).digest('hex'),locator:{kind:'json',pointer:''},runId:'run-fixture'};
  actions.push({...action,driverActionId:`action-${i+1}`,kind:raw.kind,evidenceRefs:[ref],terminal:{...action.terminal,evidenceRefs:[ref]}});
 }
 await writeFile(ledger,actions.map(json).join(''));
 await appendFile(path.join(root,'workload-business.jsonl'),json({driverActionId:'action-2',business:{terminalConfirmed:true,productOutcome:'failure'}}));
 await appendFile(path.join(root,'workload-analyzability.jsonl'),json({driverActionId:'action-2',analyzability:{complete:true}}));
 const out=path.join(root,'result.json');await workloadMain(['export-score','--in',root,'--out',out]);
 const row=JSON.parse(await readFile(out)).records[0];assert.equal(row.denominator,1);assert.equal(row.value,0);assert.equal(row.journeyGates.find(g=>g.id==='fault.expected-recovery').status,'failed');assert.equal(row.gates.find(g=>g.id==='fault.outcome-coverage').status,'passed');
}));

// Production export regressions absent from the legacy two-metric fixtures:
// descriptive actions differ from actual engine kinds; warmup/other windows and
// partial model or endpoint evidence must not certify a measured run. Node
// protocol integration tier, bounded temp originals, no app/process/network.
async function currentFixture(root,journeyId,raws){
 const {state,plan}=await fixture(root);
 const journey={id:journeyId,actions:['descriptive-action-label'],requiredSteps:[{id:'required-result',rawKinds:[raws[0].kind]}],defaultStep:{terminalRequired:true}};
 plan.journeys=[journey];plan.config.parameters.warmup=0;plan.config.parameters.cycles=1;
 const windowId=journeyId+'-0';state.windows[0].id=windowId;state.windows[0].status='executed';state.windows[0].receipt.window={phase:'measured',iteration:0,seed:plan.config.seed,variant:plan.config.variants[0]};
 state.driverUnchanged=true;state.windows[0].receipt.journey=journey;
 const actions=[];
 for(const [i,partial]of raws.entries()){
  const raw={runId:state.runId,processInstanceId:'process-fixture',operationId:'op-'+i,attemptId:'send',ownerId:'owner',confirmed:true,outcome:'success',...partial};
  const bytes=json(raw),file=`actual-${i}.json`;await writeFile(path.join(root,file),bytes);
  const ref={uri:file,sha256:createHash('sha256').update(bytes).digest('hex'),locator:{kind:'json',pointer:''},runId:state.runId};
  actions.push(actionReceipt({driverActionId:'actual-'+i,kind:raw.kind,activityCount:1,triggerObserved:true,tier:'fixture',identity:{runId:raw.runId,processInstanceId:raw.processInstanceId,operationId:raw.operationId,attemptId:raw.attemptId},productOutcome:raw.outcome,evidenceRefs:[ref],terminal:{confirmed:true,outcome:raw.outcome,evidenceRefs:[ref]}},{runId:state.runId,journeyId,window:{phase:'measured'}}));
 }
 await writeFile(path.join(root,'run.json'),json(state));
 await writeFile(path.join(root,'workload-plan.json'),json(plan));
 await mkdir(path.join(root,'workload-ledger',windowId),{recursive:true});await writeFile(path.join(root,'workload-ledger',windowId,'actions.jsonl'),actions.map(json).join(''));
 await writeFile(path.join(root,'workload-business.jsonl'),actions.map(a=>json({driverActionId:a.driverActionId,business:{terminalConfirmed:true,productOutcome:a.productOutcome}})).join(''));
 await writeFile(path.join(root,'workload-analyzability.jsonl'),actions.map(a=>json({driverActionId:a.driverActionId,analyzability:{complete:true}})).join(''));
 const release={runId:state.runId,ownerId:'owner',processInstanceId:'process-fixture',released:true,confirmed:true,requestOnly:false},releaseBytes=json(release);await writeFile(path.join(root,'cleanup-original.json'),releaseBytes);
 const releaseRef={uri:'cleanup-original.json',sha256:createHash('sha256').update(releaseBytes).digest('hex'),locator:{kind:'json',pointer:''},runId:state.runId,confirmation:{kind:'owner-release',confirmedPointer:'/confirmed'}};
 const proof={runId:state.runId,schemaVersion:1,analyzability:{complete:true,gaps:[]},cleanup:[{complete:true,receipt:{...release,evidenceRefs:[releaseRef]}}],journeyChecks:[{journeyId,windowId,phase:'measured',complete:true,driverActionIds:actions.map(a=>a.driverActionId),steps:[{id:'required-result',complete:true}]}]};
 await writeFile(path.join(root,'workload-journey-checks.json'),json(proof));
 return {state,plan,proof};
}
const currentHistory=()=>({kind:'history-load',firstOwnedVisit:true,dom:{sessionId:'owner',routeMatches:true,visibleIds:['message']},timing:{schemaVersion:1,metricId:'history.firstContent',unit:'ms',start:100,end:135,clockDomain:'renderer:1000',timeOrigin:1000,ownerId:'owner',endpoint:'first-visible-owned-message-dom',confirmed:true}});
async function exported(root,name='export.json'){const out=path.join(root,name);await workloadMain(['export-score','--in',root,'--out',out]);return JSON.parse(await readFile(out));}

test('correctness binds required steps to exact measured window and action order; missing ledger cannot vanish',()=>temp(async root=>{
 const {state,proof}=await currentFixture(root,'desktop-history',[currentHistory()]);
 assert.equal((await exported(root,'good.json')).records[0].correctness.status,'passed');
 for(const [i,change]of [p=>p.journeyChecks[0].phase='warmup',p=>p.journeyChecks[0].windowId='other',p=>p.journeyChecks[0].driverActionIds=['foreign'],p=>p.journeyChecks.push({...p.journeyChecks[0]}),p=>p.journeyChecks[0].steps=[]].entries()){
  const bad=structuredClone(proof);change(bad);await writeFile(path.join(root,'workload-journey-checks.json'),json(bad));
  assert.equal((await exported(root,`bad-${i}.json`)).records[0].correctness.status,'unknown');
 }
 await writeFile(path.join(root,'workload-journey-checks.json'),json(proof));
 state.windows.push({...structuredClone(state.windows[0]),id:'missing-ledger'});await writeFile(path.join(root,'run.json'),json(state));
 const result=await exported(root,'missing.json'),row=result.records[0];assert.equal(row.completed,true);assert.equal(row.eligible,false);assert.equal(row.journeyGates.find(g=>g.id==='journey.completed').status,'unknown');assert.equal(row.correctness.status,'unknown');assert.ok(result.gaps.some(g=>g.window==='missing-ledger'));
 assert.equal(row.gates.find(g=>g.id==='history.endpoint-coverage').status,'unknown');
}));

test('desktop execution conditions distinguish proven not-invoked engine fields from genuinely unknown evidence',()=>temp(async root=>{
 const {state}=await currentFixture(root,'desktop-history',[currentHistory()]);
 const execution={requestedVariant:{engine:'pi',route:'direct',mode:'ordinary'},actualVariant:{engine:null,route:null,mode:'desktop-navigation'},variantApplicability:'No engine dispatch/provider route in desktop history/UI actions; requested variant is not claimed as executed',adapter:'candidate',providerBoundary:'not-invoked',parameters:{stepTimeoutMs:180000,entryObservationMs:30000,historyRows:100,historySessions:3,rowsPerSession:[50,25,25],cyclesThisCall:1},reusedInstance:true};
 state.windows[0].receipt.journey.driver='desktop';state.windows[0].receipt.execution=execution;
 execution.resourcePreparationEvidenceRefs=[{uri:'per-run-preparation-id.json',sha256:'a'.repeat(64)}];
 await writeFile(path.join(root,'run.json'),json(state));const before=await readFile(path.join(root,'run.json'));
 const good=(await exported(root,'not-invoked.json')).records[0];
 assert.deepEqual(good.conditions.scenario.execution[0].actualVariant,{engine:'not-invoked',route:'not-invoked',mode:'desktop-navigation'});
 assert.equal(Object.hasOwn(good.conditions.scenario.execution[0],'resourcePreparationEvidenceRefs'),false);
 assert.equal(good.conditions.hardware,null);assert.equal(good.conditions.model,null);
 assert.deepEqual(await readFile(path.join(root,'run.json')),before);assert.equal(execution.actualVariant.engine,null);
 for(const id of ['desktop-entry','desktop-release'])assert.deepEqual(executionScoreConditions({journey:{id,driver:'desktop'},execution}).actualVariant,{engine:'not-invoked',route:'not-invoked',mode:'desktop-navigation'});
 assert.equal(executionScoreConditions({journey:{id:'engine-project',driver:'desktop'},execution}).actualVariant.engine,null);
 for(const [i,patch]of [{driver:'engine'},{providerBoundary:'synthetic-loopback'},{variantApplicability:'unknown'},{actualVariant:{engine:'unknown',route:null,mode:'desktop-navigation'}}].entries()){
  const bad=structuredClone(state);if(patch.driver)bad.windows[0].receipt.journey.driver=patch.driver;else Object.assign(bad.windows[0].receipt.execution,patch);
  await writeFile(path.join(root,'run.json'),json(bad));const row=(await exported(root,`unproven-${i}.json`)).records[0];
  assert.equal(row.conditions.scenario.execution[0].actualVariant.route,null);
 }
}));

function currentEngine(index=0){
 const token='a'.repeat(64),id={runId:'run-fixture',processInstanceId:'process-fixture',operationId:'op-'+index,attemptId:'send'};
 const event=(eventName,monotonicMs,attributes)=>({...id,eventName,monotonicMs,attributes,schemaVersion:'collection-v1',clockDomain:'main:fixture'});
 return {...id,kind:'project-read',stepKind:'project-read',stepProof:{confirmed:true},accepted:true,expected:'success',
  modelEvidence:{source:'owned-loopback',modelId:'owned-random-alias',definition:'deterministic-workload-v1',providerDefinitionSha256:'f'.repeat(64)},
  environment:{schemaVersion:1,source:'observed-renderer',runtime:{electron:'33.0.0',chromium:'130.0.0'},viewport:{width:1000,height:800,deviceScaleFactor:1},visibility:'visible'},
  native:{rendererOwnerToken:token,terminal:{rendererOwnerToken:token,type:'done',cancelled:false}},scoreEvidence:{schemaVersion:1,renderer:{ownerId:'owner',turnToken:token,timeOrigin:1000,clockDomain:'renderer:1000',dispatchAt:10,firstVisibleDomAt:40,visibleMessageId:'message'},sdkEvents:[
   event('turn.renderer-terminal',50,{turnToken:token,ownerSessionId:'owner',eventType:'done',boundary:'native-runtime-turn-v1'}),
   ...[['input_acceptance',10,20],['pi_input_conversion',15,25]].flatMap(([stage,a,b])=>[event('turn.prepare',a,{stage,outcome:'start',ownerSessionId:'owner'}),event('turn.prepare',b,{stage,outcome:'success',ownerSessionId:'owner'})]),
   event('tool.request',30,{callId:'call',boundary:'native-tool-request-to-host-result'}),event('tool.result',45,{callId:'call'})]}};
}

test('actual project action kinds produce metrics, preserve stage overlap, and keep failed endpoint actions in coverage',()=>temp(async root=>{
 const good=currentEngine(),bad=currentEngine(1);bad.kind=bad.stepKind='project-search';bad.scoreEvidence.renderer.firstVisibleDomAt=null;bad.scoreEvidence.sdkEvents=[];delete bad.modelEvidence;
 const {plan}=await currentFixture(root,'engine-project',[good,bad]);plan.config.dataset={id:'fixture',engine:{providerBoundary:'synthetic-loopback'}};await writeFile(path.join(root,'workload-plan.json'),json(plan));
 const result=await exported(root);assert.equal(result.records.length,3);
 for(const row of result.records)assert.equal(row.gates.find(g=>g.id===row.metricId+'.endpoint-coverage').status,'unknown');
 assert.equal(result.records.find(r=>r.metricId==='project.hostOverhead').value,15);
 const stages=result.supplemental.filter(r=>r.kind==='stage');assert.equal(stages.length,2);assert.deepEqual(stages.map(s=>s.value),[10,10]);assert.ok(stages.every(s=>s.aggregation==='interval-union'));
 assert.equal(result.environment.gates.find(g=>g.id==='environment.model-coverage').status,'unknown');
 assert.ok(result.supplemental.filter(s=>s.kind==='attempt').every(s=>s.expectedOutcome==='success'));
}));

test('release export retains CPU denominator, fixed process lifetimes, idle peak and natural recovery residual',()=>temp(async root=>{
 const sample=(at,bytes,cpu)=>({measurementMode:'natural',sampledAtMs:at,clockDomain:'os:fixture',expectedProcessIds:[1],rows:[{id:1,started:'100',role:'browser',privateBytes:bytes*1048576,cpu}]});
 const baseline={stage:'baseline',elapsedMs:1000,samples:[sample(0,10,0),sample(1000,10,0)]},idle={stage:'idle',elapsedMs:1000,samples:[sample(2000,30,1),sample(3000,30,1.2)]},recovery={stage:'recovery',elapsedMs:1000,samples:[sample(4000,15,2),sample(5000,15,2)]};
 const raw={kind:'release',projection:{sessionId:'owner',turnInProgress:false,pendingCount:0},measurements:naturalResourceMeasurements({baseline,idle,recovery,ownerId:'owner',releaseConfirmed:true})};
 await currentFixture(root,'desktop-release',[raw]);const report=await exported(root);
 const cpu=report.supplemental.find(s=>s.metric==='cpu.idle');assert.equal(cpu.denominator,'one-logical-core-100-percent');assert.equal(cpu.wallMs,1000);assert.deepEqual(cpu.processes,[{pid:1,birth:'100',role:'browser'}]);assert.ok(Math.abs(cpu.value-20)<1e-10);
 const peak=report.supplemental.find(s=>s.metric==='memory.privateCommit.sampledPeak'),residual=report.supplemental.find(s=>s.metric==='memory.privateCommit.residual');assert.equal(peak.value,30);assert.equal(residual.value,5);assert.match(residual.retainedPolicy,/not proof of leakage/);assert.deepEqual(residual.baseline.processes,cpu.processes);
 assert.equal(report.supplemental.find(s=>s.metric==='memory.privateCommit').samples.length,6);
 raw.confirmed=false;raw.outcome='failure';raw.measurements=naturalResourceMeasurements({baseline,idle,recovery,ownerId:'owner',releaseConfirmed:false});
 await currentFixture(root,'desktop-release',[raw]);
 await writeFile(path.join(root,'workload-analyzability.jsonl'),json({driverActionId:'actual-0',analyzability:{complete:false,gaps:[{kind:'terminal-unconfirmed'},{kind:'zero-activity'},{kind:'trigger-unproven'}]}}));
 await writeFile(path.join(root,'workload-business.jsonl'),json({driverActionId:'actual-0',business:{terminalConfirmed:false,productOutcome:'failure'}}));
 const unconfirmed=await exported(root,'unconfirmed-release.json'),idleRow=unconfirmed.records.find(r=>r.metricId==='release.idleCpu');
 assert.equal(idleRow.eligible,true);assert.equal(idleRow.completed,true);assert.equal(idleRow.gates.find(g=>g.id==='metric.correctness').status,'passed');assert.equal(idleRow.journeyGates.find(g=>g.id==='journey.completed').status,'unknown');
 assert.equal(unconfirmed.records.some(r=>r.metricId==='release.residualPrivate'),false);assert.equal(unconfirmed.supplemental.find(s=>s.metric==='memory.privateCommit.rawEndpointDelta').value,5);assert.equal(unconfirmed.supplemental.find(s=>s.metric==='memory.privateCommit.rawEndpointDelta').attributionConfirmed,false);
 delete raw.confirmed;delete raw.outcome;raw.measurements=naturalResourceMeasurements({baseline,idle,recovery,ownerId:'owner',releaseConfirmed:true});
 // Old captures did not record a preparation protocol. Never relabel them as
 // the new settling protocol; only its fixed declaration, not observed waits,
 // may separate scoring cohorts. Existing resource tests predate this change.
 assert.equal(cpu.conditions.workload.releasePreparation,null);
 const preparation={protocol:'natural-resource-settling-v1',parameters:{settlingMaxMs:120000,settlingIntervalMs:5000,settlingSamples:3,minSettlingSpanMs:10000,baselineMs:10000,stabilityRule:'range<=max(2MiB,1percent-of-median)',baselineSelection:'first-qualified-then-independent-fixed-window',trajectoryMaxSamples:512,trajectoryMaxRetainedBytes:1048576}};
 raw.measurements.find(m=>m.metricId==='release.residualPrivate').rawBaseline.preparation={...preparation,status:'settled',elapsedMs:15000};
 await currentFixture(root,'desktop-release',[raw]);const prepared=await exported(root,'prepared.json');
 assert.deepEqual(prepared.supplemental.find(s=>s.kind==='attempt').conditions.workload.releasePreparation,preparation);
 raw.measurements.find(m=>m.metricId==='release.residualPrivate').rawBaseline.preparation.elapsedMs=25000;
 await currentFixture(root,'desktop-release',[raw]);const waited=await exported(root,'waited.json');
 assert.deepEqual(waited.supplemental.find(s=>s.kind==='attempt').conditions.workload.releasePreparation,preparation);
 delete baseline.preparation;
 // A transient second generation raises sampled activity cost without entering
 // the fixed residual set. An unstable baseline must not erase that evidence.
 const dynamic=[sample(100,11,0),sample(1100,13,1),sample(2100,16,2)].map(s=>({...s,ownerId:'owner',clockDomain:'os-stopwatch:9:100',forcedGc:false,heapSnapshot:false,stage:'activity'}));
 dynamic[1].rows.push({id:2,started:'200',role:'renderer',privateBytes:20*1048576,cpu:0});dynamic[1].expectedProcessIds.push(2);
 const trajectory={schemaVersion:1,ownerId:'owner',measurementMode:'natural',requestedIntervalMs:1000,maxSamples:512,stopped:true,stopReason:'completed',samples:dynamic,stages:[{stage:'activity',firstSampleIndex:0,atMs:0,clockDomain:'driver:7'}],stageClock:'driver:7'};
 const unstable=structuredClone(baseline);unstable.samples[1].rows[0].privateBytes=20*1048576;
 raw.measurements=naturalResourceMeasurements({baseline:unstable,idle,recovery,ownerId:'owner',releaseConfirmed:true,rawTrajectory:trajectory});await currentFixture(root,'desktop-release',[raw]);
 const activity=await exported(root,'activity.json');assert.equal(activity.records.some(r=>r.metricId==='release.residualPrivate'),false);
 assert.equal(activity.supplemental.find(s=>s.metric==='memory.privateCommit.fixedWindow.baseline').samples.length,2);
 assert.equal(activity.supplemental.find(s=>s.metric==='memory.privateCommit.rawEndpointDelta').value,0);
 assert.equal(activity.supplemental.find(s=>s.metric==='memory.privateCommit.rawEndpointDelta').uncertainty.attributionConfirmed,false);
 const total=activity.supplemental.find(s=>s.metric==='memory.privateCommit.dynamicTotal');assert.equal(total.scope,'product');assert.equal(total.processes,undefined);assert.equal(total.samples[1].processes.length,2);assert.equal(total.samples[2].processes.length,1);
 assert.equal(activity.supplemental.find(s=>s.metric==='memory.privateCommit.activitySampledPeak').value,33);
 const ephemeral=activity.supplemental.find(s=>s.metric==='memory.privateCommit.activityByProcess'&&s.process.pid===2);assert.equal(ephemeral.samples.length,1);assert.equal(ephemeral.process.birth,'200');
 trajectory.samples[1].clockDomain='other-clock';raw.measurements=naturalResourceMeasurements({baseline,idle,recovery,ownerId:'owner',releaseConfirmed:true,rawTrajectory:trajectory});await currentFixture(root,'desktop-release',[raw]);
 const invalid=await exported(root,'invalid-trajectory.json');assert.equal(invalid.supplemental.some(s=>s.metric==='memory.privateCommit.dynamicTotal'),false);assert.ok(invalid.gaps.some(g=>g.reason==='natural-resource-trajectory-incomplete'));
}));

test('native tool fault recovery requires same issued request and error result; foreign injection cannot enter denominator',()=>temp(async root=>{
 const restoration={operationId:'provider-op',runId:'run-fixture',ownerId:'owner',processInstanceId:'process-fixture',clockDomain:'driver:1',monotonicMs:100,restored:true,confirmed:true,requestOnly:false,boundary:'fault-restored'};
 const toolFaultInjection={scope:'native-tool',kind:'tool-failure',actionSha256:'d'.repeat(64),expected:'failure',issued:[{boundary:'native-tool-issued',operationId:'provider-op',ownerId:'provider-owner',callId:'call',actionSha256:'d'.repeat(64)}],results:[{callId:'call',isError:true}]};
 const prior={kind:'tool-failure',clockDomain:'driver:1',collectionWindow:{windowId:'w'},sdkOwner:{ownerSessionId:'owner',sessionInstanceId:'session',turnGeneration:1},restoration,toolFaultInjection};
 const recovery={kind:'recovery-success',clockDomain:'driver:1',collectionWindow:{windowId:'w'},sdkOwner:{ownerSessionId:'owner',sessionInstanceId:'session',turnGeneration:2},monotonicMs:120};
 await currentFixture(root,'fault-recovery',[prior,recovery]);const success=(await exported(root,'good.json')).records.find(r=>r.metricId==='fault.successRate');assert.equal(success.value,100);assert.equal(success.denominator,1);
 await currentFixture(root,'fault-recovery',[prior,{...recovery,outcome:'failure'}]);const failedReport=await exported(root,'failed-recovery.json'),failed=failedReport.records.find(r=>r.metricId==='fault.successRate');
 assert.equal(failed.value,0);assert.equal(failed.eligible,true);assert.equal(failed.gates.find(g=>g.id==='metric.correctness').status,'passed');assert.equal(failed.gates.find(g=>g.id==='fault.outcome-coverage').status,'passed');assert.equal(failed.journeyGates.find(g=>g.id==='fault.expected-recovery').status,'failed');assert.equal(failedReport.records.some(r=>r.metricId==='fault.recover'),false);
 const corrupt=structuredClone(prior);corrupt.toolFaultInjection.issued[0].operationId='foreign-provider-op';
 await currentFixture(root,'fault-recovery',[corrupt,recovery]);const bad=await exported(root,'foreign.json');assert.equal(bad.records.some(r=>r.metricId==='fault.successRate'),false);assert.ok(bad.gaps.some(g=>g.reason==='fault-injection-unproven'));
}));

test('final report budget failure revokes already exported eligibility and stays revoked on offline re-export',()=>temp(async root=>{
 const {state,plan}=await fixture(root,{ledgers:false});plan.config.parameters.maxOutputBytes=256;
 await finalizeWorkloadRun({out:root,state,plan});
 const ledger=JSON.parse(await readFile(path.join(root,'workload-ledgers.json'))),report=JSON.parse(await readFile(path.join(root,'journey-observations.json')));
 assert.equal(ledger.exitCode,2);assert.ok(ledger.finalOutputBudget.exceededBudgets.includes('byte-budget'));
 const row=report.records[0];assert.equal(row.eligible,false);assert.equal(row.gates.find(g=>g.id==='collection.output-budget').status,'failed');
 const failure=await readFile(path.join(root,'workload-score-budget-failure.json'));assert.ok(row.origins.some(o=>o.sha256===createHash('sha256').update(failure).digest('hex')));
 const actualBudget=await auditWorkloadOutput(root,plan.config.parameters);assert.equal(ledger.finalOutputBudget.bytes,actualBudget.bytes);assert.equal(ledger.finalOutputBudget.chargedOutputBytes,actualBudget.chargedOutputBytes);
 const later=await exported(root,'later.json');assert.equal(later.records[0].eligible,false);assert.equal(later.records[0].gates.find(g=>g.id==='collection.output-budget').status,'failed');
}));

// A failed sibling action must remain visible without invalidating a different
// verified endpoint. Earlier coverage only tested all-or-nothing run gates.
test('metric measurements survive unrelated product failure while journey and suite results remain failed',()=>temp(async root=>{
 const {state,proof}=await currentFixture(root,'desktop-history',[currentHistory(),{kind:'search',confirmed:true,outcome:'failure',dom:{ownerId:'other',resultVisible:false,ownedSnippetVisible:false}}]);
 state.gaps=[{kind:'unrelated-release-failed',window:'desktop-release-1'}];proof.analyzability={complete:false,gaps:state.gaps};
 await writeFile(path.join(root,'run.json'),json(state));await writeFile(path.join(root,'workload-journey-checks.json'),json(proof));
 const report=await exported(root),row=report.records.find(r=>r.metricId==='history.firstContent');
 assert.equal(row.value,35);assert.equal(row.eligible,true);assert.equal(row.measurementIntegrity.status,'complete');
 assert.equal(row.gates.find(g=>g.id==='metric.correctness').status,'passed');
 assert.equal(row.journeyGates.find(g=>g.id==='journey.correctness').status,'failed');
 assert.equal(row.suiteGates.find(g=>g.id==='collection.run-complete').status,'failed');
 assert.equal(row.productResult.status,'failed');assert.equal(row.coverage.observedActions,1);
 assert.equal(report.supplemental.find(s=>s.kind==='attempt'&&s.metric==='search').outcome,'failure');
 assert.equal(report.supplemental.find(s=>s.kind==='distribution'&&s.metric==='history.firstContent').samples[0].value,35);
 const ledger=path.join(root,'workload-ledger','desktop-history-0','actions.jsonl'),actions=(await readFile(ledger,'utf8')).trim().split('\n').map(JSON.parse);
 actions[0].observations=[{pointId:'partial-source',status:'partial',evidenceRefs:[]}];await writeFile(ledger,actions.map(json).join(''));
 const partial=(await exported(root,'partial.json')).records.find(r=>r.metricId==='history.firstContent');assert.equal(partial.value,35);assert.equal(partial.eligible,false);assert.equal(partial.measurementIntegrity.status,'partial');
}));

// Production cycle controller -> immutable evidence reference -> exporter;
// same process dependent cycles are distinct from independent app restarts.
test('persistent cycle observations retain per-cycle clocks and group only matching product generations',()=>temp(async root=>{
 const {state,plan}=await currentFixture(root,'desktop-history',[currentHistory()]);plan.config.parameters.cycles=2;
 const initial=JSON.parse(await readFile(path.join(root,'workload-ledger','desktop-history-0','actions.jsonl'),'utf8'));
 for(const i of [0,1]){
  const windowId='desktop-history-'+i,slot=i?structuredClone(state.windows[0]):state.windows[0];slot.id=windowId;slot.receipt.window={phase:'measured',iteration:i,seed:(plan.config.seed+i*2654435761)>>>0,variant:plan.config.variants[0],lifecycleBoundary:'retain'};if(i)state.windows.push(slot);
  await mkdir(path.join(root,'workload-ledger',windowId),{recursive:true});await writeFile(path.join(root,'workload-ledger',windowId,'actions.jsonl'),json({...initial,driverActionId:'actual-'+i}));
  const ownerId='cycle-owner-'+i,neutralOwnerId='neutral-owner-'+i,clockDomain='os-stopwatch:'+(9+i)+':999',points=[];let now=0,currentOwner=neutralOwnerId;
  const capture=(stage,at,bytes)=>{const s={ownerId,stage,measurementMode:'natural',forcedGc:false,heapSnapshot:false,clockDomain,sampledAtMs:at,expectedProcessIds:[1],rows:[{id:1,started:'123',role:'browser',privateBytes:bytes*1048576,cpu:at/10000}]};points.push(s);return s;};
  const collector={startTrajectory:async()=>{},markStage(){},window:async(stage,duration)=>{const start=now;const samples=[0,5000,10000].map(t=>capture(stage,start+t,100+i*10+(stage==='cycle-after-activity'?5:0)));now+=15000;return {stage,requestedMs:duration,elapsedMs:10000,samples};},stopTrajectory:async()=>({schemaVersion:1,ownerId,measurementMode:'natural',requestedIntervalMs:1000,maxSamples:512,samples:points,stopped:true,stopReason:'completed',missingReasons:[],complete:true})};
  await observeNaturalCycle({collector,identity:{runId:state.runId,buildId:state.candidateBuild.asarSha256,journeyId:'desktop-history',windowId,scenarioId:windowId+':measured',captureWindowId:'capture-'+i,processInstanceId:'process-fixture',nativeIdentity:{pid:1,createdUtc:'2026-12-03T00:00:00Z',processInstanceId:'native-generation'},ownerId,neutralOwnerId,iteration:i,phase:'measured',lifecycleBoundary:'retain'},prepareBefore:async()=>({dom:{sessionId:neutralOwnerId,routeMatches:true}}),readOwner:async()=>({ownerId:currentOwner,surface:'owned-session',ownedRouteConfirmed:true,sampledAtMs:now,clockDomain:'renderer:1000'}),run:async()=>{currentOwner=ownerId;capture('cycle-activity',12000,150+i*10);},save:async(_kind,raw)=>{const file='cycle-'+i+'.json',bytes=json(raw);await writeFile(path.join(root,file),bytes);slot.receipt.resourceCycleEvidenceRefs=[{uri:file,sha256:createHash('sha256').update(bytes).digest('hex'),locator:{kind:'json',pointer:''},runId:state.runId}];}});
 }
 await writeFile(path.join(root,'run.json'),json(state));await writeFile(path.join(root,'workload-plan.json'),json(plan));
 const report=await exported(root),trend=report.supplemental.find(s=>s.metric==='memory.privateCommit.persistentCycleEndpoints');
 assert.deepEqual(trend.samples.map(s=>[s.iteration,s.value]),[[0,105],[1,115]]);assert.equal(trend.recordingId,state.runId);assert.equal(trend.cycleDeltaMiB,10);assert.equal(trend.xAxis.crossClockSubtraction,false);assert.notEqual(trend.samples[0].clockDomain,trend.samples[1].clockDomain);
 assert.equal(report.supplemental.filter(s=>s.metric==='memory.privateCommit.cycleBefore').length,2);assert.equal(report.supplemental.filter(s=>s.metric==='memory.privateCommit.cycleSampledPeak').length,2);
 assert.equal(report.records.some(r=>r.metricId==='release.residualPrivate'),false);
 const beforeFile=path.join(root,'cycle-0.json'),badBefore=JSON.parse(await readFile(beforeFile,'utf8'));badBefore.ownerReadbacks[0].ownerId='unconfirmed-before-owner';const beforeBytes=json(badBefore);await writeFile(beforeFile,beforeBytes);state.windows[0].receipt.resourceCycleEvidenceRefs[0].sha256=createHash('sha256').update(beforeBytes).digest('hex');await writeFile(path.join(root,'run.json'),json(state));
 const partial=await exported(root,'partial-cycle.json');assert.equal(partial.supplemental.filter(s=>s.metric==='memory.privateCommit.cycleBefore').length,1);assert.equal(partial.supplemental.filter(s=>s.metric==='memory.privateCommit.cycleAfter').length,2);assert.equal(partial.supplemental.filter(s=>s.metric==='memory.privateCommit.cycleTrajectory').length,2);assert(partial.gaps.some(g=>g.reason==='cycle-window-attribution-unconfirmed'&&g.origins?.length));
 const file=path.join(root,'cycle-1.json'),changed=JSON.parse(await readFile(file,'utf8'));changed.nativeIdentity.processInstanceId='restarted-native-generation';const bytes=json(changed);await writeFile(file,bytes);state.windows[1].receipt.resourceCycleEvidenceRefs[0].sha256=createHash('sha256').update(bytes).digest('hex');await writeFile(path.join(root,'run.json'),json(state));
 const restart=await exported(root,'restart.json');assert.equal(restart.supplemental.some(s=>s.metric==='memory.privateCommit.persistentCycleEndpoints'),false);assert.equal(restart.supplemental.filter(s=>s.metric==='memory.privateCommit.cycleAfter').length,2);
 changed.ownerReadbacks[2].ownerId='another-seeded-session';changed.ownerReadbacks[3].ownerId='another-seeded-session';const otherBytes=json(changed);await writeFile(file,otherBytes);state.windows[1].receipt.resourceCycleEvidenceRefs[0].sha256=createHash('sha256').update(otherBytes).digest('hex');await writeFile(path.join(root,'run.json'),json(state));
 const foreignAfter=await exported(root,'foreign-after.json');assert.equal(foreignAfter.supplemental.filter(s=>s.metric==='memory.privateCommit.cycleAfter').length,1);assert(foreignAfter.gaps.some(g=>g.reason==='cycle-window-attribution-unconfirmed'&&g.stage==='after'));assert.equal(foreignAfter.supplemental.some(s=>s.metric==='memory.privateCommit.cycleRawDelta'&&s.cycle.iteration===1),false);
}));

// A safely recovered quota panel failure is still a failed required action.
// Export real driver observation cost without inventing refresh completion.
test('unproven overlap exports only local input observations with bound originals and never concurrent scores',()=>temp(async root=>{
 const {state}=await currentFixture(root,'engine-concurrent',[{kind:'owner-project'}]);state.windows[0].status='failed';state.gaps=[{kind:'driver-failed'}];
 const save=async(name,raw)=>{const bytes=json(raw);await writeFile(path.join(root,name+'.json'),bytes);return {uri:name+'.json',sha256:createHash('sha256').update(bytes).digest('hex'),locator:{kind:'json',pointer:''},runId:state.runId};};
 const interaction={input:{ownerId:'owner',start:100,end:150,timeOrigin:1000,committed:true,committedTextMatches:true,overlapsStream:false,stream:[],dropped:0,inputTimings:[{schemaVersion:1,unit:'ms',start:110,end:112,timeOrigin:1000,clockDomain:'renderer:1000',trusted:true,confirmed:true,endpoint:'beforeinput-to-visible-editor-dom'}]},ui:{before:{sessionId:'owner',routeMatches:true,timeOrigin:1000,active:[{active:true}]},after:{sessionId:'owner',routeMatches:true,timeOrigin:1000,active:[{active:true}]},switched:{active:[{active:true}]},scrollChanged:true,switchConfirmed:true},overlapConfirmed:false};
 const identity={runId:state.runId,buildId:state.candidateBuild.asarSha256,scenarioId:state.windows[0].id,captureWindowId:'capture',ownerId:'owner',roundIndex:3};
 const event={schemaVersion:'collection-v1',...identity,processInstanceId:'main',processRole:'main',eventName:'turn.prepare',attributes:{ownerSessionId:'owner',captureWindowId:'capture',operationWindowId:'capture'}};
 const window={request:{runId:identity.runId,buildId:identity.buildId,scenarioId:identity.scenarioId,windowId:'capture'},receipt:{switched:true,frozen:true,exported:true,windowId:'capture'}};
 const error=concurrentOverlapFailure(3,{streamOverlap:false,scrollChanged:true,switchConfirmed:true,ownersActive:true});await captureFailedConcurrentInteraction({error,identity,interactionRef:await save('failed-input',interaction),windowRef:await save('failed-window',window),readEvents:async()=>[event],save});
 state.windows[0].receipt.failedInteractionEvidenceRefs=error.failedInteractionEvidenceRefs;await writeFile(path.join(root,'run.json'),json(state));
 const report=await exported(root),distribution=report.supplemental.find(s=>s.metric==='concurrent.input.observedUnconfirmedScenario');assert(distribution);assert.deepEqual(distribution.samples.map(s=>s.value),[2]);assert.equal(distribution.scoreExcludedReason,'stream-overlap-unproven');assert.equal(distribution.origins.length,4);assert.equal(report.records.length,0);assert.equal(report.supplemental.find(s=>s.metric==='concurrent.interaction-unproven').cancelDispatched,false);assert(report.gaps.some(g=>g.metricId==='concurrent.cancel'));
 const envelope=JSON.parse(await readFile(path.join(root,'failed-interaction-3.json'),'utf8'));
 const scrollFailure=structuredClone(interaction);scrollFailure.input.overlapsStream=true;scrollFailure.input.stream=[{at:120}];scrollFailure.ui.scrollChanged=false;
 const otherChecks={streamOverlap:true,scrollChanged:false,switchConfirmed:true,ownersActive:true},otherRef=await save('failed-scroll-envelope',{...envelope,reason:'concurrent-interaction-unproven',checks:otherChecks,failedChecks:['scrollChanged'],interactionRef:await save('failed-scroll-interaction',scrollFailure)});
 state.windows[0].receipt.failedInteractionEvidenceRefs=[otherRef];await writeFile(path.join(root,'run.json'),json(state));const other=await exported(root,'failed-scroll-report.json'),otherCost=other.supplemental.find(s=>s.metric==='concurrent.input.observedUnconfirmedScenario');assert(otherCost);assert.equal(otherCost.streamOverlapConfirmed,true);assert.equal(otherCost.scoreExcludedReason,'concurrent-interaction-unproven');assert.deepEqual(otherCost.failedChecks,['scrollChanged']);assert.equal(other.records.length,0);assert.match(otherCost.title,/已观测流式重叠/);
 for(const [i,patch]of [{runId:'foreign'},{buildId:'foreign'},{scenarioId:'foreign'},{ownerId:'foreign'},{processInstanceId:'foreign'},{captureWindowId:'foreign'},{phase:'after-cancel'},{cancelDispatched:true},{roundIndex:-1}].entries()){
  const badRef=await save('invalid-envelope-'+i,{...envelope,...patch});state.windows[0].receipt.failedInteractionEvidenceRefs=[badRef];await writeFile(path.join(root,'run.json'),json(state));const bad=await exported(root,'bad-failed-input-'+i+'.json');assert(!bad.supplemental.some(s=>s.metric==='concurrent.input.observedUnconfirmedScenario'));assert(bad.gaps.some(g=>g.reason==='failed-interaction-evidence-unproven'));
 }
 for(const [i,patch]of [{clockDomain:'renderer:2000'},{end:109},{start:null},{end:151}].entries()){
  const altered=structuredClone(interaction);Object.assign(altered.input.inputTimings[0],patch);const interactionRef=await save('bad-timing-'+i,altered),badRef=await save('bad-timing-envelope-'+i,{...envelope,interactionRef});state.windows[0].receipt.failedInteractionEvidenceRefs=[badRef];await writeFile(path.join(root,'run.json'),json(state));const bad=await exported(root,'bad-timing-report-'+i+'.json');assert(!bad.supplemental.some(s=>s.metric==='concurrent.input.observedUnconfirmedScenario'));assert(bad.supplemental.some(s=>s.metric==='concurrent.interaction-unproven'));
 }
 state.windows[0].receipt.failedInteractionEvidenceRefs=error.failedInteractionEvidenceRefs;await writeFile(path.join(root,'run.json'),json(state));await writeFile(path.join(root,'failed-input.json'),'{}');const tampered=await exported(root,'tampered-input.json');assert(!tampered.supplemental.some(s=>s.metric==='concurrent.input.observedUnconfirmedScenario'));assert(tampered.gaps.some(g=>g.reason==='failed-interaction-evidence-unproven'));
}));

test('real collector failure in quota tail keeps completed warm and open metrics while suite and required quota fail',()=>temp(async root=>{
 const native={pid:1,processInstanceId:'new-native'},environment={schemaVersion:1,source:'observed-renderer',runtime:{electron:'33.0.0',chromium:'130.0.0'},viewport:{width:1280,height:800,deviceScaleFactor:1},visibility:'visible'};
 const warm={kind:'warm-start',environment,native,cacheState:'warm-profile-relaunch',previousExit:{exited:true,processInstanceId:'old-native'},screen:{startupTiming:{schemaVersion:1,start:0,end:123,unit:'ms',confirmed:true,endpoint:'process-created-to-visible-interactive-composer',clockSource:'electron-creation',clockDomain:'main-startup:new-native',nativeIdentity:native,source:'bound-production-startup-log',startupProgress:{lastStage:'main-window-composer-visible-interactive'}}}};
 const open={...currentHistory(),kind:'ordinary-open',environment,interactiveTiming:{...currentHistory().timing,endpoint:'click-to-visible-editable-owned-view'}};
 const quota={kind:'quota-refresh',environment,buildId:'b'.repeat(64),captureWindowId:'quota-tail',confirmed:false,outcome:'failure',refreshDispatched:false,startedAtMs:200,endedAtMs:15200,clockDomain:'driver:123',correctness:{contractVersion:1,checks:[{id:'owned-quota-refresh-dispatched',expected:true,actual:false,passed:false}]}};
 const {state,plan,proof}=await currentFixture(root,'desktop-entry',[warm,open,quota]),slot=state.windows[0];
 const actionFile=path.join(root,'workload-ledger',slot.id,'actions.jsonl'),actions=(await readFile(actionFile,'utf8')).trim().split('\n').map(JSON.parse);await rm(actionFile);
 const protocol='after-primary-observation-separate-capture-v1',execution={...slot.receipt.execution,adapter:'candidate',providerBoundary:'not-invoked',actualVariant:{engine:null,route:null,mode:'desktop-navigation'},variantApplicability:'No engine dispatch/provider route in desktop history/UI actions; requested variant is not claimed as executed',parameters:{...plan.config.parameters,entryQuotaProtocol:protocol}};
 const abort=new AbortController(),ctx={out:root,runId:state.runId,candidateBuild:state.candidateBuild,workloadRoot:root,workloadConfig:{...plan.config,adapter:'candidate'},workloadDeadline:Date.now()+10000,workloadAbort:abort,workloadSignal:abort.signal,workloadResources:new Map()};
 const scene={id:slot.id,workload:{journey:{...slot.receipt.journey,driver:'desktop'},window:slot.receipt.window}};
 const collected=await collectWorkloadScene(scene,ctx,slot,{driver:async({record})=>{
  for(const a of actions)await record(a);
  const raw={schemaVersion:1,runId:state.runId,journeyId:'desktop-entry',windowId:slot.id,primaryCompleted:true,failedPhase:'quota',buildId:state.candidateBuild.asarSha256,processInstanceId:'process-fixture',captureWindowId:'quota-tail',actionIds:actions.map(a=>a.driverActionId),execution,applicability:[{status:'available',required:true,pointId:'desktop-quota.refresh-request'}]};
  const bytes=json(raw);await writeFile(path.join(root,'partial-entry.json'),bytes);
  throw Object.assign(Error('quota unavailable'),{partialWorkload:{...raw,evidenceRef:{uri:'partial-entry.json',sha256:createHash('sha256').update(bytes).digest('hex'),locator:{kind:'json',pointer:''},runId:state.runId}}});
 }});
 assert(collected.workloadReceipt.execution);assert.equal(collected.workloadReceipt.failures.length,1);assert.equal(collected.workloadReceipt.applicability[0].required,true);
 slot.receipt=collected.workloadReceipt;slot.status='failed';state.gaps=[{kind:'driver-failed'}];proof.analyzability={complete:false,gaps:[{kind:'required-sdk-missing',pointId:'desktop-quota.refresh-request'}]};proof.journeyChecks[0].complete=false;proof.journeyChecks[0].steps.push({id:'quota-refresh',complete:false});
 await writeFile(path.join(root,'run.json'),json(state));await writeFile(path.join(root,'workload-journey-checks.json'),json(proof));
 const report=await exported(root),rows=report.records.filter(r=>['entry.warmEditable','entry.openInteractive'].includes(r.metricId));
 assert.equal(rows.length,2);assert.deepEqual(rows.map(r=>r.value),[123,35]);assert(rows.every(r=>r.eligible&&r.gates.filter(g=>g.id.startsWith('metric.')).every(g=>g.status==='passed')));
 assert(rows.every(r=>r.suiteGates.some(g=>g.id==='collection.run-complete'&&g.status==='failed')&&r.suiteGates.some(g=>g.id==='collection.planned-windows'&&g.status==='failed')));assert(rows.every(r=>r.journeyGates.some(g=>g.id==='journey.correctness'&&g.status!=='passed')));
 assert(rows.every(r=>r.conditions.workload.entryQuotaProtocol===protocol&&r.origins.some(o=>o.file.endsWith('partial-entry.json'))));
 assert.equal(report.supplemental.find(s=>s.metric==='quota.attemptToObservation').value,15000);assert.equal(report.supplemental.find(s=>s.kind==='attempt'&&s.metric==='quota-refresh').outcome,'failure');
 const old=structuredClone(state);delete old.windows[0].receipt.execution.parameters.entryQuotaProtocol;delete old.windows[0].receipt.partialWorkloadEvidenceRef;await writeFile(path.join(root,'run.json'),json(old));
 const legacy=await exported(root,'legacy-protocol.json');assert.equal(legacy.records[0].conditions.workload.entryQuotaProtocol,null);assert.notDeepEqual(legacy.records[0].conditions,report.records[0].conditions);
 await writeFile(path.join(root,'run.json'),json(state));await writeFile(path.join(root,'partial-entry.json'),'{}');const tampered=await exported(root,'tampered-partial.json');assert(tampered.records.every(r=>!r.eligible));assert(tampered.gaps.some(g=>g.reason==='partial-workload-evidence-unproven'));
}));

test('failed quota attempt wait stays visible without repairing required coverage',()=>temp(async root=>{
 const raw={kind:'quota-refresh',confirmed:false,outcome:'failure',refreshDispatched:false,reason:'owned-quota-hover-not-visible',startedAtMs:100,endedAtMs:15100,clockDomain:'driver:123',durationMs:1,correctness:{contractVersion:1,checks:[{id:'owned-quota-refresh-dispatched',expected:true,actual:false,passed:false}]}};
 const {proof}=await currentFixture(root,'desktop-entry',[raw]);proof.journeyChecks[0].complete=false;proof.journeyChecks[0].steps[0].complete=false;await writeFile(path.join(root,'workload-journey-checks.json'),json(proof));
 const report=await exported(root),wait=report.supplemental.find(s=>s.metric==='quota.attemptToObservation');
 assert.equal(wait.value,15000);assert.equal(wait.outcome,'failure');assert.equal(wait.refreshDispatched,false);assert.equal(report.records.length,0);assert.equal(report.supplemental.find(s=>s.kind==='attempt').outcome,'failure');assert(report.gaps.some(g=>g.metricId==='entry.warmEditable'));
 for(const [i,patch]of [{endedAtClockDomain:'driver:999'},{clockDomain:'renderer:1000'},{endedAtMs:99},{startedAtMs:null}].entries()){
  await currentFixture(root,'desktop-entry',[{...raw,...patch}]);const bad=await exported(root,'bad-quota-'+i+'.json');
  assert.equal(bad.supplemental.some(s=>s.metric==='quota.attemptToObservation'),false);assert.equal(bad.supplemental.find(s=>s.kind==='attempt').outcome,'failure');assert(bad.gaps.some(g=>g.reason==='quota-observation-timing-unproven'));
 }
}));

// A failed quota action keeps its original outcome but does not enter the
// primary gates of a startup plan that explicitly declares auxiliary acceptance.
test('startup uses the planned quota acceptance scope and preserves the failed auxiliary outcome',()=>temp(async root=>{
 const environment={schemaVersion:1,source:'observed-renderer',runtime:{electron:'33.0.0',chromium:'130.0.0'},viewport:{width:1280,height:800,deviceScaleFactor:1},visibility:'visible'};
 const open={...currentHistory(),kind:'ordinary-open',environment,interactiveTiming:{...currentHistory().timing,endpoint:'click-to-visible-editable-owned-view'}};
 const quota={kind:'quota-refresh',confirmed:false,outcome:'failure',refreshDispatched:false,startedAtMs:200,endedAtMs:15200,clockDomain:'driver:123'};
 const {plan,proof}=await currentFixture(root,'desktop-entry',[open,quota]);
 const old=await exported(root,'old-quota-scope.json');
 assert.notEqual(old.records.find(r=>r.metricId==='entry.openInteractive').correctness.status,'passed');
 plan.journeys[0].expectedSdk=[{pointId:'desktop-quota.refresh-request',required:false,auxiliaryAcceptance:true}];
 proof.journeyChecks[0].auxiliaryAcceptance=[{pointId:'desktop-quota.refresh-request',status:'missing',gaps:[]}];
 await writeFile(path.join(root,'workload-plan.json'),json(plan));
 await writeFile(path.join(root,'workload-journey-checks.json'),json(proof));
 const report=await exported(root,'aux-quota-scope.json');
 const row=report.records.find(r=>r.metricId==='entry.openInteractive');
 assert.equal(row.correctness.status,'passed');
 assert.equal(row.journeyGates.find(g=>g.id==='journey.completed').status,'passed');
 assert.equal(report.auxiliaryAcceptance[0].status,'missing');
 assert.equal(report.supplemental.find(r=>r.metric==='quota.attemptToObservation').outcome,'failure');
}));

// Failed clear waiting was saved in the driver original but absent from the
// report. Production exporter, one failed action and hostile endpoint variants.
test('only verified request-only clear intent avoids a false failed-attempt presentation',()=>temp(async root=>{
 const raw={kind:'clear-request',requestOnly:true,confirmed:false,outcome:'failure'};
 await currentFixture(root,'desktop-release',[raw]);const report=await exported(root),attempt=report.supplemental.find(s=>s.kind==='attempt');
 assert.equal(attempt.outcome,'unknown');assert.equal(attempt.recordedOutcome,'failure');assert.equal(attempt.status,'intent-not-completion');assert.equal(attempt.terminalConfirmed,false);assert.match(attempt.title,/非完成结果/);
 for(const [i,patch]of [{requestOnly:false},{confirmed:true},{kind:'clear-confirm'}].entries()){
  await currentFixture(root,'desktop-release',[{...raw,...patch}]);const bad=await exported(root,'clear-intent-control-'+i+'.json');assert.equal(bad.supplemental.find(s=>s.kind==='attempt').outcome,'failure');
 }
}));

test('failed clear wait remains a duration observation and cannot become release latency',()=>temp(async root=>{
 const raw={kind:'clear-confirm',confirmed:false,outcome:'failure',requestOnly:false,requestedAt:100,observedAt:15100,clockDomain:'driver:123'};
 await currentFixture(root,'desktop-release',[raw]);const report=await exported(root),wait=report.supplemental.find(s=>s.metric==='clear.requestToObservation');
 assert.equal(wait.value,15000);assert.equal(wait.outcome,'failure');assert.equal(wait.clearConfirmed,false);assert.equal(wait.expectedOutcome,'success');assert.equal(report.records.length,0);
 assert.equal(report.supplemental.find(s=>s.kind==='attempt').outcome,'failure');
 for(const [i,patch]of [{observedAtClockDomain:'driver:999'},{clockDomain:'renderer:1000'},{observedAt:99},{requestedAt:null}].entries()){
  await currentFixture(root,'desktop-release',[{...raw,...patch}]);const bad=await exported(root,'bad-clear-'+i+'.json');
  assert.equal(bad.supplemental.some(s=>s.metric==='clear.requestToObservation'),false);assert.equal(bad.supplemental.find(s=>s.kind==='attempt').outcome,'failure');assert(bad.gaps.some(g=>g.reason==='clear-observation-timing-unproven'));
 }
}));

test('failed reopen lifecycle retains only independently verified startup endpoint cost',()=>temp(async root=>{
 const native={pid:1,processInstanceId:'new-native'};
 const raw={kind:'reopen',confirmed:false,outcome:'failure',before:{pid:2,processInstanceId:'old-native'},reopened:native,verdict:{confirmed:false},screen:{startupTiming:{schemaVersion:1,start:0,end:123,unit:'ms',confirmed:true,endpoint:'process-created-to-visible-interactive-composer',clockSource:'electron-creation',clockDomain:'main-startup:new-native',nativeIdentity:native,source:'bound-production-startup-log',startupProgress:{lastStage:'main-window-composer-visible-interactive'}}}};
 await currentFixture(root,'desktop-release',[raw]);const report=await exported(root),cost=report.supplemental.find(s=>s.metric==='release.reopen.observedEndpoint');
 assert.equal(cost.value,123);assert.equal(cost.outcome,'failure');assert.equal(cost.productLifecycleConfirmed,false);assert.equal(report.records.some(r=>r.metricId==='release.reopen'),false);
 for(const [i,change]of [r=>r.before.processInstanceId='new-native',r=>r.screen.startupTiming.nativeIdentity={pid:99,processInstanceId:'new-native'},r=>r.screen.startupTiming.clockDomain='renderer:1',r=>r.screen.startupTiming.startupProgress.lastStage='composer-dom-only'].entries()){
  const bad=structuredClone(raw);change(bad);bad.endpointIntegrity={confirmed:true};await currentFixture(root,'desktop-release',[bad]);const rejected=await exported(root,'bad-reopen-'+i+'.json');
  assert.equal(rejected.supplemental.some(s=>s.metric==='release.reopen.observedEndpoint'),false);assert.equal(rejected.records.some(r=>r.metricId==='release.reopen'),false);assert.equal(rejected.supplemental.find(s=>s.kind==='attempt').outcome,'failure');
 }
}));

test('successful windows cannot hide blocked, unstarted, failed run or unproven cleanup originals',()=>temp(async root=>{
 await currentFixture(root,'desktop-history',[currentHistory()]);assert.equal((await exported(root,'complete.json')).records[0].eligible,true);
 const cases=[
  {name:'blocked',gate:'collection.planned-windows',change:({state,plan})=>{plan.config.parameters.cycles=2;state.windows.push({id:'desktop-history-1',status:'blocked'});}},
  {name:'driver-partial',gate:'collection.planned-windows',change:({state})=>{state.windows[0].status='failed';}},
  {name:'unstarted',gate:'collection.planned-windows',change:({plan})=>{plan.config.parameters.cycles=2;}},
  {name:'run-gap',gate:'collection.run-complete',change:({state})=>{state.gaps.push({kind:'final-freeze-or-readback-failed'});}},
  {name:'analysis-failed',gate:'collection.run-complete',change:({proof})=>{proof.analyzability={complete:false,gaps:[{kind:'sdk-index-incomplete'}]};}},
  {name:'cleanup-tampered',gate:'collection.cleanup',change:()=>writeFile(path.join(root,'cleanup-original.json'),json({confirmed:true,released:false}))},
 ];
 for(const c of cases){
  const next=await currentFixture(root,'desktop-history',[currentHistory()]);await c.change(next);
  await writeFile(path.join(root,'run.json'),json(next.state));await writeFile(path.join(root,'workload-plan.json'),json(next.plan));await writeFile(path.join(root,'workload-journey-checks.json'),json(next.proof));
  const report=await exported(root,c.name+'.json'),row=report.records[0];assert.equal(row.value,35,c.name);assert.equal(row.eligible,!['blocked','unstarted'].includes(c.name),c.name);assert.equal(row.suiteGates.find(g=>g.id===c.gate).status,'failed',c.name);
  if(['blocked','unstarted'].includes(c.name)){assert.equal(row.correctness.status,'unknown');assert.equal(row.correctness.windows.length,2);assert.equal(row.gates.find(g=>g.id==='history.endpoint-coverage').status,'unknown');}
  if(c.name==='driver-partial'){assert.equal(report.plannedWindowChecks[0].identityMatched,true);assert.equal(report.plannedWindowChecks[0].finished,false);assert.equal(row.gates.find(g=>g.id==='history.endpoint-coverage').status,'passed');}
 }
}));
