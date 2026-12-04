// Test value: reject wrong process/clock/owner and incomplete private-byte coverage.
// Rule: performance-collection-sdk.md evidence and same-clock requirements.
// Tier: unit; bounded synthetic receipts only, no app, OS process or filesystem.
// Existing browser tests verify native event capture; this verifies hostile receipts.
import assert from 'node:assert/strict';
import test from 'node:test';
import {naturalResourceMeasurements,createNaturalResourceCollector,validateNaturalTrajectory} from './memory-lifecycle-observations.mjs';
import * as naturalResources from './memory-lifecycle-observations.mjs';
import {extractDesktopScoreMeasurements} from './desktop-score-measurements.mjs';
import {observeClearAttempt,observeNaturalRelease} from './desktop-workload.mjs';
const sample=(at,bytes,cpu)=>({measurementMode:'natural',sampledAtMs:at,clockDomain:'os-stopwatch:9:100',expectedProcessIds:[1,2],rows:[{id:1,started:'100',privateBytes:bytes,cpu,role:'browser'},{id:2,started:'101',privateBytes:10,cpu:0,role:'renderer'}]});
const windows=()=>({ownerId:'owner',releaseConfirmed:true,baseline:{stage:'baseline',elapsedMs:1000,samples:[sample(0,100,1),sample(500,100,1),sample(1000,100,1)]},idle:{stage:'idle',elapsedMs:1000,samples:[sample(2000,200,2),sample(2500,200,2.1),sample(3000,200,2.2)]},recovery:{stage:'recovery',elapsedMs:1000,samples:[sample(4000,150,3),sample(4500,150,3),sample(5000,150,3)]}});

// Production fixed-window path: fluctuation is an observation, not a reason to
// delay activity, select a better baseline or throw away independent CPU data.
test('default baseline captures exactly one fixed window even while private commit falls',async()=>{
 let calls=0,now=0;const saved=[];
 const collector={window:async(stage,duration)=>{calls++;assert.equal(duration,10000);now=10000;return {stage,elapsedMs:duration,samples:[sample(0,1000e6,0),sample(5000,800e6,1),sample(10000,600e6,2)]};},checkpoint(){assert.fail('default must not settle');}};
 const baseline=await naturalResources.prepareNaturalBaseline({collector,ownerId:'owner',now:()=>now,waitForInterval:()=>assert.fail('default must not wait for stability'),save:async(k,v)=>saved.push([k,v])});
 assert.equal(calls,1);assert.equal(baseline.preparation.protocol,'natural-resource-fixed-window-v1');assert.equal(baseline.preparation.status,'complete');
 assert.equal(baseline.preparation.settlingElapsedMs,0);assert.equal(baseline.preparation.totalElapsedMs,10000);assert.equal(baseline.preparation.fixedBaselineStability.stable,false);assert.equal(saved.length,1);
 const [cpu,memory]=naturalResourceMeasurements({...windows(),baseline});
 assert.equal(cpu.confirmed,true);assert.equal(memory.value,null);assert.equal(memory.baselinePrivateBytes,800e6+10);assert.equal(memory.unclampedDeltaBytes,150-800e6);
 assert.equal(memory.absoluteWindows.baseline.samples.length,3);assert.equal(memory.uncertainty.baselineSpreadBytes,400e6);assert.equal(memory.uncertainty.attributionConfirmed,false);
});

test('malformed baseline preserves independently valid CPU and original memory evidence',()=>{
 const raw=windows();raw.baseline.samples[1].rows=null;
 const [cpu,memory]=naturalResourceMeasurements(raw);assert.equal(cpu.confirmed,true);assert.ok(Math.abs(cpu.value-20)<1e-10);
 assert.equal(memory.value,null);assert.equal(memory.rawBaseline,raw.baseline);assert.equal(memory.rawRecovery,raw.recovery);assert.equal(memory.recoveryPrivateBytes,160);
 assert.ok(memory.missingReasons.includes('malformed-resource-window'));
 raw.idle.samples[1].rows=null;assert.equal(naturalResourceMeasurements(raw)[0].value,null);
});

test('clear confirmation timeout retains failure and observes after window without close or navigation',async()=>{
 const readback={ownerId:'owner',sessionId:'owner',projectionOwnerId:'owner',turnInProgress:false,pendingCount:0,requestAt:1,confirmed:false};
 const saved=[];
 const clear=await observeClearAttempt({ownerId:'owner',onReceipt:async r=>saved.push(r),attempt:async onReceipt=>{await onReceipt(readback);throw Object.assign(Error('IPC receipt wait timed out'),{name:'TimeoutError'});}});
 assert.equal(clear.confirmed,false);assert.equal(clear.observationOnly,true);assert.equal(saved.length,1);
 const raw=windows();let observed=0;
 const result=await observeNaturalRelease({clear,ownerId:'owner',baseline:raw.baseline,idle:raw.idle,durationMs:1000,release:()=>assert.fail('unconfirmed clear must not close'),openNeutral:()=>assert.fail('unconfirmed clear must not navigate'),collector:{window:async(stage,duration)=>{observed++;assert.equal(stage,'post-clear-unconfirmed-owner');assert.equal(duration,1000);return {...raw.recovery,stage};},stopTrajectory:async()=>null}});
 assert.equal(observed,1);assert.equal(result.confirmed,false);assert.equal(result.activityCount,0);assert.equal(result.releaseAttempted,false);
 assert.equal(result.measurements[0].confirmed,true);assert.equal(result.measurements[1].value,null);assert.equal(result.measurements[1].unclampedDeltaBytes,50);assert.match(result.measurements[1].retainedPolicy,/clear\/release unconfirmed/);
});

test('clear ownership, active turn, transport errors and abort never become safe post-action observation',async()=>{
 for(const mode of ['owner','turn','transport','abort']){
  const controller=new AbortController(),failure=Object.assign(Error(mode==='transport'?'page closed':'IPC receipt wait timed out'),{name:mode==='transport'?'Error':'TimeoutError'});
  const readback={ownerId:'owner',sessionId:mode==='owner'?'other':'owner',projectionOwnerId:'owner',turnInProgress:mode==='turn',pendingCount:0,requestAt:1};
  await assert.rejects(()=>observeClearAttempt({ownerId:'owner',signal:controller.signal,onReceipt:async()=>{},attempt:async cb=>{await cb(readback);if(mode==='abort')controller.abort(failure);throw failure;}}),e=>e===failure);
 }
});

test('confirmed clear retains the actual release and neutral post-window sequence',async()=>{
 const raw=windows(),order=[];
 const result=await observeNaturalRelease({clear:{ownerId:'owner',confirmed:true},ownerId:'owner',baseline:raw.baseline,idle:raw.idle,durationMs:1000,
  release:async()=>{order.push('release');return {ownerId:'owner',confirmed:true,activityCount:1};},openNeutral:async()=>{order.push('neutral');return {dom:{sessionId:'neutral',routeMatches:true}};},
  collector:{window:async stage=>{order.push(stage);return raw.recovery;},stopTrajectory:async()=>{order.push('stop');return null;}}});
 assert.deepEqual(order,['release','neutral','released-neutral-owner','stop']);assert.equal(result.confirmed,true);assert.equal(result.measurements[1].confirmed,true);
});

// run04: the first 10s lost 312MiB naturally, invalidating its residual baseline.
// Unit: production preparation controller with synthetic sampler boundaries;
// explicit clock/interval injection replaces real waiting. The first qualified
// pre-activity window must lead to a NEW fixed baseline, never retrospective
// selection of a better sample from activity/recovery.
test('natural baseline waits for first stable window then freezes an independent baseline and retains settling cost',async()=>{
 let now=0,reads=0,baselineCalls=0;const saved=[],stages=[],mib=1048576;
 const bytes=[1000,800,600,600,600];
 const collector={markStage:s=>stages.push(s),trajectoryStatus:()=>({collecting:true}),checkpoint:async()=>({...sample(now,bytes[reads++]*mib,now/1000),ownerId:'owner',forcedGc:false,heapSnapshot:false}),window:async(stage,duration)=>{
  baselineCalls++;assert.equal(now,20000);assert.equal(duration,10000);
  now++;const samples=[0,5000,10000].map(offset=>sample(now+offset,610*mib,(now+offset)/1000));now+=10000;
  return {stage,requestedMs:duration,elapsedMs:duration,samples};
 }};
 const baseline=await naturalResources.prepareNaturalBaseline({collector,ownerId:'owner',mode:'settling-diagnostic',now:()=>now,waitForInterval:async ms=>{now+=ms;},save:async(k,v)=>saved.push([k,structuredClone(v)])});
 assert.equal(baselineCalls,1);assert.equal(baseline.samples[0].sampledAtMs,20001);
 assert.equal(baseline.samples[0].rows[0].privateBytes,610*mib);
 assert.equal(baseline.preparation.status,'complete');assert.equal(baseline.preparation.settlingElapsedMs,20000);assert.equal(baseline.preparation.totalElapsedMs,30001);
 assert.equal(baseline.preparation.samples.length,5);assert.equal(baseline.preparation.candidates.filter(c=>c.qualified).length,1);
 assert.deepEqual(stages,['baseline-settling']);assert.equal(saved.at(-1)[0],'natural-resource-baseline-preparation');
 assert.equal(baseline.preparation.parameters.settlingMaxMs,120000);
});

test('natural baseline preserves timeout, invalid sampling and unstable independent baseline without retrying or inventing residuals',async()=>{
 for(const mode of ['timeout','invalid-clock','budget','baseline-unstable','baseline-overlap','baseline-short']){
  let now=0,reads=0,calls=0;const saved=[],mib=1048576;
  const collector={markStage(){},trajectoryStatus:()=>({collecting:mode!=='budget',missingReasons:mode==='budget'?['trajectory-sample-or-byte-budget']:[]}),checkpoint:async()=>{
   const s={...sample(now,mode==='timeout'?(1000-reads*10)*mib:600*mib,now/1000),ownerId:'owner',forcedGc:false,heapSnapshot:false};if(mode==='invalid-clock'&&reads===1)s.clockDomain='other';reads++;return s;
  },window:async(stage,duration)=>{calls++;if(mode!=='baseline-overlap')now++;const samples=[0,5000,10000].map((t,i)=>sample(now+(mode==='baseline-short'?t/2:t),(mode==='baseline-unstable'?600-i*50:600)*mib,1));now+=duration;return {stage,requestedMs:duration,elapsedMs:duration,samples};}};
  const baseline=await naturalResources.prepareNaturalBaseline({collector,ownerId:'owner',mode:'settling-diagnostic',now:()=>now,waitForInterval:async ms=>{now+=ms;},save:async(k,v)=>saved.push([k,structuredClone(v)])});
  assert.notEqual(baseline.preparation.status,'complete');assert.equal(calls,mode.startsWith('baseline-')?1:0);
  assert.ok(now<=130000);assert.ok(saved.length>0);
  if(mode==='timeout')assert.equal(baseline.preparation.status,'timeout');
  const measured=naturalResourceMeasurements({...windows(),baseline});assert.equal(measured[1].value,null);assert.equal(measured[1].confirmed,false);assert.equal(measured[0].confirmed,true);
 }
});

test('natural baseline preparation runs through the real collector and preserves aborted preparation before cleanup',async()=>{
 for(const aborting of [false,true]){
  const controller=new AbortController(),timer=manualInterval(),saved=[];let now=0,reads=0,closed=0,detached=0;
  const values=[1000,1000,800,600,600,600,610,610,610],wait=async ms=>{now+=ms;if(aborting){controller.abort(Error('fixture-cancel'));controller.signal.throwIfAborted();}};
  const collector=await createNaturalResourceCollector({signal:controller.signal,waitForInterval:timer.wait,waitForWindow:wait,
   browser:{newBrowserCDPSession:async()=>({send:async()=>({processInfo:[{id:1,type:'browser'},{id:2,type:'renderer'}]}),detach:async()=>{detached++;}})},
   samplerFactory:()=>({read:async()=>{now++;return {rows:sample(now,values[reads++]*1048576,now/1000).rows,probe:{id:9,started:'100',sampledAtMs:now,cpu:now/10000}};},close:async()=>{closed++;}}),save:async(k,v)=>saved.push([k,structuredClone(v)]),
  });
  await collector.startTrajectory({ownerId:'owner',stage:'baseline-settling'});
  const task=naturalResources.prepareNaturalBaseline({collector,ownerId:'owner',mode:'settling-diagnostic',signal:controller.signal,now:()=>now,waitForInterval:wait,save:async(k,v)=>saved.push([k,structuredClone(v)])});
  if(aborting){await assert.rejects(task,/fixture-cancel/);await assert.rejects(()=>collector.close());assert.equal(saved.find(([k])=>k==='natural-resource-baseline-preparation')[1].status,'aborted');}
  else{
   const baseline=await task;assert.equal(baseline.preparation.status,'complete');assert.equal(baseline.samples.length,3);
   assert.ok(baseline.samples[0].sampledAtMs>baseline.preparation.samples.at(-1).sampledAtMs);assert.equal(baseline.samples[0].rows[0].privateBytes,610*1048576);
   const trajectory=await collector.stopTrajectory();assert.equal(trajectory.complete,true);assert.equal(trajectory.samples.length,reads);assert.ok(trajectory.samples.every(s=>Number.isFinite(s.probe.cpuSeconds)));
   assert.ok(trajectory.samples.some(s=>s.stage==='baseline-settling'));assert.ok(trajectory.samples.some(s=>s.stage==='baseline-neutral-owner'));await collector.close();
  }
  assert.equal(closed,1);assert.equal(detached,1);
 }
});
test('natural CPU and residual use actual OS wall/private bytes; generation/coverage/clock/GC violations invalidate',()=>{
 const raw=windows(),rows=naturalResourceMeasurements(raw);assert.ok(Math.abs(rows[0].value-20)<1e-10);assert.equal(rows[1].value,50/1048576);assert.ok(rows.every(r=>r.confirmed));
 for(const corrupt of [x=>x.recovery.samples[1].rows[0].started='200',x=>x.idle.samples.forEach(s=>s.rows.pop()),x=>x.idle.samples[1].clockDomain='other',x=>x.baseline.samples[0].measurementMode='diagnostic',x=>x.releaseConfirmed=false,x=>x.baseline.samples[1].rows[0].privateBytes=9e6]){const copy=structuredClone(raw);corrupt(copy);assert.equal(naturalResourceMeasurements(copy)[1].confirmed,false);}
 for(const corrupt of [x=>x.idle.samples[1].clockDomain='wrong',x=>x.idle.samples[1].rows.pop(),x=>x.idle.samples[1].forcedGc=true]){const copy=windows();corrupt(copy);assert.equal(naturalResourceMeasurements(copy)[0].confirmed,false);}
 const unstable=windows();unstable.baseline.samples[1].rows[0].privateBytes=9e6;assert.equal(naturalResourceMeasurements(unstable)[0].confirmed,true);
 const negative=windows();negative.recovery.samples.forEach(s=>s.rows[0].privateBytes=50);const memory=naturalResourceMeasurements(negative)[1];assert.equal(memory.value,0);assert.equal(memory.unclampedDeltaBytes,-50);
});
test('natural collector requests only CDP-owned PIDs and closes sampler/CDP idempotently',async()=>{
 let sampled,closed=0,detached=0;const saved=[];
 const collector=await createNaturalResourceCollector({browser:{newBrowserCDPSession:async()=>({send:async()=>({processInfo:[{id:1,type:'browser'},{id:2,type:'renderer'}]}),detach:async()=>detached++})},samplerFactory:()=>({read:async ids=>{sampled=ids;return {rows:sample(0,1,0).rows,probe:{id:9,started:'100',sampledAtMs:5,cpu:1}};},close:async()=>closed++}),save:async(k,v)=>saved.push(v)});
 const row=await collector.checkpoint('baseline');assert.deepEqual(sampled,[1,2]);assert.deepEqual(row.expectedProcessIds,[1,2]);assert.equal(saved.length,1);assert.equal(row.rows.some(r=>r.id===9),false);await collector.close();await collector.close();assert.equal(closed,1);assert.equal(detached,1);
});

// Test value: production collector must keep activity samples when SDK is off,
// serialize scheduled and endpoint reads, and drain before closing its sampler.
// Existing endpoint tests never scheduled a tick concurrently with a lifecycle
// transition. Minimal failure: one in-flight tick + one endpoint + stop.
// Tier: unit; explicit Promise gates, no real waits or child processes.
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
function manualInterval(){
 let scheduled;
 return {wait:(_ms,_value,{signal})=>new Promise((resolve,reject)=>{
  const abort=()=>reject(Object.assign(Error('stopped'),{name:'AbortError'}));
  scheduled=()=>{signal.removeEventListener('abort',abort);resolve();};
  if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
 }),tick:()=>{assert.ok(scheduled);const fire=scheduled;scheduled=null;fire();}};
}

test('continuous activity captures dynamic generations and drains both tick and endpoint without overlapping reads',async()=>{
 const timer=manualInterval(),blocked=deferred(),entered=deferred(),saved=[];
 let reads=0,active=0,maximum=0,closed=0,detached=0;
 const collector=await createNaturalResourceCollector({
  browser:{newBrowserCDPSession:async()=>({send:async()=>({processInfo:[{id:1,type:'browser'},...(reads>0?[{id:3,type:'utility'}]:[])]}),detach:async()=>{detached++;}})},
  waitForInterval:timer.wait,
  samplerFactory:()=>({read:async ids=>{
   reads++;active++;maximum=Math.max(maximum,active);if(reads===2){entered.resolve();await blocked.promise;}
   active--;return {rows:ids.map(id=>({id,started:String(100+id),privateBytes:100*reads,cpu:reads})),probe:{id:9,started:'100',sampledAtMs:reads*1000,cpu:reads/10}};
  },close:async()=>{assert.equal(active,0);closed++;}}),save:async(k,v)=>saved.push([k,v]),
 });
 await collector.startTrajectory({ownerId:'owner'});collector.markStage('activity');timer.tick();await entered.promise;
 collector.markStage('clear-confirm');const endpoint=collector.checkpoint('clear-confirm');
 const cleanup=collector.close();assert.equal(closed,0);blocked.resolve();await endpoint;await cleanup;
 const trajectory=saved.find(([k])=>k==='natural-resource-trajectory')[1];
 assert.equal(maximum,1);assert.equal(closed,1);assert.equal(detached,1);assert.equal(trajectory.complete,true);
 assert.deepEqual(trajectory.samples.map(s=>s.stage),['baseline','activity','clear-confirm']);
 assert.equal(trajectory.samples[1].stageTransitionDuringCapture,true);
 assert.deepEqual(trajectory.samples[1].expectedProcessIds,[1,3]);
 assert.ok(trajectory.samples.every(s=>s.ownerId==='owner'));
 assert.deepEqual(trajectory.observedIntervals,{count:2,minMs:1000,maxMs:1000});
 await collector.close();assert.equal(closed,1);assert.throws(()=>collector.checkpoint('late'),/closed/);
});

test('trajectory budgets retain explicit incompleteness and sampling errors are rethrown after cleanup',async()=>{
 for(const mode of ['budget','error']){
  const timer=manualInterval(),saved=[],entered=deferred();let n=0,closed=0,detached=0;
  const collector=await createNaturalResourceCollector({
   browser:{newBrowserCDPSession:async()=>({send:async()=>({processInfo:[{id:1,type:'browser'}]}),detach:async()=>{detached++;}})},waitForInterval:timer.wait,
   samplerFactory:()=>({read:async()=>{n++;if(n===2&&mode==='error'){entered.resolve();throw Error('sampler-read-failed');}return {rows:[{id:1,started:'101',privateBytes:100,cpu:n}],probe:{id:9,started:'100',sampledAtMs:n*1000,cpu:n/10}};},close:async()=>{closed++;}}),save:async(k,v)=>saved.push([k,v]),
  });
  await collector.startTrajectory({ownerId:'owner',maxSamples:2});
  if(mode==='budget'){
   await collector.checkpoint('activity');await collector.checkpoint('release');
   const trajectory=await collector.stopTrajectory();assert.equal(trajectory.samples.length,2);assert.equal(trajectory.complete,false);assert.ok(trajectory.missingReasons.includes('trajectory-sample-or-byte-budget'));
   await collector.close();
  }else{
   timer.tick();await entered.promise;
   await assert.rejects(()=>collector.close(),/sampler-read-failed/);
   const trajectory=saved.find(([k])=>k==='natural-resource-trajectory')[1];assert.equal(trajectory.complete,false);assert.equal(trajectory.stopReason,'sampling-failed');
  }
  assert.equal(closed,1);assert.equal(detached,1);
 }
});

test('trajectory ownership, missing PIDs and clocks are revalidated without changing fixed endpoint residuals',()=>{
 const base=windows(),samples=[sample(0,100,1),sample(1000,1000,2),sample(2000,150,3)].map((s,i)=>({...s,ownerId:'owner',stage:['baseline','activity','recovery'][i],forcedGc:false,heapSnapshot:false}));
 samples[1].rows.push({id:3,started:'500',privateBytes:9999,cpu:0,role:'utility'});samples[1].expectedProcessIds.push(3);
 const raw={schemaVersion:1,ownerId:'owner',measurementMode:'natural',requestedIntervalMs:1000,maxSamples:512,samples,stopped:true,stopReason:'completed',missingReasons:[]};
 const expected=naturalResourceMeasurements(base)[1].value;
 const memory=naturalResourceMeasurements({...base,rawTrajectory:raw})[1];assert.equal(memory.value,expected);assert.equal(memory.rawTrajectory.complete,true);
 for(const corrupt of [x=>x.samples[1].ownerId='other',x=>x.samples[1].rows.pop(),x=>x.samples[1].clockDomain='wrong',x=>x.samples[1].sampledAtMs=0,x=>x.stopped=false]){
  const changed=structuredClone(raw);corrupt(changed);assert.equal(validateNaturalTrajectory(changed,'owner').complete,false);
 }
 const released={kind:'release',ownerId:'owner',confirmed:true,measurements:naturalResourceMeasurements({...base,rawTrajectory:raw})};
 const projected=extractDesktopScoreMeasurements(released).measurements.find(m=>m.metricId==='release.residualPrivate');
 assert.equal(projected.value,expected);assert.equal(projected.rawMeasurement.rawTrajectory.samples.length,3);
});

test('aborted activity preserves incomplete evidence and releases its sampler before rejecting',async()=>{
 const controller=new AbortController(),timer=manualInterval(),saved=[];let closed=false,detached=false;
 const collector=await createNaturalResourceCollector({signal:controller.signal,waitForInterval:timer.wait,
  browser:{newBrowserCDPSession:async()=>({send:async()=>({processInfo:[{id:1,type:'browser'}]}),detach:async()=>{detached=true;}})},
  samplerFactory:()=>({read:async()=>({rows:[{id:1,started:'100',privateBytes:100,cpu:1}],probe:{id:9,started:'100',sampledAtMs:1,cpu:0}}),close:async()=>{closed=true;}}),save:async(k,v)=>saved.push([k,v]),
 });
 await collector.startTrajectory({ownerId:'owner'});controller.abort(Error('action-aborted'));
 await assert.rejects(()=>collector.close(),/stopped/);
 assert.equal(closed,true);assert.equal(detached,true);
 const trajectory=saved.find(([k])=>k==='natural-resource-trajectory')[1];assert.equal(trajectory.complete,false);assert.ok(trajectory.missingReasons.includes('trajectory-sampling-failed'));
});
test('startup requires native binding, new interactive milestone, true restart and real correctness values',()=>{
 const native={pid:1,processInstanceId:'new'};
 const raw={ownerId:'owner',kind:'warm-start',native,confirmed:true,cacheState:'warm-profile-relaunch',previousExit:{exited:true,processInstanceId:'old'},screen:{startupTiming:{schemaVersion:1,start:0,end:123,unit:'ms',confirmed:true,endpoint:'process-created-to-visible-interactive-composer',clockSource:'electron-creation',clockDomain:'main-startup:new',nativeIdentity:native,source:'bound-production-startup-log',startupProgress:{lastStage:'main-window-composer-visible-interactive'}},correctness:{checks:[{id:'editor',expected:true,actual:true,passed:true}]}}};
 assert.equal(extractDesktopScoreMeasurements(raw).measurements[0].value,123);
 for(const corrupt of [x=>x.previousExit.processInstanceId='new',x=>x.screen.startupTiming.nativeIdentity={pid:2,processInstanceId:'new'},x=>x.screen.startupTiming.endpoint='process-created-to-composer-editable-dom']){const copy=structuredClone(raw);corrupt(copy);assert.equal(extractDesktopScoreMeasurements(copy).measurements[0].confirmed,false);}
 const reused={kind:'warm-start',reusedProcess:true,ownerId:'owner',dom:{sessionId:'owner',routeMatches:true,visibleIds:['owned-1']},scoreApplicability:{status:'not-applicable',reason:'startup-metrics-only-first-entry-per-recording'}};assert.deepEqual(extractDesktopScoreMeasurements(reused).measurements,[]);assert.equal(extractDesktopScoreMeasurements(reused).correctness.status,'passed');
 raw.screen.correctness.checks[0].actual=false;assert.equal(extractDesktopScoreMeasurements(raw).correctness.status,'failed');
});
test('input primary statistic is median and missing or untrusted endpoints remain unscored',()=>{
 const timing=n=>({schemaVersion:1,start:1,end:n+1,unit:'ms',confirmed:true,trusted:true,timeOrigin:100,clockDomain:'renderer:100',endpoint:'beforeinput-to-visible-editor-dom'});
 const raw={kind:'input',committed:true,committedTextMatches:true,inputTimings:[timing(1),timing(3),timing(90)],events:[{type:'compositionstart',trusted:true},{type:'compositionend'}]};
 const result=extractDesktopScoreMeasurements(raw);assert.equal(result.measurements[0].value,3);assert.equal(result.measurements[0].aggregation,'median');assert.equal(result.correctness.status,'passed');
 raw.inputTimings[1].trusted=false;assert.equal(extractDesktopScoreMeasurements(raw).measurements[0].confirmed,false);
});
