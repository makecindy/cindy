import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {naturalResourceMeasurements,validateNaturalTrajectory} from './memory-lifecycle-observations.mjs';

export const NATURAL_CYCLE_PROTOCOL=Object.freeze({protocol:'natural-resource-cycle-v2',parameters:Object.freeze({beforeMs:10000,afterMs:10000,settlingEnabled:false,forcedGc:false,scope:'desktop-history-persistent-cycles',beforeMeaning:'prepared-owned-neutral',preparationIncluded:true,afterMeaning:'post-activity-not-release'})});
export function naturalCycleEnabled(workload){return workload.journey.id==='desktop-history'&&workload.config.parameters.reuseMode==='persistent'&&workload.config.parameters.cycles>1;}

/** Recompute from originals; never trust a stored summary or boolean. Caller
 * must separately bind run/build/window/SDK identities to its hashed ledger. */
export function extractNaturalCycleObservation(raw){
 const missingReasons=[];
 if(raw?.schemaVersion!==1||raw.protocol!==NATURAL_CYCLE_PROTOCOL.protocol||!isDeepStrictEqual(raw.parameters,NATURAL_CYCLE_PROTOCOL.parameters)||raw.measurementMode!=='natural')missingReasons.push('cycle-protocol-invalid');
 if(!['runId','buildId','windowId','processInstanceId','captureWindowId','ownerId'].every(k=>typeof raw?.[k]==='string'&&raw[k])||raw?.journeyId!=='desktop-history'||!Number.isSafeInteger(raw.iteration)||raw.iteration<0||!['warmup','measured'].includes(raw.phase)||raw.lifecycleBoundary!=='retain')missingReasons.push('cycle-identity-invalid');
 if(!Number.isSafeInteger(raw?.nativeIdentity?.pid)||raw.nativeIdentity.pid<=0||typeof raw.nativeIdentity.processInstanceId!=='string'||!Number.isFinite(Date.parse(raw.nativeIdentity.createdUtc)))missingReasons.push('cycle-native-identity-invalid');
 const windows={};
 for(const [key,stage]of [['before','cycle-before'],['after','cycle-after-activity']]){
  const window=raw?.[key],samples=window?.samples;
  const valid=window?.stage===stage&&window.requestedMs===10000&&Array.isArray(samples)&&samples.length===3&&samples.every((s,i)=>s?.ownerId===raw.ownerId&&s.stage===stage&&s.measurementMode==='natural'&&s.forcedGc===false&&s.heapSnapshot===false&&/^os-stopwatch:\d+:\d+$/.test(s.clockDomain??'')&&s.clockDomain===samples[0].clockDomain&&Number.isFinite(s.sampledAtMs)&&(!i||s.sampledAtMs>samples[i-1].sampledAtMs)&&Array.isArray(s.rows)&&s.rows.length>0&&s.rows.length<=128&&new Set(s.rows.map(r=>r?.id)).size===s.rows.length&&s.rows.every(r=>Number.isSafeInteger(r?.id)&&r.id>0&&/^\d+$/.test(r.started)&&[r.privateBytes,r.cpu].every(n=>Number.isFinite(n)&&n>=0))&&JSON.stringify(s.rows.map(r=>r.id).sort((a,b)=>a-b))===JSON.stringify(s.expectedProcessIds))&&samples.at(-1).sampledAtMs-samples[0].sampledAtMs>=10000&&window.elapsedMs===samples.at(-1).sampledAtMs-samples[0].sampledAtMs;
  windows[key]=valid?window:null;if(!valid)missingReasons.push('cycle-'+key+'-window-invalid');
  if(valid&&samples.some(s=>{const browsers=s.rows.filter(r=>r.role==='browser');return browsers.length!==1||browsers[0].id!==raw.nativeIdentity?.pid;}))missingReasons.push('cycle-'+key+'-native-browser-binding-invalid');
 }
 const owners=Array.isArray(raw?.ownerReadbacks)?raw.ownerReadbacks:[],windowAttribution={before:false,after:false};
 const preparation=raw?.preparation,prepared=typeof raw?.neutralOwnerId==='string'&&raw.neutralOwnerId&&raw.neutralOwnerId!==raw.ownerId&&preparation?.ownerId===raw.neutralOwnerId&&preparation.confirmed===true&&Number.isFinite(preparation.startedAtMs)&&Number.isFinite(preparation.endedAtMs)&&preparation.endedAtMs>=preparation.startedAtMs&&/^driver:\d+$/.test(preparation.clockDomain??'');
 if(!prepared)missingReasons.push('cycle-neutral-preparation-unconfirmed');
 for(const key of ['before','after']){
  const pair=['start','end'].map(suffix=>owners.filter(o=>o?.stage===key+'-'+suffix)),expected=key==='before'?raw?.neutralOwnerId:raw?.ownerId;
  const valid=pair.every(matches=>matches.length===1)&&pair.every(([o])=>typeof expected==='string'&&expected&&o.ownerId===expected&&o.surface==='owned-session'&&o.ownedRouteConfirmed===true&&Number.isFinite(o.sampledAtMs)&&/^renderer:\d+(\.\d+)?$/.test(o.clockDomain??''));
  windowAttribution[key]=!!(valid&&pair[0][0].clockDomain===pair[1][0].clockDomain&&pair[1][0].sampledAtMs>=pair[0][0].sampledAtMs&&(key!=='before'||prepared)&&windows[key]&&!missingReasons.includes('cycle-'+key+'-native-browser-binding-invalid'));
  if(!windowAttribution[key])missingReasons.push('cycle-'+key+'-owner-attribution-unconfirmed');
 }
 if(owners.length!==4||!windowAttribution.before||!windowAttribution.after)missingReasons.push('cycle-route-owner-readbacks-incomplete');
 const trajectory=validateNaturalTrajectory(raw?.rawTrajectory,raw?.ownerId);
 if(!trajectory.complete)missingReasons.push('cycle-trajectory-incomplete');
 if(trajectory.complete&&Object.values(windows).filter(Boolean).some(w=>w.samples.some(s=>!trajectory.samples.some(t=>isDeepStrictEqual(s,t)))))missingReasons.push('cycle-window-not-in-trajectory');
 let observation=null;
 if(windows.before&&windows.after){
  const m=naturalResourceMeasurements({baseline:windows.before,idle:windows.before,recovery:windows.after,ownerId:raw.ownerId,releaseConfirmed:false,rawTrajectory:trajectory})[1];
  observation={baselinePrivateBytes:m.baselinePrivateBytes,afterPrivateBytes:m.recoveryPrivateBytes,unclampedDeltaBytes:m.unclampedDeltaBytes,baselineStability:m.baselineStability,absoluteWindows:m.absoluteWindows,observedPeakPrivateBytes:m.observedPeakPrivateBytes,uncertainty:m.uncertainty,processInstances:m.processInstances,comparisonMissingReasons:m.missingReasons.filter(r=>!['owner-release-unconfirmed','baseline-not-stable'].includes(r)),attributableResidualBytes:null};
  if(windows.before.samples[0].clockDomain!==windows.after.samples[0].clockDomain||windows.after.samples[0].sampledAtMs<=windows.before.samples.at(-1).sampledAtMs)missingReasons.push('cycle-window-order-or-clock-invalid');
 }
 if(raw?.status!=='complete'||raw.activityCompleted!==true||raw.releaseConfirmed!==false)missingReasons.push('cycle-activity-not-complete');
 return {complete:missingReasons.length===0,missingReasons,windows,windowAttribution,trajectory,observation};
}

/** Record explicit neutral preparation before the fixed baseline, then observe
 * existing activity without clearing, forced GC or stability selection. Partial evidence
 * survives. Cross-cycle comparisons must verify SDK and native generations. */
export async function observeNaturalCycle({collector,identity,prepareBefore,readOwner,run,save,signal,now=()=>performance.now()}){
 assert(identity?.journeyId==='desktop-history'&&Number.isSafeInteger(identity.iteration)&&identity.iteration>=0&&typeof identity.ownerId==='string'&&identity.ownerId,'natural-cycle-identity-invalid');
 const {protocol,parameters}=NATURAL_CYCLE_PROTOCOL;
 const receipt={schemaVersion:1,...identity,protocol,parameters:{...parameters},measurementMode:'natural',status:'pending',activityCompleted:false,releaseConfirmed:false,
  before:null,after:null,rawTrajectory:null,ownerReadbacks:[],missingReasons:[],
  interpretation:'fixed pre/post activity observations; post-activity is not owner release; sampled peak is not lifetime peak; repeated cycles are dependent samples, not independent runs'};
 let failure,result;
 const owner=async stage=>{const observed=await readOwner();receipt.ownerReadbacks.push({stage,...observed});};
 try{
  signal?.throwIfAborted();
  await collector.startTrajectory({ownerId:identity.ownerId,stage:'cycle-neutral-prepare'});
  receipt.preparation={ownerId:identity.neutralOwnerId,confirmed:false,startedAtMs:now(),endedAtMs:null,clockDomain:'driver:'+process.pid};
  const prepared=await prepareBefore();receipt.preparation.endedAtMs=now();
  receipt.preparation.confirmed=prepared?.dom?.sessionId===identity.neutralOwnerId&&prepared.dom.routeMatches===true&&identity.neutralOwnerId!==identity.ownerId;
  assert(receipt.preparation.confirmed,'Cycle neutral preparation not confirmed');
  await owner('before-start');receipt.before=await collector.window('cycle-before',parameters.beforeMs);await owner('before-end');
  collector.markStage('cycle-activity');result=await run();receipt.activityCompleted=true;
  signal?.throwIfAborted();
  await owner('after-start');receipt.after=await collector.window('cycle-after-activity',parameters.afterMs);await owner('after-end');
 }catch(error){failure=error;receipt.missingReasons.push(signal?.aborted?'cycle-aborted':'cycle-activity-or-sampling-failed');}
 try{receipt.rawTrajectory=await collector.stopTrajectory();}catch(error){failure??=error;receipt.missingReasons.push('cycle-trajectory-incomplete');}
 if(!receipt.rawTrajectory?.complete)receipt.missingReasons.push('cycle-trajectory-incomplete');
 receipt.status=failure||receipt.missingReasons.length?'incomplete':'complete';
 const extracted=extractNaturalCycleObservation(receipt);receipt.observation=extracted.observation;receipt.missingReasons=[...new Set([...receipt.missingReasons,...extracted.missingReasons])];
 if(!extracted.complete)receipt.status='incomplete';
 await save('natural-resource-cycle',receipt);
 if(failure)throw failure;
 return result;
}
