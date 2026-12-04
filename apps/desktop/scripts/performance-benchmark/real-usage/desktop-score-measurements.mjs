import {isDeepStrictEqual} from 'node:util';
import {verifyClear} from './lifecycle-workload.mjs';
import {naturalResourceMeasurements} from './memory-lifecycle-observations.mjs';

const finite=n=>Number.isFinite(n)&&n>=0;
const check=(id,expected,actual)=>({id,expected,actual,passed:isDeepStrictEqual(actual,expected)});
const sameOwner=(timing,raw)=>typeof raw.ownerId==='string'&&timing?.ownerId===raw.ownerId;
const rendererSpan=(t,endpoint)=>t?.schemaVersion===1&&t.confirmed===true&&t.unit==='ms'&&t.endpoint===endpoint&&finite(t.start)&&finite(t.end)&&t.end>=t.start&&finite(t.timeOrigin)&&t.clockDomain==='renderer:'+t.timeOrigin;
const median=values=>{const s=[...values].sort((a,b)=>a-b);return (s[Math.floor((s.length-1)/2)]+s[Math.floor(s.length/2)])/2;};

/** Pure adapter for fixed product boundaries; never infer latency from driver duration. */
export function extractDesktopScoreMeasurements(raw,kind=raw?.kind){
 const measurements=[],checks=[...desktopActionCorrectness(raw,kind).checks];
 const add=(metricId,value,unit,endpoint,confirmed,details={})=>measurements.push({metricId,value:finite(value)?value:null,unit,confirmed:confirmed===true&&finite(value),definition:endpoint,...details});
 const startup=raw?.screen?.startupTiming;
 if(['cold-start','warm-start','reopen'].includes(kind)&&!(raw?.scoreApplicability?.status==='not-applicable'&&raw.scoreApplicability.reason==='startup-metrics-only-first-entry-per-recording'&&raw.reusedProcess===true&&!startup)){
  const native=kind==='reopen'?raw.reopened:raw.native;
  const bound=startup?.nativeIdentity?.processInstanceId===native?.processInstanceId&&startup?.nativeIdentity?.pid===native?.pid&&typeof native?.processInstanceId==='string';
  const endpoint='process-created-to-visible-interactive-composer';
  const valid=startup?.schemaVersion===1&&startup.confirmed===true&&startup.endpoint===endpoint&&startup.unit==='ms'&&startup.clockSource==='electron-creation'&&startup.clockDomain==='main-startup:'+native?.processInstanceId&&startup.start===0&&finite(startup.end)&&bound&&startup.source==='bound-production-startup-log'&&startup.startupProgress?.lastStage==='main-window-composer-visible-interactive';
  const lifecycle=kind==='warm-start'?raw.cacheState==='warm-profile-relaunch'&&raw.previousExit?.exited===true&&raw.previousExit?.processInstanceId!==native?.processInstanceId:kind==='reopen'?raw.verdict?.confirmed===true:raw.reusedProcess!==true;
  checks.push(check('startup-native-generation-bound',true,bound),check('startup-lifecycle',true,lifecycle));
  checks.push(...(raw.screen?.correctness?.checks??[]));
  const independentEndpoint=valid&&Number.isSafeInteger(native?.pid)&&native.pid>0&&native.processInstanceId.length>0&&(kind!=='reopen'||typeof raw.before?.processInstanceId==='string'&&raw.before.processInstanceId.length>0&&raw.before.processInstanceId!==native.processInstanceId);
  add(kind==='cold-start'?'entry.coldEditable':kind==='warm-start'?'entry.warmEditable':'release.reopen',startup?.end,'ms',endpoint,valid&&lifecycle&&raw.confirmed===true,{clockDomain:startup?.clockDomain,endpointIntegrity:{confirmed:independentEndpoint,definition:endpoint},productLifecycleConfirmed:lifecycle&&raw.confirmed===true});
 }
 if(kind==='ordinary-open'){
  const t=raw.interactiveTiming,valid=rendererSpan(t,'click-to-visible-editable-owned-view')&&sameOwner(t,raw);
  add('entry.openInteractive',valid?t.end-t.start:null,'ms','click-to-visible-editable-owned-view',valid&&raw.confirmed===true,{clockDomain:t?.clockDomain});
  checks.push(...(raw.correctness?.checks??[]));
 }
 if(kind==='history-load'){
  const t=raw.timing,valid=rendererSpan(t,'first-visible-owned-message-dom')&&sameOwner(t,raw)&&raw.firstOwnedVisit===true;
  add('history.firstContent',valid?t.end-t.start:null,'ms','first-visible-owned-message-dom',valid&&raw.confirmed===true,{clockDomain:t?.clockDomain});
  checks.push(...(raw.correctness?.checks??[]));
 }
 if(kind==='input'){
  const rows=raw.inputTimings??[],valid=rows.length>0&&rows.length<=256&&rows.every(t=>rendererSpan(t,'beforeinput-to-visible-editor-dom')&&t.trusted===true);
  const samples=valid?rows.map(t=>t.end-t.start):[];
  checks.push(check('committed-input',true,raw.committed===true&&raw.committedTextMatches===true));
  add('history.input',samples.length?median(samples):null,'ms','beforeinput-to-visible-editor-dom',valid&&raw.committed===true&&raw.committedTextMatches===true,{samples,aggregation:'median'});
 }
 if(kind==='scroll'){
  const t=raw.frameTiming,points=t?.points??[],samples=t?.intervals??[];
  const valid=t?.schemaVersion===1&&t.confirmed===true&&t.trustedWheel===true&&t.endpoint==='raf-interval-during-owned-scroll'&&t.visibility==='visible'&&sameOwner(t,raw)&&t.clockDomain==='renderer:'+t.timeOrigin&&finite(t.timeOrigin)&&points.length>=2&&points.length<=256&&samples.length===points.length-1&&points.every(finite)&&samples.every((n,i)=>n>0&&n===points[i+1]-points[i]);
  add('history.scrollFrame',valid?median(samples):null,'ms','raf-interval-during-owned-scroll',valid&&raw.confirmed===true,{samples:valid?samples:[],aggregation:'median'});
  checks.push(...(raw.correctness?.checks??[]));
 }
 if(kind==='release'){
  const rows=raw.measurements??[],cpu=rows.find(m=>m.metricId==='release.idleCpu'),memory=rows.find(m=>m.metricId==='release.residualPrivate');
  if(cpu&&memory){
   const calculated=naturalResourceMeasurements({baseline:memory.rawBaseline,idle:cpu.rawWindow,recovery:memory.rawRecovery,rawTrajectory:memory.rawTrajectory,ownerId:raw.ownerId,releaseConfirmed:raw.confirmed===true&&memory.lifecycle?.releaseConfirmed===true});
   for(const m of calculated)add(m.metricId,m.value,m.unit,m.endpoint,m.confirmed,{rawMeasurement:m});
  }
  checks.push(...(raw.correctness?.checks??[]));
 }
 const evaluated=checks.filter(c=>typeof c?.id==='string'&&typeof c.passed==='boolean').map(c=>({...c,passed:c.passed===true&&isDeepStrictEqual(c.expected,c.actual)}));
 return {measurements,correctness:{status:evaluated.length?evaluated.every(c=>c.passed)?'passed':'failed':'unknown',checks:evaluated}};
}

/** Recompute business correctness from readbacks; collector booleans alone are insufficient. */
export function desktopActionCorrectness(raw,kind=raw?.kind){
 const checks=[];
 const ownerDom=dom=>{checks.push(check('route-owner',raw.ownerId,dom?.sessionId),check('exact-owner-route',true,dom?.routeMatches===true));};
 if(['history-load','ordinary-open','return','activity'].includes(kind)||(kind==='warm-start'&&raw.reusedProcess===true&&raw.dom)){ownerDom(raw.dom);checks.push(check('visible-owned-content',true,(raw.dom?.visibleIds?.length??0)>0));}
 if(['scroll','paginate'].includes(kind)){ownerDom(raw.before);ownerDom(raw.after);checks.push(check('visible-owned-scroll-advanced',true,Array.isArray(raw.before?.visibleIds)&&Array.isArray(raw.after?.visibleIds)&&!isDeepStrictEqual(raw.before.visibleIds,raw.after.visibleIds)));}
 if(kind==='search'){checks.push(check('search-owner',raw.ownerId,raw.dom?.ownerId),check('search-visible-owned-snippet',true,raw.dom?.resultVisible===true&&raw.dom?.ownedSnippetVisible===true));}
 if(kind==='preview'){ownerDom(raw.dom);checks.push(check('search-preview-owner',raw.ownerId,raw.search?.ownerId),check('search-preview-content',true,raw.search?.ownedSnippetVisible===true&&(raw.dom?.visibleIds?.length??0)>0));}
 if(kind==='buddy-open')checks.push(check('buddy-route',true,raw.routeMatches===true),check('buddy-canonical-session',true,typeof raw.canonicalSessionId==='string'&&raw.canonicalSessionId.length>0));
 if(kind==='unread')checks.push(check('read-owner-present',true,raw.after?.hasOwner===true),check('read-through-new-reply',true,Number.isFinite(raw.after?.readAt)&&raw.after.readAt>=Date.parse(raw.reply?.createdAt)));
 if(['input','compositionend'].includes(kind))checks.push(check('trusted-composition-committed',true,raw.committedTextMatches===true&&raw.events?.some(e=>e.type==='compositionstart'&&e.trusted===true)&&raw.events?.some(e=>e.type==='compositionend')));
 if(kind==='idle'){ownerDom(raw.before);ownerDom(raw.after);checks.push(check('idle-retains-visible-owner',true,(raw.after?.visibleIds?.length??0)>0));}
 if(kind==='clear-request')checks.push(check('clear-intent-does-not-claim-completion',true,raw.requestOnly===true&&raw.confirmed===false));
 if(kind==='clear-confirm')checks.push(check('durable-clear-and-empty-owned-view',true,verifyClear(raw)));
 if(kind==='release')checks.push(check('released-session-owner',raw.ownerId,raw.projection?.sessionId),check('released-session-idle',false,raw.projection?.turnInProgress),check('released-session-pending-queue',0,raw.projection?.pendingCount));
 if(['close','os-exit-or-resident'].includes(kind))checks.push(check('native-owned-process-exited',true,raw.native?.exited===true&&typeof raw.native.processInstanceId==='string'&&Number.isFinite(Date.parse(raw.native.exitUtc))),check('graceful-owned-exit','os-exit',raw.native?.disposition));
 if(kind==='reopen')checks.push(check('reopened-native-generation',true,typeof raw.before?.processInstanceId==='string'&&typeof raw.reopened?.processInstanceId==='string'&&raw.before.processInstanceId!==raw.reopened.processInstanceId),check('reopened-cleared-owner',raw.dataOwnerId??raw.ownerId,raw.reopenedOwner?.id),check('reopened-clear-boundary-present',true,Number.isFinite(new Date(raw.reopenedOwner?.clearedAt??NaN).getTime())));
 return {contractVersion:1,checks};
}
