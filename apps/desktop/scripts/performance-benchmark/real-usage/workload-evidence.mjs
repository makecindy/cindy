import {createReadStream} from 'node:fs';
import {readFile,realpath,stat,open} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {collectionLines} from '../collection-lines.mjs';
import {performanceCatalog} from '../../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
import {pointNames} from '../../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
import {validatePerformanceObservation} from '../../../../../packages/maker-shared/src/performance/generated/observation.mjs';
import {workloadGap} from './workload-contract.mjs';
const points=new Map(performanceCatalog.map(p=>[p.id,p]));
function pointer(document,source){
 if(typeof source!=='string'||!(/^(|\/.*)$/.test(source))||/~(?![01])/.test(source))throw Error('invalid-json-pointer');
 let selected=document;if(source==='')return selected;
 for(const part of source.slice(1).split('/').map(s=>s.replaceAll('~1','/').replaceAll('~0','~'))){
  if(!selected||typeof selected!=='object'||!Object.hasOwn(selected,part))throw Error('pointer-not-found');selected=selected[part];
 }return selected;
}
export async function resolveWorkloadEvidence(root,ref,session){
 if(session)return session.resolve(ref);
 if(!ref||typeof ref.uri!=='string'||!/^[a-f0-9]{64}$/.test(ref.sha256))throw Error('invalid-evidence-reference');
 const base=await realpath(root),file=await realpath(path.resolve(base,ref.uri)),relative=path.relative(base,file);
 if(relative.startsWith('..'+path.sep)||relative==='..'||path.isAbsolute(relative))throw Error('evidence-outside-authorized-root');
 const locator=ref.locator;if(!locator||!['json','jsonl'].includes(locator.kind))throw Error('locator-kind-required');
 const hash=createHash('sha256');let document,found=false,records=0;
 if(locator.kind==='jsonl'){
  if(!Number.isSafeInteger(locator.line)||locator.line<1)throw Error('physical-jsonl-line-required');
  const stream=createReadStream(file);stream.on('data',chunk=>hash.update(chunk));
  for await(const row of collectionLines(stream)){
   records++;if(row.line!==locator.line)continue;
   if(row.oversize)throw Error('evidence-line-memory-budget');document=JSON.parse(row.text.replace(/^\uFEFF/,''));found=true;
  }
 }else{
  if((await stat(file)).size>4*1024*1024)throw Error('evidence-json-memory-budget');
  const bytes=await readFile(file);hash.update(bytes);document=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));found=true;
 }
 if(hash.digest('hex')!==ref.sha256)throw Error('evidence-hash-mismatch');if(!found)throw Error('evidence-line-not-found');
 return {file,relative,document,selected:pointer(document,locator.pointer),records,ref};
}
export async function analysisV2Evidence(root,ref,session){
 const checked=await resolveWorkloadEvidence(root,ref,session);
 if(!['runId','operationId','attemptId'].every(k=>typeof ref[k]==='string'&&ref[k].length))return {evidence:null,rawReference:ref,missingReason:'analysis-v2-requires-actual-run-operation-attempt'};
 const locator=ref.locator.kind==='json'?{kind:'json',pointer:ref.locator.pointer}:{kind:'jsonl',line:ref.locator.line,pointer:ref.locator.pointer};
 return {evidence:{uri:pathToFileURL(checked.file).href,sha256:ref.sha256,locator,runId:ref.runId,operationId:ref.operationId,attemptId:ref.attemptId},rawReference:ref,missingReason:null};
}
async function productEvidence(root,ref,runId,session){
 if(!runId||ref.runId!==runId)throw Error('reference-run-mismatch');
 const value=await resolveWorkloadEvidence(root,ref,session);
 if(value.relative.split(/[\\/]/).includes('workload-ledger')||['run.json','workload-ledgers.json','workload-journey-checks.json','workload-score-budget-failure.json'].includes(path.basename(value.file)))throw Error('driver-ledger-cannot-prove-product');
 for(const field of ['runId','operationId','attemptId'])if(value.selected?.[field]!=null&&ref[field]!=null&&value.selected[field]!==ref[field])throw Error('reference-identity-mismatch');
 return value;
}
function identityMatches(row,identity,keys=['runId','operationId','attemptId','processInstanceId']){
 return keys.every(k=>identity[k]===null||identity[k]===undefined||row?.[k]===identity[k]);
}
function confirmed(v,ref,kinds){
 const c=ref.confirmation;if(!c||!kinds.includes(c.kind)||typeof c.confirmedPointer!=='string')return false;
 try{return pointer(v.document,c.confirmedPointer)===true;}catch{return false;}
}
function actualActivity(v,ref){
 const c=ref.confirmation;
 if(c?.kind==='os-exit'){
  const row=v.selected,native=row?.native;
  if(!confirmed(v,ref,['os-exit'])||native?.exited!==true||typeof native.processInstanceId!=='string'||!native.processInstanceId||row.requestOnly===true)return 0;
  try{const count=pointer(v.document,c.countPointer);return Number.isSafeInteger(count)&&count>0?count:0;}catch{return 0;}
 }
 if(c&&confirmed(v,ref,['input-accepted','tool-completed','db-result','dom-read','native-turn'])){
  try{const count=pointer(v.document,c.countPointer);return Number.isSafeInteger(count)&&count>=0?count:0;}catch{return 0;}
 }
 const row=v.selected;
 if(['tool_execution_end','agent_end'].includes(row?.type))return 1;
 if(row?.schemaVersion==='collection-v1'&&['db.result-accepted','input.handler','tool.result'].includes(row.eventName))return 1;
 return 0;
}
async function checkAssociation({event,identity,scope,association,check,runId,identityEvidence=[],associationContext={}}){
 if(event.runId!==runId)return false;
 if(scope==='engine-message-stream'){
  if(event.eventName!=='stream.terminal'||event.capability!=='D11'||event.attributes?.terminal!==true||association?.kind!=='engine-message-stream-binding'||!identity.operationId||!identity.attemptId)return false;
  const buildId=associationContext.buildId,capture=association.captureWindowId,main=identity.processInstanceId;
  const authorized=r=>!!buildId&&r?.runId===runId&&r.buildId===buildId&&!!r.attributes?.captureWindowId&&associationContext.authorizedWindows?.some(w=>w.identity?.runId===runId&&w.identity.buildId===buildId&&w.captureWindowId===r.attributes.captureWindowId&&['frozen','partial'].includes(w.status)&&(w.eventScopes??[]).some(s=>s.scenarioId===r.scenarioId&&s.operationWindowId===r.attributes.operationWindowId));
  const valid=r=>r&&validatePerformanceObservation(r).length===0&&r.quality.status==='collected'&&authorized(r);
  const renderer=r=>valid(r)&&r.source==='desktop'&&r.processRole==='renderer'&&/^renderer:[0-9]+:[0-9]+(?:\.[0-9]+)?$/.test(r.processInstanceId)&&r.attributes.producerId===r.processInstanceId&&r.clockDomain===r.processInstanceId&&/^stream:[0-9]{10,16}:[0-9]{1,12}$/.test(r.operationId??'');
  const mainOwner=r=>valid(r)&&identityMatches(r,identity)&&r.processRole==='main'&&r.clockDomain==='monotonic:'+main;
  const triple=r=>/^[a-f0-9]{64}$/.test(r.attributes?.sessionFingerprint??'')&&/^[a-f0-9]{64}$/.test(r.attributes?.messageFingerprint??'')&&r.attributes?.fingerprintDomain===main;
  if(!capture||event.attributes.captureWindowId!==capture||!renderer(event)||!triple(event))return false;
  const rows=[];for(const ref of association.evidenceRefs??[]){const v=await check(ref);if(v?.selected)rows.push(v.selected);}
  const anchors=rows.filter(r=>mainOwner(r)&&r.source==='session.terminal'&&r.attributes.producerId==='engine:'+main&&r.eventName==='turn.product-terminal'&&['done','error'].includes(r.attributes.eventType)&&typeof r.attributes.ownerSessionId==='string'&&r.attributes.ownerSessionId&&typeof r.attributes.sessionInstanceId==='string'&&r.attributes.sessionInstanceId&&Number.isSafeInteger(r.attributes.turnGeneration)&&r.attributes.turnGeneration>=0);
  const sameMessage=r=>triple(r)&&['sessionFingerprint','messageFingerprint','fingerprintDomain'].every(k=>r.attributes[k]===event.attributes[k]);
  const sameBirth=r=>r.scenarioId===event.scenarioId&&r.attributes.operationWindowId===event.attributes.operationWindowId;
  const bridges=rows.filter(r=>mainOwner(r)&&r.source==='desktop'&&r.eventName==='stream.owner-binding'&&r.capability==='D11'&&r.attributes.producerId==='desktop-main:'+main&&r.attributes.bindingStatus==='bound'&&r.attributes.missingReason==null&&sameMessage(r)&&sameBirth(r));
  const receives=rows.filter(r=>renderer(r)&&r.eventName==='stream.recv'&&r.capability==='D11'&&r.processInstanceId===event.processInstanceId&&r.operationId===event.operationId&&(r.attemptId??null)===(event.attemptId??null)&&sameMessage(r)&&sameBirth(r)&&r.monotonicMs<=event.monotonicMs);
  // Main and renderer clocks are never compared. This proves message identity,
  // not durable persistence or a cross-process latency measurement.
  return receives.length>0&&bridges.some(bridge=>anchors.some(anchor=>sameBirth(anchor)&&anchor.attributes.ownerSessionId===association.ownerSessionId&&anchor.attributes.sessionInstanceId===bridge.attributes.sessionInstanceId&&anchor.attributes.turnGeneration===bridge.attributes.turnGeneration));
 }
 if(scope==='process-capture-window'){
  if(event.eventName!=='queue.batch'||event.capability!=='D07'||association?.kind!=='main-queue-capture-window'||!identity.operationId||!identity.attemptId)return false;
  const capture=association.captureWindowId,buildId=associationContext.buildId,producer='engine:'+identity.processInstanceId;
  const sameProducer=r=>r?.runId===runId&&r.buildId===buildId&&r.processRole==='main'&&r.processInstanceId===identity.processInstanceId&&r.clockDomain==='monotonic:'+identity.processInstanceId&&r.attributes?.producerId===producer&&r.attributes.captureWindowId===capture;
  if(!buildId||!capture||!sameProducer(event))return false;
  const window=associationContext.authorizedWindows?.find(w=>w.identity?.runId===runId&&w.identity.buildId===buildId&&w.captureWindowId===capture&&['frozen','partial'].includes(w.status));
  if(!window||!(window.eventScopes??[]).some(s=>s.scenarioId===event.scenarioId&&s.operationWindowId===event.attributes?.operationWindowId))return false;
  const proofs=[];for(const ref of identityEvidence){const v=await check(ref),r=v?.selected;if(r&&validatePerformanceObservation(r).length===0&&identityMatches(r,identity)&&sameProducer(r)&&['turn.prepare','turn.product-terminal'].includes(r.eventName)&&typeof r.attributes?.ownerSessionId==='string'&&r.attributes.ownerSessionId)proofs.push(r);}
  const owner=proofs[0]?.attributes.ownerSessionId;
  if(!owner||proofs.some(r=>r.attributes.ownerSessionId!==owner)||(association.ownerSessionId!==undefined&&association.ownerSessionId!==owner))return false;
  const anchors=[];for(const ref of association.evidenceRefs??[]){const v=await check(ref),r=v?.selected;
   if(r&&validatePerformanceObservation(r).length===0&&identityMatches(r,identity)&&sameProducer(r)&&r.scenarioId===window.identity.scenarioId&&r.attributes?.ownerSessionId===owner)anchors.push(r);
  }
  const starts=anchors.filter(r=>r.eventName==='turn.prepare'&&r.attributes.stage==='input_acceptance'&&r.attributes.outcome==='start'),ends=anchors.filter(r=>r.eventName==='turn.product-terminal'&&['done','error'].includes(r.attributes.eventType));
  return starts.some(start=>ends.some(end=>start.monotonicMs<=event.monotonicMs&&event.monotonicMs<=end.monotonicMs));
 }
 if(scope==='operation'){
  if(identityMatches(event,identity))return true;
  if(association?.kind!=='same-operation-attempt-lineage'||!identity.operationId||!identity.attemptId||!identityMatches(event,identity,['runId','operationId','processInstanceId']))return false;
  const rows=[event];for(const ref of association.evidenceRefs??[]){const v=await check(ref),row=v?.selected;if(row&&validatePerformanceObservation(row).length===0&&identityMatches(row,identity,['runId','operationId','processInstanceId']))rows.push(row);}
  let current=event;const seen=new Set();for(let depth=0;depth<16;depth++){
   if(current.attemptId===identity.attemptId)return true;
   if(!current.attemptId||seen.has(current.attemptId))return false;seen.add(current.attemptId);
   const parent=current.parentSpanId??current.attributes?.parentAttemptId;
   if(!parent)return false;const candidates=rows.filter(r=>r.attemptId===parent);
   if(!candidates.length)return false;current=candidates[0];
  }return false;
 }
 if(!['process-window','run'].includes(scope))return false;
 const proof=[];for(const ref of association?.evidenceRefs??[]){const v=await check(ref);if(v)proof.push(v.selected);}
 if(['resource.sample','process.observed'].includes(event.eventName)&&event.source==='desktop'){
  // app.getAppMetrics reports a subject generation, not the producer's instance.
  // Both must be proven; matching an arbitrary process/window is insufficient.
  const a=event.attributes??{},producer='desktop-main:'+identity.processInstanceId;
  if(a.producerId!==producer||event.clockDomain!=='monotonic:'+identity.processInstanceId||!Number.isSafeInteger(a.pid)||!Number.isFinite(a.startTimeUnixMs)||event.processInstanceId!==a.pid+':'+a.startTimeUnixMs||!a.operationWindowId||!a.captureWindowId)return false;
  const owners=[];for(const ref of identityEvidence){const v=await check(ref);if(v)owners.push(v.selected);}
  if(![...owners,...proof].some(r=>r?.collectorId==='desktop-continuous'&&r.runId===runId&&r.buildId===event.buildId&&r.processInstanceId===identity.processInstanceId))return false;
  const sameProducer=r=>r?.runId===runId&&r.buildId===event.buildId&&r.attributes?.producerId===producer&&r.clockDomain===event.clockDomain;
  if(![event,...proof].some(r=>sameProducer(r)&&r.eventName==='process.observed'&&r.processInstanceId===event.processInstanceId&&r.attributes?.pid===a.pid&&r.attributes?.startTimeUnixMs===a.startTimeUnixMs&&r.attributes?.identityStatus==='collected'))return false;
  const bounds=proof.filter(r=>sameProducer(r)&&r.attributes?.operationWindowId===a.operationWindowId&&r.attributes?.captureWindowId===a.captureWindowId&&Number.isFinite(r.monotonicMs));
  return bounds.length>=2&&event.monotonicMs>=Math.min(...bounds.map(r=>r.monotonicMs))&&event.monotonicMs<=Math.max(...bounds.map(r=>r.monotonicMs));
 }
 if(scope==='run')return proof.some(r=>r?.runId===runId&&r?.processInstanceId===event.processInstanceId&&r?.clockDomain===event.clockDomain);
 const bounds=proof.filter(r=>r?.runId===runId&&r?.processInstanceId===event.processInstanceId&&r?.clockDomain===event.clockDomain&&Number.isFinite(r.monotonicMs));
 return bounds.length>=2&&event.monotonicMs>=Math.min(...bounds.map(r=>r.monotonicMs))&&event.monotonicMs<=Math.max(...bounds.map(r=>r.monotonicMs));
}
/** Bind the one provider-internal limitation to the catalog shipped in this candidate.
 * This is provenance, never a substitute for an SDK record. */
export async function readWorkloadFieldAuthority({buildFile,candidateBuild,driverSha256,driverUnchanged}){
 const source='packages/maker-shared/src/performance/catalog/engine-pi-request-structure.json';
 const result={verified:false,buildId:candidateBuild?.asarSha256??null,driverSha256:driverSha256??null,catalogPath:source,bytesRead:0};
 try{
  const catalogBytes=await readFile(new URL('../../../../../'+source,import.meta.url));
  result.bytesRead+=catalogBytes.length;
  result.catalogSha256=createHash('sha256').update(catalogBytes).digest('hex');
  result.catalogValues=JSON.parse(catalogBytes).attributes.cacheWarmth.values;
  const eventCatalogPath='packages/maker-shared/src/performance/catalog/engine-pi-request-control.json';
  const eventBytes=await readFile(new URL('../../../../../'+eventCatalogPath,import.meta.url));result.bytesRead+=eventBytes.length;
  result.eventCatalogs={'engine-pi-request-control':{verified:false,catalogPath:eventCatalogPath,sha256:createHash('sha256').update(eventBytes).digest('hex'),names:JSON.parse(eventBytes).names}};
  if(driverUnchanged!==true||!/^[a-f0-9]{64}$/.test(driverSha256??''))throw Error('field-limit-driver-unconfirmed');
  if(!buildFile||!candidateBuild)throw Error('field-limit-build-unconfirmed');
  if((await stat(buildFile)).size>1024*1024)throw Error('field-limit-build-manifest-budget');
  const manifestBytes=await readFile(buildFile),manifest=JSON.parse(manifestBytes);result.bytesRead+=manifestBytes.length;
  result.manifestSha256=createHash('sha256').update(manifestBytes).digest('hex');
  if(result.manifestSha256!==candidateBuild.buildInfoSha256||manifest.asarSha256!==result.buildId||manifest.buildSourceDigest!==candidateBuild.buildSourceDigest)throw Error('field-limit-build-mismatch');
  const base=await realpath(path.dirname(buildFile)),file=await realpath(path.resolve(base,manifest.sourceFiles)),relative=path.relative(base,file);
  if(relative.startsWith('..')||path.isAbsolute(relative)||(await stat(file)).size>16*1024*1024)throw Error('field-limit-source-manifest-boundary');
  const bytes=await readFile(file);result.bytesRead+=bytes.length;result.sourceManifestSha256=createHash('sha256').update(bytes).digest('hex');
  if(result.sourceManifestSha256!==manifest.buildSourceDigest)throw Error('field-limit-source-manifest-hash');
  const sourceManifest=JSON.parse(bytes);
  const entries=Array.isArray(sourceManifest)?sourceManifest:sourceManifest?.schema==='cindy-memory-build-source-v1'&&Array.isArray(sourceManifest.files)?sourceManifest.files:null;
  if(!entries)throw Error('field-limit-source-manifest-schema');
  if(!Array.isArray(sourceManifest)&&(!/^[a-f0-9]{40}$/.test(sourceManifest.sourceRevision??'')||sourceManifest.sourceRevision!==manifest.sourceRevision||sourceManifest.sourceRevision!==candidateBuild.sourceRevision))throw Error('field-limit-source-revision-mismatch');
  const matches=entries.filter(e=>e?.path===source);
  if(matches.length!==1||matches[0].sha256!==result.catalogSha256)throw Error('field-limit-catalog-not-from-build');
  const eventCatalog=result.eventCatalogs['engine-pi-request-control'],eventEntries=entries.filter(e=>e?.path===eventCatalog.catalogPath);
  eventCatalog.verified=eventEntries.length===1&&eventEntries[0].sha256===eventCatalog.sha256;
  if(JSON.stringify(result.catalogValues)!=='["unknown"]')throw Error('field-limit-catalog-values-changed');
  result.verified=true;
 }catch(error){result.reason=error.code??error.message;}
 return result;
}

export async function assessWorkloadAction({root,action,journey,runId,session,sourceTier,fieldAuthority,associationContext}){
 const gaps=[],verified=[],refs=new Map(),identity=action.identity??{},tiers=new Set([action.tier??'unknown',...(sourceTier?[sourceTier]:[])]),provenSteps=[];
 async function check(ref){
  const key=JSON.stringify(ref);if(refs.has(key))return refs.get(key);
  try{
   const value=await productEvidence(root,ref,runId,session);
   for(const row of [value.document,value.selected]){const tier=row?.quality?.tier??row?.tier;if(tier)tiers.add(tier);if(row?.providerBoundary==='synthetic-loopback')tiers.add('real-path-synthetic-provider');}
   refs.set(key,value);verified.push(ref);return value;
  }catch(error){gaps.push(workloadGap(error.message));refs.set(key,null);return null;}
 }
 const step=journey.stepExpectations?.[action.kind]??journey.defaultStep;
 if(!step)gaps.push(workloadGap('unplanned-action-kind',{kind:action.kind}));
 const requiredIdentity=step?.requiredIdentity??['runId','operationId','attemptId','processInstanceId'];
 const proven=new Set();if(identity.runId!==runId)gaps.push(workloadGap('wrong-run-owner'));
 for(const ref of action.identityEvidence??[]){const v=await check(ref);if(!v)continue;
  if(ref.identityField){if(v.selected===identity[ref.identityField]&&v.selected!==null)proven.add(ref.identityField);else gaps.push(workloadGap('identity-proof-mismatch',{field:ref.identityField}));}
  else if(v.selected&&typeof v.selected==='object')for(const k of ['runId','operationId','attemptId','processInstanceId'])if(identity[k]!=null&&v.selected[k]===identity[k])proven.add(k);
 }
 let activity=0;
 for(const ref of action.evidenceRefs??[]){const v=await check(ref);if(v){
  if(identityMatches(v.selected?.identity??v.selected,identity,requiredIdentity)){
   activity=Math.max(activity,actualActivity(v,ref));
   if(actualActivity(v,ref)>0)for(const k of requiredIdentity)if(identity[k]!=null&&(v.selected.identity??v.selected)[k]===identity[k])proven.add(k);
   for(const required of journey.requiredSteps??[]){const raw=v.selected;let kind;try{kind=required.kindPointer?pointer(raw,required.kindPointer):raw?.kind;}catch{continue;}if(!(required.rawKinds??[required.id]).includes(kind))continue;
    const checks=(required.checks??[]).every(c=>{try{const value=pointer(raw,c.pointer);return c.equals!==undefined?value===c.equals:Number.isFinite(value)&&value>=c.min;}catch{return false;}});
    if(checks&&(actualActivity(v,ref)>0||required.passive&&confirmed(v,ref,['dom-read','native-turn','input-accepted'])))provenSteps.push({id:required.id,ownerId:raw.ownerId??identity.processInstanceId,ref});
   }
  }
  else gaps.push(workloadGap('trigger-owner-mismatch'));
 }}
 for(const k of requiredIdentity){
  if(!identity[k])gaps.push(workloadGap('product-identity-unavailable',{field:k,reason:identity.missingReason??'no-product-receipt'}));
  else if(identity[k]===action.driverActionId)gaps.push(workloadGap('driver-id-used-as-product-identity',{field:k}));
  else if(!proven.has(k))gaps.push(workloadGap('product-identity-unproven',{field:k}));
 }
 const triggerProof=activity>0&&activity>=action.activityCount;
 const business={productOutcome:action.productOutcome,activityCount:action.activityCount,provenActivity:activity,terminalConfirmed:step?.terminalRequired===false};
 for(const ref of action.terminal?.evidenceRefs??[]){const v=await check(ref);const row=v?.selected;if(!v)continue;
  if(!identityMatches(row?.identity??row,identity,requiredIdentity))continue;
  const rawNative=['agent_end','done','error'].includes(row?.type);
  let outcome;try{outcome=ref.confirmation?.outcomePointer?pointer(v.document,ref.confirmation.outcomePointer):row.productOutcome??row.outcome??row.status;}catch{}
  if((rawNative||confirmed(v,ref,['product-terminal','native-terminal']))&&outcome===action.productOutcome)business.terminalConfirmed=true;
 }
 if(step?.terminalRequired!==false&&(!action.terminal?.confirmed||!business.terminalConfirmed))gaps.push(workloadGap('terminal-unconfirmed'));
 if(step?.activityRequired!==false){if(action.activityCount===0)gaps.push(workloadGap('zero-activity'));if(action.triggerObserved!==true||!triggerProof)gaps.push(workloadGap('trigger-unproven'));}
 const collection=[];
 for(const d of action.observations??[]){
  const expectation=(journey.expectedSdk??[]).find(e=>e.pointId===d.pointId),point=points.get(d.pointId);
  if(!expectation||!point){gaps.push(workloadGap('unexpected-sdk-point',{pointId:d.pointId}));continue;}
  const row={pointId:d.pointId,status:d.status==='collected'?'missing':d.status,fields:[],refs:[],reason:d.reason??null,samples:[],fieldLimitations:(expectation.fieldLimitations??[]).map(limit=>({field:limit.field,status:d.status==='disabled'?'disabled':'unconfirmed',collected:false,rawValue:null,reason:limit.reason,evidenceRefs:[],catalogValues:point.attributes[limit.field]?.values??null,authority:fieldAuthority??null}))};
  if(expectation.associationScope==='process-capture-window')Object.assign(row,{attributionScope:'journey-process-capture-window',perTurnCost:false});
  if(expectation.associationScope==='engine-message-stream')Object.assign(row,{attributionScope:'cross-process-message-identity',crossClockDuration:false,durableWriteConfirmed:false});
  if(['collected','partial'].includes(d.status))for(const ref of d.evidenceRefs??[]){const v=await check(ref);if(!v){row.samples.push({ref,status:'invalid',reason:'evidence-unverified'});continue;}const event=v.selected?.schemaVersion==='collection-v1'?v.selected:v.document;
   if(validatePerformanceObservation(event).length||!pointNames(point).includes(event.eventName)||event.capability!==point.capability){gaps.push(workloadGap('sdk-event-definition-mismatch',{pointId:point.id}));continue;}
   if(expectation.eventNames!==undefined){
    const authority=fieldAuthority?.eventCatalogs?.[point.id],binding=expectation.eventAuthority;
    const allowed=point.id==='engine-pi-request-control'&&JSON.stringify(expectation.eventNames)==='["pi.request.failed"]'&&fieldAuthority?.verified===true&&event.buildId===fieldAuthority.buildId&&authority?.verified===true&&binding?.sha256===authority.sha256&&binding.catalogPath===authority.catalogPath&&expectation.eventNames.every(n=>authority.names.includes(n)&&pointNames(point).includes(n));
    if(!allowed||!expectation.eventNames.includes(event.eventName)){gaps.push(workloadGap('sdk-event-subset-unconfirmed',{pointId:point.id}));continue;}
   }
   if(!await checkAssociation({event,identity,scope:expectation.associationScope??'operation',association:d.association,check,runId,identityEvidence:action.identityEvidence,associationContext})){gaps.push(workloadGap('sdk-owner-or-window-mismatch',{pointId:point.id}));continue;}
   if(!expectation.roles?.includes(event.processRole)){gaps.push(workloadGap('sdk-role-unconfirmed',{pointId:point.id}));continue;}
   if(!event.clockDomain||!expectation.clockPrefixes?.some(prefix=>event.clockDomain.startsWith(prefix))||!(event.sequenceScope??event.attributes?.sequenceScope??event.attributes?.producerId)){gaps.push(workloadGap('sdk-continuity-domain-missing'));continue;}
   const present=[];
   for(const field of expectation.fields??[]){const spec=point.measurements[field],metric=event.measurements.find(m=>m.name===field);
    if(spec&&metric?.unit===spec.unit&&['collected','estimated'].includes(metric.status)&&metric.value!==null)present.push(field);
    else if(point.attributes[field]&&event.attributes?.[field]!=null&&!['unknown','unavailable','unsupported','not-observed'].includes(event.attributes[field]))present.push(field);
   }
   const missing=(expectation.fields??[]).filter(field=>!present.includes(field));
   for(const [index,limit]of (expectation.fieldLimitations??[]).entries()){
    if(point.id==='engine-pi-request-control'&&['duration','status'].includes(limit.field)&&limit.kind==='pi-fetch-failure-boundary'){
     const metric=event.measurements.find(m=>m.name==='duration'),reason=limit.field==='duration'?metric?.missingReason:'no-http-response-at-native-fetch-failure';
     const unavailable=limit.field==='duration'?metric?.value===null&&metric.unit==='ms'&&metric.status==='unavailable'&&metric.missingReason==='not-exposed-at-this-boundary':Object.hasOwn(event.attributes,'status')&&event.attributes.status===null;
     const valid=JSON.stringify(expectation.eventNames)==='["pi.request.failed"]'&&event.eventName==='pi.request.failed'&&event.source==='pi.native-fetch'&&event.quality.status==='collected'&&event.attributes.layer==='sdk'&&['cancelled','transport-error','fetch-threw'].includes(event.attributes.outcome)&&unavailable&&!missing.length;
     if(valid)Object.assign(row.fieldLimitations[index],{status:'not-exposed-at-failure-boundary',collected:false,rawValue:null,evidenceRefs:[ref],authority:fieldAuthority.eventCatalogs[point.id],missingReason:reason,rawReason:event.attributes.reason??null});
     else missing.push('limitation-evidence:'+limit.field);
     continue;
    }
    if(point.id==='desktop-stream.terminal'&&limit.field==='rangeEnd'&&limit.kind==='not-emitted-at-terminal'){
     const valid=expectation.associationScope==='engine-message-stream'&&event.quality.status==='collected'&&event.attributes?.terminal===true&&!event.measurements.some(m=>m.name==='rangeEnd')&&!Object.hasOwn(event.attributes,'rangeEnd')&&!missing.length;
     if(valid)Object.assign(row.fieldLimitations[index],{status:'not-emitted-at-terminal',collected:false,rawValue:null,evidenceRefs:[ref],authority:null,semanticBoundary:'completion-and-message-identity-not-text-range'});
     else missing.push('limitation-evidence:'+limit.field);
     continue;
    }
    const valid=point.id==='engine-pi-request-structure'&&limit.field==='cacheWarmth'&&limit.kind==='provider-internal-unobservable'&&limit.rawValue==='unknown'
     &&JSON.stringify(point.attributes.cacheWarmth.values)==='["unknown"]'&&fieldAuthority?.verified===true&&event.buildId===fieldAuthority.buildId
     &&event.quality.status==='collected'&&event.attributes?.cacheWarmth==='unknown'&&/^[a-f0-9]{64}$/.test(event.attributes?.toolsetFingerprint??'')
     &&point.attributes.modelTransition.values.includes(event.attributes?.modelTransition)&&!missing.length;
    if(valid)Object.assign(row.fieldLimitations[index],{status:'unobservable',rawValue:'unknown',evidenceRefs:[ref]});
    else missing.push('limitation-evidence:'+limit.field);
   }
   row.samples.push({ref,status:missing.length?'partial':'collected',fields:present,missingFields:missing,missingReasons:Object.fromEntries(missing.map(field=>{const metric=event.measurements.find(m=>m.name===field);return [field,metric?.missingReason??metric?.status??'field-not-present'];}))});
   if(missing.length)continue;
   row.fields=present;row.refs.push(ref);
  }
  // One complete legal event is a witness; fields from distinct samples never combine.
  // Null first samples remain visible without overriding another complete sample.
  if(['collected','partial'].includes(d.status)){
   const incomplete=row.samples.some(s=>s.status==='partial');
   row.status=d.status==='partial'?'partial':row.refs.length?'collected':incomplete?'partial':'missing';
   row.reason=d.status==='partial'?(d.reason??'source-observation-partial'):row.refs.length?null:incomplete?'required-sdk-field-missing':d.reason??'no-valid-sdk-witness';
  }
  collection.push(row);
 }
 return {driverActionId:action.driverActionId,kind:action.kind,business,trigger:{observed:action.triggerObserved,proven:triggerProof},collection,
  analyzability:{complete:gaps.length===0,realClient:action.tier==='real-client'&&[...tiers].some(t=>['real-path','package','platform'].includes(t))&&[...tiers].every(t=>['real-client','real-path','package','platform'].includes(t)),evidenceTiers:[...tiers],gaps},evidenceRefs:verified,identity,provenIdentity:[...proven],provenSteps,lifecycle:action.lifecycle??[]};
}
export async function assessJourneyEvidence({root,journey,actions,runId,session,priorSteps=[],applicabilityReceipts=[],applicabilityContext={}}){
 const applicability=await assessSdkApplicability({root,journey,receipts:applicabilityReceipts,runId,session,...applicabilityContext});
 const gaps=applicability.filter(a=>!a.auxiliaryAcceptance).flatMap(a=>a.gaps),steps=[];
 const auxiliaryAcceptance=(journey.id==='desktop-entry'?journey.expectedSdk??[]:[]).filter(isAuxiliaryEntryQuota).map(expected=>{
  const scope=applicability.find(a=>a.pointId===expected.pointId);
  const witnessed=actions.some(a=>a.kind==='quota-refresh'&&a.trigger.proven&&a.business.terminalConfirmed
   &&a.business.productOutcome==='success'&&a.collection.some(c=>c.pointId===expected.pointId&&c.status==='collected'));
  const status=scope?.applicabilityConfirmed&&scope.applicable===false?'unsupported'
   :scope?.applicabilityConfirmed&&witnessed?'collected':'missing';
  return {pointId:expected.pointId,status,gaps:[
   ...(scope?.gaps??[]),
   ...(status==='missing'?[workloadGap('auxiliary-sdk-evidence-unavailable',{pointId:expected.pointId})]:[]),
  ]};
 });
 for(const required of journey.requiredSteps??[]){const matches=[...(required.scope==='run'?priorSteps.filter(s=>s.id===required.id):[]),...actions.flatMap((a,index)=>(a.provenSteps??[]).filter(s=>s.id===required.id).map(s=>({...s,index})))];const count=new Set(matches.map(m=>m.ref.uri+'|'+JSON.stringify(m.ref.locator))).size;const owners=new Set(matches.map(m=>m.ownerId).filter(Boolean)).size;const complete=count>=(required.minCount??1)&&owners>=(required.minOwners??1);steps.push({id:required.id,count,owners,complete,first:matches.length?Math.min(...matches.map(m=>m.index)):null});if(!complete)gaps.push(workloadGap('required-action-not-proven',{stepId:required.id,count,owners}));}
 for(const [before,after]of journey.requiredOrder??[]){const a=steps.find(s=>s.id===before),b=steps.find(s=>s.id===after);if(a?.first==null||b?.first==null||a.first>=b.first)gaps.push(workloadGap('required-action-order-unproven',{before,after}));}
 for(const expected of journey.expectedSdk??[])if(expected.required&&!applicability.some(a=>a.pointId===expected.pointId&&a.applicabilityConfirmed&&a.applicable===false)&&!actions.some(a=>a.collection.some(c=>c.pointId===expected.pointId&&c.status==='collected'))){
  const observedStatuses=[...new Set(actions.flatMap(a=>a.collection).filter(c=>c.pointId===expected.pointId).map(c=>c.status))];
  gaps.push(workloadGap('required-sdk-evidence-unavailable',{pointId:expected.pointId,status:observedStatuses.includes('partial')?'partial':observedStatuses[0]??'missing',observedStatuses}));
 }
 if(journey.requiresClearConfirmation){
  let proof=false;
  for(const action of actions)for(const clear of action.lifecycle.filter(l=>l.phase==='clear-confirm'))for(const ref of clear.evidenceRefs??[]){
   try{const v=await productEvidence(root,ref,runId,session),row=v.selected;
    if(ref.runId===runId&&confirmed(v,ref,['owner-release'])&&row?.released===true&&row.ownerId===clear.ownerId&&row.runId===runId&&row.processInstanceId===action.identity.processInstanceId&&row.requestOnly!==true&&Number.isFinite(row.requestedAt)&&Number.isFinite(row.confirmedAt)&&row.confirmedAt>=row.requestedAt&&typeof row.clockDomain==='string')proof=true;
   }catch{}
  }
  if(!proof)gaps.push(workloadGap('clear-confirmation-missing'));
 }
 const fieldLimitations=(journey.expectedSdk??[]).flatMap(e=>(e.fieldLimitations??[]).map(limit=>{
  const rows=actions.flatMap(a=>a.collection.filter(c=>c.pointId===e.pointId).flatMap(c=>c.fieldLimitations??[])).filter(l=>l.field===limit.field);
  const proof=rows.find(r=>['unobservable','not-emitted-at-terminal','not-exposed-at-failure-boundary'].includes(r.status));
  return {pointId:e.pointId,required:e.required,field:limit.field,...(proof??{status:rows.length&&rows.every(r=>r.status==='disabled')?'disabled':'unconfirmed',collected:false,rawValue:null,reason:limit.reason,evidenceRefs:[],catalogValues:points.get(e.pointId)?.attributes[limit.field]?.values??null})};
 }));
 const capabilityEvidence=(journey.expectedSdk??[]).flatMap(expected=>(expected.coverageFor??[]).map(coverageCapability=>({coverageCapability,sourceCapability:points.get(expected.pointId)?.capability,pointId:expected.pointId,fields:expected.fields,collected:actions.some(a=>a.collection.some(c=>c.pointId===expected.pointId&&c.status==='collected')),notAQuotaTrigger:true})));
 return {journeyId:journey.id,complete:!gaps.length,gaps,steps,applicability,auxiliaryAcceptance,capabilityEvidence,fieldLimitations,orderBasis:'recorded-confirmation-order; no cross-clock timing inferred'};
}

export function isAuxiliaryEntryQuota(expectation){
 return expectation?.pointId==='desktop-quota.refresh-request'&&expectation.required===false&&expectation.auxiliaryAcceptance===true;
}

/** One platform/surface exception, backed by actual read-only IPC and host originals.
 * It is neither an SDK event nor business activity, and cannot disable a collector. */
export async function assessSdkApplicability({root,journey,receipts,runId,session,buildId,scenarioId,authorizedWindows=[],driverUnchanged}){
 if(!Array.isArray(receipts)||receipts.length>8)return [{applicabilityConfirmed:false,applicable:true,gaps:[workloadGap('sdk-applicability-receipt-budget')]}];
 const rows=[],seen=new Set();
 for(const receipt of receipts){
  const expectation=journey.expectedSdk?.find(p=>p.pointId===receipt?.pointId);
  const auxiliaryAcceptance=journey.id==='desktop-entry'&&isAuxiliaryEntryQuota(expectation);
  const row={pointId:receipt?.pointId,required:expectation?.required===true,auxiliaryAcceptance,scope:receipt?.scope,applicable:true,applicabilityConfirmed:false,observationStatus:'missing',triggerObserved:false,collected:false,evidenceRefs:[],identityEvidence:[],gaps:[]};rows.push(row);
  try{
   if(journey.id!=='desktop-entry'||journey.driver!=='desktop'||receipt?.pointId!=='desktop-quota.refresh-request'||receipt.scope!=='windows-desktop-ui'||(!row.required&&!auxiliaryAcceptance)||receipt.required!==true||!['unsupported','available'].includes(receipt.status)||seen.has(receipt.pointId))throw Error('sdk-applicability-not-allowed');seen.add(receipt.pointId);
   if(!buildId||!scenarioId||driverUnchanged!==true||receipt.evidenceRefs?.length!==1||receipt.identityEvidence?.length!==1)throw Error('sdk-applicability-context-unproven');
   const ref=receipt.evidenceRefs[0],ownerRef=receipt.identityEvidence[0];
   if(ref.locator?.kind!=='json'||ref.locator.pointer!==''||ownerRef.locator?.kind!=='json'||ownerRef.locator.pointer!==''||ref.confirmation?.confirmedPointer!=='/confirmed')throw Error('sdk-applicability-locator-invalid');
   const v=await productEvidence(root,ref,runId,session),r=v.selected,owner=(await productEvidence(root,ownerRef,runId,session)).selected;
   const unavailable=receipt.status==='unsupported';
   if(!confirmed(v,ref,['sdk-applicability'])||r.schemaVersion!=='cindy-sdk-applicability-v1'||r.kind!=='sdk-applicability'||r.readStatus!=='returned'||r.api!=='electronAPI.windowBehavior.getMenubarState'||r.surface!=='desktop-ui'||r.pointId!==receipt.pointId||r.platform!=='win32'||r.observed?.available!==!unavailable||typeof r.observed?.enabled!=='boolean'||r.status!==receipt.status||r.reason!==(unavailable?'menubar-api-unavailable-on-this-runtime':null)||receipt.reason!==r.reason)throw Error('sdk-applicability-ipc-unproven');
   if(!Number.isFinite(r.monotonicMs)||r.monotonicMs<0||!/^driver:\d+$/.test(r.clockDomain??'')||!r.captureWindowId||r.windowBefore!==r.captureWindowId||r.windowAfter!==r.captureWindowId)throw Error('sdk-applicability-window-unproven');
   if(owner?.collectorId!=='desktop-continuous'||owner.platform!=='win32'||typeof owner.processInstanceId!=='string'||!owner.processInstanceId||!['runId','buildId','scenarioId','processInstanceId','captureWindowId'].every(k=>r[k]===owner[k])||r.runId!==runId||r.buildId!==buildId||r.scenarioId!==scenarioId)throw Error('sdk-applicability-owner-mismatch');
   if(owner.effectivePolicy?.enabled!==true||owner.effectivePolicy.capabilities?.D04===false||owner.effectivePolicy.modules?.['desktop.menubar']===false)throw Error('sdk-applicability-cannot-hide-disabled');
   if(!authorizedWindows.some(w=>w.identity?.runId===runId&&w.identity.buildId===buildId&&w.identity.scenarioId===scenarioId&&w.captureWindowId===r.captureWindowId&&['frozen','partial'].includes(w.status)))throw Error('sdk-applicability-window-not-authorized');
   Object.assign(row,{applicable:!unavailable,applicabilityConfirmed:true,observationStatus:unavailable?'unsupported':'missing',reason:r.reason,evidenceRefs:[ref],identityEvidence:[ownerRef]});
  }catch(error){row.gaps.push(workloadGap(error.message,{pointId:row.pointId}));}
 }
 return rows;
}
export async function assessWorkloadCleanup(root,receipt,session){
 const gaps=[];
 if(!receipt?.confirmed)gaps.push(workloadGap('cleanup-unconfirmed'));
 if(!receipt?.processInstanceId||!receipt?.ownerId)gaps.push(workloadGap('cleanup-owner-unavailable'));
 if(receipt?.released!==true&&!receipt?.residentReason)gaps.push(workloadGap('release-or-residency-unconfirmed'));
 let proven=false;
 for(const ref of receipt?.evidenceRefs??[]){try{const v=await productEvidence(root,ref,receipt.runId,session),r=v.selected;
  const resident=typeof receipt.residentReason==='string'&&receipt.residentReason.trim().length>0&&r?.residentReason===receipt.residentReason;
  if(confirmed(v,ref,['owner-release','os-exit','legal-residency'])&&r?.runId===receipt.runId&&r?.ownerId===receipt.ownerId&&r?.processInstanceId===receipt.processInstanceId&&r?.requestOnly!==true&&(r.released===true||resident))proven=true;
 }catch(e){gaps.push(workloadGap(e.message));}}
 if(!proven)gaps.push(workloadGap('cleanup-receipt-unproven'));
 return {complete:!gaps.length,gaps,receipt:receipt??null};
}

/** A request to restore is not recovery. Require restoration and a subsequent same-owner terminal. */
export async function assessWorkloadRecovery(root,receipt,runId,session){
 if(receipt?.kind==='process-reopen')return assessProcessReopen(root,receipt,runId,session);
 const gaps=[],restores=[],successes=[];
 for(const ref of receipt?.evidenceRefs??[])try{
  const value=await productEvidence(root,ref,runId,session),row=value.selected;
  if(!receipt.ownerId||!receipt.processInstanceId||row?.runId!==runId||row.ownerId!==receipt.ownerId||row.processInstanceId!==receipt.processInstanceId)continue;
  if(!Number.isFinite(row.monotonicMs)||typeof row.clockDomain!=='string')continue;
  if(confirmed(value,ref,['fault-restored'])&&row.restored===true&&row.requestOnly!==true)restores.push(row);
  let outcome;try{outcome=pointer(value.document,ref.confirmation?.outcomePointer);}catch{}
  if(confirmed(value,ref,['native-terminal','product-terminal'])&&outcome==='success')successes.push(row);
 }catch(error){gaps.push(workloadGap(error.message));}
 const proven=restores.some(r=>successes.some(s=>s.clockDomain===r.clockDomain&&s.monotonicMs>=r.monotonicMs));
 if(!receipt?.confirmed||!proven)gaps.push(workloadGap('recovery-success-unconfirmed'));
 return {complete:!gaps.length,gaps,receipt:receipt??null};
}

/** OS exit + new generation + same owned DB readback is not provider fault recovery. */
async function assessProcessReopen(root,receipt,runId,session){
 const gaps=[],exits=[],successes=[];
 const generation=r=>typeof r?.processInstanceId==='string'&&r.processInstanceId.length>0&&Number.isSafeInteger(r.pid)&&r.pid>0&&typeof r.createdUtc==='string'&&Number.isFinite(Date.parse(r.createdUtc));
 for(const ref of receipt.evidenceRefs??[])try{
  const v=await productEvidence(root,ref,runId,session),row=v.selected;
  if(!receipt.ownerId||!receipt.dataOwnerId||row?.runId!==runId||row.ownerId!==receipt.ownerId||row.dataOwnerId!==receipt.dataOwnerId||row.requestOnly===true||!Number.isFinite(row.monotonicMs)||typeof row.clockDomain!=='string'||!row.clockDomain.startsWith('driver:'))continue;
  if(row.processInstanceId===receipt.oldProcessInstanceId&&confirmed(v,ref,['os-exit'])&&row.native?.exited===true&&generation(row.native))exits.push(row);
  let outcome;try{outcome=pointer(v.document,ref.confirmation?.outcomePointer);}catch{}
  if(row.processInstanceId===receipt.newProcessInstanceId&&confirmed(v,ref,['product-terminal'])&&outcome==='success'&&generation(row.before)&&generation(row.reopened)&&row.reopenedOwner?.id===receipt.dataOwnerId)successes.push(row);
 }catch(error){gaps.push(workloadGap(error.message));}
 const proven=typeof receipt.oldProcessInstanceId==='string'&&typeof receipt.newProcessInstanceId==='string'&&receipt.oldProcessInstanceId!==receipt.newProcessInstanceId&&exits.some(e=>successes.some(s=>s.clockDomain===e.clockDomain&&s.monotonicMs>=e.monotonicMs&&s.before.processInstanceId===e.native.processInstanceId&&s.before.pid===e.native.pid&&s.before.createdUtc===e.native.createdUtc&&s.reopened.processInstanceId!==e.native.processInstanceId));
 if(receipt.confirmed!==true||!proven)gaps.push(workloadGap('process-reopen-unconfirmed'));
 return {complete:!gaps.length,gaps,receipt};
}

/** Frozen byte inventory plus bounded LRU of requested documents. Never cache every SDK body. */
export function createWorkloadEvidenceSession(root,limits={}){
 const cache=new Map(),contents=new Map(),documents=new Map(),cost={files:0,bytesRead:0,cachedBytes:0,records:0,cacheHits:0,failures:0,omittedRecords:0,locatorReads:0,duplicateFiles:0,duplicateRecords:0,uniqueParsedRecords:0,blockCacheHits:0,rawCacheHits:0,sparseStride:128};
 const maxFiles=limits.maxEvidenceFiles??4096,maxBytes=limits.maxEvidenceBytes??268435456,maxCache=limits.maxEvidenceCacheBytes??33554432,maxRecords=limits.maxEvidenceRecords??50000;
 const charge=n=>{if(cost.bytesRead+n>maxBytes)throw Error('evidence-read-byte-budget');cost.bytesRead+=n;};
 const signature=s=>[s.size,s.mtimeMs,s.ino].join(':');
 async function load(uri,kind){
  const base=await realpath(root),file=await realpath(path.resolve(base,uri)),relative=path.relative(base,file);
  if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('evidence-outside-authorized-root');
  const key=file+'|'+kind;
  if(cache.has(key)){cost.cacheHits++;const value=await cache.get(key);if(signature(await stat(file))!==value.signature)throw Error('evidence-changed-after-freeze');return value;}
  if(cache.size>=maxFiles)throw Error('evidence-file-budget');
  const promise=(async()=>{
   const before=await stat(file),hash=createHash('sha256'),offsets=new Map(),inventory={collectionRecords:0,runIds:new Set(),invalidRecords:0},rawChunks=kind==='jsonl'&&before.size<=maxCache?[]:null;let parsedRecords=0,checkpointCount=0;cost.files++;
   if(cost.bytesRead+before.size>maxBytes)throw Error('evidence-read-byte-budget');
   const checkpoint=(line,byteOffset,byteLength)=>{
    checkpointCount++;
    if(cost.records+offsets.size<maxRecords)offsets.set(line,{byteOffset,byteLength});
   };
   const inspect=(line,text,byteOffset,byteLength)=>{
    if(!text.trim())return;
    let doc;try{doc=JSON.parse(text.replace(/^\uFEFF/,''));}catch{inventory.invalidRecords++;return;}
    if(doc?.schemaVersion==='collection-v1'){inventory.collectionRecords++;if(inventory.runIds.size<2)inventory.runIds.add(doc.runId);}
    parsedRecords++;
    if(kind==='json')checkpoint(line,byteOffset,byteLength);
   };
   if(kind==='jsonl'){
    const stream=createReadStream(file);stream.on('data',b=>{hash.update(b);rawChunks?.push(b);});
    for await(const row of collectionLines(stream,4*1024*1024,{offsets:true})){
     // Physical checkpoints include blank/invalid lines; inventory still parses every record.
     if((row.line-1)%128===0)checkpoint(row.line,row.byteOffset,row.byteLength);
     if(row.oversize){inventory.invalidRecords++;continue;}inspect(row.line,row.text,row.byteOffset,row.byteLength);
    }
    charge(before.size);
   }else{
    if(before.size>4*1024*1024)throw Error('evidence-json-memory-budget');
    const bytes=await readFile(file);charge(bytes.length);hash.update(bytes);inspect(0,bytes.toString('utf8'),0,bytes.length);
   }
   const after=await stat(file);if(signature(after)!==signature(before))throw Error('evidence-mutated-during-scan');
   const sha256=hash.digest('hex'),contentKey=sha256+'|'+kind;
   // Keep verified bytes within the existing LRU ceiling. The immediately
   // following SDK index pass must not read every archive a second time.
   if(rawChunks)retain(contentKey+'|raw',{buffer:Buffer.concat(rawChunks),bytes:before.size});
   let content=contents.get(contentKey);
   if(content){cost.duplicateFiles++;cost.duplicateRecords+=parsedRecords;}
   else{
    // Charge retained locators once per verified content, never once per delivery copy.
    // Keep the original path/signature separate even when offsets/documents are shared.
    while(offsets.size>maxRecords-cost.records)offsets.delete(offsets.keys().next().value);
    cost.records+=offsets.size;cost.omittedRecords+=checkpointCount-offsets.size;cost.uniqueParsedRecords+=parsedRecords;
    content={offsets,kind,size:after.size,inventory:{...inventory,runIds:[...inventory.runIds]}};contents.set(contentKey,content);
   }
   return {file,relative,...content,sha256,contentKey,signature:signature(after)};
  })();cache.set(key,promise);return promise;
 }
 const retain=(key,item)=>{
  if(item.bytes>maxCache)return;
  if(documents.has(key)){cost.cachedBytes-=documents.get(key).bytes;documents.delete(key);}
  while(documents.size&&cost.cachedBytes+item.bytes>maxCache){const oldest=documents.keys().next().value;cost.cachedBytes-=documents.get(oldest).bytes;documents.delete(oldest);}
  documents.set(key,item);cost.cachedBytes+=item.bytes;
 };
 const cachedEntry=key=>{const entry=documents.get(key);if(entry){documents.delete(key);documents.set(key,entry);}return entry;};
 async function readDocument(value,line){
  if(signature(await stat(value.file))!==value.signature)throw Error('evidence-changed-after-freeze');
  const key=value.contentKey+'|document|'+line,cached=cachedEntry(key);
  if(cached)return cached.document;
  let bytes;
  if(value.kind==='jsonl'){
   const first=Math.floor((line-1)/128)*128+1,location=value.offsets.get(first);
   if(!location)throw Error('evidence-locator-unavailable-or-record-budget');
   const end=value.offsets.get(first+128)?.byteOffset??Math.min(value.size,location.byteOffset+128*4*1024*1024);
   const blockKey=value.contentKey+'|block|'+first,hit=cachedEntry(blockKey),raw=cachedEntry(value.contentKey+'|raw');
   let block=hit?.buffer;
   if(raw){cost.rawCacheHits++;block=raw.buffer.subarray(location.byteOffset,end);}
   if(block){if(!raw)cost.blockCacheHits++;}
   else if(end-location.byteOffset<=maxCache){
    const length=end-location.byteOffset;charge(length);const fd=await open(value.file,'r');
    try{block=Buffer.alloc(length);const read=await fd.read(block,0,length,location.byteOffset);if(read.bytesRead!==length)throw Error('evidence-changed-after-freeze');}finally{await fd.close();}
    if(signature(await stat(value.file))!==value.signature)throw Error('evidence-changed-after-freeze');
    retain(blockKey,{buffer:block,bytes:block.length});
   }
   if(block){
    let start=0;for(let n=first;n<line;n++){const next=block.indexOf(10,start);if(next<0)throw Error('evidence-locator-unavailable-or-record-budget');start=next+1;}
    const next=block.indexOf(10,start);bytes=block.subarray(start,next<0?block.length:next);
   }else{
    // Unusually large blocks still use a bounded line reader, never a block-sized allocation.
    const stream=createReadStream(value.file,{start:location.byteOffset,end:Math.min(end,value.size)-1});
    async function* charged(){for await(const chunk of stream){charge(chunk.length);yield chunk;}}
    try{for await(const row of collectionLines(charged())){
     if(row.line>128)break;
     if(first+row.line-1===line){if(row.oversize)throw Error('evidence-record-memory-budget');bytes=Buffer.from(row.text);break;}
    }}finally{stream.destroy();}
   }
  }else{
   const location=value.offsets.get(0);if(!location)throw Error('evidence-locator-unavailable-or-record-budget');
   charge(location.byteLength);bytes=await readFile(value.file);
  }
  if(signature(await stat(value.file))!==value.signature)throw Error('evidence-changed-after-freeze');
  if(!bytes?.length||bytes.length>4*1024*1024)throw Error('evidence-locator-unavailable-or-record-budget');
  const document=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));cost.locatorReads++;
  if(value.kind==='json')retain(key,{document,bytes:bytes.length});
  return document;
 }
 return {cost,load,async *records(uri){
  const value=await load(uri,'jsonl'),before=await stat(value.file);if(signature(before)!==value.signature)throw Error('evidence-changed-after-freeze');
  const cached=cachedEntry(value.contentKey+'|raw');if(cached)cost.rawCacheHits++;else charge(before.size);
  const input=cached?(async function*(){yield cached.buffer;})():createReadStream(value.file);
  for await(const row of collectionLines(input))if(!row.oversize&&row.text.trim()){let document;try{document=JSON.parse(row.text.replace(/^\uFEFF/,''));}catch{continue;}yield [row.line,document];}
  if(signature(await stat(value.file))!==value.signature)throw Error('evidence-changed-after-freeze');
 },async resolve(ref){
  if(!ref||typeof ref.uri!=='string'||!/^[a-f0-9]{64}$/.test(ref.sha256)||!['json','jsonl'].includes(ref.locator?.kind))throw Error('invalid-evidence-reference');
  const line=ref.locator.kind==='jsonl'?ref.locator.line:0;if(!Number.isSafeInteger(line)||line<0||(ref.locator.kind==='jsonl'&&line===0))throw Error('physical-jsonl-line-required');
  try{const value=await load(ref.uri,ref.locator.kind);if(value.sha256!==ref.sha256)throw Error('evidence-hash-mismatch');const document=await readDocument(value,line);return {...value,document,selected:pointer(document,ref.locator.pointer),ref};}catch(error){cost.failures++;throw error;}
 },async verifyUnchanged(){for(const promise of cache.values()){const v=await promise.catch(()=>null);if(v&&signature(await stat(v.file))!==v.signature)throw Error('evidence-changed-after-freeze');}}};
}
