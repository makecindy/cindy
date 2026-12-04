// P1 regression: persistent cycles formerly had only one final release window.
// Exercise production cycle orchestration with bounded sampler receipts and
// explicit clock advancement, without a browser, process launch or real waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import {observeNaturalCycle,extractNaturalCycleObservation,naturalCycleEnabled} from './cycle-resource-observations.mjs';
import {createNaturalResourceCollector} from './memory-lifecycle-observations.mjs';
const identity=iteration=>({runId:'run',buildId:'build',journeyId:'desktop-history',windowId:'history-'+iteration,scenarioId:'history-'+iteration+':measured',captureWindowId:'capture-'+iteration,processInstanceId:'sdk-generation',nativeIdentity:{pid:1,createdUtc:'2026-12-03T00:00:00Z',processInstanceId:'native-generation'},ownerId:'owner-'+iteration,neutralOwnerId:'owner-before',iteration,phase:'measured',lifecycleBoundary:'retain'});
function fixture(iteration=0){
 const id=identity(iteration),saved=[],stages=[],samples=[];let now=iteration*100000,owner=null,stage;
 const capture=()=>{const at=++now;const s={schemaVersion:1,ownerId:id.ownerId,stage,measurementMode:'natural',forcedGc:false,heapSnapshot:false,clockDomain:'os-stopwatch:9:999',sampledAtMs:at,expectedProcessIds:[1],rows:[{id:1,started:'123',role:'browser',privateBytes:(100+iteration*10+(stage==='cycle-activity'?50:stage==='cycle-after-activity'?5:0))*1048576,cpu:at/10000}]};samples.push(s);return s;};
 const collector={startTrajectory:async options=>{assert.equal(options.ownerId,id.ownerId);stage=options.stage;capture();},markStage:s=>{stage=s;stages.push(s);},window:async(s,duration)=>{stage=s;stages.push(s);const points=[capture()];for(let n=0;n<2;n++){now+=duration/2;points.push(capture());}return {stage:s,requestedMs:duration,elapsedMs:points.at(-1).sampledAtMs-points[0].sampledAtMs,samples:points};},stopTrajectory:async()=>({schemaVersion:1,ownerId:id.ownerId,measurementMode:'natural',requestedIntervalMs:1000,maxSamples:512,samples,stopped:true,stopReason:'completed',missingReasons:[],complete:true})};
 return {saved,stages,capture,options:{collector,identity:id,now:()=>now,prepareBefore:async()=>{assert.notEqual(id.neutralOwnerId,id.ownerId);owner=id.neutralOwnerId;now+=100;return {dom:{sessionId:owner,routeMatches:true}};},save:async(k,v)=>saved.push([k,structuredClone(v)]),readOwner:async()=>({ownerId:owner,surface:owner?'owned-session':'unknown',ownedRouteConfirmed:owner!==null,sampledAtMs:now,clockDomain:'renderer:1000'}),run:async()=>{owner=id.ownerId;capture();return 'activity-result';}}};
}
test('only explicit persistent multi-cycle history changes observation workload',()=>{
 const workload={journey:{id:'desktop-history'},config:{parameters:{reuseMode:'persistent',cycles:2}}};assert.equal(naturalCycleEnabled(workload),true);
 for(const copy of [{...workload,journey:{id:'desktop-entry'}},{...workload,config:{parameters:{reuseMode:'persistent',cycles:1}}},{...workload,config:{parameters:{reuseMode:'reopen-cycles',cycles:2}}}])assert.equal(naturalCycleEnabled(copy),false);
});
test('two cycles retain same generation, distinct iteration and actual fixed window/peak/post-activity facts',async()=>{
 const rows=[];
 for(const i of [0,1]){const f=fixture(i);assert.equal(await observeNaturalCycle(f.options),'activity-result');assert.deepEqual(f.stages,['cycle-before','cycle-activity','cycle-after-activity']);const raw=f.saved[0][1],extracted=extractNaturalCycleObservation(raw);assert.equal(extracted.complete,true);assert.equal(raw.iteration,i);assert.equal(raw.releaseConfirmed,false);assert.equal(raw.before.requestedMs,10000);assert.equal(raw.before.elapsedMs,10002);assert.equal(raw.observation.attributableResidualBytes,null);assert.equal(raw.observation.observedPeakPrivateBytes,(150+i*10)*1048576);assert.equal(raw.observation.unclampedDeltaBytes,5*1048576);assert.equal(raw.ownerReadbacks[0].ownerId,'owner-before');assert.equal(raw.ownerReadbacks.at(-1).ownerId,'owner-'+i);rows.push(raw);}
 assert.equal(rows[0].processInstanceId,rows[1].processInstanceId);assert.deepEqual(rows[0].nativeIdentity,rows[1].nativeIdentity);assert.equal(rows[1].observation.baselinePrivateBytes-rows[0].observation.baselinePrivateBytes,10*1048576);
});
test('unsteady baseline stays observable; hostile windows, clock, owner, generation and summary are revalidated',async()=>{
 const f=fixture();await observeNaturalCycle(f.options);const raw=f.saved[0][1];
 const unstable=structuredClone(raw);unstable.before.samples[1].rows[0].privateBytes+=500*1048576;assert.equal(extractNaturalCycleObservation(unstable).complete,true);assert.equal(extractNaturalCycleObservation(unstable).observation.baselineStability.stable,false);
 for(const corrupt of [r=>r.before.samples[0].rows=[],r=>r.after.samples[0].clockDomain='other',r=>r.ownerReadbacks[0].ownerId=null,r=>r.before.elapsedMs=10000,r=>r.iteration=-1,r=>r.rawTrajectory.samples[0].ownerId='foreign',r=>r.nativeIdentity.pid=3]){const copy=structuredClone(raw);corrupt(copy);assert.equal(extractNaturalCycleObservation(copy).complete,false);}
 const recycled=structuredClone(raw);recycled.after.samples.forEach(s=>s.rows[0].started='456');assert.ok(extractNaturalCycleObservation(recycled).observation.comparisonMissingReasons.includes('process-generation-set-changed-or-invalid'));
 raw.observation.observedPeakPrivateBytes=1;assert.equal(extractNaturalCycleObservation(raw).observation.observedPeakPrivateBytes,150*1048576);
});
test('cycle orchestration uses real collector windows, stage marking and cleanup with injected sampler time',async()=>{
 let now=0,closed=0,detached=0,owner=null;const saved=[];
 const collector=await createNaturalResourceCollector({browser:{newBrowserCDPSession:async()=>({send:async()=>({processInfo:[{id:1,type:'browser'}]}),detach:async()=>{detached++;}})},
  samplerFactory:()=>({read:async()=>({rows:[{id:1,started:'123',privateBytes:100*1048576+now,cpu:now/10000}],probe:{id:9,started:'999',sampledAtMs:++now,cpu:now/100000}}),close:async()=>{closed++;}}),
  waitForWindow:async duration=>{now+=duration;},waitForInterval:(_ms,_value,{signal})=>new Promise((_resolve,reject)=>{signal.addEventListener('abort',()=>reject(Object.assign(Error('stopped'),{name:'AbortError'})),{once:true});}),save:async(k,v)=>saved.push([k,structuredClone(v)])});
 await observeNaturalCycle({collector,identity:identity(0),prepareBefore:async()=>{owner='owner-before';return {dom:{sessionId:owner,routeMatches:true}};},readOwner:async()=>({ownerId:owner,surface:'owned-session',ownedRouteConfirmed:true,sampledAtMs:now,clockDomain:'renderer:1000'}),run:async()=>{owner='owner-0';await collector.checkpoint('cycle-activity');},save:async(k,v)=>saved.push([k,structuredClone(v)])});
 await collector.close();assert.equal(closed,1);assert.equal(detached,1);
 const raw=saved.find(([k])=>k==='natural-resource-cycle')[1];assert.equal(extractNaturalCycleObservation(raw).complete,true);assert.equal(raw.before.elapsedMs,10002);assert.equal(raw.after.elapsedMs,10002);assert.equal(raw.rawTrajectory.samples.length,8);
});
test('neutral preparation handles initial no-task page without visiting target; surface violations remain local',async()=>{
 const f=fixture();assert.equal((await f.options.readOwner()).ownerId,null);await observeNaturalCycle(f.options);
 const raw=JSON.parse(JSON.stringify(f.saved[0][1]));assert.equal(raw.preparation.ownerId,'owner-before');assert.equal(raw.preparation.endedAtMs-raw.preparation.startedAtMs,100);assert.equal(raw.rawTrajectory.samples[0].stage,'cycle-neutral-prepare');assert.deepEqual(extractNaturalCycleObservation(raw).windowAttribution,{before:true,after:true});
 for(const mode of ['before-unknown','before-changed','after-other','after-changed','after-clock','before-surface']){
  const copy=structuredClone(raw);
  if(mode==='before-unknown')copy.ownerReadbacks[0].ownerId=null;
  if(mode==='before-changed')copy.ownerReadbacks[1].ownerId='other-seeded';
  if(mode==='after-other')copy.ownerReadbacks.slice(2).forEach(o=>o.ownerId='other-seeded');
  if(mode==='after-changed')copy.ownerReadbacks[3].ownerId='other-seeded';
  if(mode==='after-clock')copy.ownerReadbacks[3].clockDomain='renderer:9999';
  if(mode==='before-surface')copy.ownerReadbacks[0].surface='unknown';
  const result=extractNaturalCycleObservation(copy);assert.equal(result.complete,false,mode);assert.equal(result.windowAttribution.before,!mode.startsWith('before'),mode);assert.equal(result.windowAttribution.after,!mode.startsWith('after'),mode);assert.equal(result.trajectory.complete,true);assert.ok(result.windows.before&&result.windows.after);
 }
});
test('failed/aborted activity saves partial evidence and preserves the original failure without inventing an after window',async()=>{
 for(const mode of ['failure','abort']){const f=fixture(),failure=Error('owned-activity-failed'),controller=new AbortController();f.options.signal=controller.signal;f.options.run=async()=>{if(mode==='abort')controller.abort(failure);throw failure;};await assert.rejects(()=>observeNaturalCycle(f.options),e=>e===failure);const raw=f.saved[0][1];assert.equal(raw.status,'incomplete');assert.equal(raw.activityCompleted,false);assert.equal(raw.after,null);assert.ok(raw.before);assert.equal(extractNaturalCycleObservation(raw).complete,false);}
});
