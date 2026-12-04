import {createReadStream} from 'node:fs';
import {collectionLines} from '../collection-lines.mjs';
import {mkdir,writeFile,appendFile,readFile,rename,realpath,stat} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {withDelivery} from '../suite-deliveries.mjs';
import {recordRuntimeHandoff,withCollectionConfiguration} from '../collection-handoff.mjs';
import {writeObservationIndex} from '../collection-observations.mjs';
import {workloadResourceDefaults} from './workload-config.mjs';
import {collectStandaloneSdk,buildWorkloadSdkIndex,auditWorkloadOutput} from './workload-index.mjs';
import {assessLocalCandidateJoint} from './workload-acceptance.mjs';
import {isDeepStrictEqual} from 'node:util';
import {captureJourneyHostEnvironment,exportJourneyObservations} from './journey-observations.mjs';
import {actionReceipt,safeWorkloadReason,workloadGap,encodeActionReferences,decodeActionReferences} from './workload-contract.mjs';
import {planWorkloads,workloadWindows} from './workload-plan.mjs';
import {readWorkloadFieldAuthority,assessWorkloadAction,assessWorkloadCleanup,assessJourneyEvidence,analysisV2Evidence,assessWorkloadRecovery,createWorkloadEvidenceSession} from './workload-evidence.mjs';
const json=v=>JSON.stringify(v,null,2)+'\n';
const sha=b=>createHash('sha256').update(b).digest('hex');
const entries={desktop:['./desktop-workload.mjs','runDesktopWorkload'],engine:['./engine-workload.mjs','runEngineWorkload'],fault:['./fault-workload.mjs','runFaultWorkload']};
async function bounded(callback,ms,parent){
 const controller=new AbortController();let timer,aborted;
 const stop=()=>controller.abort(parent?.reason??new Error('budget-exhausted'));
 if(parent?.aborted)stop();else parent?.addEventListener('abort',stop,{once:true});
 const interrupted=new Promise((_,reject)=>{aborted=()=>reject(Object.assign(Error(safeWorkloadReason(controller.signal.reason)),{code:'ABORT_ERR'}));controller.signal.addEventListener('abort',aborted,{once:true});if(controller.signal.aborted)aborted();});
 timer=setTimeout(()=>controller.abort(new Error('budget-exhausted')),Math.max(1,ms));
 try{return await Promise.race([Promise.resolve().then(()=>callback(controller.signal)),interrupted]);}
 finally{clearTimeout(timer);parent?.removeEventListener('abort',stop);controller.signal.removeEventListener('abort',aborted);}
}
export async function finalizeSharedDesktopRuntime({ctx,out,ownedReceipts,grace}){
 const hook=ctx.desktopRuntimeLifecycle;
 if(typeof hook?.afterOwnerRelease!=='function')return null;
 for(const receipt of ownedReceipts){
  for(const owner of receipt?.owners??[receipt]){
   const assessed=await assessWorkloadCleanup(out,{...owner,runId:owner?.runId??ctx.runId});
   if(!assessed.complete)return {completed:false,reason:'shared-runtime-owner-release-unproven',ownerId:owner?.ownerId};
  }
  if(receipt?.owners?.length===0)return {completed:false,reason:'shared-runtime-owner-list-empty'};
 }
 const remaining=grace-Date.now();if(remaining<=0)return {completed:false,reason:'cleanup-grace-exhausted'};
 const receipt=await withDelivery({root:out,runId:ctx.runId,sceneId:'shared-runtime-finalization',kind:'scene'},()=>bounded(signal=>hook.afterOwnerRelease({signal}),remaining));
 return {completed:true,name:hook.ownerId,receipt};
}
async function appendFinalLifecycleActions({receipt,state,ctx,limits}){
 if(!receipt?.actions?.length)return;
 const slot=state.windows.find(w=>w.id===receipt.sceneId);
 if(!slot?.receipt)throw Error('final-lifecycle-scene-unavailable');
 for(const input of receipt.actions){
  const action=actionReceipt(input,{runId:state.runId,journeyId:slot.receipt.journey.id,window:slot.receipt.window});
  if(!['close','os-exit-or-resident','reopen'].includes(action.kind)||action.identity.runId!==state.runId)throw Error('unexpected-final-lifecycle-action');
  const bytes=JSON.stringify(encodeActionReferences(action))+'\n';
  if((ctx.workloadActionCount??0)>=limits.maxActions)throw Error('action-ledger-budget');
  if(Buffer.byteLength(bytes)>limits.maxActionBytes)throw Error('action-byte-budget');
  if((ctx.workloadLedgerBytes??0)+Buffer.byteLength(bytes)>limits.maxLedgerBytes)throw Error('ledger-byte-budget');
  await appendFile(slot.receipt.actionFile,bytes);ctx.workloadActionCount=(ctx.workloadActionCount??0)+1;ctx.workloadLedgerBytes=(ctx.workloadLedgerBytes??0)+Buffer.byteLength(bytes);
 }
 slot.receipt.recovery=receipt.recovery??slot.receipt.recovery;
}
export async function collectWorkloadScene(scene,ctx,slot,{driver}={}){
 const ledgerDir=path.join(ctx.out,'workload-ledger',scene.id);await mkdir(ledgerDir,{recursive:true});
 const file=path.join(ledgerDir,'actions.jsonl');await writeFile(file,'',{flag:'wx'});
 const limits={...workloadResourceDefaults,...ctx.workloadConfig.parameters};
 const actions=[],resources=[],cleanup=[],failures=[];let accepting=true,result,writes=Promise.resolve(),resourcePreparationEvidenceRefs=[],resourceCycleEvidenceRefs=[],partialWorkloadEvidenceRef=null,failedInteractionEvidenceRefs=[];
 const retainResourceRefs=(refs,cycle=false)=>{
  if(refs===undefined)return;
  if(!Array.isArray(refs)||refs.length>8||Buffer.byteLength(JSON.stringify(refs))>65536){failures.push(workloadGap('preparation-reference-budget'));return;}
  if(cycle)resourceCycleEvidenceRefs=refs;else resourcePreparationEvidenceRefs=refs;
 };
 const journey=structuredClone(scene.workload.journey);
 if(journey.id==='engine-concurrent')for(const step of journey.requiredSteps??[]){if(['concurrent-start','terminal-each'].includes(step.id))step.minOwners=ctx.workloadConfig.parameters.concurrency;if(step.id==='cancel-each')step.minOwners=ctx.workloadConfig.parameters.concurrency-1;}
 if(ctx.workloadConfig.adapter==='isolated-native'){journey.defaultStep={...journey.defaultStep,requiredIdentity:['runId','processInstanceId'],notApplicableIdentity:['operationId','attemptId'],identityReason:'native RPC is not a Cindy provider operation; no product IDs fabricated'};}
 const workload={journey,variant:scene.workload.window.variant,config:ctx.workloadConfig,window:scene.workload.window,identity:{runId:ctx.runId,journeyId:scene.workload.journey.id,scenarioId:scene.id,buildId:ctx.candidateBuild?.asarSha256??null,driverSha256:ctx.workloadDriverSha256,datasetId:ctx.workloadDatasetSha256}};
 const record=value=>{
  if(!accepting)return Promise.reject(Error('workload-action-after-finalization'));
  const row=actionReceipt(value,{runId:ctx.runId,journeyId:workload.journey.id,window:workload.window});
  if(actions.some(a=>a.driverActionId===row.driverActionId))return Promise.reject(Error('duplicate-driver-action-id'));
  if(actions.length>=10000||(ctx.workloadActionCount??0)>=ctx.workloadConfig.parameters.maxActions){const error=Object.assign(Error('action-ledger-budget'),{code:'ABORT_ERR'});ctx.workloadAbort.abort(error);return Promise.reject(error);}ctx.workloadActionCount=(ctx.workloadActionCount??0)+1;
  const encoded=encodeActionReferences(row),bytes=JSON.stringify(encoded);
  if(Buffer.byteLength(bytes)>limits.maxActionBytes||(ctx.workloadLedgerBytes??0)+Buffer.byteLength(bytes)>limits.maxLedgerBytes){const error=Object.assign(Error(Buffer.byteLength(bytes)>limits.maxActionBytes?'action-byte-budget':'ledger-byte-budget'),{code:'ABORT_ERR'});ctx.workloadAbort.abort(error);return Promise.reject(error);}
  ctx.workloadLedgerBytes=(ctx.workloadLedgerBytes??0)+Buffer.byteLength(bytes);
  actions.push(encoded);writes=writes.then(()=>appendFile(file,bytes+'\n'));return writes.then(()=>row);
 };
 const registerCleanup=resource=>{if(!resource?.ownerId||typeof resource.cleanup!=='function')throw Error('owned cleanup required');resource.contextId=ctx.workloadContextId;if(resource.scope==='run'){if(!ctx.workloadResources.has(resource.ownerId)){if(ctx.workloadResources.size>=256)throw Error('owned-resource-budget');ctx.workloadResources.set(resource.ownerId,resource);}return;}if(resources.length>=256)throw Error('owned-resource-budget');resources.push(resource);};
 const retainFailedInteractionRefs=async refs=>{
  if(refs===undefined)return;
  try{
   if(journey.id!=='engine-concurrent'||!Array.isArray(refs)||refs.length>8||Buffer.byteLength(JSON.stringify(refs))>65536)throw Error('failed-interaction-reference-budget');
   const session=createWorkloadEvidenceSession(ctx.out,{maxEvidenceFiles:8,maxEvidenceBytes:1048576,maxEvidenceCacheBytes:1048576});
   for(const ref of refs){
    if(ref?.locator?.kind!=='json'||ref.locator.pointer!=='')throw Error('failed-interaction-reference');
    const raw=(await session.resolve(ref)).selected;
    if(raw.protocol!=='concurrent-unproven-interaction-v1'||raw.runId!==ctx.runId||raw.buildId!==ctx.candidateBuild?.asarSha256||typeof raw.buildId!=='string'||!raw.buildId||raw.scenarioId!==scene.id||typeof raw.captureWindowId!=='string'||!raw.captureWindowId||raw.phase!=='before-cancel'||!['stream-overlap-unproven','concurrent-interaction-unproven'].includes(raw.reason)||raw.cancelDispatched!==false||!Number.isSafeInteger(raw.roundIndex)||raw.roundIndex<0||raw.roundIndex>1000)throw Error('failed-interaction-identity');
   }
   await session.verifyUnchanged();failedInteractionEvidenceRefs=refs;
  }catch{failures.push(workloadGap('failed-interaction-evidence-unproven'));}
 };
 const retainPartialWorkload=async partial=>{
  if(partial===undefined)return;
  try{
   if(!partial||Buffer.byteLength(JSON.stringify(partial))>65536||partial.schemaVersion!==1||partial.runId!==ctx.runId||partial.windowId!==scene.id||partial.journeyId!=='desktop-entry'||journey.id!=='desktop-entry'||partial.failedPhase!=='quota'||partial.primaryCompleted!==true||partial.evidenceRef?.locator?.kind!=='json'||partial.evidenceRef.locator.pointer!=='')throw Error('partial-workload-shape');
   const session=createWorkloadEvidenceSession(ctx.out,{maxEvidenceFiles:16,maxEvidenceBytes:1048576,maxEvidenceCacheBytes:1048576});
   const original=(await session.resolve(partial.evidenceRef)).selected;
   const {evidenceRef,...declared}=partial;
   if(!isDeepStrictEqual(original,declared)||original.buildId!==ctx.candidateBuild?.asarSha256||typeof original.buildId!=='string'||!original.buildId||typeof original.processInstanceId!=='string'||!original.processInstanceId||typeof original.captureWindowId!=='string'||!original.captureWindowId)throw Error('partial-workload-identity');
   const rows=actions.map(decodeActionReferences),execution=original.execution,applicability=original.applicability;
   if(!isDeepStrictEqual(original.actionIds,rows.map(a=>a.driverActionId))||rows.length<2||rows.some(a=>a.identity?.runId!==ctx.runId||a.journeyId!==journey.id)||!isDeepStrictEqual(execution?.requestedVariant,workload.variant)||execution?.adapter!=='candidate'||execution.providerBoundary!=='not-invoked'||execution.actualVariant?.mode!=='desktop-navigation'||execution.actualVariant.engine!==null||execution.actualVariant.route!==null||execution.parameters?.entryQuotaProtocol!=='after-primary-observation-separate-capture-v1'||!Array.isArray(applicability)||applicability.length>32)throw Error('partial-workload-contract');
   const quota=rows.filter(a=>a.kind==='quota-refresh'&&a.identity.processInstanceId===original.processInstanceId&&a.productOutcome==='failure');
   if(quota.length!==1)throw Error('partial-workload-quota-action');
   let bound=false;
   for(const ref of quota[0].evidenceRefs??[]){if(ref.locator?.kind!=='json'||ref.locator.pointer!=='')continue;const raw=(await session.resolve(ref)).selected;
    if(raw.runId===ctx.runId&&raw.buildId===original.buildId&&raw.processInstanceId===original.processInstanceId&&raw.captureWindowId===original.captureWindowId&&raw.kind==='quota-refresh'&&raw.confirmed===false)bound=true;
   }
   if(!bound)throw Error('partial-workload-quota-source');
   await session.verifyUnchanged();
   // This recovers actual contract evidence only. The thrown failure, slot and
   // missing required SDK/action coverage remain unchanged; no cleanup claim.
   result={workload:{execution,applicability}};partialWorkloadEvidenceRef=evidenceRef;
   retainResourceRefs(execution.resourcePreparationEvidenceRefs);retainResourceRefs(execution.resourceCycleEvidenceRefs,true);
  }catch{failures.push(workloadGap('partial-workload-evidence-unproven'));}
 };
 try{
  if(!driver){const [module,symbol]=entries[workload.journey.driver]??[];if(!module)throw Error('Unknown workload driver');driver=(await import(module))[symbol];}
  const remaining=ctx.workloadDeadline-Date.now();if(remaining<=0)throw Object.assign(Error('budget-exhausted'),{code:'ABORT_ERR'});
  slot.executed=true;
  result=await bounded(signal=>driver({scene,ctx,slot,root:ctx.workloadRoot,dest:path.join(ctx.out,scene.id),workload,signal,record,registerCleanup}),Math.min(remaining,ctx.workloadConfig.parameters.stepTimeoutMs),ctx.workloadSignal);
  retainResourceRefs(result?.workload?.execution?.resourcePreparationEvidenceRefs);retainResourceRefs(result?.workload?.execution?.resourceCycleEvidenceRefs,true);
  await retainFailedInteractionRefs(result?.workload?.failedInteractionEvidenceRefs);
 }catch(error){retainResourceRefs(error.resourcePreparationEvidenceRefs);retainResourceRefs(error.resourceCycleEvidenceRefs,true);await retainFailedInteractionRefs(error.failedInteractionEvidenceRefs);await retainPartialWorkload(error.partialWorkload);failures.push(workloadGap(safeWorkloadReason(error)));if(error.code==='ABORT_ERR'){ctx.workloadAbort.abort(error);slot.unsettledDriver=true;}}
 finally{
  accepting=false;await writes;
  // Cleanup is independent of the measured signal. A single grace caps all owners.
  if(ctx.workloadSignal.aborted)ctx.workloadCleanupDeadline??=Date.now()+ctx.workloadConfig.parameters.cleanupTimeoutMs;
  const graceEnd=Math.min(Date.now()+ctx.workloadConfig.parameters.cleanupTimeoutMs,ctx.workloadCleanupDeadline??ctx.workloadDeadline);
  for(const resource of resources.reverse()){
   for(const phase of ['freeze','cleanup'])if(typeof resource[phase]==='function')try{
    const left=graceEnd-Date.now();if(left<=0)throw Error('cleanup-grace-exhausted');
    const receipt=await bounded(signal=>resource[phase]({signal,reason:failures.length?'failed':'normal'}),left);
    cleanup.push({phase,ownerId:resource.ownerId,receipt});
   }catch(error){failures.push(workloadGap(phase+'-failed',{ownerId:resource.ownerId,reason:safeWorkloadReason(error)}));}
  }
  if(result?.workload?.cleanup){const receipt=result.workload.cleanup;const deferred=ctx.workloadResources.has(receipt.ownerId)&&receipt.confirmed!==true;cleanup.push({phase:deferred?'deferred':'cleanup',scope:deferred?'run':'window',ownerId:receipt.ownerId,receipt});}
  await writeFile(path.join(ledgerDir,'receipt.json'),json({schemaVersion:'cindy-workload-receipt-v1',sceneId:scene.id,actions:actions.length,blocked:result?.blocked??null,cleanup,failures,workload,execution:result?.workload?.execution??null,applicability:result?.workload?.applicability??[],partialWorkloadEvidenceRef,resourcePreparationEvidenceRefs,resourceCycleEvidenceRefs,failedInteractionEvidenceRefs}),{flag:'wx'});
 }
 return {files:result?.files??[],blocked:result?.blocked,workloadReceipt:{sceneId:scene.id,ledgerDir,actionFile:file,actions,cleanup,failures,journey:workload.journey,window:workload.window,blocked:result?.blocked??null,recovery:result?.workload?.recovery??null,execution:result?.workload?.execution??null,applicability:result?.workload?.applicability??[],partialWorkloadEvidenceRef,resourcePreparationEvidenceRefs,resourceCycleEvidenceRefs,failedInteractionEvidenceRefs}};
}
export async function validateAccountWorkloadProfile(ctx){
 const file=ctx['account-profile'];if(!file||file==='fresh')throw Error('Retained dedicated account launch receipt required; fresh authentication is a separate authorized stage');
 const bytes=await readFile(path.resolve(file)),old=JSON.parse(bytes);
 if(!/^[a-f0-9-]{36}$/.test(old.id)||path.basename(file)!==old.id+'-launch.json'||old.mode==='open-local')throw Error('Expected dedicated account candidate receipt');
 if(old.exeSha256!==ctx.candidateBuild.exeSha256||old.asarSha256!==ctx.candidateBuild.asarSha256)throw Error('Account candidate build mismatch');
 const home=await realpath(old.accountHome??path.resolve(path.dirname(file),'../work',old.id));
 const dedicated=path.resolve(process.env.LOCALAPPDATA??'', 'CindyPerformance/account-profiles');
 const ownedLegacy=path.resolve(path.dirname(file),'../work',old.id);
 if(path.dirname(home)!==dedicated&&home!==ownedLegacy)throw Error('Account profile outside dedicated benchmark ownership');
 if(!(await stat(path.join(home,'profile'))).isDirectory())throw Error('Account profile missing');
 return {kind:'account',validated:true,candidateBuildHash:ctx.candidateBuild.asarSha256,launchReceiptHash:sha(bytes),credentialContentCopied:false};
}
export async function runWorkloadBatch(args){
 const plan=args.plan??await planWorkloads(args.input),runId=randomUUID(),out=path.resolve(args.out);
 return withCollectionConfiguration({...plan.config,out,runId},()=>runWorkloadBatchScoped({...args,plan,runId,out}));
}
async function runWorkloadBatchScoped({plan,runId,out,bridge,drivers={},signal}){
 const config=plan.config;
 await mkdir(path.dirname(out),{recursive:true});await mkdir(out);
 const abort=new AbortController(),started=Date.now(),deadline=started+config.parameters.durationMs;
 const parentAbort=()=>abort.abort(signal?.reason);signal?.addEventListener('abort',parentAbort,{once:true});if(signal?.aborted)parentAbort();
 const timer=setTimeout(()=>abort.abort(Error('total-work-budget-exhausted')),config.parameters.durationMs);
 const ctx={...config.suite,out,runId,hardware:'local-anonymous',collectionConfig:config.collectionConfig,collectionRetention:config.collectionRetention,workloadConfig:config,workloadClientProfile:config.clientProfile,workloadRoot:bridge.root,workloadAbort:abort,workloadSignal:abort.signal,workloadDeadline:deadline,workloadSessions:new Map(),workloadResources:new Map(),accountEngines:[...new Set(config.variants.map(v=>v.engine))]};
 let driver;try{driver=await bridge.driverIdentity();}catch(error){clearTimeout(timer);signal?.removeEventListener('abort',parentAbort);await writeFile(path.join(out,'setup-failure.json'),json({reason:safeWorkloadReason(error),resourcesStarted:false}),{flag:'wx'});throw error;}ctx.workloadDriverSha256=driver.sha256;ctx.workloadDatasetSha256=sha(json(config.dataset));
 const state={schema:'cindy-workload-run-v1',runId,startedUtc:new Date(started).toISOString(),config,planSha256:plan.sha256,driver,datasetSha256:ctx.workloadDatasetSha256,windows:[],driverFiles:[],gaps:[],budget:{workIncludes:'setup + all warmup/measured/recovery iterations',durationMs:config.parameters.durationMs,finalCleanupGraceMs:config.parameters.cleanupTimeoutMs},cleanup:[],collection:null};
 state.hostEnvironment=captureJourneyHostEnvironment();
 const save=async()=>{await writeFile(path.join(out,'run.json.tmp'),json(state));await rename(path.join(out,'run.json.tmp'),path.join(out,'run.json'));};
 await writeFile(path.join(out,'workload-plan.json'),json(plan),{flag:'wx'});await save();
 let checked;const contexts=new Map();
 const dependencyList=config.adapter==='candidate'?['win32','package-identity','candidate-build','package-driver',...(config.clientProfile==='anonymous'?['test-profile']:[])]:[];
 try{
  checked={scenes:[],contexts:[]};
  for(const binding of plan.executionContexts??plan.journeys.map(j=>({journeyId:j.id,id:'default',adapter:config.adapter,clientProfile:config.clientProfile}))){
   let local=contexts.get(binding.id);
   if(!local){
    const suite={...config.suite};if(binding.clientProfile==='account')delete suite['test-profile'];else delete suite['account-profile'];
    local={...ctx,...suite,workloadContextId:binding.id,workloadConfig:{...config,adapter:binding.adapter,clientProfile:binding.clientProfile,suite},workloadClientProfile:binding.clientProfile,workloadOwnedSyntheticOnly:binding.ownedSyntheticOnly===true,workloadSessions:new Map()};
    // A copied parent option must not reintroduce the other profile.
    if(binding.clientProfile==='account')delete local['test-profile'];else delete local['account-profile'];
    if(local['package-build']){const manifest=JSON.parse(await readFile(path.resolve(local['package-build']),'utf8'));if(!path.isAbsolute(manifest.packageDir))throw Error('Expected absolute candidate packageDir');local.package=path.resolve(manifest.packageDir);}
    contexts.set(binding.id,local);
   }
   const j=plan.journeys.find(j=>j.id===binding.journeyId);
   const dependencies=binding.adapter==='candidate'?['win32','package-identity','candidate-build','package-driver',...(binding.clientProfile==='anonymous'?['test-profile']:[])]:[];
   const inspected=await bounded(()=>bridge.inspect({scenes:[{id:j.id,scope:j.goal,metrics:[],dependencies,receipts:[]}],requested:[],unselected:[]},local),Math.max(1,deadline-Date.now()),abort.signal);
   if(local.candidateBuild){
    ctx.candidateBuild??=local.candidateBuild;
    if(binding.clientProfile==='anonymous'&&local.profileProvenance)local.workloadProfileProvenance={kind:'anonymous',validated:true,candidateBuildHash:local.candidateBuild.asarSha256};
    if(binding.clientProfile==='account')local.workloadProfileProvenance=await validateAccountWorkloadProfile(local);
    if(local.workloadProfileProvenance?.validated)local.workloadIsolatedClient=true;
   }
   checked.scenes.push(...inspected.scenes.map(s=>({...s,executionContextId:binding.id})));
   checked.contexts.push({id:binding.id,adapter:binding.adapter,profile:binding.clientProfile,provenance:local.workloadProfileProvenance??null});
  }
  await writeFile(path.join(out,'preflight.json'),json(checked),{flag:'wx'});
  let ordinal=0;
  for(const spec of workloadWindows(plan)){
   if(ordinal>=config.parameters.maxWindows){state.gaps.push(workloadGap('window-ledger-budget'));break;}
   if(abort.signal.aborted||Date.now()>=deadline){state.gaps.push(workloadGap('total-budget-ended'));break;}
   const scene={...checked.scenes.find(s=>s.id===spec.journey.id),id:spec.journey.id+'-'+ordinal++,workload:{journey:{...spec.journey,expectedSdk:spec.journey.expectedSdk.filter(e=>!e.engines||e.engines.includes((spec.variant??config.variants[0]).engine))},window:{executionContextId:checked.scenes.find(s=>s.id===spec.journey.id)?.executionContextId,phase:spec.phase,lifecycleBoundary:spec.lifecycleBoundary,iteration:spec.iteration,seed:spec.seed,variant:spec.variant??config.variants[0]}}};
   const slot={id:scene.id,executed:false,startedUtc:new Date().toISOString()};state.windows.push(slot);
   if(scene.blockedReason){slot.status='blocked';slot.reason=scene.blockedReason;state.gaps.push(workloadGap('prerequisite-unavailable',{journeyId:spec.journey.id}));await save();continue;}
   const local=contexts.get(scene.executionContextId)??ctx;
   local.workloadConfig={...local.workloadConfig,parameters:{...config.parameters,...config.journeyParameters?.[spec.journey.id]}};scene.workload.window.parameters=local.workloadConfig.parameters;
   local.workloadActionCount=ctx.workloadActionCount;local.workloadLedgerBytes=ctx.workloadLedgerBytes;
   const result=await bridge.registeredCollect(scene,local,slot,(s,c,t)=>collectWorkloadScene(s,c,t,{driver:drivers[s.workload.journey.driver]}),save);
   ctx.workloadActionCount=local.workloadActionCount;ctx.workloadLedgerBytes=local.workloadLedgerBytes;
   for(const entry of result.registeredFiles??result.files??[])if(state.driverFiles.length<config.parameters.maxOutputFiles)state.driverFiles.push(entry);else{state.gaps.push(workloadGap('driver-file-registration-budget'));abort.abort(Error('driver-file-budget'));break;}
   slot.receipt=result.workloadReceipt?{...result.workloadReceipt,actions:undefined}:undefined;slot.status=result.blocked?'blocked':result.workloadReceipt?.failures.length?'failed':'executed';slot.finishedUtc=new Date().toISOString();await save();
   state.outputBudget=await auditWorkloadOutput(out,config.parameters);
   if(state.outputBudget.exceeded){state.gaps.push(workloadGap('output-budget-exhausted',{...state.outputBudget}));abort.abort(Error('output-budget-exhausted'));break;}
   if(slot.unsettledDriver)break;
  }
 }catch(error){state.gaps.push(workloadGap(safeWorkloadReason(error)));}
 finally{
  clearTimeout(timer);signal?.removeEventListener('abort',parentAbort);
  const grace=Math.min(ctx.workloadCleanupDeadline??Infinity,...[...contexts.values()].map(c=>c.workloadCleanupDeadline??Infinity),Date.now()+config.parameters.cleanupTimeoutMs);
  for(const resource of [...ctx.workloadResources.values()].reverse())for(const phase of ['freeze','cleanup'])if(typeof resource[phase]==='function')try{
   const left=grace-Date.now();if(left<=0)throw Error('cleanup-grace-exhausted');
   const receipt=await bounded(signal=>resource[phase]({signal,reason:abort.signal.aborted?'failed':'normal'}),left);state.cleanup.push({name:resource.ownerId,contextId:resource.contextId,phase,receipt,completed:true});for(const entry of receipt?.files??[])if(state.driverFiles.length<config.parameters.maxOutputFiles)state.driverFiles.push(entry);else state.gaps.push(workloadGap('final-driver-file-budget'));
  }catch(error){state.gaps.push(workloadGap('run-resource-'+phase+'-failed',{ownerId:resource.ownerId}));}
  for(const local of contexts.values())if(local.desktopRuntimeLifecycle)try{
   const owned=[...ctx.workloadResources.values()].filter(r=>r.contextId===local.workloadContextId);
   const receipts=owned.map(r=>state.cleanup.find(c=>c.name===r.ownerId&&c.phase==='cleanup')?.receipt);
   const final=await finalizeSharedDesktopRuntime({ctx:local,out,ownedReceipts:receipts,grace});
   if(!final.completed)state.gaps.push(workloadGap(final.reason,{ownerId:final.ownerId}));
   else{state.cleanup.push({...final,phase:'cleanup',contextId:local.workloadContextId});for(const entry of final.receipt?.files??[])if(state.driverFiles.length<config.parameters.maxOutputFiles)state.driverFiles.push(entry);else state.gaps.push(workloadGap('final-driver-file-budget'));await appendFinalLifecycleActions({receipt:final.receipt,state,ctx,limits:config.parameters});}
  }catch(error){state.gaps.push(workloadGap('shared-runtime-finalization-failed',{reason:safeWorkloadReason(error)}));}
  // Hooks may reopen and replace closeAccount; fetch the current finalizer only now.
  for(const local of contexts.values())for(const [name,fn]of [['closeAccount',local.closeAccount],['removeProbe',local.removeProbe]])if(fn)try{
   const left=grace-Date.now();if(left<=0)throw Error('cleanup-grace-exhausted');
   const receipt=await bounded(()=>fn(),left);state.cleanup.push({name,contextId:local.workloadContextId,completed:true,...(receipt?{phase:'cleanup',receipt}:{})});
   for(const entry of receipt?.files??[])if(state.driverFiles.length<config.parameters.maxOutputFiles)state.driverFiles.push(entry);else state.gaps.push(workloadGap('final-driver-file-budget'));
  }catch(error){state.cleanup.push({name,completed:false});state.gaps.push(workloadGap('batch-cleanup-failed',{name,reason:safeWorkloadReason(error)}));}
  try{
   const handoff=await recordRuntimeHandoff({raw:out,out,runId,buildId:ctx.candidateBuild?.asarSha256});state.handoff={complete:handoff.complete,windows:handoff.windows,requirements:handoff.requirements};
   const session=createWorkloadEvidenceSession(out,config.parameters);
   state.standaloneDelivery=await collectStandaloneSdk({out,runId,files:state.driverFiles,session,existingFiles:handoff.files});
   const allFiles=[...new Set([...handoff.files,...state.standaloneDelivery.files.map(f=>f.file)])];state.observationFiles=allFiles;
   const index=await writeObservationIndex({raw:out,out,runId,files:allFiles,policies:handoff.requirements.map(r=>r.collectionPolicy).filter(Boolean),authorizedScopes:config.adapter==='candidate'?handoff.authorizedScopes:undefined});
   state.collection={path:'collection.json',costReceipt:'collection-cost.json',files:index.files.length,issues:index.collectionIssuesByKind};
  }catch(error){state.gaps.push(workloadGap('final-freeze-or-readback-failed',{reason:safeWorkloadReason(error)}));}
  state.outputBudget=await auditWorkloadOutput(out,config.parameters);if(state.outputBudget.exceeded)state.gaps.push(workloadGap('final-output-budget-exceeded',{...state.outputBudget}));
  state.finishedUtc=new Date().toISOString();state.elapsedMs=Date.now()-started;state.candidateBuild=ctx.candidateBuild??null;
  state.driverUnchanged=(await bridge.driverIdentity()).sha256===driver.sha256;
  if(!state.driverUnchanged)state.gaps.push(workloadGap('driver-changed-during-run'));
  await save();
 }
 return finalizeWorkloadRun({out,state,plan});
}
async function* readWorkloadActions(receipt){
 if(receipt.actions){for(const action of receipt.actions)yield decodeActionReferences(action);return;}
 for await(const row of collectionLines(createReadStream(receipt.actionFile))){if(row.oversize)throw Error('action-memory-budget');if(row.text.trim())yield decodeActionReferences(JSON.parse(row.text));}
}
export async function finalizeWorkloadRun({out,state,plan}){
 const limits={...workloadResourceDefaults,...plan.config.parameters};
 const session=createWorkloadEvidenceSession(out,limits);let indexFailure;
 const fieldAuthority=await readWorkloadFieldAuthority({buildFile:plan.config.suite?.['package-build'],candidateBuild:state.candidateBuild,driverSha256:state.driver?.sha256,driverUnchanged:state.driverUnchanged});
 session.cost.bytesRead+=fieldAuthority.bytesRead; // Authority verification shares the finite evidence read budget.
 const sdk=await buildWorkloadSdkIndex({files:state.observationFiles??[],session,runId:state.runId,maxEntries:limits.maxEvidenceRecords,expectedPointIds:state.windows.flatMap(w=>(w.receipt?.journey?.expectedSdk??[]).map(p=>p.pointId))}).catch(error=>{indexFailure=error.message;return {cost:{invalid:1,events:0,omitted:0},join:action=>action};});
 const actions=[],cleanup=[],applicabilityRows=[],gaps=[...state.gaps,...(indexFailure?[workloadGap('sdk-index-incomplete',{reason:indexFailure})]:[])],v2=[],files=new Map(),continuityRows=[],priorStepsByContext=new Map(),journeyChecks=[];let layeredRealPaths=true;
 const totals={actions:0,measured:0,measuredIncomplete:0,measuredNotReal:0,provenActivity:0,refs:0,streamBytes:0,omittedSummaries:0};
 const ledgerPaths=Object.fromEntries(['business','trigger','collection','analyzability','applicability','analysis-references'].map(k=>[k,'workload-'+k+'.jsonl']));
 for(const file of Object.values(ledgerPaths))await writeFile(path.join(out,file),'',{flag:'wx'});
 const streamRow=async(kind,row)=>{const text=JSON.stringify(row)+'\n';if(totals.streamBytes+Buffer.byteLength(text)>limits.maxLedgerBytes*4)throw Error('report-stream-byte-budget');await appendFile(path.join(out,ledgerPaths[kind]),text);totals.streamBytes+=Buffer.byteLength(text);};
 const finalOwners=new Map();
 for(const c of state.cleanup??[])if(c.phase==='cleanup'&&c.receipt){const entries=Array.isArray(c.receipt.owners)?c.receipt.owners:[c.receipt];for(const owner of entries){if(owner.ownerId)finalOwners.set(JSON.stringify([owner.ownerId,owner.processInstanceId]),{...owner,runId:owner.runId??state.runId});}}
 windowLoop: for(const slot of state.windows){
  if(!slot.receipt){gaps.push(workloadGap('window-receipt-missing',{window:slot.id}));continue;}
  const r=slot.receipt;gaps.push(...r.failures);
  const expectedVariant=r.window.variant,execution=r.execution,expectedParameters={...plan.config.parameters,...plan.config.journeyParameters?.[r.journey.id]};
  const actualMatches=r.journey.driver==='desktop'?execution?.actualVariant?.engine===null&&execution?.actualVariant?.route===null&&execution?.actualVariant?.mode==='desktop-navigation'&&typeof execution.variantApplicability==='string'&&execution.variantApplicability.length>0&&execution.providerBoundary==='not-invoked':isDeepStrictEqual(execution?.actualVariant,expectedVariant);
  if(!execution||!isDeepStrictEqual(execution.requestedVariant,expectedVariant)||!actualMatches)gaps.push(workloadGap('executed-variant-mismatch',{window:slot.id}));
  if(r.journey.driver!=='desktop'&&execution?.parameters?.concurrency!==expectedParameters.concurrency)gaps.push(workloadGap('executed-concurrency-unconfirmed',{window:slot.id,requested:expectedParameters.concurrency,actual:execution?.parameters?.concurrency??null}));
  if(!execution||(r.journey.driver!=='desktop'&&execution.parameters?.turns!==expectedParameters.turns)||execution.parameters?.stepTimeoutMs!==plan.config.parameters.stepTimeoutMs||(r.journey.driver==='desktop'&&(execution.parameters?.historyRows!==plan.config.parameters.historyRows||execution.parameters?.historySessions!==plan.config.parameters.historySessions)))gaps.push(workloadGap('executed-parameters-unconfirmed',{window:slot.id}));
  if(r.journey.id==='desktop-entry'&&execution?.parameters?.entryObservationMs!==(expectedParameters.entryObservationMs??0))gaps.push(workloadGap('executed-entry-observation-unconfirmed',{window:slot.id,requested:expectedParameters.entryObservationMs??0,actual:execution?.parameters?.entryObservationMs??null}));
  const requestedBoundary=plan.executionContexts?.find(c=>c.journeyId===r.journey.id)?.providerBoundary;
  if(execution?.providerBoundary==='synthetic-loopback'&&(plan.executionContexts?.find(c=>c.journeyId===r.journey.id)?.adapter??plan.config.adapter)==='candidate'&&requestedBoundary!=='synthetic-loopback')gaps.push(workloadGap('synthetic-provider-not-requested-product-route'));
  if(r.journey.driver!=='desktop'&&requestedBoundary&&execution?.providerBoundary!==requestedBoundary)gaps.push(workloadGap('executed-provider-boundary-mismatch',{window:slot.id}));
  const windowActions=[];
  for await(const action of readWorkloadActions(r)){
   if(totals.actions>=limits.maxActions){gaps.push(workloadGap('final-action-budget'));break windowLoop;}
   const judged=await assessWorkloadAction({root:out,action:await sdk.join(action,r.journey),journey:r.journey,runId:state.runId,session,fieldAuthority,associationContext:{buildId:state.candidateBuild?.asarSha256,authorizedWindows:state.handoff?.windows??[]},sourceTier:execution?.providerBoundary==='synthetic-loopback'?'real-path-synthetic-provider':undefined});totals.actions++;totals.provenActivity+=judged.business.provenActivity;
   if(r.window.phase!=='warmup'){totals.measured++;totals.measuredIncomplete+=Number(!judged.analyzability.complete);totals.measuredNotReal+=Number(!judged.analyzability.realClient);layeredRealPaths&&=action.tier==='real-client'&&judged.analyzability.evidenceTiers.some(t=>['real-path','package','platform'].includes(t))&&judged.analyzability.evidenceTiers.every(t=>['real-client','real-path','package','platform','real-path-synthetic-provider'].includes(t));}
   const attributed={...judged,window:r.window,journeyId:r.journey.id};
   if(actions.length<limits.maxSummaryActions)actions.push(attributed);else totals.omittedSummaries++;
   continuityRows.push({window:r.window,journeyId:r.journey.id,identity:judged.identity,provenIdentity:judged.provenIdentity});windowActions.push(judged);
   try{for(const kind of ['business','trigger','collection','analyzability'])await streamRow(kind,{driverActionId:judged.driverActionId,window:r.window,journeyId:r.journey.id,[kind]:kind==='collection'?judged.collection:judged[kind]});}catch(error){gaps.push(workloadGap(error.message));break windowLoop;}
   for(const ref of judged.evidenceRefs){if(++totals.refs>limits.maxReferences){gaps.push(workloadGap('reference-budget'));break windowLoop;}const adapted=await analysisV2Evidence(out,ref,session).catch(()=>null);if(adapted?.evidence){try{await streamRow('analysis-references',adapted);}catch(error){gaps.push(workloadGap(error.message));break windowLoop;}if(v2.length<limits.maxSummaryActions)v2.push(adapted);}files.set(ref.uri,{fileId:sha(ref.uri),uri:path.resolve(out,ref.uri),sha256:ref.sha256,relevance:'relevant',highestDepth:'inventoried',events:[{depth:'inventoried',method:'workload-ref-hash-pointer-check',scope:'referenced locator only',wholeFile:false,recordsScanned:null,parseErrors:null}],unreviewedReason:'No semantic investigation performed'});}
  }
  const contextKey=r.window.executionContextId??'default',priorSteps=priorStepsByContext.get(contextKey)??[];
  const journeyCheck=await assessJourneyEvidence({root:out,journey:r.journey,actions:windowActions,runId:state.runId,session,priorSteps,applicabilityReceipts:r.applicability??[],applicabilityContext:{buildId:state.candidateBuild?.asarSha256,scenarioId:slot.id+':measured',authorizedWindows:state.handoff?.windows??[],driverUnchanged:state.driverUnchanged}});gaps.push(...journeyCheck.gaps);journeyChecks.push({...journeyCheck,windowId:slot.id,phase:r.window.phase,driverActionIds:windowActions.map(a=>a.driverActionId)});
  for(const row of journeyCheck.applicability){
   for(const ref of [...row.evidenceRefs??[],...row.identityEvidence??[]]){
    if(++totals.refs>limits.maxReferences){gaps.push(workloadGap('reference-budget'));break windowLoop;}
    files.set(ref.uri,{fileId:sha(ref.uri),uri:path.resolve(out,ref.uri),sha256:ref.sha256,relevance:'relevant',highestDepth:'inventoried',events:[{depth:'inventoried',method:'sdk-applicability-hash-identity-window-check',scope:'referenced locator only',wholeFile:false,recordsScanned:null,parseErrors:null}],unreviewedReason:'No semantic performance investigation performed'});
   }
   const attributed={...row,journeyId:r.journey.id,window:slot.id};await streamRow('applicability',attributed);if(applicabilityRows.length<limits.maxSummaryActions)applicabilityRows.push(attributed);
  }
  if(priorSteps.length<1000)priorStepsByContext.set(contextKey,[...priorSteps,...windowActions.flatMap(a=>(a.provenSteps??[]).filter(s=>r.journey.requiredSteps?.some(e=>e.id===s.id&&e.scope==='run')).map(s=>({...s,index:-1})))].slice(0,1000));
  for(const c of r.cleanup){
   if(c.phase==='deferred'){const owners=c.receipt?.owners?.length?c.receipt.owners:[c.receipt];for(const owner of owners){const final=[...finalOwners.values()].find(f=>f.ownerId===owner.ownerId&&(!owner.processInstanceId||f.processInstanceId===owner.processInstanceId));if(!final)gaps.push(workloadGap('deferred-owner-final-receipt-missing',{ownerId:owner.ownerId,processInstanceId:owner.processInstanceId}));}continue;}
   if(c.phase==='cleanup')for(const owner of c.receipt?.owners??[c.receipt])cleanup.push(await assessWorkloadCleanup(out,{...owner,runId:owner?.runId??state.runId},session));
  }
  if(!r.cleanup.some(c=>c.phase==='cleanup')&&!state.cleanup.some(c=>c.phase==='cleanup'&&c.receipt))gaps.push(workloadGap('cleanup-receipt-missing',{window:slot.id}));
  if(r.journey.requiresRecovery){const recovery=await assessWorkloadRecovery(out,r.recovery,state.runId,session);gaps.push(...recovery.gaps.map(g=>({...g,window:slot.id})));}
 }
 for(const receipt of finalOwners.values())cleanup.push(await assessWorkloadCleanup(out,receipt,session));
 for(const c of state.cleanup??[])if(c.phase==='cleanup'&&c.receipt?.owners?.length===0)gaps.push(workloadGap('empty-final-owner-list'));
 if(session.cost.omittedRecords||sdk.cost.omitted||sdk.cost.invalid)gaps.push(workloadGap('bounded-evidence-index-incomplete',{omittedRecords:session.cost.omittedRecords,index:sdk.cost}));
 try{await session.verifyUnchanged();}catch(error){gaps.push(workloadGap(error.message));}
 if(!totals.actions||totals.provenActivity===0)gaps.push(workloadGap('empty-activity-run'));
 if(!state.handoff?.complete&&!(plan.config.adapter==='isolated-native'&&state.standaloneDelivery?.files.length&&state.standaloneDelivery.issues.length===0))gaps.push(workloadGap('runtime-delivery-incomplete'));
 if(plan.config.adapter==='candidate'&&!state.handoff?.windows.length)gaps.push(workloadGap('candidate-final-freeze-missing'));
 const continuityContexts=[...new Set(continuityRows.map(a=>a.window.executionContextId??'default'))];
 const instanceContinuity=continuityContexts.flatMap(contextId=>plan.config.variants.map(variant=>{const rows=continuityRows.filter(a=>(a.window.executionContextId??'default')===contextId&&isDeepStrictEqual(a.window.variant,variant));const warmup=new Set(rows.filter(a=>a.window.phase==='warmup').map(a=>a.identity.processInstanceId).filter(Boolean));const measured=[...new Set(rows.filter(a=>a.window.phase!=='warmup').map(a=>a.identity.processInstanceId).filter(Boolean))];const continuous=rows.filter(a=>a.window.lifecycleBoundary==='retain'&&a.window.phase!=='warmup');const observedOwners=[...new Set(continuous.map(a=>a.identity.processInstanceId).filter(Boolean))];return {contextId,variant,warmup:[...warmup],measured,reused:observedOwners.length>0&&observedOwners.every(p=>warmup.has(p)),observedOwners,unprovenOwners:observedOwners.filter(p=>!warmup.has(p)),mode:plan.config.parameters.reuseMode,boundaries:rows.filter(a=>a.window.lifecycleBoundary!=='retain').map(a=>({kind:a.window.lifecycleBoundary,instance:a.identity.processInstanceId}))};})).filter(r=>r.measured.length);
 if(plan.config.parameters.reuseMode==='persistent'&&plan.config.parameters.warmup>0&&instanceContinuity.some(r=>!r.reused))gaps.push(workloadGap('persistent-warmup-measured-instance-unproven'));
 const collectionIndex=await readFile(path.join(out,'collection.json'),'utf8').then(JSON.parse).catch(()=>null);
 const coverage=plan.coverage.map(c=>{const actual=collectionIndex?.capabilities?.find(a=>a.capability===c.capability),corroboratingObservations=journeyChecks.flatMap(j=>j.capabilityEvidence.filter(e=>e.coverageCapability===c.capability).map(e=>({...e,journeyId:j.journeyId})));return {...c,currentTrigger:actual?.records?'sdk-observed-trigger-association-separate':'not-confirmed',sdkRecords:actual?.records??0,tiers:actual?.tiers??{},actualDelivery:actual??null,corroboratingObservations};});
 const analyzable=totals.measured>0&&totals.measuredIncomplete===0&&cleanup.every(c=>c.complete)&&!gaps.length;
 const result={schemaVersion:'cindy-workload-ledgers-v1',runId:state.runId,planSha256:plan.sha256,totals,ledgerPaths,summaryOnly:true,business:actions.map(a=>({driverActionId:a.driverActionId,...a.business})),trigger:actions.map(a=>({driverActionId:a.driverActionId,...a.trigger})),collection:actions.map(a=>({driverActionId:a.driverActionId,points:a.collection})),analyzability:{complete:analyzable,layeredDataComplete:analyzable,realFirstRoundAccepted:analyzable&&plan.config.adapter==='candidate'&&totals.measuredNotReal===0,actions:actions.map(a=>({driverActionId:a.driverActionId,...a.analyzability})),gaps},cleanup,instanceContinuity,coverage,evidenceReadCost:session.cost,sdkJoin:sdk.cost,analysisV2:{adapter:'resolved-archive-root-v1',references:v2,experimentRequests:[],baseCoverageGapsSeparate:true},identity:{build:state.candidateBuild,driver:state.driver,datasetSha256:state.datasetSha256,seed:plan.config.seed,environment:plan.config.environment},comparability:'compare only equal build/driver/dataset/variant/visibility and declared external load; not pooled by engine',exitCode:analyzable?0:2};
 result.localCandidateJoint=assessLocalCandidateJoint({plan,state,index:collectionIndex,analyzable,totals,cleanup,layeredRealPaths,journeyChecks});
 result.journeyChecks=journeyChecks;
 result.applicability=applicabilityRows;
 result.fieldLimitations=journeyChecks.flatMap(j=>(j.fieldLimitations??[]).map(row=>({...row,journeyId:j.journeyId})));
 // Immutable proof source: workload-ledgers.json is finalized again after export
 // and budget accounting, so its intermediate bytes cannot be cited by the export.
 await writeFile(path.join(out,'workload-journey-checks.json'),json({schemaVersion:1,runId:state.runId,journeyChecks,analyzability:{complete:result.analyzability.complete,gaps:result.analyzability.gaps},cleanup}),{flag:'wx'});
 await writeFile(path.join(out,'workload-ledgers.json'),json(result),{flag:'wx'});
 await writeFile(path.join(out,'analysis-v2-coverage.json'),json({schemaVersion:'2.0',snapshotId:state.runId,revision:1,files:[...files.values()]}),{flag:'wx'});
 try{
  const observations=await exportJourneyObservations({root:out,out:path.join(out,'journey-observations.json')});
  result.journeyObservations={status:'exported',file:'journey-observations.json',records:observations.records.length,gaps:observations.gaps.length};
 }catch(error){result.journeyObservations={status:'failed',reason:error.code??error.message};}
 let finalBudget=await auditWorkloadOutput(out,limits);
 const summaryFile=path.join(out,'workload-ledgers.json'),previousBytes=(await stat(summaryFile)).size;
 // Account for this very receipt's replacement bytes, without a full directory walk
 // per serialization. Fixed-point byte lengths converge as numeric widths settle.
 let next=json(result),reportedExceeded=false;
 for(let pass=0;pass<8;pass++){
  const delta=Buffer.byteLength(next)-previousBytes,projected={...finalBudget,bytes:finalBudget.bytes+delta,chargedOutputBytes:finalBudget.chargedOutputBytes+delta,categories:{...finalBudget.categories,evidence:{...finalBudget.categories.evidence,bytes:finalBudget.categories.evidence.bytes+delta}},accounting:'full metadata inventory plus exact summary replacement bytes'};
  projected.exceededBudgets=[...finalBudget.exceededBudgets];
  if(projected.chargedOutputBytes>limits.maxOutputBytes&&!projected.exceededBudgets.includes('byte-budget'))projected.exceededBudgets.push('byte-budget');
  if(projected.bytes>(limits.maxTotalBytes||limits.maxOutputBytes)&&!projected.exceededBudgets.includes('total-byte-budget'))projected.exceededBudgets.push('total-byte-budget');
  projected.exceeded=projected.exceededBudgets[0]??null;result.finalOutputBudget=projected;
  if(projected.exceeded&&!reportedExceeded){
   reportedExceeded=true;result.analyzability.gaps.push(workloadGap('report-output-budget-exceeded',{budgets:projected.exceededBudgets}));result.analyzability.complete=false;result.analyzability.layeredDataComplete=false;result.analyzability.realFirstRoundAccepted=false;result.exitCode=2;result.localCandidateJoint.localCandidateJointDataComplete=false;result.localCandidateJoint.runtimeChecks.boundedOutput=false;
   // Keep a stable failure original: summary bytes change during accounting,
   // but a previously exported healthy subset must never survive a final overrun.
   await writeFile(path.join(out,'workload-score-budget-failure.json'),json({schemaVersion:1,runId:state.runId,exceededBudgets:projected.exceededBudgets,observedBudget:projected}),{flag:'wx'});
   try{
    const observations=await exportJourneyObservations({root:out});
    await writeFile(path.join(out,'journey-observations.json'),json(observations));
    result.journeyObservations={status:'exported',file:'journey-observations.json',records:observations.records.length,gaps:observations.gaps.length};
   }catch(error){
    // A failed rebuild must not leave the previously eligible export in place.
    const reason=error.code??error.message;
    await writeFile(path.join(out,'journey-observations.json'),json({kind:'cindy-journey-observations',schemaVersion:1,runId:state.runId,records:[],gaps:[{reason:'final-output-budget-exceeded',budgets:projected.exceededBudgets},{reason:'score-reexport-failed',detail:reason}],supplemental:[]}));
    result.journeyObservations={status:'failed',reason};
   }
   finalBudget=await auditWorkloadOutput(out,limits);
   next=json(result);continue;
  }
  const serialized=json(result);if(Buffer.byteLength(serialized)===Buffer.byteLength(next)){next=serialized;break;}next=serialized;
  if(pass===7)throw Error('report-budget-accounting-did-not-converge');
 }
 await writeFile(summaryFile,next);
 return {out,runId:state.runId,status:result.analyzability.complete?'analyzable':'incomplete',exitCode:result.exitCode,realFirstRoundAccepted:result.analyzability.realFirstRoundAccepted,localCandidateJoint:result.localCandidateJoint};
}
export async function workloadMain(argv,bridge){
 if(argv[0]==='export-score'){
  const options={};for(let i=1;i<argv.length;i+=2){if(!['--in','--out'].includes(argv[i])||!argv[i+1]||options[argv[i]])throw Error('Use workload export-score --in FINISHED_RUN --out NEW_JSON');options[argv[i]]=argv[i+1];}
  if(!options['--in']||!options['--out'])throw Error('Use workload export-score --in FINISHED_RUN --out NEW_JSON');
  const report=await exportJourneyObservations({root:options['--in'],out:options['--out']});
  return {kind:report.kind,file:path.resolve(options['--out']),records:report.records.length,gaps:report.gaps.length};
 }
 const [command,...args]=argv;const options={};for(let i=0;i<args.length;i+=2){if(!['--config','--out','--profile'].includes(args[i])||args[i+1]===undefined)throw Error('Use workload plan|run --config FILE --profile PROFILE --out NEW_DIRECTORY');options[args[i].slice(2)]=args[i+1];}
 const input=options.config?JSON.parse(await readFile(path.resolve(options.config),'utf8')):{};if(options.profile)input.profile=options.profile;
 const plan=await planWorkloads(input);if(command==='plan')return plan;
 if(command!=='run'||!options.out)throw Error('Use workload plan|run; run requires new --out');
 return runWorkloadBatch({plan,out:options.out,bridge});
}
