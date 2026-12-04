import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createDesktopFinalizer,recordDesktopAction,runDesktopFinalStep,withOwnedDesktopReopen} from './desktop-workload-lifetime.mjs';
import {runUi,desktopFailureReceipt} from './candidate-ui.mjs';
import {importFrozenRuntimeWindows} from '../collection-handoff.mjs';
import {withCollectionWindow} from '../collection-window.mjs';
import {historyDataset,prepareHistory,historyViewport,releaseHistoryRoute} from './history-workload.mjs';
import {openHistory as openOwnedHistory,scrollHistory,searchHistory,openBuddy,ensureBuddy,reloadOwnedFixturePage,exerciseUnread,releaseOwnedDesktopFixtures} from './history-workload-actions.mjs';
import {desktopActionCorrectness} from './desktop-score-measurements.mjs';
import {captureJourneyPageEnvironment} from './journey-score-environment.mjs';
import {createNaturalResourceCollector,naturalResourceMeasurements,prepareNaturalBaseline} from './memory-lifecycle-observations.mjs';
import {naturalCycleEnabled,observeNaturalCycle} from './cycle-resource-observations.mjs';
import {exerciseComposition} from './desktop-workload-input.mjs';
import {clearOwnedSession,verifyLifecycle,recordProcessReopenEvidence} from './lifecycle-workload.mjs';
import {evidenceRef,indexDesktopExports,mapDesktopObservations,retainDesktopGenerationProofs,collectQuotaApplicability} from './desktop-workload-evidence.mjs';
import {observeOwnedQuotaAttempt,OwnedQuotaAttemptError} from './quota-workload.mjs';
import {isAuxiliaryEntryQuota} from './workload-evidence.mjs';

/** Resource exit is independent of clear/reopen business correctness. The
 * caller still supplies the hash-bound OS exit original to cleanup assessment. */
export function desktopRuntimeCleanupFacts({before,closed,verdict}){
 const confirmed=Number.isSafeInteger(before?.pid)&&before.pid>0&&typeof before.processInstanceId==='string'&&before.processInstanceId.length>0&&Number.isFinite(Date.parse(before.createdUtc))&&closed?.pid===before.pid&&closed.processInstanceId===before.processInstanceId&&closed.createdUtc===before.createdUtc&&closed.exited===true&&closed.released===true&&closed.disposition==='os-exit'&&Number.isFinite(Date.parse(closed.exitUtc))&&Date.parse(closed.exitUtc)>=Date.parse(before.createdUtc);
 return {confirmed,released:confirmed,productLifecycle:{confirmed:verdict?.confirmed===true,reasons:verdict?.reasons??[]}};
}

/** Candidate-only production adapter. Context persists across warmup/measured journeys. */
export async function runDesktopWorkload({scene,ctx,root,dest,workload,signal,record,registerCleanup}) {
 if(workload.config.adapter!=='candidate')return {blocked:'Use desktop-workload-seam.mjs for explicitly isolated production-path validation; no fixture fallback to candidate'};
 const sharedAccount=ctx.workloadClientProfile==='account'&&ctx.workloadOwnedSyntheticOnly===true;
 const sharedLocal=workload.config.clientProfile==='anonymous'&&workload.config.dataset?.engine?.providerBoundary==='synthetic-loopback';
 const sharedRuntime=sharedAccount||sharedLocal;
 const sharedColdStart=sharedRuntime&&!ctx.accountOptions;
 if(!ctx['package-build']||!ctx.workloadProfileProvenance?.validated)return {blocked:'Requires suite-verified dedicated profile and candidate manifest'};
 if(sharedAccount){
  if(ctx.workloadProfileProvenance.kind!=='account'||ctx.workloadProfileProvenance.candidateBuildHash!==ctx.candidateBuild?.asarSha256)return {blocked:'Dedicated owned-fixture account provenance mismatch'};
  const {ensureWorkloadCandidate}=await import('./account-scene.mjs');await ensureWorkloadCandidate(ctx,root);
 }else if(!ctx.workloadIsolatedClient||ctx.workloadProfileProvenance.kind!=='anonymous'||ctx.workloadProfileProvenance.candidateBuildHash!==ctx.candidateBuild?.asarSha256||workload.config.clientProfile!=='anonymous'||!ctx['test-profile'])return {blocked:'Anonymous restore requires accepted test-profile; account fixture writes require explicit dedicated-account-owned-fixture context'};
 if(sharedLocal){const {ensureLocalWorkloadCandidate}=await import('./engine-workload-local.mjs');await ensureLocalWorkloadCandidate({scene,ctx,root,dest,workload,signal,record,registerCleanup});}
 const build=JSON.parse(await readFile(ctx['package-build'],'utf8')),p=workload.config.parameters,base=path.join(dest,'desktop');await mkdir(base,{recursive:true});
 const files=[],pending=[],exports=[],applicability=[],resourcePreparationEvidenceRefs=[],resourceCycleEvidenceRefs=[],scenarioIds=[scene.id],recordedActionIds=[];let recovery=null,failure,phase='driver-start',quotaApplicability=null,primaryCompleted=false,quotaFailureRecorded=false,quotaCapture=null;
 const existing=ctx.workloadDesktopSession;
 const state=ctx.workloadDesktopSession??={ownerId:randomUUID(),activeId:randomUUID(),launched:false,launchBase:base,sceneId:scene.id,dataset:null,activeWindow:null,sdkIdentity:null,processIdentity:null};
 let settled;state.driverSettled=new Promise(resolve=>{settled=resolve;});
 state.stopping=false;state.ownedEntries??=[];
 if(sharedRuntime){state.activeId=ctx.accountOptions.id;state.launchBase=ctx.accountOptions.base;state.home=ctx.accountOptions.ownedHome;state.launched=true;state.everLaunched=true;}
 state.sceneId=scene.id;state.home??=path.join(ctx.out,'work','desktop-workloads',state.ownerId);
 const options=()=>({id:state.activeId,base:state.launchBase,repo:root,manifest:ctx['package-build'],source:ctx['test-profile'],ownedHome:state.home,deliveryOwner:{root:ctx.out,runId:ctx.runId,sceneId:state.sceneId},signal});
 state.openedHistoryIds??=new Set();
 const openHistory=async(page,entry,options)=>{const receipt=await openOwnedHistory(page,entry,options);state.openedHistoryIds.add(entry.id);return receipt;};
 const launchFile=()=>path.join(state.launchBase,state.activeId+'-launch.json');
 const save=async(kind,raw)=>{const bytes=Buffer.isBuffer(raw)?raw:Buffer.from(JSON.stringify(raw,null,2));if(bytes.length>4*1024*1024)throw Error('desktop-evidence-json-budget');state.savedBytes=(state.savedBytes??0)+bytes.length;state.savedFiles=(state.savedFiles??0)+1;if(state.savedBytes>(p.maxOutputBytes??536870912)||state.savedFiles>(p.maxOutputFiles??10000))throw Error('desktop-evidence-output-budget');const file=path.join(base,`${kind}-${randomUUID()}.json`);await writeFile(file,bytes,{flag:'wx'});files.push({file});return evidenceRef(ctx.out,file,{runId:ctx.runId});};
 const savePreparation=async(kind,raw)=>{const ref=await save(kind,{...raw,runId:ctx.runId,buildId:build.asarSha256,journeyId:workload.journey.id,windowId:scene.id,scenarioId:state.activeWindow?.scenarioId,processInstanceId:state.sdkIdentity,captureWindowId:state.activeWindow?.windowId});resourcePreparationEvidenceRefs.push(ref);return ref;};
 const recordRetained=async value=>{const row=await record(value);recordedActionIds.push(row.driverActionId);return row;};
 const executionFacts=()=>({requestedVariant:workload.variant,actualVariant:{engine:null,route:null,mode:'desktop-navigation'},variantApplicability:'No engine dispatch/provider route in desktop history/UI actions; requested variant is not claimed as executed',adapter:'candidate',providerBoundary:'not-invoked',parameters:{stepTimeoutMs:p.stepTimeoutMs,entryObservationMs:p.entryObservationMs??0,historyRows:p.historyRows,historySessions:p.historySessions,rowsPerSession:workload.config.dataset.history.rowsPerSession,cyclesThisCall:1,...(workload.journey.id==='desktop-entry'?{entryQuotaProtocol:'after-primary-observation-separate-capture-v1'}:{})},reusedInstance:!!existing,resourcePreparationEvidenceRefs,resourceCycleEvidenceRefs});
 async function refreshIdentity(identitySignal){
  const step=work=>runDesktopFinalStep(identitySignal,work);
  const launch=JSON.parse(await step(()=>readFile(launchFile(),{encoding:'utf8',signal:identitySignal})));state.processIdentity=launch.processIdentity;state.runtime=path.dirname(launch.collectionDeliveryDirectory);
  const manifestFile=path.join(launch.collectionSourceDirectory,'collector-manifest.json'),manifest=JSON.parse(await step(()=>readFile(manifestFile,{encoding:'utf8',signal:identitySignal})));
  assert(manifest.runId===ctx.runId&&manifest.buildId===build.asarSha256);state.sdkIdentity=manifest.processInstanceId;
  const ref=await step(()=>save('collector-identity',manifest));state.identityRef=ref;
  state.activeWindow={scenarioId:manifest.scenarioId,windowId:manifest.captureWindowId,directory:launch.collectionDeliveryDirectory};
  state.startupWindow={...state.activeWindow};
  await step(()=>save('native-identity',{runId:ctx.runId,ownerId:state.ownerId,processInstanceId:state.sdkIdentity,native:state.processIdentity,profileKind:sharedAccount?'dedicated-account-owned-fixture':'owned-anonymous',buildId:build.asarSha256}));
 }
 async function inPage(phase,fn){
  const scenarioId=`${scene.id}:${phase}`;scenarioIds.push(scenarioId);
  return runUi({...options(),mode:'status',onPage:async({page,editor,...rest})=>{
   state.environment=await captureJourneyPageEnvironment(page);
   page.setDefaultTimeout(Math.min(15000,p.stepTimeoutMs));
   return withCollectionWindow({page,launchFile:launchFile(),sceneId:scenarioId,runId:ctx.runId,buildId:build.asarSha256,...(workload.journey.id==='desktop-entry'&&phase==='quota'?{uiSurfaceLocations:['quota-tray']}:{}),save:async(name,raw)=>{
    await save(name,raw);
    if(name==='collection-window-start'&&raw.receipt?.switched){if(state.activeWindow)exports.push(state.activeWindow.directory);state.activeWindow={scenarioId,windowId:raw.request.windowId,directory:path.join(state.runtime,'windows',raw.request.windowId,'export')};}
   }},()=>fn({page,editor,...rest}));
  }});
 }
 async function action(kind,raw,{phases=[],count=raw.activityCount??1,confirmed=raw.confirmed===true,operationId=null}={}){
  const identity={runId:ctx.runId,processInstanceId:state.sdkIdentity,operationId,attemptId:null,missingReason:operationId?'No model attempt at this UI/DB boundary':'UI gesture has no query operation identity; no nearest-event attribution'};
  const value={environment:state.environment,...raw,kind,...identity,ownerId:raw.ownerId??state.ownerId,confirmed,activityCount:count,productOutcome:confirmed?'success':'failure'};
  if(['cold-start','warm-start'].includes(kind)&&!raw.screen?.startupTiming&&raw.reusedProcess)value.scoreApplicability={status:'not-applicable',reason:'startup-metrics-only-first-entry-per-recording',protocol:'independent-recording-first-entry-cold-then-same-profile-relaunch'};
  value.correctness={contractVersion:1,checks:[...(raw.correctness?.checks??[]),...desktopActionCorrectness(value,kind).checks]};
  const ref=await save(kind,value),activityRef={...ref,confirmation:{kind:kind==='compositionend'||kind==='input'?'input-accepted':['close','os-exit-or-resident'].includes(kind)?'os-exit':kind==='reopen'?'db-result':'dom-read',confirmedPointer:'/confirmed',countPointer:'/activityCount'}};
  const terminalRef={...ref,confirmation:{kind:'product-terminal',confirmedPointer:'/confirmed',outcomePointer:'/productOutcome'}};
  pending.push({kind,resourceCaptureWindowId:state.activeWindow?.windowId??null,productOutcome:value.productOutcome,triggerObserved:confirmed&&count>0,activityCount:count,identity,evidenceRefs:[activityRef],identityEvidence:[state.identityRef],terminal:{confirmed,outcome:value.productOutcome,evidenceRefs:[terminalRef]},lifecycle:phases.map(phase=>({phase,ownerId:value.ownerId,processInstanceId:state.sdkIdentity,evidenceRefs:[phase==='clear-confirm'?{...ref,confirmation:{kind:'owner-release',confirmedPointer:'/confirmed'}}:ref]})),tier:'real-client'});
 }
 async function closeOwnedOnce(){
  if(!state.launched)return state.cleanupReceipt??{confirmed:false,ownerId:state.ownerId,missingReason:'no-launched-process'};
  const closed=await runUi({...options(),signal:undefined,mode:'close'});state.launched=false;
  const raw={...closed,native:closed,runId:ctx.runId,ownerId:state.ownerId,nativeProcessInstanceId:closed.processInstanceId,processInstanceId:state.sdkIdentity,confirmed:closed.exited===true,released:closed.exited===true,requestOnly:false};
  const ref=await save('cleanup',raw);if(state.activeWindow)exports.push(state.activeWindow.directory);
  state.cleanupReceipt={...raw,evidenceRefs:[{...ref,confirmation:{kind:'os-exit',confirmedPointer:'/confirmed'}}]};return state.cleanupReceipt;
 }
 const closeOwned=()=>state.closePromise??=closeOwnedOnce();
 if(!existing&&!sharedRuntime)registerCleanup({scope:'run',ownerId:state.ownerId,cleanup:createDesktopFinalizer({stop:()=>{state.stopping=true;},settled:()=>state.driverSettled,close:async()=>{let provider=null;try{provider=await state.releaseProvider();}catch(error){provider={confirmed:false,...desktopFailureReceipt(error,'provider-cleanup')};}try{const closed=await state.closeCurrent();return {...closed,provider,confirmed:closed.confirmed&&(!provider||provider.confirmed),released:closed.released&&(!provider||provider.confirmed)};}catch{return {runId:ctx.runId,confirmed:false,ownerId:state.ownerId,processInstanceId:state.sdkIdentity,released:null,residentReason:null,evidenceRefs:[],missingReason:'exit-unconfirmed'};}}})});
 state.closeCurrent=closeOwned;
 state.releaseProvider=async()=>{if(!state.historyRoute)return null;const receipt=await runUi({...options(),signal:undefined,mode:'status',onPage:({page})=>releaseHistoryRoute(page,state.historyRoute)});await save('provider-release',receipt);return receipt;};
 if(!existing&&sharedRuntime)registerCleanup({scope:'run',ownerId:state.ownerId,cleanup:createDesktopFinalizer({stop:()=>{state.stopping=true;},settled:()=>state.driverSettled,close:async()=>{const facts=await runUi({...options(),signal:undefined,mode:'status',onPage:({page})=>releaseOwnedDesktopFixtures(page,state.ownedEntries,state.buddy,state.historyRoute)});const raw={...facts,runId:ctx.runId,ownerId:state.ownerId,processInstanceId:state.sdkIdentity,released:facts.confirmed,requestOnly:false};const ref=await save('owned-fixture-release',raw);return {...raw,evidenceRefs:[{...ref,confirmation:{kind:'owner-release',confirmedPointer:'/confirmed'}}],files};}})});
 try{
  signal?.throwIfAborted();let initial,warmStartup,coldRecorded=false;
  if(sharedRuntime){await refreshIdentity();if(sharedColdStart)initial=JSON.parse(await readFile(path.join(state.launchBase,state.activeId+'-screen.json'),'utf8'));}
  if(!state.launched){initial=await runUi({...options(),mode:state.everLaunched?'open':'open-local',prepareOwnedServices:true,onStage:value=>{phase=value;}});state.launched=true;state.everLaunched=true;phase='collector-identity';await refreshIdentity();}
  if(initial&&workload.journey.actions.includes('cold-start')){await action('cold-start',{ownerId:state.ownerId,native:state.processIdentity,screen:initial,environment:initial.environment,confirmed:initial.loginVisible===false,activityCount:1},{phases:['activity']});coldRecorded=true;}
  if(initial&&workload.journey.actions.includes('warm-start')&&ctx.replaceWorkloadCandidate){
   if(state.activeWindow)exports.push(state.activeWindow.directory);
   warmStartup=await ctx.replaceWorkloadCandidate({signal,sceneId:scene.id});
   state.activeId=warmStartup.options.id;state.launchBase=warmStartup.options.base;
   state.launched=true;await refreshIdentity();
  }
  if(!state.dataset){
   phase='setup-window';await inPage('setup',async({page})=>{state.dataset=await prepareHistory({page,signal,ownerId:state.ownerId,ownedRoute:state.historyRoute,onProvider:async route=>{state.historyRoute=route;await save('provider-created',route);},onStage:value=>{phase=value;},dataset:historyDataset({seed:workload.config.seed,rows:p.historyRows,sessions:p.historySessions,rowsPerSession:workload.config.dataset.history.rowsPerSession}),onSession:async e=>{state.ownedEntries.push(e);await save('seed-session',e);}});await save('dataset',{...state.dataset,notMeasured:true});if(workload.journey.actions.some(kind=>kind==='buddy-open'||kind==='unread')){phase='buddy-fixture-create';await ensureBuddy(page,state,{reload:false});}phase='history-reload';await reloadOwnedFixturePage(page,value=>save('fixture-reload-readiness',value));});
  }
  const entry=selectHistoryEntry(state.dataset.entries,workload.journey,state.openedHistoryIds);let clear=null,activityCount=0;
  await save('history-selection',{runId:ctx.runId,scenarioId:scene.id,processInstanceId:state.sdkIdentity,ownerId:state.ownerId,sessionId:entry.id,datasetId:state.dataset.id,seed:state.dataset.seed,rows:entry.rows,firstOwnedVisit:!state.openedHistoryIds.has(entry.id),requiredFreshLoad:workload.journey.actions.includes('history-load'),boundary:'driver visit ledger; UI and exact SDK query/render still required'});
  const retainQuotaAttempt=async quotaAttempt=>action('quota-refresh',{...quotaAttempt,correctness:{contractVersion:1,checks:[{id:'owned-quota-refresh-dispatched',expected:true,actual:quotaAttempt.refreshDispatched===true,passed:quotaAttempt.refreshDispatched===true}]}},{count:quotaAttempt.refreshDispatched?1:0});
  await runDesktopEntryCaptureWindows({inPage,onPrimaryComplete:()=>{primaryCompleted=true;},quotaAvailable:()=>quotaApplicability?.status==='available',
   quota:async({page,browser})=>{
    phase='quota-refresh';quotaCapture={processInstanceId:state.sdkIdentity,captureWindowId:state.activeWindow.windowId};
    const launch=JSON.parse(await readFile(launchFile(),'utf8'));
    const attempt=await observeOwnedQuotaAttempt({page,browser,launch,save,signal,expected:{runId:ctx.runId,buildId:build.asarSha256,scenarioId:state.activeWindow.scenarioId,captureWindowId:state.activeWindow.windowId,processInstanceId:state.sdkIdentity,mainPid:state.processIdentity.pid},timeoutMs:Math.min(15000,p.stepTimeoutMs)});
    await retainQuotaAttempt(attempt);
   },retainQuotaFailure:async error=>{await retainQuotaAttempt({...error.receipt,auxiliaryEvidenceRef:error.evidenceRef});quotaFailureRecorded=true;},
   primary:async({page,editor,browser})=>{
   let natural=null,baseline=null,idle=null,neutralBaseline=null;
   const neutral=state.dataset.entries.find(e=>e.id!==entry.id);
   if(workload.journey.id==='desktop-release'){assert(neutral,'release requires distinct neutral owner');neutralBaseline=await openHistory(page,neutral);natural=await createNaturalResourceCollector({browser,signal,save});}
   const cycleEnabled=naturalCycleEnabled(workload);
   const cycleNeutral=cycleEnabled?state.dataset.entries.find(e=>e.id===state.cycleNeutralId)??[...state.dataset.entries].reverse().find(e=>e.id!==entry.id):null;
   if(cycleEnabled){assert(cycleNeutral&&cycleNeutral.id!==entry.id,'Cycle requires a distinct reserved neutral owner');state.cycleNeutralId=cycleNeutral.id;}
   if(cycleEnabled)natural=await createNaturalResourceCollector({browser,signal,save});
   try{
   if(natural&&!cycleEnabled){const preparationStartedAtMs=performance.now();await natural.startTrajectory({ownerId:entry.id,stage:'baseline-neutral-owner'});baseline=await prepareNaturalBaseline({collector:natural,ownerId:entry.id,signal,save:savePreparation,startedAtMs:preparationStartedAtMs});}
   const performActions=async()=>{
   let composition;
   for(const kind of workload.journey.actions){
    phase='action:'+kind;
    signal?.throwIfAborted();
    if(['close','os-exit-or-resident','reopen'].includes(kind))continue;
    natural?.markStage(kind);
    if(kind==='cold-start'){
     if(coldRecorded)continue;
     if(initial)await action(kind,{ownerId:state.ownerId,native:state.processIdentity,screen:initial,confirmed:initial.loginVisible===false,activityCount:1},{phases:['activity']});
     else await action('warm-start',{...await openHistory(page,entry),requestedAction:'cold-start',reusedProcess:true,native:state.processIdentity},{phases:['activity']});
    }else if(kind==='warm-start'&&warmStartup){
     await action(kind,{ownerId:state.ownerId,screen:warmStartup.screen,previousExit:warmStartup.closed,native:state.processIdentity,cacheState:'warm-profile-relaunch',confirmed:warmStartup.closed.exited===true&&warmStartup.screen.loginVisible===false},{phases:['activity']});
    }else if(['warm-start','ordinary-open','history-load','return','activity'].includes(kind)){
     // First visit to an owned persisted session goes through the actual UI
     // loader; cached return remains a separate action. Do not reload the app
     // to manufacture a cache miss and re-enter its unrelated startup gate.
     if(kind==='ordinary-open'){assert(neutral,'ordinary open requires distinct neutral owner');await openHistory(page,neutral);}
     const r=await openHistory(page,kind==='return'?state.dataset.entries.at(-1):entry,{requireInteractive:kind==='ordinary-open'});
     if(kind==='history-load'){r.firstOwnedVisit=true;r.boundary='first UI open of unvisited persisted owned session; exact SDK query/result receipts evaluated separately';}
     if(kind==='ordinary-open')r.input=await exerciseComposition({page,editor:editor.first(),signal,onReceipt:value=>save('entry-input-native-events',value)});
     activityCount+=r.activityCount;await action(kind,{...r,reusedProcess:!!existing},{phases:['activity']});
    }else if(kind==='buddy-open')await action(kind,await openBuddy(page,state,{onSetup:value=>save('fixture-reload-readiness',value)}));
    else if(kind==='paginate'||kind==='scroll'){await openHistory(page,entry);await action(kind,await scrollHistory(page,entry,{paginate:kind==='paginate',signal}));}
    else if(kind==='search'||kind==='preview')await action(kind,await searchHistory(page,entry,{preview:kind==='preview'}));
    else if(kind==='unread')await action(kind,await exerciseUnread(page,state,entry,{signal,onSetup:value=>save('fixture-reload-readiness',value)}));
    else if(kind==='input'||kind==='compositionend'){
     if(!composition){await openHistory(page,entry);composition=await exerciseComposition({page,editor:editor.first(),signal,onReceipt:r=>save('ime-native-events',r)});}
     await action(kind,{...composition,ownerId:entry.id,confirmed:composition.committed,activityCount:1});
    }else if(kind==='idle'){
     const before=await historyViewport(page,entry);if(natural)idle=await natural.window('loaded-owner-idle',Math.max(1000,p.idleMs));else if(p.idleMs)await delay(p.idleMs,undefined,{signal});await action(kind,{ownerId:entry.id,before,after:await historyViewport(page,entry),durationMs:idle?.elapsedMs??p.idleMs,naturalIdle:idle,confirmed:true},{count:0,phases:['idle']});
    }else if(kind==='release'){
     const released=await observeNaturalRelease({clear,ownerId:entry.id,signal,collector:natural,baseline,idle,durationMs:Math.max(1000,p.tailMs??p.idleMs),
      release:()=>page.evaluate(async id=>{await window.electronAPI.maker.closeSession(id,{preserveWorkspace:true});const p=await window.electronAPI.maker.input.getProjection(id);return {ownerId:id,closeCallResolved:true,projection:{sessionId:p.sessionId,turnInProgress:p.turnInProgress,pendingCount:p.pendingQueue?.length??null},confirmed:p.sessionId===id&&p.turnInProgress===false&&p.pendingQueue?.length===0,activityCount:1};},entry.id),
      openNeutral:()=>openHistory(page,neutral)});
     if(natural){const neutralRecovery=released.neutralRecovery;released.neutralOwnerId=neutral.id;released.correctness={contractVersion:1,checks:[{id:'cleared-owner',expected:true,actual:clear?.confirmed===true,passed:clear?.confirmed===true},{id:'released-owner-projection-quiet',expected:true,actual:released.confirmed,passed:released.confirmed},{id:'neutral-baseline-owner',expected:neutral.id,actual:neutralBaseline.dom.sessionId,passed:neutralBaseline.dom.sessionId===neutral.id&&neutralBaseline.dom.routeMatches},{id:'neutral-recovery-owner',expected:neutral.id,actual:neutralRecovery?.dom?.sessionId??null,passed:neutralRecovery?.dom?.sessionId===neutral.id&&neutralRecovery?.dom?.routeMatches===true}]};}
     await action(kind,released,{phases:['release']});
    }else if(kind==='clear-request')await action(kind,{ownerId:entry.id,requestOnly:true,confirmed:false},{count:0,phases:['clear-request']});
    else if(kind==='clear-confirm'){
     clear=await observeClearAttempt({ownerId:entry.id,signal,onReceipt:value=>save('clear-last-readback',value),attempt:onReceipt=>clearOwnedSession({page,editor:editor.first(),entry,readViewport:historyViewport,signal,onReceipt})});
     await action(kind,{...clear,released:clear.confirmed,requestOnly:false,requestedAt:clear.requestAt,confirmedAt:clear.confirmed?performance.now():null,observedAt:performance.now(),clockDomain:'driver:'+process.pid},{phases:['clear-confirm','release']});
    }else throw Error('Unsupported desktop action '+kind);
   }
   if(workload.journey.id==='desktop-entry'&&(p.entryObservationMs??0)>0){
    const started=performance.now();await delay(p.entryObservationMs,undefined,{signal});
    await save('entry-observation-window',{runId:ctx.runId,scenarioId:scene.id,processInstanceId:state.sdkIdentity,requestedMs:p.entryObservationMs,elapsedMs:performance.now()-started,clockDomain:'driver:'+process.pid,boundary:'live measured window remains open for production periodic sampler; elapsed time is not proof of a collected CPU delta'});
   }
   if(workload.journey.id==='desktop-entry'){
    phase='quota-applicability';quotaApplicability=await collectQuotaApplicability({page,save,identityFile:path.join(path.dirname(state.activeWindow.directory),'source','collector-manifest.json'),runId:ctx.runId,scenarioId:state.activeWindow.scenarioId,buildId:build.asarSha256,processInstanceId:state.sdkIdentity,captureWindowId:state.activeWindow.windowId});applicability.push(quotaApplicability);
   }
   };
   if(cycleEnabled)await observeNaturalCycle({collector:natural,signal,run:performActions,prepareBefore:()=>openHistory(page,cycleNeutral),
    identity:{runId:ctx.runId,buildId:build.asarSha256,journeyId:workload.journey.id,windowId:scene.id,scenarioId:state.activeWindow.scenarioId,captureWindowId:state.activeWindow.windowId,processInstanceId:state.sdkIdentity,nativeIdentity:state.processIdentity,ownerId:entry.id,neutralOwnerId:cycleNeutral.id,iteration:workload.window.iteration,phase:workload.window.phase,lifecycleBoundary:workload.window.lifecycleBoundary},
    readOwner:()=>page.evaluate(ids=>{let id=null;try{const route=decodeURIComponent(location.hash.slice(1).split(/[?#]/)[0]).replace(/\/$/,'');id=ids.find(value=>route==='/cc-agent/'+value)??null;}catch{}return {ownerId:id,surface:id===null?'unknown':'owned-session',ownedRouteConfirmed:id!==null,sampledAtMs:performance.now(),clockDomain:'renderer:'+performance.timeOrigin};},state.dataset.entries.map(e=>e.id)),
    save:async(kind,raw)=>{const ref=await save(kind,raw);resourceCycleEvidenceRefs.push(ref);return ref;}});
   else await performActions();
   }finally{await natural?.close();}
  }});
  if(sharedRuntime&&workload.journey.actions.includes('close')){
   const before=state.processIdentity,oldSdk=state.sdkIdentity,oldIdentityRef=state.identityRef;
   ctx.desktopRuntimeLifecycle={ownerId:state.ownerId,afterOwnerRelease:({signal:finalSignal}={})=>state.sharedLifecyclePromise??=(async()=>{
    const step=work=>runDesktopFinalStep(finalSignal,work),saveFinal=(kind,raw)=>step(()=>save(kind,raw));
    finalSignal?.throwIfAborted();const closed=await step(()=>ctx.closeAccount());assert(closed?.exited===true&&closed.processInstanceId===before.processInstanceId,'Shared runtime exit must match actual generation');state.launched=false;const exitMonotonicMs=performance.now();
    const oldWindow={...state.activeWindow},oldStartup={...state.startupWindow};
    const finalActions=[];
    const bindFrozen=async(actions,window,startup,instance,label)=>{
     // Generations discovered in earlier windows remain necessary proof for a
     // late sample. Read bounded immutable exports from this exact runtime;
     // only target-window samples and process.observed identities enter mapping.
     const directories=[startup.directory];
     const names=await step(()=>readdir(path.join(state.runtime,'windows'),{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;}));
     assert(names.length<=256,'final-sdk-window-budget');
     for(const item of names)if(item.isDirectory()&&/^[0-9a-f-]{36}$/.test(item.name))directories.push(path.join(state.runtime,'windows',item.name,'export'));
     const frozen=[],scenarios=[];
     for(const directory of directories){let manifest;try{manifest=JSON.parse(await step(()=>readFile(path.join(directory,'export-manifest.json'),{encoding:'utf8',signal:finalSignal})));}catch(error){if(error.code==='ENOENT')continue;throw error;}assert(manifest.runId===ctx.runId&&manifest.buildId===build.asarSha256&&manifest.frozen===true,'final-sdk-owner');frozen.push(directory);scenarios.push(manifest.scenarioId);}
     const handoff=await step(()=>importFrozenRuntimeWindows({raw:ctx.out,out:ctx.out,runId:ctx.runId,buildId:build.asarSha256,signal:finalSignal}));
     const index=await step(()=>indexDesktopExports({root:ctx.out,handoff,exports:frozen,runId:ctx.runId,buildId:build.asarSha256,scenarioIds:scenarios,proofCaptureWindowId:window.windowId,signal:finalSignal}));
     for(const action of actions)action.observations=mapDesktopObservations(index,workload.journey.expectedSdk,{captureWindowId:window.windowId,mainProcessInstanceId:instance});
     await saveFinal('final-sdk-window',{processInstanceId:instance,captureWindowId:window.windowId,scenarioId:window.scenarioId,records:index.rows.length,issues:index.issues,boundary:'frozen final lifecycle window only; not backfilled into earlier activity'});
    };
    const finalAction=async(kind,facts,processInstanceId,identityRef,phase)=>{const identity={runId:ctx.runId,processInstanceId,operationId:null,attemptId:null,missingReason:'Runtime lifecycle has no model operation or attempt'};const raw={environment:facts.screen?.environment??state.environment,...facts,...identity,ownerId:state.ownerId,kind,activityCount:1,productOutcome:facts.confirmed?'success':'failure'};raw.correctness=desktopActionCorrectness(raw,kind);const ref=await saveFinal('final-'+kind,raw);finalSignal?.throwIfAborted();finalActions.push({kind,identity,identityEvidence:[identityRef],productOutcome:raw.productOutcome,activityCount:1,triggerObserved:facts.confirmed,evidenceRefs:[{...ref,confirmation:{kind:kind==='reopen'?'db-result':'os-exit',confirmedPointer:'/confirmed',countPointer:'/activityCount'}}],terminal:{confirmed:facts.confirmed,outcome:raw.productOutcome,evidenceRefs:[{...ref,confirmation:{kind:'product-terminal',confirmedPointer:'/confirmed',outcomePointer:'/productOutcome'}}]},lifecycle:[{phase,ownerId:state.ownerId,processInstanceId,evidenceRefs:[ref]}],observations:[],tier:'real-client'});};
    await finalAction('close',{native:closed,confirmed:closed.exited},oldSdk,oldIdentityRef,'close');await finalAction('os-exit-or-resident',{native:closed,confirmed:closed.exited},oldSdk,oldIdentityRef,'os-exit');
    await bindFrozen(finalActions,oldWindow,oldStartup,oldSdk,'old');
    const exitFacts=desktopRuntimeCleanupFacts({before,closed});
    const closedRef=await saveFinal('shared-runtime-exit',{runId:ctx.runId,ownerId:state.ownerId,processInstanceId:oldSdk,native:closed,confirmed:exitFacts.confirmed,released:exitFacts.released,requestOnly:false});
    state.activeId=randomUUID();const next={...ctx.accountOptions,id:state.activeId,deliveryOwner:{root:ctx.out,runId:ctx.runId,sceneId:state.sceneId}};
    return withOwnedDesktopReopen({signal:finalSignal,onCleanup:async native=>{if(native.exited)state.launched=false;await save('reopen-failure-owned-close',{runId:ctx.runId,ownerId:state.ownerId,launchId:next.id,native,confirmed:native.confirmed,failedFinalization:true,notLifecycleSuccess:true});}},async own=>{
    const reopenedScreen=await step(()=>runUi({...next,signal:finalSignal,mode:'open',onSpawn:own}));ctx.accountOptions=next;state.launched=true;
    let finalClose;ctx.closeAccount=()=>finalClose??=(async()=>{const native=await runUi({...next,mode:'close'});state.launched=false;const raw={runId:ctx.runId,ownerId:state.ownerId,processInstanceId:state.sdkIdentity,native,confirmed:native.exited===true,released:native.exited===true,requestOnly:false};const ref=await save('reopened-runtime-final-exit',raw);return {...native,...raw,files,evidenceRefs:[{...ref,confirmation:{kind:'os-exit',confirmedPointer:'/confirmed'}}]};})();
    await refreshIdentity(finalSignal);
    const reopenedOwner=await step(()=>runUi({...next,signal:finalSignal,mode:'status',onPage:async({page})=>page.evaluate(async id=>{const s=await window.electronAPI.localDb.sessions.get(id);return {id:s?.id??null,clearedAt:s?.clearedAt??null};},entry.id)}));
    const verdict=verifyLifecycle({ownerId:entry.id,activityCount,clear,before,close:closed,reopened:state.processIdentity,reopenOwnerId:reopenedOwner.id});
    const recoveryReceipt=await step(()=>recordProcessReopenEvidence({save:saveFinal,runId:ctx.runId,ownerId:state.ownerId,dataOwnerId:entry.id,oldProcessInstanceId:oldSdk,newProcessInstanceId:state.sdkIdentity,before,closed,reopened:state.processIdentity,reopenedOwner,verdict,exitMonotonicMs}));
    await finalAction('reopen',{dataOwnerId:entry.id,screen:reopenedScreen,before,reopened:state.processIdentity,reopenedOwner,verdict,confirmed:verdict.confirmed},state.sdkIdentity,state.identityRef,'reopen');
    // Freeze the new generation by its real final close. C's later close call
    // reuses this same in-flight promise/receipt; it cannot close twice.
    await step(()=>ctx.closeAccount());
    await bindFrozen(finalActions.filter(action=>action.kind==='reopen'),state.activeWindow,state.startupWindow,state.sdkIdentity,'new');
    finalSignal?.throwIfAborted();return {sceneId:scene.id,actions:finalActions,runId:ctx.runId,ownerId:state.ownerId,processInstanceId:oldSdk,...desktopRuntimeCleanupFacts({before,closed,verdict}),scope:'run',evidenceRefs:[{...closedRef,confirmation:{kind:'os-exit',confirmedPointer:'/confirmed'}}],recovery:recoveryReceipt,files};
    });
   })()};
   recovery={confirmed:false,deferred:'shared-runtime-finalizer-after-engine-owner-release'};
  }else if(workload.journey.actions.includes('close')){
   const before=state.processIdentity,oldSdk=state.sdkIdentity,closed=await closeOwned(),exitMonotonicMs=performance.now();await action('close',{...closed,confirmed:closed.exited,activityCount:1},{phases:['close']});await action('os-exit-or-resident',{...closed,confirmed:closed.exited,activityCount:1},{phases:['os-exit']});
   state.activeId=randomUUID();state.cleanupReceipt=null;state.closePromise=null;const reopenedScreen=await runUi({...options(),mode:'open'});state.launched=true;await refreshIdentity();
   const reopened=state.processIdentity;const reopenedOwner=await inPage('recovery',async({page})=>page.evaluate(async id=>{const row=await window.electronAPI.localDb.sessions.get(id);return {id:row?.id??null,clearedAt:row?.clearedAt??null};},entry.id));
   const verdict=verifyLifecycle({ownerId:entry.id,activityCount,clear,before,close:closed.native,reopened,reopenOwnerId:reopenedOwner.id});
   recovery=await recordProcessReopenEvidence({save,runId:ctx.runId,ownerId:state.ownerId,dataOwnerId:entry.id,oldProcessInstanceId:oldSdk,newProcessInstanceId:state.sdkIdentity,before,closed:closed.native,reopened,reopenedOwner,verdict,exitMonotonicMs});
   await action('reopen',{screen:reopenedScreen,ownerId:entry.id,reopenedOwner,before,reopened,verdict,confirmed:recovery.confirmed,activityCount:1},{phases:['reopen']});
   // Cleared history is not silently reused as nonempty data in reopen-cycles mode.
   state.dataset=null;
  }
 }catch(error){failure=error;await save('driver-failure',{...desktopFailureReceipt(error,phase),runId:ctx.runId,scenarioId:scene.id,processInstanceId:state.sdkIdentity,completedActionCount:pending.length,seededSessionCount:state.ownedEntries.length});}
 finally{
  try{
  // Switch freezes the completed window and immediately leaves a live gap window; no observer-off interval.
  if(state.launched&&!state.stopping&&!signal?.aborted)try{await inPage('gap',async()=>{});}catch(error){await save('driver-failure',desktopFailureReceipt(error,'gap-window'));failure??=error;}
  let index={rows:[],files:[],issues:[{reason:'no-frozen-sdk-window'}]};
  try{if(exports.length){const imported=await importFrozenRuntimeWindows({raw:ctx.out,out:ctx.out,runId:ctx.runId,buildId:build.asarSha256,signal});signal?.throwIfAborted();await save('sdk-incremental-handoff',imported);
   index=await indexDesktopExports({root:ctx.out,handoff:imported,exports,runId:ctx.runId,buildId:build.asarSha256,scenarioIds,signal});
   index=retainDesktopGenerationProofs(index,state.resourceGenerationProofs,{runId:ctx.runId,buildId:build.asarSha256,processInstanceIds:[state.sdkIdentity,...pending.map(item=>item.identity.processInstanceId)]});
   state.resourceGenerationProofs=index.processProofRows;
  }}catch(error){await save('sdk-import-error',desktopFailureReceipt(error,'sdk-import'));failure??=error;}
  // Immutable JSONL + export manifests already hold every raw record. Keep this
  // receipt as an index, not thousands of duplicate full URI/hash/identity refs.
  await save('sdk-index',{records:index.rows.length,points:[...new Set(index.rows.map(r=>r.pointId))],issues:index.issues,manifests:index.manifests,pointCounts:Object.fromEntries([...new Set(index.rows.map(r=>r.pointId))].map(id=>[id,index.rows.filter(r=>r.pointId===id).length])),rawMembers:index.rawMembers??[]});
  for(const item of pending){
   if(signal?.aborted||state.stopping)break;
   const scope={operationId:item.identity.operationId,resourceScope:{processInstanceId:item.identity.processInstanceId,captureWindowId:item.resourceCaptureWindowId}};
   const expectations=workload.journey.expectedSdk;
   item.observations=mapDesktopObservations(index,expectations.filter(e=>!isAuxiliaryEntryQuota(e)),scope);
   if(item.kind==='quota-refresh')item.observations.push(...mapDesktopObservations(index,expectations.filter(isAuxiliaryEntryQuota),{
    captureWindowId:item.resourceCaptureWindowId,mainProcessInstanceId:item.identity.processInstanceId,
   }));
   await recordDesktopAction({record:recordRetained,signal,isStopping:()=>state.stopping},item);
  }
  // Query-result receipts are separate product actions. Never assign a UI click the latest session query.
  const operations=new Set();for(const row of index.rows){if(signal?.aborted||state.stopping)break;if(!['db.render-proxy','db.result-accepted'].includes(row.event.eventName)||!row.event.operationId||operations.has(row.event.operationId))continue;operations.add(row.event.operationId);
   const identity={runId:row.event.runId,processInstanceId:row.event.processInstanceId,operationId:row.event.operationId,attemptId:row.event.attemptId??null,missingReason:'DB result has no model attempt'};
   const accepted=row.event.measurements.some(m=>m.name==='count'&&typeof m.value==='number'&&(row.event.eventName==='db.result-accepted'?m.value>=0:m.value>0)),raw={kind:'database-result',...identity,confirmed:accepted,activityCount:accepted?1:0,productOutcome:accepted?'success':'failure',boundary:row.event.attributes.boundary,sourceRef:row.ref};const ref=await save('db-accepted',raw);
   await recordDesktopAction({record:recordRetained,signal,isStopping:()=>state.stopping},{kind:'database-result',identity,identityEvidence:[row.ref],productOutcome:raw.productOutcome,triggerObserved:accepted,activityCount:raw.activityCount,evidenceRefs:[row.ref,{...ref,confirmation:{kind:'db-result',confirmedPointer:'/confirmed',countPointer:'/activityCount'}}],terminal:{confirmed:accepted,outcome:raw.productOutcome,evidenceRefs:[{...ref,confirmation:{kind:'product-terminal',confirmedPointer:'/confirmed',outcomePointer:'/productOutcome'}}]},observations:mapDesktopObservations(index,workload.journey.expectedSdk.filter(expected=>expected.associationScope==='operation'),{operationId:identity.operationId}),tier:'real-client'});
  }
  }finally{settled();}
 }
 if(failure){
  if(workload.journey.id==='desktop-entry'&&primaryCompleted&&quotaFailureRecorded&&failure instanceof OwnedQuotaAttemptError&&!signal?.aborted&&!state.stopping){
   const partial={schemaVersion:1,runId:ctx.runId,journeyId:workload.journey.id,windowId:scene.id,primaryCompleted:true,failedPhase:'quota',buildId:build.asarSha256,...quotaCapture,actionIds:recordedActionIds,execution:executionFacts(),applicability};
   failure.partialWorkload={...partial,evidenceRef:await save('entry-partial-workload',partial)};
  }
  if(resourcePreparationEvidenceRefs.length||resourceCycleEvidenceRefs.length){const error=failure instanceof Error?failure:new Error('Desktop workload failed',{cause:failure});error.resourcePreparationEvidenceRefs=resourcePreparationEvidenceRefs;error.resourceCycleEvidenceRefs=resourceCycleEvidenceRefs;throw error;}throw failure;
 }
 return {files,workload:{applicability,cleanup:{scope:'run',status:'deferred',ownerId:state.ownerId,owners:[{ownerId:state.ownerId,processInstanceId:state.sdkIdentity}]},recovery,execution:executionFacts()}};
}

/** Complete the primary capture before opening the optional auxiliary capture.
 * A failed auxiliary action is retained, then rethrown even when cleanup was safe. */
export async function runDesktopEntryCaptureWindows({inPage,primary,onPrimaryComplete,quotaAvailable,quota,retainQuotaFailure}){
 await inPage('measured',primary);await onPrimaryComplete();
 if(!quotaAvailable())return;
 await inPage('quota',async context=>{
  try{return await quota(context);}
  catch(error){if(error instanceof OwnedQuotaAttemptError)await retainQuotaFailure(error);throw error;}
 });
}

export function selectHistoryEntry(entries,journey,opened){
 if(journey.actions.includes('history-load')){
  const fresh=entries.find(entry=>!opened.has(entry.id));
  assert(fresh,'history-load requires an unvisited owned session; cached navigation is not a new DB load');return fresh;
 }
 return journey.id==='desktop-entry'?entries.at(-1):entries[0];
}

// A failed product action remains failed. Only a bounded quiet, owned readback
// permits resource-only observation; transport/ownership/abort errors still stop.
export async function observeClearAttempt({ownerId,signal,attempt,onReceipt}){
 let lastReadback=null;
 try{
  const clear=await attempt(async value=>{lastReadback=value;await onReceipt(value);});
  signal?.throwIfAborted();
  if(clear.confirmed===true)return clear;
  assert(safeClearReadback(lastReadback,ownerId),'Unconfirmed clear lacks safe owned readback');
  return {...clear,confirmed:false,lastReadback,observationOnly:true,failureReason:'clear-not-confirmed'};
 }catch(error){
  signal?.throwIfAborted();
  if(error?.name!=='TimeoutError'||error?.message!=='IPC receipt wait timed out'||!safeClearReadback(lastReadback,ownerId))throw error;
  return {ownerId,confirmed:false,requestAt:lastReadback.requestAt,lastReadback,observationOnly:true,failureReason:'clear-confirmation-timeout',activityCount:1};
 }
}
function safeClearReadback(value,ownerId){return value?.ownerId===ownerId&&value.sessionId===ownerId&&value.projectionOwnerId===ownerId&&value.turnInProgress===false&&value.pendingCount===0&&Number.isFinite(value.requestAt);}

export async function observeNaturalRelease({clear,ownerId,signal,collector,baseline,idle,durationMs,release,openNeutral}){
 signal?.throwIfAborted();
 const mayRelease=clear?.confirmed===true;
 if(!mayRelease)assert(clear?.observationOnly===true&&safeClearReadback(clear.lastReadback,ownerId),'Release observation lacks safe owned readback');
 const result=mayRelease?await release():{ownerId,confirmed:false,releaseAttempted:false,closeCallResolved:false,activityCount:0,failureReason:'clear-unconfirmed-release-not-attempted'};
 if(collector){
  result.neutralRecovery=mayRelease?await openNeutral():null;
  const recovery=await collector.window(mayRelease?'released-neutral-owner':'post-clear-unconfirmed-owner',durationMs);
  const rawTrajectory=await collector.stopTrajectory();
  result.measurements=naturalResourceMeasurements({baseline,idle,recovery,rawTrajectory,ownerId,releaseConfirmed:mayRelease&&result.confirmed===true});
  result.observationDisposition=mayRelease?'after-release-attempt':'after-failed-clear-same-owner';
 }
 return result;
}
