import {readFile,writeFile,realpath,stat} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {decodeActionReferences} from './workload-contract.mjs';
import {createWorkloadEvidenceSession,assessWorkloadCleanup,isAuxiliaryEntryQuota} from './workload-evidence.mjs';
import {compositionOverlapStart} from './desktop-workload-input.mjs';
import {workloadWindows} from './workload-plan.mjs';
import {sameProductRecoveryOwner} from './engine-workload-evidence.mjs';
import {captureJourneyHostEnvironment,resolveJourneyEnvironment} from './journey-score-environment.mjs';
import {extractDesktopScoreMeasurements} from './desktop-score-measurements.mjs';
import {extractEngineScoreMeasurements} from './engine-score-measurements.mjs';
import {extractNaturalCycleObservation} from './cycle-resource-observations.mjs';
export {captureJourneyHostEnvironment};

// Observation contracts only. Ideals, scales, weights and scoring stay outside the SDK.
const metricIds={
 'desktop-entry':['entry.coldEditable','entry.warmEditable','entry.openInteractive'],
 'desktop-history':['history.firstContent','history.input','history.scrollFrame'],
 'desktop-release':['release.idleCpu','release.residualPrivate','release.reopen'],
 'engine-project':['project.firstFeedback','project.hostOverhead','project.toolRoundTrip'],
 'engine-concurrent':['concurrent.queueResidence','concurrent.input','concurrent.cancel'],
 'fault-recovery':['fault.recover','fault.stop','fault.successRate'],
};
const hash=b=>createHash('sha256').update(b).digest('hex');
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const median=values=>{const v=[...values].sort((a,b)=>a-b);return (v[Math.floor((v.length-1)/2)]+v[Math.floor(v.length/2)])/2;};
const unique=rows=>[...new Map(rows.map(r=>[JSON.stringify(r),r])).values()];
const faultKinds=new Set(['fault-delay','fault-http-error','fault-disconnect','fault-hang','tool-failure','tool-timeout']);
const origin=(file,sha256,pointer='',extra={})=>({file,sha256,pointer,...extra});
const identityMatches=(a,r)=>['runId','processInstanceId'].every(k=>typeof a.identity?.[k]==='string'&&a.identity[k]===r[k])&&['operationId','attemptId'].every(k=>!a.identity?.[k]||a.identity[k]===r[k]);

/** Captured at run start only. Offline exports must never stamp today's host onto old data. */
function suiteConditions(state,plan,planned,planOverflow){
 const c=plan.config??state.config??{},e=c.environment??{},h=state.hostEnvironment??{};
 const p=c.parameters??{};
 const entryQuotaProtocols=unique((state.windows??[]).filter(w=>w.receipt?.journey?.id==='desktop-entry').map(w=>w.receipt.execution?.parameters?.entryQuotaProtocol??null));
 return {platform:e.platform??h.platform??null,arch:h.arch??e.arch??null,hardware:h.hardware??e.hardware??null,
  runtime:e.runtime??null,workload:{datasetSha256:state.datasetSha256??null,seed:c.seed??null,parameters:Object.fromEntries(['turns','concurrency','historyRows','historySessions','idleMs','tailMs','reuseMode'].map(k=>[k,p[k]??null])),journeyParameters:c.journeyParameters??{},
   entryQuotaProtocol:entryQuotaProtocols.length===1?entryQuotaProtocols[0]:entryQuotaProtocols.length?entryQuotaProtocols:plan.journeys.some(j=>j.id==='desktop-entry')?null:'not-in-plan',
   // Planned order affects persistent state even when this metric's action is the
   // same. Reuse the bounded coverage plan; never cohort by random run/window IDs.
   plan:{protocol:plan.schemaVersion??null,selectedJourneys:plan.journeys.map(j=>({id:j.id,driver:j.driver??null})),windows:planOverflow?null:planned.map(w=>({journeyId:w.journey.id,phase:w.phase,lifecycleBoundary:w.lifecycleBoundary,iteration:w.iteration,variant:w.variant}))}},
  scope:'six-journey-workload-suite',cache:e.cache??null,mode:{adapter:c.adapter??null,clientProfile:c.clientProfile??null,variants:c.variants??[]},
  engine:c.variants??null,scenario:null,viewport:e.viewport??null,buildType:c.adapter==='candidate'?'packaged':c.adapter??null,
  workloadProtocol:'cindy-journey-observations-v1',task:c.dataset?.id??null,model:e.model??c.dataset?.engine?.model??null,
  providerBoundary:c.dataset?.engine?.providerBoundary??null,visibility:e.visibility??null,backgroundLoad:e.backgroundLoad??null,
  diagnosticMode:e.measurementMode??'unknown',driverSha256:state.driver?.sha256??null};
}

/** Project only the candidate driver's explicit non-engine contract. Missing
 * fields in any other receipt remain unknown; originals retain their nulls. */
export function executionScoreConditions(receipt){
 if(!receipt?.execution)return null;
 const {resourcePreparationEvidenceRefs:preparationRefs,resourceCycleEvidenceRefs:cycleRefs,...execution}=receipt.execution;
 if(!['desktop-entry','desktop-history','desktop-release'].includes(receipt?.journey?.id)||receipt.journey.driver!=='desktop'||execution?.adapter!=='candidate'||execution.providerBoundary!=='not-invoked'||execution.actualVariant?.mode!=='desktop-navigation'||execution.actualVariant.engine!==null||execution.actualVariant.route!==null||execution.variantApplicability!=='No engine dispatch/provider route in desktop history/UI actions; requested variant is not claimed as executed')return execution??null;
 return {...execution,actualVariant:{...execution.actualVariant,engine:'not-invoked',route:'not-invoked'}};
}

/** Hash-checked, bounded offline projection of completed workload originals.
 * Each run contributes at most one value per metric/scenario; actions never become independent runs.
 */
export async function exportJourneyObservations({root,out}={}){
 const base=await realpath(path.resolve(root));let readBytes=0;
 async function read(relative,max=16*1024*1024){
  const file=await realpath(path.resolve(base,relative)),rel=path.relative(base,file);
  if(rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('score-source-outside-run');
  const before=await stat(file);if(before.size>max||readBytes+before.size>64*1024*1024)throw Error('score-source-budget');
  const bytes=await readFile(file);readBytes+=bytes.length;
  const after=await stat(file);if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('score-source-mutated');
  return {file,sha256:hash(bytes),text:bytes.toString('utf8')};
 }
 const runSource=await read('run.json'),planSource=await read('workload-plan.json');
 const state=JSON.parse(runSource.text),plan=JSON.parse(planSource.text);
 if(state.schema!=='cindy-workload-run-v1'||!state.finishedUtc||!state.runId)throw Error('score-export-requires-finished-workload');
 const session=createWorkloadEvidenceSession(base,plan.config?.parameters??{});
 const gaps=[],records=[],costs=[],supplemental=[],seen=new Set();
 const baseOrigins=[origin(runSource.file,runSource.sha256),origin(planSource.file,planSource.sha256)];
 const build={revision:state.candidateBuild?.sourceRevision??null,digest:state.candidateBuild?.asarSha256??null};
 const measuredMode=plan.config?.environment?.measurementMode;
 const measurementMode=['natural','diagnostic'].includes(measuredMode)?measuredMode:'unknown';
 const issue=(journey,metricId,reason,detail={})=>gaps.push({journey,metricId,status:'missing',reason,...detail});
 const businessSource=await read('workload-business.jsonl').catch(()=>null);
 const analysisSource=await read('workload-analyzability.jsonl').catch(()=>null);
 const mapLedger=source=>new Map((source?.text??'').split(/\r?\n/).filter(Boolean).map(line=>{const row=JSON.parse(line);return [row.driverActionId,row];}));
 const business=mapLedger(businessSource),analysis=mapLedger(analysisSource);
 const summarySource=await read('workload-ledgers.json').catch(()=>null);
 const summary=summarySource?JSON.parse(summarySource.text):null;
 const checksSource=await read('workload-journey-checks.json').catch(()=>null);
 const checksDocument=checksSource?JSON.parse(checksSource.text):summary;
 const journeyChecks=checksDocument?.runId===state.runId?checksDocument.journeyChecks??[]:[];
 const checksOrigin=checksSource??summarySource;
 const budgetFailureSource=await read('workload-score-budget-failure.json').catch(()=>null);
 const budgetFailure=budgetFailureSource?JSON.parse(budgetFailureSource.text):null;
 if(budgetFailureSource&&(budgetFailure?.schemaVersion!==1||budgetFailure.runId!==state.runId||!Array.isArray(budgetFailure.exceededBudgets)||!budgetFailure.exceededBudgets.length))throw Error('score-budget-failure-receipt-invalid');
 if(budgetFailure)issue(null,null,'final-output-budget-exceeded',{budgets:budgetFailure.exceededBudgets});
 const evidenceOrigins=(ref)=>origin(path.resolve(base,ref.uri),ref.sha256,ref.locator?.pointer??'',ref.locator?.kind==='jsonl'?{line:ref.locator.line}:{});
 const groups=new Map();
 const planned=[],maxWindows=Math.min(10000,plan.config?.parameters?.maxWindows??10000);let planOverflow=false;
 for(const spec of workloadWindows(plan)){
  if(planned.length>=maxWindows){planOverflow=true;break;}
  planned.push({...spec,id:spec.journey.id+'-'+planned.length});
 }
 const conditions=suiteConditions(state,plan,planned,planOverflow);
 const plannedById=new Map(planned.map(p=>[p.id,p]));
 const matchesPlan=(slot,p)=>!!p&&slot.receipt?.journey?.id===p.journey.id&&slot.receipt?.window?.phase===p.phase&&slot.receipt?.window?.iteration===p.iteration&&slot.receipt?.window?.seed===p.seed&&isDeepStrictEqual(slot.receipt?.window?.variant,p.variant);
 const plannedWindowChecks=planned.map(p=>{const slots=(state.windows??[]).filter(w=>w.id===p.id),slot=slots.length===1?slots[0]:null;return {windowId:p.id,journey:p.journey.id,phase:p.phase,identityMatched:!!slot&&matchesPlan(slot,p),finished:!!slot&&!!slot.receipt&&!['blocked','failed'].includes(slot.status),status:slot?.status??'missing-or-duplicate'};});
 const planComplete=!planOverflow&&planned.length>0&&planned.length===(state.windows??[]).length&&plannedWindowChecks.every(p=>p.identityMatched&&p.finished);
 if(!planComplete)issue(null,null,'planned-window-coverage-incomplete',{plannedWindows:planned.length,actualWindows:state.windows?.length??0,planOverflow});
 for(const slot of state.windows??[]){
  const receipt=slot.receipt,expected=plannedById.get(slot.id),journey=receipt?.journey?.id??expected?.journey.id;
  if(!metricIds[journey]||(receipt?.window?.phase??expected?.phase)==='warmup')continue;
  const group=groups.get(journey)??{journey,actions:[],origins:[],execution:[],scopes:[],windows:[]};groups.set(journey,group);
  const window={id:slot.id,phase:receipt?.window?.phase??expected?.phase,requiredSteps:(expected?.journey??receipt?.journey)?.requiredSteps??[],declaredActions:(expected?.journey??receipt?.journey)?.actions??[],quotaAuxiliary:journey==='desktop-entry'&&expected?.journey?.expectedSdk?.some(isAuxiliaryEntryQuota),ledgerAvailable:false,identityValid:matchesPlan(slot,expected),actionIds:[]};group.windows.push(window);
  if(!receipt){issue(journey,null,'planned-window-receipt-unavailable',{window:slot.id});continue;}
  group.execution.push(executionScoreConditions(receipt));
  group.scopes.push({variant:receipt.window?.variant??null,context:receipt.window?.executionContextId??null,providerBoundary:receipt.execution?.providerBoundary??null});
  const relative=path.join('workload-ledger',slot.id,'actions.jsonl');
  let source;try{source=await read(relative);}catch{issue(journey,null,'action-ledger-unavailable',{window:slot.id});continue;}
  window.ledgerAvailable=true;group.origins.push(origin(source.file,source.sha256));
  const rows=source.text.split(/\r?\n/).filter(Boolean);if(rows.length>100000)throw Error('score-action-budget');
  if(receipt.partialWorkloadEvidenceRef)try{
   const ref=receipt.partialWorkloadEvidenceRef,raw=(await session.resolve(ref)).selected;
   if(raw.schemaVersion!==1||raw.runId!==state.runId||raw.windowId!==slot.id||raw.journeyId!==journey||raw.buildId!==state.candidateBuild?.asarSha256||!isDeepStrictEqual(raw.execution,receipt.execution)||!isDeepStrictEqual(raw.applicability,receipt.applicability)||!isDeepStrictEqual(raw.actionIds,rows.map(text=>JSON.parse(text).driverActionId)))throw Error('partial-workload-source-mismatch');
   group.origins.push(evidenceOrigins(ref));
  }catch{window.identityValid=false;issue(journey,null,'partial-workload-evidence-unproven',{window:slot.id});}
  for(const [line,text]of rows.entries()){
   const action=decodeActionReferences(JSON.parse(text));
   if(action.identity?.runId!==state.runId||action.journeyId!==journey||seen.has(action.driverActionId)){window.identityValid=false;issue(journey,null,'action-identity-or-duplicate',{window:slot.id});continue;}
   seen.add(action.driverActionId);
   window.actionIds.push(action.driverActionId);
   const b=business.get(action.driverActionId)?.business,a=analysis.get(action.driverActionId)?.analyzability;
   const stepRule=receipt.journey.stepExpectations?.[action.kind]??receipt.journey.defaultStep??{};
   const item={action,windowId:slot.id,terminalRequired:stepRule.terminalRequired!==false,business:b,analysis:a,documents:[],source:origin(source.file,source.sha256,'',{line:line+1})};group.actions.push(item);
   // Only explicit product originals, never all SDK events or arbitrary JSON recursion.
   for(const ref of unique([...(action.evidenceRefs??[]),...(action.terminal?.evidenceRefs??[])])){
    if(ref.locator?.kind!=='json'||ref.locator.pointer!=='')continue;
    try{const resolved=await session.resolve(ref),raw=resolved.selected;
     if(identityMatches(action,raw))item.documents.push({raw,ref,origin:evidenceOrigins(ref)});
    }catch{issue(journey,null,'product-evidence-unavailable',{driverActionId:action.driverActionId});}
   }
  }
 }
 for(const p of planned.filter(p=>p.phase!=='warmup'&&!(state.windows??[]).some(w=>w.id===p.id))){
  const journey=p.journey.id,group=groups.get(journey)??{journey,actions:[],origins:[],execution:[],scopes:[],windows:[]};groups.set(journey,group);
  group.windows.push({id:p.id,phase:p.phase,requiredSteps:p.journey.requiredSteps??[],declaredActions:p.journey.actions??[],ledgerAvailable:false,identityValid:false,actionIds:[]});
  issue(journey,null,'planned-window-not-executed',{window:p.id});
 }
 const cleanupChecks=[];
 for(const c of checksDocument?.cleanup??[])cleanupChecks.push(await assessWorkloadCleanup(base,c.receipt,session));
 const cleanupComplete=cleanupChecks.length>0&&cleanupChecks.every(c=>c.complete===true);
 const cleanupOrigins=cleanupChecks.filter(c=>c.complete).flatMap(c=>(c.receipt?.evidenceRefs??[]).map(evidenceOrigins));
 const stateClean=Array.isArray(state.gaps)&&state.gaps.length===0;
 const finalizationComplete=checksDocument?.analyzability?.complete===true&&checksDocument.analyzability.gaps?.length===0;
 const runGates=[{id:'collection.planned-windows',status:planComplete?'passed':'failed',reason:'Every planned window, including warmup and blocked/unstarted windows, must have its exact execution receipt'},
  {id:'collection.run-complete',status:stateClean&&finalizationComplete?'passed':state.gaps?.length||checksDocument?.analyzability?.complete===false?'failed':'unknown',reason:'Run gaps and immutable finalization analysis must establish complete collection'},
  {id:'collection.cleanup',status:cleanupComplete?'passed':cleanupChecks.some(c=>c.complete===false)?'failed':'unknown',reason:'Owned-resource cleanup originals are revalidated; absence is not successful cleanup'}];
 for(const [journey,group]of groups)if(unique(group.scopes).length>1){issue(journey,null,'multiple-variant-scopes-require-separate-recordings');group.scopeConflict=true;}
 const documents=[...groups.values()].flatMap(g=>g.actions.flatMap(a=>a.documents));
 // Preparation changes the natural baseline even for other journeys sharing
 // this persistent run. Read its declaration from hash-verified originals;
 // elapsed waits/outcomes remain measurements, never cohort identities.
 const preparationInputs=[];
 for(const slot of state.windows??[]){
  if(slot.receipt?.journey?.id!=='desktop-release')continue;
  const refs=slot.receipt.resourcePreparationEvidenceRefs??slot.receipt.execution?.resourcePreparationEvidenceRefs;
  if(Array.isArray(refs)&&refs.length){
   if(refs.length>8){preparationInputs.push({windowId:slot.id,raw:null});issue('desktop-release',null,'preparation-reference-budget');continue;}
   for(const ref of unique(refs))try{
    if(ref.locator?.kind!=='json'||ref.locator.pointer!==''||ref.runId!==state.runId)throw Error('preparation-reference-identity');
    const {selected:raw}=await session.resolve(ref);
    if(raw.runId!==state.runId||raw.buildId!==build.digest||raw.journeyId!=='desktop-release'||raw.windowId!==slot.id||typeof raw.processInstanceId!=='string'||!raw.processInstanceId||typeof raw.ownerId!=='string'||!raw.ownerId)throw Error('preparation-source-identity');
    preparationInputs.push({windowId:slot.id,raw,origin:evidenceOrigins(ref)});
   }catch{preparationInputs.push({windowId:slot.id,raw:null});issue('desktop-release',null,'preparation-evidence-unavailable',{window:slot.id});}
  }else{
   const originals=groups.get('desktop-release')?.actions.filter(a=>a.windowId===slot.id&&a.action.kind==='release').flatMap(a=>a.documents)??[];
   if(!originals.length)preparationInputs.push({windowId:slot.id,raw:null});
   for(const d of originals){
    const measurements=Array.isArray(d.raw.measurements)?d.raw.measurements.filter(m=>m?.metricId==='release.residualPrivate'):[];
    preparationInputs.push({windowId:slot.id,raw:measurements.length===1?measurements[0].rawBaseline?.preparation:null,origin:d.origin});
   }
  }
 }
 const preparationProtocols={
  'natural-resource-fixed-window-v1':['baselineMs','settlingEnabled','stabilityRule','baselineSelection','trajectoryMaxSamples','trajectoryMaxRetainedBytes'],
  'natural-resource-settling-v1':['settlingMaxMs','settlingIntervalMs','settlingSamples','minSettlingSpanMs','baselineMs','stabilityRule','baselineSelection','trajectoryMaxSamples','trajectoryMaxRetainedBytes'],
 };
 const preparations=preparationInputs.map(({raw:p})=>{
  const keys=preparationProtocols[p?.protocol];if(!keys||!p.parameters)return null;
  return {protocol:p.protocol,parameters:Object.fromEntries(keys.map(k=>[k,p.parameters[k]??null]))};
 });
 const preparationVariants=unique(preparations);
 const releaseSlots=(state.windows??[]).filter(s=>(s.receipt?.journey?.id??plannedById.get(s.id)?.journey.id)==='desktop-release');
 const releaseNotExecuted=state.finishedUtc&&(!releaseSlots.length||releaseSlots.every(s=>s.status==='blocked'&&s.executed!==true&&!s.receipt));
 conditions.workload.releasePreparation=!plan.journeys.some(j=>j.id==='desktop-release')?{protocol:'not-in-plan'}:
  releaseNotExecuted?{protocol:'not-executed'}:preparationVariants.length===1?preparationVariants[0]:null;
 // Every record using suite-level release conditions also retains their source.
 if(preparationProtocols[conditions.workload.releasePreparation?.protocol])baseOrigins.push(...unique(preparationInputs.map(d=>d.origin).filter(Boolean)));
 const cycleInputs=[];
 for(const slot of state.windows??[]){
  const refs=slot.receipt?.resourceCycleEvidenceRefs??slot.receipt?.execution?.resourceCycleEvidenceRefs??[];
  if(!Array.isArray(refs)||refs.length>8){issue('desktop-history',null,'cycle-reference-budget',{window:slot.id});continue;}
  for(const ref of unique(refs))try{
   if(slot.receipt?.journey?.id!=='desktop-history'||ref.locator?.kind!=='json'||ref.locator.pointer!==''||ref.runId!==state.runId)throw Error('cycle-reference-identity');
   const {selected:raw}=await session.resolve(ref),w=slot.receipt.window;
   const actions=groups.get('desktop-history')?.actions.filter(a=>a.windowId===slot.id)??[];
   if(!matchesPlan(slot,plannedById.get(slot.id))||raw.runId!==state.runId||raw.buildId!==build.digest||raw.windowId!==slot.id||raw.iteration!==w.iteration||raw.phase!==w.phase||raw.lifecycleBoundary!==w.lifecycleBoundary||(actions.length&&!actions.some(a=>a.action.identity.processInstanceId===raw.processInstanceId)))throw Error('cycle-source-identity');
   const extracted=extractNaturalCycleObservation(raw);
   if(extracted.missingReasons.some(r=>['cycle-protocol-invalid','cycle-identity-invalid','cycle-native-identity-invalid'].includes(r)))throw Error('cycle-contract-identity');
   cycleInputs.push({raw,extracted,origin:evidenceOrigins(ref)});
   if(!extracted.complete)issue('desktop-history',null,'cycle-observation-incomplete',{window:slot.id,reasons:extracted.missingReasons,origins:[evidenceOrigins(ref)]});
  }catch{issue('desktop-history',null,'cycle-evidence-unavailable',{window:slot.id});}
 }
 const cycleProtocols=unique(cycleInputs.map(c=>({protocol:c.raw.protocol,parameters:c.raw.parameters})));
 if(cycleInputs.length||plan.config?.parameters?.cycles>1&&plan.config.parameters.reuseMode==='persistent'&&plan.journeys.some(j=>j.id==='desktop-history')){
  conditions.workload.cycleObservation=cycleProtocols.length===1?cycleProtocols[0]:null;
  baseOrigins.push(...unique(cycleInputs.map(c=>c.origin)));
 }
 const environment=resolveJourneyEnvironment({state,config:plan.config??{},observations:documents.flatMap(d=>[d.raw.environment,d.raw.screen?.environment].filter(Boolean))});
 // Only action originals have an environment contract. Auxiliary DB/SDK
 // confirmations are not renderer captures; their omission is not an observation.
 const environmentActions=[...groups.values()].flatMap(g=>g.actions.filter(a=>a.action.kind!=='database-result'&&a.action.kind!=='native-idle'));
 if(environmentActions.some(a=>!a.documents.some(d=>d.raw.environment?.source==='observed-renderer'||d.raw.screen?.environment?.source==='observed-renderer')))
  environment.gates.push({id:'environment.action-coverage',status:'unknown',reason:'An action original is missing its observed renderer environment'});
 for(const k of ['platform','arch','hardware','runtime','viewport','visibility','backgroundLoad'])if(environment[k]!==null&&environment[k]!==undefined)conditions[k]=environment[k];
 if(documents.some(d=>d.raw.environment?.schemaVersion===1)){
  conditions.workloadProtocol='cindy-journey-observations-v2';
  conditions.cache={protocol:'declared-lifecycle-v2',entry:'fresh-profile-process-then-same-profile-relaunch',history:'first-owned-visit',release:'natural-no-forced-gc',osFileCache:'uncontrolled'};
  conditions.measurementContracts={desktop:'visible-interactive-v2',tool:'native-tool-request-to-host-result-v1',resources:'one-logical-core-private-commit-v1'};
 }
 const models=unique(documents.map(d=>d.raw.modelEvidence).filter(m=>m?.source==='owned-loopback'&&m.definition==='deterministic-workload-v1'&&/^[a-f\d]{64}$/i.test(m.providerDefinitionSha256??'')).map(m=>({definition:m.definition,providerDefinitionSha256:m.providerDefinitionSha256})));
 const engineActions=[...groups.values()].filter(g=>!g.journey.startsWith('desktop-')).flatMap(g=>g.actions.filter(a=>a.action.kind!=='native-idle'));
 const modelComplete=engineActions.length>0&&engineActions.every(a=>a.documents.length>0&&a.documents.every(({raw})=>raw.modelEvidence?.source==='owned-loopback'&&raw.modelEvidence.definition==='deterministic-workload-v1'&&typeof raw.modelEvidence.modelId==='string'&&raw.modelEvidence.modelId.length>0&&/^[a-f\d]{64}$/i.test(raw.modelEvidence.providerDefinitionSha256??'')));
 if(plan.config?.dataset?.engine?.providerBoundary==='synthetic-loopback'){
  if(models.length===1&&modelComplete)conditions.model={provider:'synthetic-loopback',...models[0]};
  else if(engineActions.length)environment.gates.push({id:'environment.model-coverage',status:'unknown',reason:'Every synthetic engine action must retain actual model and provider-definition evidence'});
 }
 if(models.length>1)environment.gates.push({id:'environment.model',status:'failed',reason:'Provider definition changed during recording'});
 for(const [index,{windowId,raw:p,origin:source}]of preparationInputs.entries()){
  if(!preparationProtocols[p?.protocol]||!source)continue;
  const validClock=/^driver:\d+$/.test(p.clockDomain??'')&&finite(p.startedAtMs)&&p.startedAtMs>=0;
  const statuses=['complete','timeout','invalid','budget','baseline-invalid','aborted','sampling-failed'];
  const fixed=p.protocol==='natural-resource-fixed-window-v1';
  const stages=fixed?[['total','固定前窗采集耗时',p.endedAtMs,p.totalElapsedMs]]:[['settling','诊断等待自然稳定',p.settlingEndedAtMs,p.settlingElapsedMs],['total','诊断稳定基线准备总耗时',p.endedAtMs,p.totalElapsedMs]];
  for(const [stage,title,end,elapsed]of stages){
   if(!validClock||!statuses.includes(p.status)||!finite(end)||!finite(elapsed)||elapsed<0||end<p.startedAtMs||Math.abs(end-p.startedAtMs-elapsed)>0.000001){issue('desktop-release',null,'preparation-timing-unavailable',{window:windowId,stage});continue;}
   supplemental.push({schemaVersion:1,id:'release-preparation.'+windowId+'.'+index+'.'+stage,journey:'desktop-release',recordingId:state.runId,build,conditions:{...conditions,scenario:'release-preparation'},measurementMode:fixed?measurementMode:'diagnostic',origins:[source],
    kind:'stage',metric:'observer.releasePreparation.'+stage,title:title+'（'+p.status+'）',unit:'ms',statistic:'duration',value:elapsed,aggregation:'interval-union',clockDomain:p.clockDomain,
    window:{startMs:p.startedAtMs,endMs:end,label:'pre-activity resource observation preparation'},preparationStatus:p.status,missingReasons:p.missingReasons??[],sampleCount:p.samples?.length??0,
    definition:fixed?'Fixed pre-activity observation window without waiting for stability. Collection cost, not product improvement.':stage==='total'?'Diagnostic preparation including settling and independent fixed baseline; contains the settling stage, never add them. Protocol cost, not product improvement.':'Diagnostic settling until first qualification or failure; no forced GC. Protocol cost, not product improvement.'});
  }
 }
 const processCycles=new Map();
 for(const {raw:r,extracted:e,origin:source}of cycleInputs){
  const cycle={iteration:r.iteration,phase:r.phase,processInstanceId:r.processInstanceId,nativeIdentity:r.nativeIdentity,windowId:r.windowId};
  const common={schemaVersion:1,journey:'desktop-history',recordingId:state.runId,build,conditions:{...conditions,scenario:'persistent-cycle-resource-observation'},measurementMode:'natural',origins:[source],kind:'resource',unit:'MiB',cycle,
   observationComplete:e.complete,missingReasons:e.missingReasons,definition:'Fixed before/after activity observations in one persistent application run; dependent cycles are not independent recordings. Post-activity is not release; sampled peak is not lifetime peak.',uncertainty:e.observation?.uncertainty};
  const preparation=r.preparation;
  if(/^driver:\d+$/.test(preparation?.clockDomain??'')&&finite(preparation.startedAtMs)&&preparation.startedAtMs>=0&&finite(preparation.endedAtMs)&&preparation.endedAtMs>=preparation.startedAtMs)supplemental.push({...common,id:r.windowId+'.cycle.preparation',kind:'stage',metric:'observer.cyclePreparation',title:'周期 '+r.iteration+' 中性视图准备成本',unit:'ms',statistic:'duration',value:preparation.endedAtMs-preparation.startedAtMs,aggregation:'non-overlapping',clockDomain:preparation.clockDomain,
   window:{startMs:preparation.startedAtMs,endMs:preparation.endedAtMs,label:'prepare previously owned neutral view without visiting target'},preparationConfirmed:preparation.confirmed===true,definition:'Observed setup cost of the explicit multi-cycle collection protocol; not target history latency or evidence of product improvement.'});
  const series=points=>points.map(p=>({atMs:p.sampledAtMs,value:p.rows.reduce((n,row)=>n+row.privateBytes,0)/1048576,processes:p.rows.map(row=>({pid:row.id,birth:row.started,role:row.role}))}));
  for(const stage of ['before','after']){
   const window=e.windows[stage];if(!window)continue;
   if(!(e.complete||e.windowAttribution?.[stage]===true)||e.missingReasons.includes('cycle-'+stage+'-native-browser-binding-invalid')){issue('desktop-history',null,'cycle-window-attribution-unconfirmed',{window:r.windowId,stage,origins:[source]});continue;}
   const points=window.samples;
   supplemental.push({...common,id:r.windowId+'.cycle.'+stage,metric:'memory.privateCommit.cycle'+(stage==='before'?'Before':'After'),title:'同进程周期 '+r.iteration+' '+(stage==='before'?'固定前窗':'活动后固定窗（非释放）'),scope:'product',statistic:'series',samples:series(points),clockDomain:points[0].clockDomain,window:{startMs:points[0].sampledAtMs,endMs:points.at(-1).sampledAtMs,label:window.stage}});
   if(stage==='after'&&r.phase==='measured'&&(e.complete||e.windowAttribution?.after===true))for(const p of points.at(-1).rows){
    const key=JSON.stringify([r.processInstanceId,r.nativeIdentity,p.id,p.started]),entry=processCycles.get(key)??{process:{pid:p.id,birth:p.started,role:p.role},processInstanceId:r.processInstanceId,nativeIdentity:r.nativeIdentity,samples:[],origins:[]};
    entry.samples.push({iteration:r.iteration,value:p.privateBytes/1048576,clockDomain:points[0].clockDomain,windowStartMs:points[0].sampledAtMs,windowEndMs:points.at(-1).sampledAtMs,observationComplete:e.complete});entry.origins.push(source);processCycles.set(key,entry);
   }
  }
  if(e.trajectory.complete&&!e.missingReasons.some(reason=>reason.endsWith('native-browser-binding-invalid'))){const points=e.trajectory.samples;
   supplemental.push({...common,id:r.windowId+'.cycle.trajectory',metric:'memory.privateCommit.cycleTrajectory',title:'同进程周期 '+r.iteration+' 活动轨迹',scope:'product',statistic:'series',samples:series(points),clockDomain:points[0].clockDomain,window:{startMs:points[0].sampledAtMs,endMs:points.at(-1).sampledAtMs,label:'sampled cycle activity'}});
   supplemental.push({...common,id:r.windowId+'.cycle.peak',metric:'memory.privateCommit.cycleSampledPeak',title:'同进程周期 '+r.iteration+' 采样峰值',scope:'product',statistic:'peak',value:Math.max(...series(points).map(p=>p.value))});
  }
  if(e.observation&&(e.complete||e.windowAttribution?.before===true&&e.windowAttribution?.after===true)&&e.observation.comparisonMissingReasons.length===0&&!e.missingReasons.includes('cycle-window-order-or-clock-invalid')&&finite(e.observation.unclampedDeltaBytes))supplemental.push({...common,id:r.windowId+'.cycle.delta',metric:'memory.privateCommit.cycleRawDelta',title:'同进程周期 '+r.iteration+' 原始前后差值（非释放残留）',scope:'product',statistic:'absolute',value:e.observation.unclampedDeltaBytes/1048576,signedDelta:true,attributionConfirmed:false});
 }
 let cycleGroup=0;
 for(const entry of processCycles.values()){
  const samples=entry.samples.sort((a,b)=>a.iteration-b.iteration);if(samples.length<2||new Set(samples.map(s=>s.iteration)).size!==samples.length)continue;
  supplemental.push({schemaVersion:1,id:'persistent-process-cycles.'+cycleGroup++,journey:'desktop-history',recordingId:state.runId,build,conditions:{...conditions,scenario:'persistent-cycle-endpoints'},measurementMode:'natural',origins:unique(entry.origins),kind:'resource',metric:'memory.privateCommit.persistentCycleEndpoints',title:'同进程多周期后窗内存 / '+entry.process.role,unit:'MiB',statistic:'samples',scope:'single-process',process:entry.process,
   processInstanceId:entry.processInstanceId,nativeIdentity:entry.nativeIdentity,samples,xAxis:{field:'iteration',unit:'cycle',crossClockSubtraction:false},cycleDeltaMiB:samples.at(-1).value-samples[0].value,
   definition:'Same run, SDK main instance, native main generation and OS PID/birth across measured cycles. Iteration is the horizontal axis; each sampler clock remains separate. Dependent observations, not independent runs or proof of leakage.'});
 }
 for(const group of groups.values())for(const item of group.actions){
  item.extractions=unique(item.documents.map(d=>({raw:d.raw,origin:d.origin}))).map(d=>({...d,extracted:group.journey.startsWith('desktop-')?extractDesktopScoreMeasurements(d.raw,item.action.kind):extractEngineScoreMeasurements(d.raw,group.journey)}));
 }
 // Failed interaction envelopes are observations, never action/terminal or
 // score input. Revalidate all four originals instead of trusting error fields.
 const failedInteractionSeen=new Set();
 for(const slot of state.windows??[]){
  const refs=slot.receipt?.failedInteractionEvidenceRefs??[];
  if(!Array.isArray(refs)||refs.length>8||Buffer.byteLength(JSON.stringify(refs))>65536){issue('engine-concurrent',null,'failed-interaction-reference-budget',{window:slot.id});continue;}
  for(const ref of refs)try{
   const key=ref?.uri+':'+ref?.sha256;if(failedInteractionSeen.has(key))continue;failedInteractionSeen.add(key);
   const resolve=async r=>{if(r?.locator?.kind!=='json'||r.locator.pointer!=='')throw Error('failed-interaction-reference');return (await session.resolve(r)).selected;};
   const e=await resolve(ref);
   if(slot.receipt.journey.id!=='engine-concurrent'||e.protocol!=='concurrent-unproven-interaction-v1'||e.runId!==state.runId||e.buildId!==state.candidateBuild?.asarSha256||e.scenarioId!==slot.id||typeof e.captureWindowId!=='string'||!e.captureWindowId||typeof e.processInstanceId!=='string'||!e.processInstanceId||typeof e.ownerId!=='string'||!e.ownerId||e.phase!=='before-cancel'||!['stream-overlap-unproven','concurrent-interaction-unproven'].includes(e.reason)||e.cancelDispatched!==false||!Number.isSafeInteger(e.roundIndex)||e.roundIndex<0||e.roundIndex>1000)throw Error('failed-interaction-identity');
   const window=await resolve(e.windowRef),sdk=await resolve(e.sdkIdentityRef),interaction=await resolve(e.interactionRef),input=interaction.input;
   if(window.request?.runId!==state.runId||window.request?.buildId!==e.buildId||window.request?.scenarioId!==e.scenarioId||window.request?.windowId!==e.captureWindowId||window.receipt?.windowId!==e.captureWindowId||window.receipt?.switched!==true||window.receipt?.frozen!==true||window.receipt?.exported!==true)throw Error('failed-interaction-window');
   if(!Array.isArray(sdk.events)||!sdk.events.length||sdk.events.length>64||!sdk.events.every(row=>row.schemaVersion==='collection-v1'&&row.runId===state.runId&&row.buildId===e.buildId&&row.scenarioId===e.scenarioId&&row.processRole==='main'&&row.processInstanceId===e.processInstanceId&&row.attributes?.ownerSessionId===e.ownerId&&(row.attributes.captureWindowId??row.attributes.windowId)===e.captureWindowId&&(row.attributes.operationWindowId??row.attributes.windowId)===e.captureWindowId))throw Error('failed-interaction-sdk-owner');
   if(input?.ownerId!==e.ownerId||interaction.overlapConfirmed!==false||typeof input.overlapsStream!=='boolean'||![interaction.ui?.before,interaction.ui?.after].every(v=>v?.sessionId===e.ownerId&&v.routeMatches===true&&v.timeOrigin===input.timeOrigin))throw Error('failed-interaction-renderer-owner');
   const overlapStart=compositionOverlapStart(input);
   if(!finite(overlapStart))throw Error('failed-interaction-composition-boundary');
   if(!Array.isArray(input.stream)||input.stream.length>256||input.overlapsStream!==input.stream.some(s=>finite(s.at)&&s.at>=overlapStart&&s.at<=input.end))throw Error('failed-interaction-stream-window');
   const actualChecks={streamOverlap:input.overlapsStream,scrollChanged:interaction.ui.scrollChanged,switchConfirmed:interaction.ui.switchConfirmed,ownersActive:[interaction.ui.before,interaction.ui.after,interaction.ui.switched].every(v=>Array.isArray(v?.active)&&v.active.length>0&&v.active.every(a=>a.active===true))},failedChecks=Object.keys(actualChecks).filter(k=>!actualChecks[k]);
   if(!Object.values(actualChecks).every(v=>typeof v==='boolean')||!failedChecks.length||!isDeepStrictEqual(e.checks,actualChecks)||!isDeepStrictEqual(e.failedChecks,failedChecks)||e.reason!==(actualChecks.streamOverlap?'concurrent-interaction-unproven':'stream-overlap-unproven'))throw Error('failed-interaction-reason');
   const title=actualChecks.streamOverlap?'并发交互条件未证实（已观测流式重叠）':'流式重叠未证实';
   const common={schemaVersion:1,journey:'engine-concurrent',recordingId:state.runId,build,conditions:{...conditions,scenario:'failed-concurrent-interaction-prerequisite'},measurementMode,origins:[ref,e.interactionRef,e.windowRef,e.sdkIdentityRef].map(evidenceOrigins),roundIndex:e.roundIndex,phase:e.phase,captureWindowId:e.captureWindowId,processInstanceId:e.processInstanceId,ownerId:e.ownerId,scoreExcludedReason:e.reason,checks:actualChecks,failedChecks,streamOverlapConfirmed:actualChecks.streamOverlap,overlapConfirmed:false,cancelDispatched:false};
   supplemental.push({...common,id:slot.id+'.failed-interaction.'+e.roundIndex,kind:'attempt',metric:'concurrent.interaction-unproven',title:title+'（目标取消未执行）',unit:'count',statistic:'outcome',outcome:'unknown',terminalConfirmed:false,expectedOutcome:null,definition:'Driver scenario prerequisite was unproven before targeted cancellation; this is not a product cancel failure or successful concurrent sample.'});
   const timings=input.inputTimings,valid=finite(input.timeOrigin)&&input.timeOrigin>=0&&finite(input.start)&&input.start>=0&&finite(input.end)&&input.end>=input.start&&input.committed===true&&input.committedTextMatches===true&&input.dropped===0&&Array.isArray(timings)&&timings.length>0&&timings.length<=256&&timings.every(t=>t.schemaVersion===1&&t.unit==='ms'&&t.confirmed===true&&t.trusted===true&&t.endpoint==='beforeinput-to-visible-editor-dom'&&t.timeOrigin===input.timeOrigin&&t.clockDomain==='renderer:'+input.timeOrigin&&finite(t.start)&&finite(t.end)&&t.start>=input.start&&t.end>=t.start&&t.end<=input.end);
   if(valid)supplemental.push({...common,id:slot.id+'.failed-input.'+e.roundIndex,kind:'distribution',metric:'concurrent.input.observedUnconfirmedScenario',title:'已观测本地输入延迟 / '+title,unit:'ms',statistic:'samples',clockDomain:'renderer:'+input.timeOrigin,window:{startMs:input.start,endMs:input.end,label:'observed input interval; combined concurrency prerequisites unproven'},samples:timings.map(t=>({value:t.end-t.start,atMs:t.end})),definition:'Trusted beforeinput to visible editor DOM in one renderer clock. Local input cost only; not a verified concurrent workload, not a cancellation duration, not a score sample.',limitations:['内部输入样本属于同一次 recording；并发交互前提未全部证实，目标取消尚未执行。']});
   else issue('engine-concurrent','concurrent.input.observedUnconfirmedScenario','failed-interaction-timing-unproven',{window:slot.id,origins:common.origins});
  }catch{issue('engine-concurrent',null,'failed-interaction-evidence-unproven',{window:slot.id});}
 }
 function primaryActions(group){
  const auxiliaryWindows=new Set(group.windows.filter(w=>w.identityValid&&w.quotaAuxiliary).map(w=>w.id));
  return group.actions.filter(a=>a.action.kind!=='quota-refresh'||!auxiliaryWindows.has(a.windowId));
 }
 function correctness(group){
  const primary=primaryActions(group);
  const expected=unique(group.windows.flatMap(w=>w.requiredSteps.map(s=>s.id))),checks=primary.flatMap(a=>a.extractions.flatMap(e=>e.extracted.correctness?.checks??[]));
  const kinds=new Set(group.actions.map(a=>a.action.kind));
  const windowProofs=group.windows.map(w=>{
   const found=journeyChecks.filter(j=>j.journeyId===group.journey&&j.windowId===w.id&&j.phase===w.phase&&j.phase!=='warmup');
   const proof=found.length===1?found[0]:null;
   return {windowId:w.id,complete:w.ledgerAvailable&&w.identityValid&&w.actionIds.length>0&&proof?.complete===true&&JSON.stringify(proof.driverActionIds)===JSON.stringify(w.actionIds),
    required:w.requiredSteps.length>0&&w.requiredSteps.every(s=>proof?.steps?.some(p=>p.id===s.id&&p.complete===true)),proof};
  });
  // Required steps already bind descriptive journey actions to their actual raw
  // kinds/stepKind and order. Comparing descriptive labels to ledger kinds loses
  // engine-project and concurrent actions and cannot prove semantic completion.
  const required=windowProofs.every(w=>w.required);
  const classified=primary.every(a=>a.extractions.some(e=>e.extracted.correctness?.status==='passed')||(['database-result','native-idle'].includes(a.action.kind)&&a.analysis?.complete===true&&(!a.terminalRequired||a.business?.terminalConfirmed===true)));
  const failed=primary.some(a=>a.extractions.some(e=>e.extracted.correctness?.status==='failed'));
  const orderProven=windowProofs.length>0&&windowProofs.every(w=>w.complete);
  return {status:failed?'failed':required&&classified&&orderProven?'passed':'unknown',checks,requiredSteps:expected,observedKinds:[...kinds],windows:windowProofs.map(({proof,...w})=>w),orderProven,
   reason:failed?'Verified product result violates an action check':required&&classified&&orderProven?'Expected actions, order, identity and concrete result checks verified':'Missing required actions, ordered evidence or concrete result checks'};
 }
 function emit(group,metricId,unit,value,rows,detail={},extraGates=[]){
  const all=group.actions,windowsComplete=group.windows.every(w=>w.ledgerAvailable&&w.identityValid&&w.actionIds.length>0);
  const rowIds=new Set(rows.map(r=>r.driverActionId).filter(Boolean));
  const relevant=all.filter(a=>rowIds.has(a.action.driverActionId)||actionMetrics[metricId]?.includes(a.action.kind)||metricId==='fault.successRate'&&(faultKinds.has(a.action.kind)||a.action.kind==='recovery-success')||targetedConcurrent(a,metricId));
  const relevantWindows=group.windows.filter(w=>relevant.some(a=>a.windowId===w.id));
  const ownWindowsValid=relevantWindows.length>0&&relevantWindows.every(w=>w.ledgerAvailable&&w.identityValid);
  const independentIdle=metricId==='release.idleCpu'&&rows.every(r=>r.confirmed===true);
  const complete=ownWindowsValid&&relevant.length>0&&(independentIdle||relevant.every(a=>!a.terminalRequired||a.business?.terminalConfirmed===true));
  const evidenceComplete=a=>a.analysis?.complete===true||independentIdle&&a.analysis?.complete===false&&Array.isArray(a.analysis.gaps)&&a.analysis.gaps.length>0&&a.analysis.gaps.every(g=>['terminal-unconfirmed','zero-activity','trigger-unproven'].includes(g.kind));
  const analyzable=ownWindowsValid&&relevant.length>0&&relevant.every(a=>evidenceComplete(a)&&!(a.action.observations??[]).some(o=>['partial','invalid'].includes(o.status)))&&!group.scopeConflict;
  const verified=correctness(group);
  const productStatus=independentIdle?'passed':metricId==='fault.successRate'?(rows.every(r=>r.known)?'passed':'unknown'):relevant.some(a=>a.extractions.some(e=>e.extracted.correctness?.status==='failed'))?'failed':relevant.length&&relevant.every(a=>a.extractions.some(e=>e.extracted.correctness?.status==='passed'))?'passed':'unknown';
  const localEnvironment=resolveJourneyEnvironment({state,config:plan.config??{},observations:relevant.flatMap(a=>a.documents.flatMap(d=>[d.raw.environment,d.raw.screen?.environment].filter(Boolean)))});
  if(relevant.some(a=>!a.documents.some(d=>d.raw.environment?.source==='observed-renderer'||d.raw.screen?.environment?.source==='observed-renderer')))localEnvironment.gates.push({id:'environment.action-coverage',status:'unknown',reason:'This metric action lacks an observed renderer environment'});
  let localModel;
  if(!group.journey.startsWith('desktop-')&&plan.config?.dataset?.engine?.providerBoundary==='synthetic-loopback'){
   const actual=unique(relevant.flatMap(a=>a.documents.map(d=>d.raw.modelEvidence)).filter(m=>m?.source==='owned-loopback'&&m.definition==='deterministic-workload-v1'&&typeof m.modelId==='string'&&m.modelId&&/^[a-f\d]{64}$/i.test(m.providerDefinitionSha256??'')).map(m=>({definition:m.definition,providerDefinitionSha256:m.providerDefinitionSha256})));
   const covered=relevant.length>0&&relevant.every(a=>a.documents.length&&a.documents.every(d=>d.raw.modelEvidence?.source==='owned-loopback'&&d.raw.modelEvidence.definition==='deterministic-workload-v1'&&typeof d.raw.modelEvidence.modelId==='string'&&d.raw.modelEvidence.modelId&&/^[a-f\d]{64}$/i.test(d.raw.modelEvidence.providerDefinitionSha256??'')));
   if(covered&&actual.length===1)localModel={provider:'synthetic-loopback',...actual[0]};
   else localEnvironment.gates.push({id:'environment.model-coverage',status:actual.length>1?'failed':'unknown',reason:'This metric requires actual model/provider-definition evidence for every contributing engine action'});
  }
  const primary=primaryActions(group);
  const journeyGates=[{id:'journey.completed',status:windowsComplete&&primary.length>0&&primary.every(a=>!a.terminalRequired||a.business?.terminalConfirmed===true)?'passed':'unknown',reason:'All measured primary journey action terminal receipts'},
   {id:'journey.correctness',status:verified.status,reason:verified.reason},...extraGates.filter(g=>g.id==='fault.expected-recovery')];
  const metricExtraGates=extraGates.filter(g=>g.id!=='fault.expected-recovery');
  const suiteGates=[...runGates,...environment.gates];
  const gates=[{id:'metric.completed',status:complete?'passed':'unknown',reason:'Terminal receipts for this metric actions, including failed product outcomes'},
   {id:'metric.correctness',status:productStatus,reason:'Concrete result checks for this metric actions only'},
   {id:'collection.metric-evidence',status:analyzable?'passed':'unknown',reason:'This metric requires verified action identity, window, analysis and non-partial source observations'},
   {id:'collection.driver-unchanged',status:state.driverUnchanged===true?'passed':state.driverUnchanged===false?'failed':'unknown',reason:'Driver identity must remain fixed during collection'},...(budgetFailure?[{id:'collection.output-budget',status:'failed',reason:'Final output exceeded '+budgetFailure.exceededBudgets.join(', ')}]:[]),...localEnvironment.gates,...metricExtraGates];
  const endpointComplete=metricExtraGates.every(g=>g.status==='passed');
  const metricConditions={...conditions,...Object.fromEntries(['runtime','viewport','visibility'].map(k=>[k,localEnvironment[k]??null])),...(localModel?{model:localModel}:{})};
  records.push({journey:group.journey,metricId,unit,value,recordingId:state.runId,build,
   conditions:{...metricConditions,scenario:{journey:group.journey,metric:metricId,execution:unique(group.execution),...detail.scenario}},
   measurementMode:group.journey==='desktop-release'&&conditions.workload.releasePreparation?.protocol==='natural-resource-settling-v1'?'diagnostic':measurementMode,completed:complete,eligible:analyzable&&endpointComplete&&!budgetFailure,
   origins:unique([...baseOrigins,...group.origins,...cleanupOrigins,...rows.flatMap(r=>r.origins??[]),...(checksOrigin?[origin(checksOrigin.file,checksOrigin.sha256)]:[]),...(budgetFailureSource?[origin(budgetFailureSource.file,budgetFailureSource.sha256)]:[]),...(businessSource?[origin(businessSource.file,businessSource.sha256)]:[]),...(analysisSource?[origin(analysisSource.file,analysisSource.sha256)]:[])]),
   gates,journeyGates,suiteGates,correctness:verified,
   measurementIntegrity:{status:analyzable&&endpointComplete?'complete':'partial',observedValueRetained:true},
   productResult:{status:verified.status,metricStatus:productStatus,outcomes:relevant.map(a=>({driverActionId:a.action.driverActionId,outcome:a.business?.productOutcome??'unknown',terminalConfirmed:a.business?.terminalConfirmed===true}))},
   scoreEligibility:{status:analyzable&&complete&&!budgetFailure&&gates.every(g=>g.status==='passed')?'eligible':'ineligible',scope:'metric-only; journey and suite gates remain separate'},
   coverage:{observedActions:rows.length,applicableActions:relevant.length,plannedWindows:group.windows.length,observedWindows:new Set(rows.map(r=>r.windowId).filter(Boolean)).size,endpointComplete},
   statistic:'median-of-measured-actions-within-one-run',sampleCountWithinRecording:rows.length,...detail});
 }
 const actionMetrics={
  'entry.coldEditable':['cold-start'],'entry.warmEditable':['warm-start'],'entry.openInteractive':['ordinary-open'],
  'history.firstContent':['history-load'],'history.input':['input'],'history.scrollFrame':['scroll'],
  'release.idleCpu':['release'],'release.residualPrivate':['release'],'release.reopen':['reopen'],
  'project.firstFeedback':['project-read','project-search','project-edit','structured-output'],
  'project.hostOverhead':['project-read','project-search','project-edit','structured-output'],
  'project.toolRoundTrip':['project-read','project-search','project-edit'],
  'concurrent.queueResidence':[],'concurrent.input':[],'concurrent.cancel':[],
  'fault.recover':['fault-hang'],'fault.stop':['fault-hang']};
 function targetedConcurrent(item,metricId){
  if(item.action.kind!=='owner-cancel-control')return false;
  if(!item.extractions.length)return true;
  return item.extractions.some(({raw})=>metricId==='concurrent.queueResidence'?raw.scoreEvidence?.queueInput!=null:metricId==='concurrent.input'?raw.interaction?.input?.ownerId===raw.ownerId:metricId==='concurrent.cancel'?raw.expected==='cancelled':false);
 }
 for(const group of groups.values())for(const metricId of metricIds[group.journey].filter(id=>id!=='fault.successRate')){
  const samples=[];let attempted=0;
  for(const item of group.actions){
   if(['entry.coldEditable','entry.warmEditable'].includes(metricId)&&item.extractions.length&&item.extractions.every(e=>e.raw.scoreApplicability?.status==='not-applicable'&&e.raw.scoreApplicability.reason==='startup-metrics-only-first-entry-per-recording'&&e.raw.reusedProcess===true&&!e.raw.screen?.startupTiming))continue;
   const applicable=item.extractions.some(e=>e.extracted.measurements?.some(m=>m.metricId===metricId));
   if(!applicable&&!actionMetrics[metricId]?.includes(item.action.kind)&&!targetedConcurrent(item,metricId))continue;
   attempted++;
   const candidates=item.extractions.flatMap(e=>(e.extracted.measurements??[]).filter(m=>m.metricId===metricId).map(m=>({...m,origins:[e.origin],action:item.action.kind})));
   const good=candidates.filter(m=>m.confirmed===true&&finite(m.value)&&m.value>=0&&['ms','percent','MiB'].includes(m.unit));
   if(good.length===1)samples.push({...good[0],windowId:item.windowId,driverActionId:item.action.driverActionId});
   else issue(group.journey,metricId,'action-endpoint-unproven-or-ambiguous',{driverActionId:item.action.driverActionId});
  }
  if(samples.length){
   const definitions=unique(samples.map(m=>m.definition)),units=new Set(samples.map(m=>m.unit));
   if(definitions.length!==1||units.size!==1){issue(group.journey,metricId,'measurement-contract-mismatch');continue;}
   const perWindow=group.windows.every(w=>w.ledgerAvailable&&w.identityValid&&samples.some(s=>s.windowId===w.id));
   const startupOnly=['entry.coldEditable','entry.warmEditable'].includes(metricId);
   const explicitReuse=group.windows.every(w=>samples.some(s=>s.windowId===w.id)||group.actions.filter(a=>a.windowId===w.id&&actionMetrics[metricId].includes(a.action.kind)).some(a=>a.extractions.length&&a.extractions.every(e=>e.raw.scoreApplicability?.status==='not-applicable'&&e.raw.scoreApplicability.reason==='startup-metrics-only-first-entry-per-recording'&&e.raw.reusedProcess===true&&!e.raw.screen?.startupTiming)));
   emit(group,metricId,samples[0].unit,median(samples.map(m=>m.value)),samples,{measurementDefinition:definitions[0],samples:samples.map(({origins,...m})=>m)},[{id:metricId==='history.firstContent'?'history.endpoint-coverage':metricId+'.endpoint-coverage',status:samples.length===attempted&&(perWindow||(startupOnly&&explicitReuse))?'passed':'unknown',reason:'Every applicable action and measured window must have a verified endpoint; startup reuse requires an explicit receipt'}]);
  }
 }
 const history=groups.get('desktop-history');
 if(history&&!records.some(r=>r.metricId==='history.firstContent')&&!history.actions.some(a=>a.documents.some(d=>d.raw.environment?.schemaVersion===1))){
  const samples=[];
  for(const item of history.actions.filter(r=>r.action.kind==='history-load')){
   const candidates=unique(item.documents.map(d=>({raw:d.raw,t:d.raw.timing,origin:d.origin}))).filter(({raw,t})=>t?.schemaVersion===1&&t.metricId==='history.firstContent'&&t.unit==='ms'&&t.confirmed===true&&t.endpoint==='first-visible-owned-message-dom'&&typeof raw.ownerId==='string'&&t.ownerId===raw.ownerId&&finite(t.timeOrigin)&&t.clockDomain==='renderer:'+t.timeOrigin&&finite(t.start)&&finite(t.end)&&t.start>=0&&t.end>=t.start&&raw.confirmed===true);
   if(candidates.length===1){const {t,origin:o}=candidates[0];samples.push({value:t.end-t.start,origins:[o],timing:t});}
   else issue('desktop-history','history.firstContent','same-renderer-click-to-owned-dom-pair-unproven',{driverActionId:item.action.driverActionId});
  }
  if(samples.length)emit(history,'history.firstContent','ms',median(samples.map(s=>s.value)),samples,{samples:samples.map(({value,timing})=>({value,timing}))},[{id:'history.endpoint-coverage',status:samples.length===history.actions.filter(r=>r.action.kind==='history-load').length?'passed':'unknown',reason:'Missing timing actions are not silently removed from the measurement denominator'}]);
 }
 const fault=groups.get('fault-recovery');
 if(fault){
  const docs=fault.actions.flatMap(item=>item.documents.map(d=>({...d,business:item.business})));
  const attempts=[];
  for(const item of fault.actions.filter(a=>faultKinds.has(a.action.kind))){
   const originals=unique(item.documents.map(d=>({raw:d.raw,origin:d.origin})));
   if(originals.length!==1){issue('fault-recovery','fault.successRate','fault-original-ambiguous',{driverActionId:item.action.driverActionId});continue;}
   const {raw:prior,origin:po}=originals[0];
   const applied=(prior.providerReceipts??[]).filter(r=>r.boundary==='fault-applied'&&r.operationId===prior.restoration?.operationId&&r.clockDomain===prior.clockDomain&&finite(r.monotonicMs));
   const injection=prior.toolFaultInjection;
   const toolApplied=['tool-failure','tool-timeout'].includes(item.action.kind)&&injection?.scope==='native-tool'&&injection.kind===item.action.kind&&/^[a-f\d]{64}$/i.test(injection.actionSha256??'')&&injection.expected==='failure'&&injection.issued?.some(i=>i.boundary==='native-tool-issued'&&typeof i.operationId==='string'&&i.operationId===prior.restoration?.operationId&&i.actionSha256===injection.actionSha256&&typeof i.callId==='string'&&injection.results?.some(r=>r.callId===i.callId&&r.isError===true));
   if(!applied.length&&!toolApplied){issue('fault-recovery','fault.successRate','fault-injection-unproven',{driverActionId:item.action.driverActionId});continue;}
   const matches=unique(docs.filter(d=>d.raw.kind==='recovery-success'&&d.raw.collectionWindow?.windowId&&d.raw.collectionWindow.windowId===prior.collectionWindow?.windowId&&d.raw.sdkOwner?.turnGeneration===prior.sdkOwner?.turnGeneration+1&&d.raw.ownerId===prior.ownerId&&d.raw.processInstanceId===prior.processInstanceId).map(d=>({raw:d.raw,origin:d.origin,business:d.business})));
   const current=matches.length===1?matches[0]:null;
   const restored=prior.restoration?.restored===true&&prior.restoration.confirmed===true&&prior.restoration.requestOnly===false&&prior.restoration.boundary==='fault-restored'&&finite(prior.restoration.monotonicMs)&&['runId','ownerId','processInstanceId','clockDomain'].every(k=>typeof prior[k]==='string'&&prior[k]===prior.restoration[k]);
   const known=!!current&&restored&&current.raw.confirmed===true&&current.raw.outcome===current.business?.productOutcome&&current.raw.clockDomain===prior.clockDomain&&current.raw.sdkOwner?.sessionInstanceId===prior.sdkOwner?.sessionInstanceId&&current.business?.terminalConfirmed===true&&['success','failure','cancelled'].includes(current.business.productOutcome);
   const success=known&&current.business.productOutcome==='success'&&restored&&sameProductRecoveryOwner(prior,current.raw);
   attempts.push({fault:item.action.kind,success,known,origins:[po,...(current?[current.origin]:[])],driverActionId:item.action.driverActionId});
   if(success&&current.raw.terminalTimingBoundary==='driver-observed-native-terminal')costs.push({journey:'fault-recovery',kind:'restoration-to-validation-turn-terminal-upper-bound',value:current.raw.monotonicMs-prior.restoration.monotonicMs,unit:'ms',clockDomain:prior.clockDomain,start:prior.restoration.monotonicMs,end:current.raw.monotonicMs,origins:[po,current.origin],notScoredReason:'Successful validation turn is a recovery upper bound, not first usable endpoint'});
  }
  if(attempts.length){
   const unknown=attempts.some(a=>!a.known),fail=attempts.some(a=>a.known&&!a.success);
   emit(fault,'fault.successRate','percent',100*attempts.filter(a=>a.success).length/attempts.length,attempts,
    {statistic:'confirmed-recoveries/verified-fault-injections',numerator:attempts.filter(a=>a.success).length,denominator:attempts.length,attempts:attempts.map(({origins,...a})=>a),scenario:{faultScope:attempts.some(a=>a.fault.startsWith('tool-'))?'provider-and-native-tool-faults-v2':'provider-delay-http-error-disconnect-hang'},valueInterpretation:unknown?'lower-bound-with-unknown-recoveries':'observed-rate'},
    [{id:'fault.expected-recovery',status:fail?'failed':unknown?'unknown':'passed',reason:'All verified injections remain in denominator; injected error is not product failure'},
     {id:'fault.outcome-coverage',status:unknown?'unknown':'passed',reason:'Confirmed failed recovery is a valid success-rate outcome; unknown recovery is not a known failure'},
     {id:'fault.injection-coverage',status:attempts.length===fault.actions.filter(a=>faultKinds.has(a.action.kind)).length?'passed':'unknown',reason:'Unproven injection attempts remain explicit gaps'}]);
  }
 }
 for(const [journey,ids]of Object.entries(metricIds))for(const metricId of ids)if(!records.some(r=>r.metricId===metricId))issue(journey,metricId,'no-equivalent-measurement',{required:'Exact metric boundary, unit, clock and owner proof; missing is not zero'});
 for(const r of records){
  const measurementMode=r.measurementMode;
  const values=(r.samples??[]).flatMap(s=>Array.isArray(s.samples)?s.samples.map(v=>typeof v==='number'?v:v.value):[s.value]).filter(finite);
  if(values.length)supplemental.push({schemaVersion:1,id:r.metricId+'.distribution',journey:r.journey,recordingId:state.runId,build,conditions:r.conditions,measurementMode,origins:r.origins,kind:'distribution',metric:r.metricId,title:r.metricId+' 实际样本分布',unit:r.unit,statistic:'samples',definition:r.measurementDefinition??r.statistic,samples:values.map(value=>({value}))});
  if(r.metricId==='release.idleCpu')for(const [i,s]of (r.samples??[]).entries()){
   const m=s.rawMeasurement,points=m?.rawWindow?.samples??[];if(points.length<2)continue;
   const processes=m.processes.map(p=>({pid:p.pid,birth:p.birthTicks,role:p.role}));
   supplemental.push({schemaVersion:1,id:'cpu.idle.'+i,journey:r.journey,recordingId:state.runId,build,conditions:r.conditions,measurementMode,origins:r.origins,
    kind:'resource',metric:'cpu.idle',title:'自然空闲窗口进程 CPU',unit:'percent',statistic:'absolute',value:m.value,
    definition:m.endpoint,denominator:m.cpuDenominator,wallMs:m.wallMs,scope:'fixed-process-set',processes,clockDomain:points[0].clockDomain,
    window:{startMs:points[0].sampledAtMs,endMs:points.at(-1).sampledAtMs,label:m.rawWindow.stage},
    lifecycle:m.lifecycle,processPolicy:m.processPolicy,retainedPolicy:m.retainedPolicy,cpuDeltas:m.processes});
  }
  if(r.metricId==='project.hostOverhead')for(const s of r.samples??[]){
   const item=groups.get(r.journey)?.actions.find(a=>a.action.driverActionId===s.driverActionId);
   for(const e of item?.extractions??[]){
    const raw=e.raw,events=(raw.scoreEvidence?.sdkEvents??[]).filter(x=>x.schemaVersion==='collection-v1'&&x.eventName==='turn.prepare'&&x.runId===raw.runId&&x.operationId===raw.operationId&&x.processInstanceId===raw.processInstanceId&&x.attributes?.ownerSessionId===raw.ownerId&&s.stages?.includes(x.attributes.stage));
    const pairs=new Map();for(const x of events){const key=JSON.stringify([x.clockDomain,x.attemptId,x.attributes.stage]);const xs=pairs.get(key)??[];xs.push(x);pairs.set(key,xs);}
    let stageIndex=0;
    for(const xs of pairs.values()){
     const starts=xs.filter(x=>x.attributes.outcome==='start'),ends=xs.filter(x=>['success','failure'].includes(x.attributes.outcome));
     if(starts.length!==1||ends.length!==1||!finite(starts[0].monotonicMs)||!finite(ends[0].monotonicMs)||ends[0].monotonicMs<starts[0].monotonicMs)continue;
     const a=starts[0],b=ends[0];supplemental.push({schemaVersion:1,id:s.driverActionId+'.host-stage.'+stageIndex++,journey:r.journey,recordingId:state.runId,build,conditions:r.conditions,measurementMode,origins:[e.origin],kind:'stage',metric:'project.hostOverhead.'+a.attributes.stage,title:a.attributes.stage,unit:'ms',statistic:'duration',value:b.monotonicMs-a.monotonicMs,definition:'same-attempt local host preparation stage; overlapping intervals contribute to parent union once',aggregation:'interval-union',clockDomain:a.clockDomain,window:{startMs:a.monotonicMs,endMs:b.monotonicMs,label:a.attributes.stage},operationId:a.operationId,attemptId:a.attemptId,processInstanceId:a.processInstanceId,parentMetric:r.metricId});
    }
   }
  }
  if(r.metricId==='release.residualPrivate')for(const [i,s]of (r.samples??[]).entries()){
   const m=s.rawMeasurement;if(!m)continue;
   const idle=records.find(r=>r.metricId==='release.idleCpu')?.samples?.find(cpu=>cpu.driverActionId===s.driverActionId)?.rawMeasurement?.rawWindow;
   const stages=[m.rawBaseline,idle,m.rawRecovery].filter(Boolean),points=stages.flatMap(w=>w.samples??[]);
   if(!points.length)continue;
   const processes=points[0].rows.map(p=>({pid:p.id,birth:p.started,role:p.role}));
   const series=points.map(p=>({atMs:p.sampledAtMs,value:p.rows.reduce((n,r)=>n+r.privateBytes,0)/1048576}));
   const common={schemaVersion:1,journey:r.journey,recordingId:state.runId,build,conditions:r.conditions,measurementMode,origins:r.origins,kind:'resource',unit:'MiB',scope:'fixed-process-set',processes,clockDomain:points[0].clockDomain,
    window:{startMs:series[0].atMs,endMs:series.at(-1).atMs,label:'activity baseline to natural recovery'},definition:'Windows PrivateMemorySize64 for same CDP-owned Chromium process generations; sampled points only, not continuous true peak. '+m.retainedPolicy,
    lifecycle:m.lifecycle,processPolicy:m.processPolicy,retainedPolicy:m.retainedPolicy,baseline:{value:m.baselinePrivateBytes/1048576,atMs:series[0].atMs,clockDomain:points[0].clockDomain,processes}};
   supplemental.push({...common,id:'memory.absolute.'+i,metric:'memory.privateCommit',title:'常驻私有提交内存',statistic:'series',samples:series,value:series.at(-1).value});
   supplemental.push({...common,id:'memory.peak.'+i,metric:'memory.privateCommit.sampledPeak',title:'采样点峰值私有提交内存',statistic:'peak',value:Math.max(...series.map(p=>p.value))});
   supplemental.push({...common,id:'memory.residual.'+i,metric:'memory.privateCommit.residual',title:'自然恢复后额外私有提交内存',statistic:'residual',value:m.value});
   for(const process of processes)supplemental.push({...common,id:'memory.process.'+i+'.'+process.pid,metric:'memory.privateCommit.byProcess',title:'进程常驻私有提交内存 / '+process.role,scope:'single-process',process,processes:undefined,baseline:undefined,statistic:'series',samples:points.map(p=>({atMs:p.sampledAtMs,value:(p.rows.find(row=>row.id===process.pid&&row.started===process.birth)?.privateBytes??NaN)/1048576}))});
  }
 }
 for(const group of groups.values())for(const item of group.actions){
  const actionMode=group.journey==='desktop-release'&&conditions.workload.releasePreparation?.protocol==='natural-resource-settling-v1'?'diagnostic':measurementMode;
  for(const e of item.extractions)for(const m of e.extracted.measurements??[]){
   if(!['entry.coldEditable','entry.warmEditable','release.reopen'].includes(m.metricId)||m.confirmed===true||m.endpointIntegrity?.confirmed!==true||!finite(m.value)||m.value<0)continue;
   supplemental.push({schemaVersion:1,id:item.action.driverActionId+'.'+m.metricId+'.observed-endpoint',journey:group.journey,recordingId:state.runId,build,conditions:{...conditions,scenario:'startup-endpoint-with-unconfirmed-product-lifecycle'},measurementMode:actionMode,origins:[e.origin],
    kind:'stage',metric:m.metricId+'.observedEndpoint',sourceMetric:m.metricId,title:'已观测启动等待（业务生命周期未通过）',unit:'ms',statistic:'duration',value:m.value,clockDomain:m.clockDomain,aggregation:'non-overlapping',
    window:{startMs:0,endMs:m.value,label:m.endpointIntegrity.definition},scoreExcludedReason:'product-lifecycle-not-confirmed',productLifecycleConfirmed:false,outcome:item.business?.productOutcome??'unknown',
    definition:'Recomputed native-generation-bound process creation to production visible-interactive composer endpoint. Product clear/reopen result is separate; this cost does not qualify as a successful lifecycle score.'});
  }
  const memoryEvidence=item.extractions.flatMap(e=>(e.extracted.measurements??[]).filter(m=>m.metricId==='release.residualPrivate'&&m.rawMeasurement).map(m=>({measurement:m.rawMeasurement,source:e.origin})));
  if(memoryEvidence.length===1){
   const {measurement:m,source}=memoryEvidence[0],windows=[];
   const mode=m.rawBaseline?.preparation?.protocol==='natural-resource-settling-v1'?'diagnostic':measurementMode;
   const common={schemaVersion:1,journey:group.journey,recordingId:state.runId,build,conditions:{...conditions,scenario:'fixed-resource-windows'},measurementMode:mode,origins:[source],kind:'resource',unit:'MiB',
    definition:'Observed Chromium-owned private commit in fixed windows; collection cost is included. Product release outcome is separate; raw change is not proof of release saving or leakage.',uncertainty:m.uncertainty,retainedPolicy:m.retainedPolicy};
   for(const [stage,raw]of [['baseline',m.rawBaseline],['recovery',m.rawRecovery]]){
    const points=m.absoluteWindows?.[stage]?.samples??[],sourcePoints=raw?.samples??[];
    const valid=points.length>0&&points.length===sourcePoints.length&&points.every((p,i)=>p.coverageConfirmed===true&&finite(p.privateBytes)&&p.privateBytes>=0&&finite(p.sampledAtMs)&&p.sampledAtMs>=0&&typeof p.clockDomain==='string'&&p.clockDomain.length>0&&p.clockDomain===points[0].clockDomain&&(i===0||p.sampledAtMs>points[i-1].sampledAtMs)&&sourcePoints[i].measurementMode==='natural'&&sourcePoints[i].forcedGc!==true&&sourcePoints[i].heapSnapshot!==true);
    if(!valid){issue(group.journey,'memory.privateCommit.fixedWindow.'+stage,'fixed-resource-window-incomplete',{driverActionId:item.action.driverActionId,origins:[source]});continue;}
    const series=points.map((p,i)=>({atMs:p.sampledAtMs,value:p.privateBytes/1048576,processes:sourcePoints[i].rows.map(r=>({pid:r.id,birth:r.started,role:r.role}))}));
    const generations=unique(series.map(s=>s.processes.map(p=>[p.pid,p.birth]).sort()));
    const row={...common,id:item.action.driverActionId+'.fixed-window.'+stage,metric:'memory.privateCommit.fixedWindow.'+stage,title:stage==='baseline'?'固定前窗私有提交内存':'固定后窗私有提交内存（不代表释放成功）',statistic:'series',scope:'product',clockDomain:points[0].clockDomain,
    samples:series,window:{startMs:points[0].sampledAtMs,endMs:points.at(-1).sampledAtMs,label:raw.stage},baselineStability:m.baselineStability};
    supplemental.push(row);windows.push({stage,points,series,generations,row});
   }
   const before=windows.find(w=>w.stage==='baseline'),after=windows.find(w=>w.stage==='recovery');
   if(before&&after&&before.generations.length===1&&after.generations.length===1&&isDeepStrictEqual(before.generations,after.generations)&&before.row.clockDomain===after.row.clockDomain&&after.points[0].sampledAtMs>before.points.at(-1).sampledAtMs&&finite(m.unclampedDeltaBytes)){
    supplemental.push({...common,id:item.action.driverActionId+'.raw-endpoint-delta',metric:'memory.privateCommit.rawEndpointDelta',title:'固定前后窗原始差值（无释放归因）',statistic:'absolute',scope:'fixed-process-set',processes:before.series[0].processes,
     value:m.unclampedDeltaBytes/1048576,clockDomain:before.row.clockDomain,window:{startMs:before.points[0].sampledAtMs,endMs:after.points.at(-1).sampledAtMs,label:'raw after endpoint minus fixed before median'},signedDelta:true,attributionConfirmed:m.uncertainty?.attributionConfirmed===true});
   }
  }
  const trajectories=item.extractions.flatMap(e=>(e.extracted.measurements??[]).filter(m=>m.metricId==='release.residualPrivate'&&m.rawMeasurement?.rawTrajectory).map(m=>({measurement:m.rawMeasurement,source:e.origin})));
  if(trajectories.length===1){
   const {measurement:m,source}=trajectories[0],t=m.rawTrajectory;
   // Validated dynamic activity remains useful when the fixed baseline is
   // unstable. It never repairs that missing residual measurement or score.
   if(t.complete===true){
    const points=t.samples,clockDomain=points[0].clockDomain;
    const common={schemaVersion:1,journey:group.journey,recordingId:state.runId,build,conditions:{...conditions,scenario:'release-natural-activity-trajectory'},measurementMode:actionMode,origins:[source],kind:'resource',unit:'MiB',clockDomain,
     window:{startMs:points[0].sampledAtMs,endMs:points.at(-1).sampledAtMs,label:'natural activity and recovery trajectory'},
     definition:t.peakMeaning??'Sampled private committed memory during natural activity; dynamic Chromium process generations, not true continuous peak or fixed residual',
     processPolicy:t.processPolicy,retainedPolicy:m.retainedPolicy,requestedIntervalMs:t.requestedIntervalMs,
     lifecycle:{...m.lifecycle,stages:t.stages,stageClock:t.stageClock,stageMeaning:'driver transition clock; only sample stage labels associate phases, no cross-clock subtraction'}};
    const series=points.map(p=>({atMs:p.sampledAtMs,value:p.rows.reduce((n,r)=>n+r.privateBytes,0)/1048576,stage:p.stage,stageAtCaptureEnd:p.stageAtCaptureEnd,stageTransitionDuringCapture:p.stageTransitionDuringCapture,processes:p.rows.map(r=>({pid:r.id,birth:r.started,role:r.role}))}));
    supplemental.push({...common,id:item.action.driverActionId+'.trajectory.total',metric:'memory.privateCommit.dynamicTotal',title:'活动与恢复期间私有提交内存（动态进程集合）',scope:'product',statistic:'series',samples:series});
    supplemental.push({...common,id:item.action.driverActionId+'.trajectory.peak',metric:'memory.privateCommit.activitySampledPeak',title:'活动期间采样点峰值',scope:'product',statistic:'peak',value:Math.max(...series.map(s=>s.value))});
    const generations=new Map();
    for(const p of points)for(const row of p.rows){const key=row.id+':'+row.started,entry=generations.get(key)??{process:{pid:row.id,birth:row.started,role:row.role},samples:[]};entry.samples.push({atMs:p.sampledAtMs,value:row.privateBytes/1048576,stage:p.stage});generations.set(key,entry);}
    for(const [key,entry]of generations)supplemental.push({...common,id:item.action.driverActionId+'.trajectory.process.'+key,metric:'memory.privateCommit.activityByProcess',title:'活动期间进程私有提交内存 / '+entry.process.role,scope:'single-process',statistic:'series',process:entry.process,samples:entry.samples,
     window:{startMs:entry.samples[0].atMs,endMs:entry.samples.at(-1).atMs,label:'observed lifetime only; absent process intervals are not zero'}});
   }else issue(group.journey,'memory.privateCommit.dynamicTotal','natural-resource-trajectory-incomplete',{driverActionId:item.action.driverActionId,reasons:t.missingReasons,origins:[source]});
  }else if(trajectories.length>1)issue(group.journey,'memory.privateCommit.dynamicTotal','natural-resource-trajectory-ambiguous',{driverActionId:item.action.driverActionId});
  const outcome=item.business?.productOutcome;
  if(item.action.kind==='quota-refresh'){
   const originals=unique(item.documents.map(d=>({raw:d.raw,origin:d.origin}))),d=originals.length===1?originals[0]:null,r=d?.raw;
   if(r&&/^driver:\d+$/.test(r.clockDomain??'')&&(r.startedAtClockDomain??r.clockDomain)===r.clockDomain&&(r.endedAtClockDomain??r.clockDomain)===r.clockDomain&&finite(r.startedAtMs)&&r.startedAtMs>=0&&finite(r.endedAtMs)&&r.endedAtMs>=r.startedAtMs){
    supplemental.push({schemaVersion:1,id:item.action.driverActionId+'.quota-observation-wait',journey:group.journey,recordingId:state.runId,build,conditions:{...conditions,scenario:'quota-attempt-to-observed-result'},measurementMode:actionMode,origins:[d.origin],
     kind:'stage',metric:'quota.attemptToObservation',title:'配额尝试至结果观察（'+(['success','failure','cancelled'].includes(outcome)?outcome:'unknown')+'）',unit:'ms',statistic:'duration',value:r.endedAtMs-r.startedAtMs,aggregation:'non-overlapping',clockDomain:r.clockDomain,
     window:{startMs:r.startedAtMs,endMs:r.endedAtMs,label:'driver quota attempt through observation and cleanup'},outcome:outcome??'unknown',expectedOutcome:'success',refreshDispatched:r.refreshDispatched===true,reason:r.reason??null,
     definition:'Same-driver quota attempt wait including observation and cleanup. Not quota refresh latency or proof of a dispatched/successful refresh; required quota coverage remains separate.'});
   }else issue(group.journey,'quota.attemptToObservation','quota-observation-timing-unproven',{driverActionId:item.action.driverActionId});
  }
  if(item.action.kind==='clear-confirm'){
   const originals=unique(item.documents.map(d=>({raw:d.raw,origin:d.origin}))),d=originals.length===1?originals[0]:null,r=d?.raw;
   if(r&&/^driver:\d+$/.test(r.clockDomain??'')&&(r.requestedAtClockDomain??r.clockDomain)===r.clockDomain&&(r.observedAtClockDomain??r.clockDomain)===r.clockDomain&&finite(r.requestedAt)&&r.requestedAt>=0&&finite(r.observedAt)&&r.observedAt>=r.requestedAt){
    supplemental.push({schemaVersion:1,id:item.action.driverActionId+'.clear-observation-wait',journey:group.journey,recordingId:state.runId,build,conditions:{...conditions,scenario:'clear-request-to-observed-result'},measurementMode:actionMode,origins:[d.origin],
     kind:'stage',metric:'clear.requestToObservation',title:'清理请求至结果观察（'+(['success','failure','cancelled'].includes(outcome)?outcome:'unknown')+'）',unit:'ms',statistic:'duration',value:r.observedAt-r.requestedAt,aggregation:'non-overlapping',clockDomain:r.clockDomain,
     window:{startMs:r.requestedAt,endMs:r.observedAt,label:'driver clear request to successful readback or failed observation'},outcome:outcome??'unknown',expectedOutcome:'success',clearConfirmed:r.confirmed===true,
     definition:'Same-driver observed wait for a clear attempt, including failed confirmation. Not release duration, not proof that clear succeeded.'});
   }else issue(group.journey,'clear.requestToObservation','clear-observation-timing-unproven',{driverActionId:item.action.driverActionId});
  }
  const intentDocuments=unique(item.documents.map(d=>({raw:d.raw,origin:d.origin}))),intent=intentDocuments.length===1?intentDocuments[0].raw:null;
  const clearIntent=item.action.kind==='clear-request'&&intent?.kind==='clear-request'&&intent.requestOnly===true&&intent.confirmed===false;
  supplemental.push({schemaVersion:1,id:item.action.driverActionId+'.attempt',journey:group.journey,recordingId:state.runId,build,conditions:{...conditions,scenario:item.action.kind},measurementMode:actionMode,origins:unique([item.source,...item.documents.map(d=>d.origin),...(businessSource?[origin(businessSource.file,businessSource.sha256)]:[])]),kind:'attempt',metric:item.action.kind,title:item.action.kind,unit:'count',statistic:'outcome',definition:'One verified driver action; an injected fault is not itself a product failure',outcome:['success','failure','cancelled'].includes(outcome)?outcome:'unknown',terminalConfirmed:item.business?.terminalConfirmed===true,expectedOutcome:item.extractions.find(e=>e.raw.expected??e.raw.expectedOutcome)?.raw.expected??item.extractions.find(e=>e.raw.expectedOutcome)?.raw.expectedOutcome??null,
   ...(clearIntent?{title:'清理请求意向（非完成结果）',status:'intent-not-completion',outcome:'unknown',recordedOutcome:outcome??'unknown',terminalConfirmed:false,expectedOutcome:null,definition:'Verified request-only clear intent; this receipt does not establish a success or failure. Consult the separate clear-confirm action for the observed result.',limitations:['请求意向不代表清理成功或失败；原始账本结果保留在 recordedOutcome，正式门禁不变。']}:{} )});
 }
 await session.verifyUnchanged();
 const auxiliaryAcceptance=journeyChecks.flatMap(check=>check.journeyId==='desktop-entry'&&plannedById.get(check.windowId)?.journey.expectedSdk?.some(isAuxiliaryEntryQuota)
  ?(check.auxiliaryAcceptance??[]).filter(row=>row.pointId==='desktop-quota.refresh-request').map(row=>({...row,windowId:check.windowId,phase:check.phase})):[]);
 const result={kind:'cindy-journey-observations',schemaVersion:1,runId:state.runId,generatedUtc:new Date().toISOString(),records,gaps,supplemental,environment,plannedWindowChecks,observedCosts:costs,auxiliaryAcceptance,
  limitations:['Observation export does not score or diagnose.','Unknown historical environment is not filled from the current machine.','One independent recording is one run; repeated actions only contribute within-run aggregation.','Fault denominator includes verified provider and tool injections; unproven injections remain coverage gaps.','Resource evidence covers fixed Chromium-owned process generations, not all OS descendants or dedicated GPU VRAM.'],cost:{metadataBytesRead:readBytes,evidence:session.cost}};
 if(out){const dest=path.resolve(out);await writeFile(dest,JSON.stringify(result,null,2)+'\n',{flag:'wx'});}
 return result;
}
