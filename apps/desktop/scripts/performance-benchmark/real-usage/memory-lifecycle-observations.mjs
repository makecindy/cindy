import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {processSampler} from './resource-window.mjs';

const median=values=>{const xs=[...values].sort((a,b)=>a-b);return (xs[Math.floor((xs.length-1)/2)]+xs[Math.floor(xs.length/2)])/2;};
const identity=row=>`${row.id}:${row.started}`;
const valid=row=>row&&Number.isSafeInteger(row.id)&&row.id>0&&/^\d+$/.test(row.started)&&[row.privateBytes,row.cpu].every(n=>Number.isFinite(n)&&n>=0);
export const NATURAL_RESOURCE_PREPARATION_PROTOCOL=Object.freeze({protocol:'natural-resource-fixed-window-v1',parameters:Object.freeze({
 baselineMs:10000,settlingEnabled:false,stabilityRule:'range<=max(2MiB,1percent-of-median)',baselineSelection:'independent-fixed-window',trajectoryMaxSamples:512,trajectoryMaxRetainedBytes:1048576,
})});
export const NATURAL_RESOURCE_SETTLING_DIAGNOSTIC_PROTOCOL=Object.freeze({protocol:'natural-resource-settling-v1',parameters:Object.freeze({
 settlingMaxMs:120000,settlingIntervalMs:5000,settlingSamples:3,minSettlingSpanMs:10000,baselineMs:10000,
 stabilityRule:'range<=max(2MiB,1percent-of-median)',baselineSelection:'first-qualified-then-independent-fixed-window',trajectoryMaxSamples:512,trajectoryMaxRetainedBytes:1048576,
})});

/** Pure, inspectable natural measurements. No RSS subtraction or forced GC. */
export function naturalResourceMeasurements({baseline,idle,recovery,ownerId,releaseConfirmed,rawTrajectory}){
 const rawBaseline=baseline,rawIdle=idle,rawRecovery=recovery,fail=[];
 const normalize=g=>{if(!Array.isArray(g?.samples)||g.samples.some(s=>!s||!Array.isArray(s.rows)||s.rows.some(r=>!valid(r)))){fail.push('malformed-resource-window');return {...g,samples:[]};}return g;};
 [baseline,idle,recovery]=[baseline,idle,recovery].map(normalize);
 const groups=[baseline,idle,recovery];
 for(const group of groups)if(!group?.samples?.length||group.samples.length<2)fail.push('insufficient-stage-samples');
 const all=groups.flatMap(g=>g?.samples??[]),first=baseline?.samples?.[0];
 const ids=first?.rows?.map(identity).sort()??[];
 if(!ids.length||all.some(s=>!Array.isArray(s.rows)||s.rows.some(r=>!valid(r))||JSON.stringify(s.rows.map(identity).sort())!==JSON.stringify(ids)))fail.push('process-generation-set-changed-or-invalid');
 if(all.some(s=>s.clockDomain!==first?.clockDomain||!Number.isFinite(s.sampledAtMs)))fail.push('mixed-or-invalid-clock');
 if(all.some(s=>JSON.stringify(s.rows.map(r=>r.id).sort((a,b)=>a-b))!==JSON.stringify(s.expectedProcessIds)))fail.push('incomplete-owned-process-coverage');
 if(groups.some(g=>g.samples.some((s,i)=>i>0&&s.sampledAtMs<=g.samples[i-1].sampledAtMs)))fail.push('non-monotonic-stage-clock');
 if(all.some(s=>s.forcedGc===true||s.heapSnapshot===true))fail.push('diagnostic-perturbation');
 if(all.some(s=>s.measurementMode!=='natural'))fail.push('diagnostic-or-unknown-mode');
 if(!releaseConfirmed)fail.push('owner-release-unconfirmed');
 if(baseline?.preparation&&baseline.preparation.status!=='complete')fail.push('baseline-preparation-'+(baseline.preparation.status??'unknown'));
 const baseValues=(baseline?.samples??[]).map(s=>s.rows.reduce((sum,r)=>sum+r.privateBytes,0));
 const baseMedian=baseValues.length?median(baseValues):null;
 const spread=baseValues.length?Math.max(...baseValues)-Math.min(...baseValues):null;
 const stabilityLimit=baseMedian===null?null:Math.max(2*1024*1024,baseMedian*0.01);
 const stable=spread!==null&&spread<=stabilityLimit;
 if(!stable)fail.push('baseline-not-stable');
 const begin=idle?.samples?.[0],end=idle?.samples?.at(-1);
 const wallMs=end?.sampledAtMs-begin?.sampledAtMs;
 const idleIds=begin?.rows?.map(identity).sort()??[];
 const cpuRows=idleIds.map(id=>{const a=begin?.rows?.find(r=>identity(r)===id),b=end?.rows?.find(r=>identity(r)===id);return {processInstanceId:id,pid:b?.id??null,birthTicks:b?.started??null,role:b?.role??null,cpuBeforeSeconds:a?.cpu??null,cpuAfterSeconds:b?.cpu??null,cpuDeltaSeconds:b&&a?b.cpu-a.cpu:null};});
 const cpuFailures=[];
 if(!idle?.samples||idle.samples.length<2||!idleIds.length)cpuFailures.push('insufficient-idle-samples');
 if(idle?.samples?.some(s=>JSON.stringify(s.rows.map(identity).sort())!==JSON.stringify(idleIds)||JSON.stringify(s.rows.map(r=>r.id).sort((a,b)=>a-b))!==JSON.stringify(s.expectedProcessIds)))cpuFailures.push('idle-process-generation-or-coverage-invalid');
 if(idle?.samples?.some((s,i)=>s.clockDomain!==begin.clockDomain||!Number.isFinite(s.sampledAtMs)||(i>0&&s.sampledAtMs<=idle.samples[i-1].sampledAtMs)))cpuFailures.push('idle-clock-invalid');
 if(idle?.samples?.some(s=>s.measurementMode!=='natural'||s.forcedGc===true||s.heapSnapshot===true))cpuFailures.push('idle-not-natural');
 const cpuValid=wallMs>0&&cpuRows.length>0&&cpuRows.every(r=>Number.isFinite(r.cpuDeltaSeconds)&&r.cpuDeltaSeconds>=0);
 if(!cpuValid)cpuFailures.push('invalid-cpu-delta-or-wall-interval');
 const last=recovery?.samples?.at(-1),lastPrivate=last?.rows?.reduce((sum,r)=>sum+r.privateBytes,0)??null;
 const trajectory=rawTrajectory?validateNaturalTrajectory(rawTrajectory,ownerId):null;
 const absolute=group=>({samples:group.samples.map(s=>({sampledAtMs:s.sampledAtMs,clockDomain:s.clockDomain,privateBytes:s.rows.reduce((n,r)=>n+r.privateBytes,0),
  coverageConfirmed:s.rows.length>0&&new Set(s.rows.map(r=>r.id)).size===s.rows.length&&JSON.stringify(s.rows.map(r=>r.id).sort((a,b)=>a-b))===JSON.stringify(s.expectedProcessIds)})),meaning:'sampled Chromium-owned private commit; includes in-process and owned utility collection cost, not pure business memory; coverage flag does not assert release attribution'});
 const peakSamples=trajectory?.complete?trajectory.samples:[];
 const common={schemaVersion:1,ownerId,measurementMode:'natural',scope:'CDP-owned-Chromium-processes',processInstances:ids,confirmed:fail.length===0,missingReasons:fail,
  processPolicy:'fixed Chromium-owned process generation set; driver and OS sampler excluded; unexpected births/exits invalidate aggregate',
  lifecycle:{baselineStage:baseline?.stage,idleStage:idle?.stage,recoveryStage:recovery?.stage,releaseConfirmed,baselineMs:baseline?.elapsedMs,recoveryMs:recovery?.elapsedMs},
  retainedPolicy:releaseConfirmed?'application runtime remains resident; owner clear/release confirmed by lifecycle receipts; extra private commit is not proof of leakage':'application runtime remains resident; owner clear/release unconfirmed; absolute observation and raw delta do not establish release effects'};
 return [
  {...common,metricId:'release.idleCpu',unit:'percent',value:cpuFailures.length===0?cpuRows.reduce((n,r)=>n+r.cpuDeltaSeconds,0)*100000/wallMs:null,confirmed:cpuFailures.length===0,processInstances:idleIds,
   endpoint:'process-cpu-delta-over-natural-idle',cpuDenominator:'one-logical-core-100-percent',wallMs,processes:cpuRows,missingReasons:cpuFailures,rawWindow:rawIdle},
  {...common,metricId:'release.residualPrivate',unit:'MiB',value:common.confirmed?Math.max(0,lastPrivate-baseMedian)/1048576:null,endpoint:'natural-private-commit-residual',
   baselinePrivateBytes:baseMedian,recoveryPrivateBytes:lastPrivate,unclampedDeltaBytes:lastPrivate!==null&&baseMedian!==null?lastPrivate-baseMedian:null,
   baselineStability:{samples:baseValues.length,spreadBytes:spread,limitBytes:stabilityLimit,stable,rule:'range<=max(2MiB,1percent-of-median); validity rule, not product performance budget'},
   absoluteWindows:{baseline:absolute(baseline),recovery:absolute(recovery)},
   observedPeakPrivateBytes:peakSamples.length?Math.max(...peakSamples.map(s=>s.rows.reduce((n,r)=>n+r.privateBytes,0))):null,
   peakMeaning:'maximum sampled trajectory private commit; not guaranteed lifetime peak; null when trajectory invalid',
   uncertainty:{baselineSpreadBytes:spread,attributionConfirmed:common.confirmed,reasons:[...fail],deltaMeaning:'raw endpoint minus baseline median; not proof of owner release saving or leakage'},
   rawBaseline,rawRecovery,...(trajectory?{rawTrajectory:trajectory}:{})},
 ];
}

/** Default: one prospective fixed window, regardless of natural fluctuation.
 * Optional diagnostic settling retains every sample and its cost, then takes
 * one independent baseline. Neither mode selects by activity/recovery values. */
export async function prepareNaturalBaseline({collector,ownerId,save,signal,now=()=>performance.now(),waitForInterval=delay,startedAtMs,mode='fixed-window'}){
 assert(['fixed-window','settling-diagnostic'].includes(mode),'unknown-natural-preparation-mode');
 const {protocol,parameters}=mode==='fixed-window'?NATURAL_RESOURCE_PREPARATION_PROTOCOL:NATURAL_RESOURCE_SETTLING_DIAGNOSTIC_PROTOCOL,start=startedAtMs??now();
 const receipt={schemaVersion:1,protocol,parameters:{...parameters},ownerId,status:'pending',clockDomain:'driver:'+process.pid,startedAtMs:start,settlingEndedAtMs:null,endedAtMs:null,settlingElapsedMs:null,totalElapsedMs:null,
  samples:[],candidates:[],missingReasons:[],measurementMode:'natural',mode,costBoundary:'all pre-activity observation and optional diagnostic settling; process CPU/private commit includes owned utility cost; sampler CPU reported separately; never a product improvement'};
 let baseline={stage:'baseline-neutral-owner',requestedMs:parameters.baselineMs,elapsedMs:0,samples:[]},finishing=false;
 const elapsed=()=>now()-start;
 const finish=async(status,reasons=[])=>{
  finishing=true;
  receipt.status=status;receipt.missingReasons=[...new Set(reasons)];receipt.endedAtMs=now();receipt.settlingEndedAtMs??=receipt.endedAtMs;
  receipt.settlingElapsedMs=receipt.settlingEndedAtMs-start;receipt.totalElapsedMs=receipt.endedAtMs-start;receipt.settlingQualified=Number.isInteger(receipt.qualifiedCandidateIndex);
  baseline={...baseline,preparation:receipt};await save('natural-resource-baseline-preparation',receipt);return baseline;
 };
 const quality=samples=>{
  const group={stage:'baseline-settling',samples,elapsedMs:samples.at(-1)?.sampledAtMs-samples[0]?.sampledAtMs};
  return naturalResourceMeasurements({baseline:group,idle:group,recovery:group,ownerId,releaseConfirmed:true})[1];
 };
 const budgetFailure=()=>{const status=collector.trajectoryStatus();return status.collecting?null:status.missingReasons?.length?status.missingReasons:['trajectory-not-collecting'];};
 try{
  if(mode==='fixed-window'){
   signal?.throwIfAborted();receipt.settlingEndedAtMs=start;
   baseline=await collector.window('baseline-neutral-owner',parameters.baselineMs);
   signal?.throwIfAborted();
   const assessment=quality(baseline.samples);receipt.fixedBaselineStability=assessment.baselineStability??null;
   const invalid=assessment.missingReasons.filter(reason=>reason!=='baseline-not-stable');
   if(baseline.samples.length!==3||baseline.samples.at(-1)?.sampledAtMs-baseline.samples[0]?.sampledAtMs<parameters.baselineMs)invalid.push('fixed-baseline-window-incomplete');
   // Capture validity and natural fluctuation are separate. Never wait for the
   // product to settle or select a later, more flattering baseline.
   return await finish(invalid.length?'invalid':'complete',invalid);
  }
  collector.markStage('baseline-settling');
  while(true){
   signal?.throwIfAborted();const before=elapsed();
   if(!Number.isFinite(before)||before<0)return await finish('invalid',['preparation-clock-invalid']);
   if(before>=parameters.settlingMaxMs)return await finish('timeout',['baseline-settling-timeout']);
   const budget=budgetFailure();if(budget)return await finish('budget',budget);
   const current=await collector.checkpoint('baseline-settling');receipt.samples.push(current);
   const prior=receipt.samples.at(-2),first=receipt.samples[0];
   if(current.ownerId!==ownerId||current.measurementMode!=='natural'||current.forcedGc!==false||current.heapSnapshot!==false||!/^os-stopwatch:\d+:\d+$/.test(current.clockDomain??'')||current.clockDomain!==first.clockDomain||!Number.isFinite(current.sampledAtMs)||(prior&&current.sampledAtMs<=prior.sampledAtMs))return await finish('invalid',['settling-owner-mode-or-clock-invalid']);
   const afterBudget=budgetFailure();if(afterBudget)return await finish('budget',afterBudget);
   if(elapsed()>parameters.settlingMaxMs)return await finish('timeout',['baseline-settling-timeout']);
   const candidate=receipt.samples.slice(-parameters.settlingSamples);
   const assessment=quality(candidate),spanMs=candidate.at(-1).sampledAtMs-candidate[0].sampledAtMs;
   const qualified=candidate.length===parameters.settlingSamples&&spanMs>=parameters.minSettlingSpanMs&&assessment.confirmed===true;
   receipt.candidates.push({firstSampleIndex:receipt.samples.length-candidate.length,lastSampleIndex:receipt.samples.length-1,spanMs,qualified,stability:assessment.baselineStability??null,missingReasons:assessment.missingReasons});
   const invalid=assessment.missingReasons.filter(reason=>!['insufficient-stage-samples','baseline-not-stable','process-generation-set-changed-or-invalid'].includes(reason));
   if(invalid.length)return await finish('invalid',invalid);
   if(qualified){
    receipt.settlingEndedAtMs=now();receipt.qualifiedCandidateIndex=receipt.candidates.length-1;
    baseline=await collector.window('baseline-neutral-owner',parameters.baselineMs);
    const finalBudget=budgetFailure();if(finalBudget)return await finish('budget',finalBudget);
    const independent=quality(baseline.samples),last=candidate.at(-1),head=baseline.samples[0];
    const sameGeneration=head?.clockDomain===last.clockDomain&&JSON.stringify(head?.rows?.map(identity).sort())===JSON.stringify(last.rows.map(identity).sort());
    const follows=head?.sampledAtMs>last.sampledAtMs;
    receipt.fixedBaselineStability=independent.baselineStability??null;
    if(!sameGeneration||!follows)return await finish('invalid',['baseline-generation-or-clock-changed-after-settling']);
    if(baseline.samples.length!==parameters.settlingSamples||baseline.samples.at(-1).sampledAtMs-head.sampledAtMs<parameters.baselineMs)return await finish('invalid',['independent-baseline-window-incomplete']);
    if(!independent.confirmed)return await finish('baseline-invalid',independent.missingReasons);
    return await finish('complete');
   }
   await waitForInterval(Math.min(parameters.settlingIntervalMs,Math.max(0,parameters.settlingMaxMs-elapsed())),undefined,{signal});
  }
 }catch(error){
  if(finishing)throw error;
  await finish(signal?.aborted?'aborted':'sampling-failed',[signal?.aborted?'baseline-preparation-aborted':'baseline-preparation-sampling-failed']);throw error;
 }
}

/** Dynamic activity samples explain costs; they never replace fixed endpoint
 * windows or contribute new process generations to the residual baseline. */
export function validateNaturalTrajectory(raw,ownerId){
 const reasons=new Set(Array.isArray(raw?.missingReasons)?raw.missingReasons:[]);
 const samples=Array.isArray(raw?.samples)?raw.samples:[];
 const stageValid=s=>typeof s==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(s);
 if(raw?.schemaVersion!==1||raw.ownerId!==ownerId||typeof ownerId!=='string'||!ownerId||raw.measurementMode!=='natural')reasons.add('trajectory-owner-or-mode-invalid');
 if(!Number.isInteger(raw?.maxSamples)||raw.maxSamples<2||raw.maxSamples>512||samples.length<2||samples.length>raw.maxSamples)reasons.add('trajectory-sample-budget-or-insufficient');
 if(!Number.isFinite(raw?.requestedIntervalMs)||raw.requestedIntervalMs<250||raw.requestedIntervalMs>10000)reasons.add('trajectory-interval-invalid');
 const first=samples[0],intervals=[];
 for(const [i,s]of samples.entries()){
  if(s?.ownerId!==ownerId||s.measurementMode!=='natural'||s.forcedGc!==false||s.heapSnapshot!==false||!stageValid(s.stage))reasons.add('trajectory-sample-owner-mode-or-stage-invalid');
  if(!Array.isArray(s?.rows)||s.rows.length===0||s.rows.length>128||s.rows.some(r=>!valid(r))||new Set(s.rows.map(r=>r.id)).size!==s.rows.length||!Array.isArray(s.expectedProcessIds)||JSON.stringify(s.rows.map(r=>r.id).sort((a,b)=>a-b))!==JSON.stringify(s.expectedProcessIds))reasons.add('trajectory-process-coverage-invalid');
  if(typeof s?.clockDomain!=='string'||!/^os-stopwatch:\d+:\d+$/.test(s.clockDomain)||s.clockDomain!==first?.clockDomain||!Number.isFinite(s?.sampledAtMs)||s.sampledAtMs<0)reasons.add('trajectory-clock-invalid');
  if(i){const interval=s?.sampledAtMs-samples[i-1]?.sampledAtMs;if(!(interval>0))reasons.add('trajectory-clock-not-monotonic');else intervals.push(interval);}
 }
 if(raw?.stopped!==true||raw.stopReason!=='completed')reasons.add('trajectory-not-completed');
 return {...raw,complete:reasons.size===0,missingReasons:[...reasons],samples,
  observedIntervals:{count:intervals.length,minMs:intervals.length?Math.min(...intervals):null,maxMs:intervals.length?Math.max(...intervals):null},
  processPolicy:'dynamic Chromium-owned process generations per sample; never a fixed-set residual baseline',
  peakMeaning:'maximum observed private commit, not an instantaneous or guaranteed lifetime peak'};
}

export async function createNaturalResourceCollector({browser,signal,save,samplerFactory=processSampler,waitForInterval=delay,waitForWindow=delay}){
 const cdp=await browser.newBrowserCDPSession();let sampler;
 try{sampler=samplerFactory();}catch(error){await cdp.detach();throw error;}
 let closed=false,closing=false,tail=Promise.resolve(),pending=0,trajectory=null,currentStage=null;
 let loop=null,stopPromise=null,closePromise=null,stopping=false,failure=null,retainedBytes=0;
 const wake=new AbortController();
 const abort=()=>wake.abort(signal.reason);
 signal?.addEventListener('abort',abort,{once:true});
 const stageValid=stage=>typeof stage==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(stage);
 const budgetStop=reason=>{trajectory.stopReason=reason;trajectory.missingReasons.push(reason);stopping=true;wake.abort();};
 function markStage(stage){
  assert(stageValid(stage),'natural-resource-stage-invalid');
  currentStage=stage;
  if(trajectory&&!stopping){
   if(trajectory.stages.length>=64){budgetStop('trajectory-stage-budget');return;}
   trajectory.stages.push({stage,firstSampleIndex:trajectory.samples.length,atMs:performance.now(),clockDomain:'driver:'+process.pid});
  }
 }
 async function capture(stage){
  signal?.throwIfAborted();
  const {processInfo}=await cdp.send('SystemInfo.getProcessInfo');
  assert(processInfo.length>0&&processInfo.length<=128&&processInfo.every(p=>Number.isSafeInteger(p.id)&&p.id>0)&&new Set(processInfo.map(p=>p.id)).size===processInfo.length,'owned-process-budget');
  const {rows,probe}=await sampler.read(processInfo.map(p=>p.id));signal?.throwIfAborted();
  const sample={schemaVersion:1,stage,measurementMode:'natural',sampledAtMs:probe.sampledAtMs,clockDomain:'os-stopwatch:'+probe.id+':'+probe.started,
   expectedProcessIds:processInfo.map(p=>p.id).sort((a,b)=>a-b),rows:rows.map(r=>({...r,role:processInfo.find(p=>p.id===r.id)?.type??'unknown'})),probe:{pid:probe.id,birthTicks:probe.started,cpuSeconds:probe.cpu},
   privateBytesMeaning:'Windows PrivateMemorySize64: private committed bytes; not working set',forcedGc:false,heapSnapshot:false,
   ...(trajectory?{ownerId:trajectory.ownerId,stageAtCaptureEnd:currentStage,stageTransitionDuringCapture:currentStage!==stage}:{})};
  await save('natural-resource-'+stage,sample);
  if(trajectory&&!trajectory.stopped){
   const bytes=Buffer.byteLength(JSON.stringify(sample));
   if(trajectory.samples.length>=trajectory.maxSamples||retainedBytes+bytes>trajectory.maxRetainedBytes){if(!stopping)budgetStop('trajectory-sample-or-byte-budget');}
   else{trajectory.samples.push(sample);retainedBytes+=bytes;}
  }
  return sample;
 }
 function checkpoint(stage){
  assert(!closed&&!closing,'natural-resource-collector-closed');
  assert(stageValid(stage),'natural-resource-stage-invalid');
  if(failure)return Promise.reject(failure);
  // At most one caller and one periodic tick may wait; no unbounded promise queue.
  assert(pending<2,'natural-resource-concurrent-request-budget');pending++;
  const task=tail.then(()=>capture(stage));
  tail=task.then(()=>{pending--;},error=>{pending--;failure??=error;});
  return task;
 }
 async function startTrajectory({ownerId,stage='baseline',intervalMs=1000,maxSamples=512}={}){
  assert(!trajectory&&!closing&&!closed,'natural-resource-trajectory-already-started-or-closed');
  assert(typeof ownerId==='string'&&ownerId.length>0&&ownerId.length<=256,'natural-resource-owner-required');
  assert(Number.isInteger(maxSamples)&&maxSamples>=2&&maxSamples<=512&&Number.isFinite(intervalMs)&&intervalMs>=250&&intervalMs<=10000,'natural-resource-trajectory-budget');
  trajectory={schemaVersion:1,ownerId,measurementMode:'natural',scope:'CDP-owned-Chromium-processes',requestedIntervalMs:intervalMs,maxSamples,maxRetainedBytes:1024*1024,samples:[],stages:[],stopped:false,stopReason:null,missingReasons:[],
   cadence:'singleflight; one interval after each completed periodic sample; actual intervals reported',stageClock:'driver markers are not subtracted from OS sample clocks'};
  markStage(stage);await checkpoint(stage);
  loop=(async()=>{
   try{
    while(!stopping){
     await waitForInterval(intervalMs,undefined,{signal:wake.signal});
     if(stopping)break;
     await checkpoint(currentStage);
    }
   }catch(error){
    if(!(stopping&&wake.signal.aborted&&!signal?.aborted&&error?.name==='AbortError')){
     failure??=error;trajectory.missingReasons.push('trajectory-sampling-failed');trajectory.stopReason='sampling-failed';stopping=true;
    }
   }
  })();
 }
 function stopTrajectory(){
  if(!trajectory)return Promise.resolve(null);
  return stopPromise??=(async()=>{
   stopping=true;wake.abort();await loop;await tail;
   trajectory.stopped=true;trajectory.stopReason??=failure?'sampling-failed':'completed';
   if(failure&&!trajectory.missingReasons.includes('trajectory-sampling-failed'))trajectory.missingReasons.push('trajectory-sampling-failed');
   trajectory=validateNaturalTrajectory(trajectory,trajectory.ownerId);
   try{await save('natural-resource-trajectory',trajectory);}catch(error){if(failure&&error!==failure)throw new AggregateError([failure,error],'Natural resource collection and evidence save failed');throw error;}
   if(failure)throw failure;
   return trajectory;
  })();
 }
 return {checkpoint,markStage,startTrajectory,stopTrajectory,trajectoryStatus:()=>({collecting:!!trajectory&&!stopping&&!failure,missingReasons:[...(trajectory?.missingReasons??[])]}),async window(stage,durationMs){
  assert(Number.isFinite(durationMs)&&durationMs>=1000&&durationMs<=120000,'natural-window-must-be-1000..120000ms');
  if(trajectory)markStage(stage);
  const samples=[await checkpoint(stage)];
  for(let n=0;n<2;n++){await waitForWindow(durationMs/2,undefined,{signal});samples.push(await checkpoint(stage));}
  return {stage,requestedMs:durationMs,elapsedMs:samples.at(-1).sampledAtMs-samples[0].sampledAtMs,samples};
 },close(){
  return closePromise??=(async()=>{
   closing=true;const errors=[];
   try{await stopTrajectory();await tail;}catch(error){errors.push(error);}
   finally{
    signal?.removeEventListener('abort',abort);
    try{await sampler.close();}catch(error){errors.push(error);}
    try{await cdp.detach();}catch(error){errors.push(error);}
    closed=true;
   }
   if(errors.length===1)throw errors[0];if(errors.length)throw new AggregateError(errors,'Natural resource collection or cleanup failed');
  })();
 }};
}
