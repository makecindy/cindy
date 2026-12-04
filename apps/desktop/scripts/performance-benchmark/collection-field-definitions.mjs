import { collectionFieldDefinitions as generated, collectionReportPolicy } from '../../../../packages/maker-shared/src/performance/generated/report.mjs';
import path from 'node:path';
import { observerMetricInstances } from './collection-observer-accounting.mjs';
import { pointNames } from '../../../../packages/maker-shared/src/performance/generated/sdk.mjs';

// Report-only semantic migrations. The generated expectations remain the authority for
// required/unit/aliases. A related observation never satisfies a differently defined need.
const binding=(pointId,field)=>({pointId,field});
const equivalent=(pointId,field,boundary)=>({kind:'equivalent-point-field',boundary,bindings:[binding(pointId,field)]});
const gap=(reason,boundary,...relatedBindings)=>({kind:'unresolved-semantic-gap',reason,boundary,relatedBindings,bindings:[]});
const resolutions={
 'D05:bytes':gap('node-messageport-native-wire-bytes-not-exposed','Logical estimates/serialized copies are not actual native transport wire bytes'),
 'D05:encode':gap('pure-encode-subinterval-not-exposed','Node MessagePort exposes only synchronous postMessage clone/enqueue duration, not pure encoder time; direction scoped',binding('desktop-db.encode','postMessageSyncMs'),binding('desktop-db.encode','structuredCloneAndEnqueue')),
 'D01:oilpan':gap('whole-renderer-oilpan-scope-not-proven','Opt-in target isolate CppHeap brief used bytes are not all renderer Blink/Oilpan memory',binding('desktop-renderer.heap-probe','embedderHeapUsedSize'),binding('desktop-renderer.resource','oilpan'),binding('desktop-resource.sample','oilpan')),
 'D15:observerCpu':gap('whole-observer-chain-cpu-not-isolated','Dedicated recorder CPU and shared-process scanner interval are separate ledger components, not whole-chain CPU',binding('platform-mobile-cost','observerCpu'),binding('platform-build-observer-cost','observerCpu')),
 'D03:inputDelay':equivalent('desktop-input.handler','durationMs','DOM event timestamp to input handler entry; not rAF/commit/physical display'),
 'D04:setterCount':equivalent('desktop-menubar.native-setters','setters','Native helper cumulative actual setter calls per original helper receipt; not physical repaints; never sum snapshots'),
 'D06:backoff':gap('actual-backoff-endpoints-not-observed','plannedBackoff is the SDK requested delay, not measured waiting',binding('engine-pi-retry','plannedBackoff')),
 'D07:duration':{...equivalent('engine-turn-product-summary','duration','product-turn-v1: one actual Session.send entry to its product terminal; queue enqueue duration is separate'),definitionVersion:'product-turn-v1',relatedBindings:[binding('engine-turn-native-closed','duration'),binding('engine-turn-product-summary','enqueueToTerminalDuration')]},
 'D07:queueDepth':equivalent('engine-queue-batch','depth','Instantaneous items pending in the identified async queue; not maxDepth or per-turn work'),
 'D07:toolCount':{...equivalent('engine-turn-product-summary','toolCount','product-turn-v1: actual unique tool executions in this send; intentions/native tool-use IDs do not prove execution'),definitionVersion:'product-turn-v1',relatedBindings:[binding('engine-turn-native-closed','toolCount')]},
 'D09:cachedTokens':gap('cache-token-scope-not-equivalent','Provider request-total cache tokens cannot be assigned to prompt segments; segment cachedTokens remains explicitly null',binding('engine-pi-request-cache-usage','cachedTokens'),binding('engine-pi-request-segment','cachedTokens'),binding('engine-pi-request-usage','cacheReadTokens'),binding('engine-pi-usage','cacheReadTokens'),binding('engine-turn-native-usage','cacheReadTokens')),
 'D10:duration':gap('reasoning-duration-endpoints-not-observed','Provider event arrival span is not internal reasoning duration; neither is time to first body',binding('engine-pi-request-reasoning-timing','reasoningDuration'),binding('engine-pi-request-reasoning-timing','observedReasoningStreamDuration'),binding('engine-pi-first-body','firstBody'),binding('engine-utility-first-body','firstBody')),
 'D11:chunkCount':equivalent('engine-proxy-request-end','chunkCount','Nonempty Node HTTP data buffers per bound proxy attempt; not SSE events/text deltas; retained unique totals only'),
 'D11:flushCount':equivalent('desktop-stream.store','flushCount','One actual store dispatch of a pending text batch; not deltaCount; retained unique producer/window/sequence increments'),
 'D11:commitCount':equivalent('desktop-stream.commit','commitCount','One Markdown commit per completed parse; not physical display or business-message commits; retained unique increments'),
 'D11:visibilityDelay':gap('physical-visibility-endpoint-unavailable','DOM viewport/commit proxy age is not physical display delay; visibilityDelay retains explicit unsupported null',binding('desktop-stream.dom-proxy','visibilityDelay'),binding('desktop-stream.dom-proxy','durationMs')),
 'D15:observerBytes':gap('observer-total-bytes-not-observed','writtenBytes is a single recorder sink cumulative serialized-byte counter; not all observer I/O/memory; never sum heartbeat/stop snapshots',binding('desktop-collector.heartbeat','writtenBytes'),binding('desktop-collector.stop','writtenBytes')),
 'D15:sampleInterval':gap('observer-global-sampling-interval-not-defined','actualInterval measures successive main resource samples only; no global observer cadence or configured interval is substituted',binding('desktop-resource.main-js','actualInterval')),
};

export const collectionFieldDefinitions=generated.map(def=>{
 const resolution=def.explicitBindings?{kind:'equivalent-point-field',boundary:def.scope,bindings:def.explicitBindings}:resolutions[`${def.capability}:${def.name}`];
 return resolution?{...def,legacyExpectationStatus:def.expectationStatus,resolution,
  expectationStatus:resolution.kind==='equivalent-point-field'?'bound-to-catalog':'semantic-gap',
  bindings:resolution.bindings,pointIds:resolution.bindings.map(b=>b.pointId)}:def;
});

/** Explicit migrations require a current point, its capability, field and unit together.
 * Unmigrated historical aliases keep the existing collection-v1 tolerant reader behavior. */
export function collectionFieldRows(def,fields,catalog,bindings=def.bindings){
 if(def.ledgerSelector)return [];
 if(!def.resolution)return fields.filter(f=>def.sourceCapabilities.includes(f.capability)&&[def.name,...def.aliases].includes(f.name)&&f.unit===def.unit);
 return fields.filter(f=>(bindings??[]).some(b=>{
  const point=catalog.find(p=>p.id===b.pointId),metric=point?.measurements[b.field];
  return (!def.reportContract||bindings!==def.bindings||f.reportContract?.kind===def.reportContract&&f.reportContract?.eligible===true)&&(!def.resolution.definitionVersion||bindings!==def.bindings||f.reportContract?.eligible===true)&&metric?.unit===f.unit&&f.name===b.field&&point.capability===f.capability&&pointNames(point).includes(f.eventName)
   &&(bindings!==def.bindings||f.unit===def.unit);
 }));
}

/** Related values remain separate, bounded locators. No totals, window merging, count
 * inference, or cross-clock subtraction is performed. Every original scope is preserved. */
export function relatedFieldObservations(def,fields,catalog){
 return (def.resolution?.relatedBindings??[]).map(b=>{
  const rows=collectionFieldRows(def,fields,catalog,[b]);
  return {...b,satisfiesRequired:false,aggregation:'none-original-samples-only',samples:rows.reduce((n,r)=>n+r.samples,0),missing:rows.reduce((n,r)=>n+r.missing,0),
   scopeGroups:rows.slice(0,32).map(r=>({eventName:r.eventName,source:r.source,unit:r.unit,processInstanceId:r.processInstanceId,clockDomain:r.clockDomain,
    buildId:r.buildId,route:r.route,tier:r.tier,scenarioId:r.scenarioId,operationWindowId:r.operationWindowId,captureWindowId:r.captureWindowId,
    reportContract:r.reportContract??null,producerId:r.producerId??null,sinkId:r.sinkId??null,samples:r.samples,missing:r.missing,ref:r.last??r.examples[0]??null})),omittedScopeGroups:Math.max(0,rows.length-32)};
 });
}

/** Preserve same-record semantics before aggregate folding. Never manufacture a
 * duration from different rows or let a native receipt inherit product-turn-v1. */
export function fieldReportContract(event,measurement){
 const a=event.attributes??{};
 if(event.eventName==='db.encode')return {kind:'postmessage-'+a.direction+'-v1',direction:a.direction??'legacy-response',boundary:a.boundary??null,
  eligible:measurement.name==='postMessageSyncMs'&&measurement.unit==='ms'&&['request','response'].includes(a.direction)&&a.boundary==='postMessage-sync-serialization-and-enqueue-not-pure-encode'};
 if(event.eventName==='renderer.heap-probe')return {kind:'target-isolate-cppheap-v1',boundary:a.boundary??null,status:a.status??null,
  target:{pid:a.pid??null,webContentsId:a.webContentsId??null,processCreatedAt:a.processCreatedAt??null,targetGeneration:a.targetGeneration??null},
  eligible:measurement.name==='embedderHeapUsedSize'&&measurement.unit==='bytes'&&a.boundary==='cdp-isolate-cppgc-brief-not-all-blink-memory'&&
   (measurement.value===null||a.status==='collected'&&measurement.value>0&&['pid','webContentsId','processCreatedAt','targetGeneration'].every(k=>Number.isFinite(a[k])&&a[k]>0))};
 if(event.eventName!=='turn.product-summary')return null;
 const contract={definitionVersion:a.definitionVersion??null,durationBoundary:a.durationBoundary??null,
  queueDurationBoundary:a.queueDurationBoundary??null,endBoundary:a.endBoundary??null,
  toolCountBoundary:a.toolCountBoundary??null,toolCountCoverage:a.toolCountCoverage??null,eligible:false};
 if(event.source!=='session.product-turn'||a.definitionVersion!=='product-turn-v1'||a.endBoundary!=='product-terminal')return contract;
 if(measurement.name==='duration'){
  const start=event.measurements.filter(m=>m.name==='startMonotonicMs'&&m.unit==='ms'&&m.status==='collected');
  const end=event.measurements.filter(m=>m.name==='endMonotonicMs'&&m.unit==='ms'&&m.status==='collected');
  contract.eligible=a.durationBoundary==='session-send-entry-to-product-terminal'&&(measurement.value===null||
   start.length===1&&end.length===1&&Number.isFinite(start[0].value)&&Number.isFinite(end[0].value)&&end[0].value>=start[0].value&&Math.abs(end[0].value-start[0].value-measurement.value)<1e-6);
 }else if(measurement.name==='toolCount')contract.eligible=a.toolCountBoundary==='actual-execution-unique-id'&&
  (measurement.value===null||a.toolCountCoverage==='complete'&&Number.isSafeInteger(measurement.value)&&measurement.value>=0);
 return contract;
}


const stateOf=instances=>instances.some(i=>i.status==='incomplete'||i.status==='error')?'incomplete':instances.some(i=>i.status==='applicability-unknown')?'applicability-unknown':instances.some(i=>i.status==='pending-output-receipt')?'pending-output-receipt':instances.some(i=>i.status==='satisfied')?'satisfied':'not-applicable';
const rowScope=r=>({producerId:r.producerId,sinkId:r.sinkId,processInstanceId:r.processInstanceId,clockDomain:r.clockDomain,buildId:r.buildId,scenarioId:r.scenarioId,operationWindowId:r.operationWindowId,captureWindowId:r.captureWindowId,tier:r.tier,reportContract:r.reportContract});
const rowInstance=r=>({scope:rowScope(r),unit:r.unit,status:r.errorSamples?'error':r.samples?'satisfied':'incomplete',samples:r.samples,missing:r.missing,executionErrors:r.errorSamples??0,reason:r.errorSamples?'executed-observation-error':r.samples?null:r.examples[0]?.missingReason??'no-valid-sample',refs:[r.first??r.examples[0],r.last].filter(Boolean)});

/** Policy v2 changes report requirements, never raw wire meanings or execution outcomes.
 * Every declared group has explicit instance-level evidence; unrelated fields cannot satisfy it. */
function platformExclusion(field,catalog,target) {
 if (!target || !field.pointIds?.length) return null;
 // Only these registered platform-specific producers have been reviewed for this policy.
 const reviewed={'platform.mobile.sample':['ios','android'],'desktop-menubar.native-setters':['darwin']};
 const platforms=new Set();
 for(const id of field.pointIds){
  const allowed=reviewed[id],point=catalog.find(p=>p.id===id);
  if(!Array.isArray(allowed) || !point?.platforms?.length || point.platforms.some(os=>!allowed.includes(os)))return null;
  for(const os of point.platforms)platforms.add(os);
 }
 if(platforms.has(target.platform))return null;
 return {status:'not-applicable',reason:'registered-producer-platform-outside-measured-target',
  scope:{platform:target.platform,registeredPlatforms:[...platforms].sort(),pointIds:field.pointIds,
   manifest:target.manifest,sha256:target.manifestSha256,buildId:target.buildId,runId:target.runId}};
}

export function applyMetricPolicy(index,catalog){
 for(const f of index.fieldChecks){
  if(!f.reportExpectation)continue;
  f.policyVersion=collectionReportPolicy.version;
  const rows=collectionFieldRows(f,index.fields,catalog);
  const rawRows=index.fields.filter(r=>f.sourceCapabilities.includes(r.capability)&&[f.name,...f.aliases].includes(r.name)&&r.unit===f.unit);
  f.executionErrors=rawRows.reduce((n,r)=>n+(r.errorSamples??0),0);
  if(!f.required){f.requiredSatisfied=null;f.acceptanceStatus=f.executionErrors?'optional-error':f.collected?'optional-observed':'optional-missing';continue;}
  let instances;
  const outsidePlatform=!rows.length && !f.executionErrors ? platformExclusion(f,catalog,index.measuredTarget) : null;
  const inScope=index.capabilities.find(c=>c.capability===f.capability)?.required!==false;
  // D15 scanner accounting remains applicable even to a build-only scan.
  if(!inScope&&!f.ledgerSelector)instances=[{status:'not-applicable',reason:'capability-outside-requested-report-scope'}];
  else if(f.disabled)instances=[{status:'not-applicable',reason:'disabled-by-validated-policy'}];
  else if(outsidePlatform){instances=[outsidePlatform];f.platformApplicability=outsidePlatform;f.missingReason=outsidePlatform.reason;}
  else if(f.ledgerSelector)instances=observerMetricInstances(index,f.ledgerSelector);
  else if(f.reportContract==='target-isolate-cppheap-v1'){
   const receipts=index.manifests.filter(m=>m.rendererHeapProbe);
   instances=receipts.map(m=>{
    const scope={manifest:m.file,sha256:m.sha256,buildId:m.buildId,processInstanceId:m.processInstanceId},p=m.rendererHeapProbe;
    if(p.enabled===false&&(p.requested===false||p.requested===true))return {scope,status:'not-applicable',reason:p.requested?'probe-disabled-by-host-policy':'probe-not-requested'};
    if(p.enabled!==true||p.requested!==true)return {scope,status:'incomplete',reason:'invalid-probe-applicability-receipt'};
    const matches=rows.filter(r=>r.buildId===m.buildId&&[r.first,r.last,...r.examples].filter(Boolean).some(ref=>path.posix.dirname(ref.file.replaceAll('\\','/'))===path.posix.dirname(m.file.replaceAll('\\','/'))));
    const errors=matches.reduce((n,r)=>n+(r.errorSamples??0),0);
    const supported=matches.filter(r=>r.samples>0),unsupported=matches.length>0&&matches.every(r=>r.reportContract?.status==='unsupported-field'&&r.missing>0);
    return {scope,status:errors?'error':supported.length?'satisfied':unsupported?'not-applicable':'incomplete',reason:errors?'probe-executed-error':supported.length?null:unsupported?'cdp-field-not-supported':'enabled-probe-missing-valid-target-sample',executionErrors:errors,rows:matches.map(rowInstance)};
   });
   if(!instances.length)instances=[{status:'incomplete',reason:'probe-applicability-receipt-missing'}];
  }else{
   const dbExercised=f.metricGroup==='postmessage-sync'&&Object.keys(index.events).some(k=>k.startsWith('D05:db.'));
   instances=rows.length?rows.map(rowInstance):[{status:dbExercised||f.applicable===true?'incomplete':'applicability-unknown',reason:f.missingReason??'required-field-not-collected'}];
  }
  f.instances=instances;f.instanceRequirement=f.metricGroup?'all-applicable-new-scope-instances':'legacy-any-exact-equivalent-sample';
  f.acceptanceStatus=!f.metricGroup&&inScope&&!f.disabled&&f.collected?(f.executionErrors?'incomplete':'satisfied'):stateOf(instances);f.requiredSatisfied=f.acceptanceStatus==='satisfied'?true:f.acceptanceStatus==='not-applicable'?null:false;
  f.applicable=f.acceptanceStatus==='not-applicable'?false:f.acceptanceStatus==='applicability-unknown'?null:true;
  f.executionErrors=Math.max(f.executionErrors,instances.reduce((n,i)=>n+(i.executionErrors??(i.status==='error'?1:0)),0));
  if(f.metricGroup){
   f.collected=instances.some(i=>i.status==='satisfied');f.evidenceStatus=f.acceptanceStatus;
   f.missingReason=f.acceptanceStatus==='satisfied'?null:instances.find(i=>i.reason)?.reason??f.acceptanceStatus;
   if(f.ledgerSelector)f.evidencePointer=f.ledgerSelector==='sampler-intervals-v1'?'/samplerIntervals':'/observerCostLedger/components';
  }
 }
 index.metricPolicy=metricPolicySummary(index.fieldChecks);
 index.metricPolicy.finalValidation={file:'collection-cost.json',pointer:'/metricPolicyValidation',required:'Verify same runId and exact collection.json/html hashes before accepting output-cost instances'};
}

export function metricPolicySummary(fields){
 const declared=fields.filter(f=>f.reportExpectation),required=declared.filter(f=>f.required),replaced=declared.filter(f=>f.policyStatus==='deprecated-replaced'),optional=declared.filter(f=>f.policyStatus==='optional-deferred');
 return {version:collectionReportPolicy.version,definitionCounts:{declared:declared.length,required:required.length,deprecatedReplaced:replaced.length,optionalDeferred:optional.length,newGroups:new Set(declared.map(f=>f.metricGroup).filter(Boolean)).size},
  requirementCounts:{applicable:required.filter(f=>!['not-applicable','applicability-unknown'].includes(f.acceptanceStatus)).length,applicabilityUnknown:required.filter(f=>f.acceptanceStatus==='applicability-unknown').length,satisfied:required.filter(f=>f.requiredSatisfied===true).length,notApplicable:required.filter(f=>f.acceptanceStatus==='not-applicable').length,incomplete:required.filter(f=>f.acceptanceStatus==='incomplete').length,pendingOutputReceipt:required.filter(f=>f.acceptanceStatus==='pending-output-receipt').length},
  requiredExecutionErrors:required.reduce((n,f)=>n+(f.executionErrors??0),0),
  optionalExecutionErrors:declared.filter(f=>!f.required).reduce((n,f)=>n+(f.executionErrors??0),0),
  requiredDefinitionsSatisfied:required.every(f=>f.requiredSatisfied===true||f.acceptanceStatus==='not-applicable'),
  notAProductOutcome:true,wholeObserverChainComplete:false};
}

/** Called by the actual writer after measuring output once. This final validation is
 * stored in its existing cost sidecar; collection.json is never rewritten recursively. */
export function finalizeMetricPolicy(index,outputCost){
 const checks=index.fieldChecks.filter(f=>f.reportExpectation).map(f=>{
  if(!f.ledgerSelector)return {capability:f.capability,name:f.name,...(f.platformApplicability?{platformApplicability:f.platformApplicability}:{}),reportExpectation:true,required:f.required,policyStatus:f.policyStatus,metricGroup:f.metricGroup,instanceRequirement:f.instanceRequirement??null,requiredSatisfied:f.requiredSatisfied,acceptanceStatus:f.acceptanceStatus,executionErrors:f.executionErrors};
  const instances=observerMetricInstances(index,f.ledgerSelector,outputCost),status=stateOf(instances);
  return {capability:f.capability,name:f.name,reportExpectation:true,required:f.required,metricGroup:f.metricGroup,instanceRequirement:'all-applicable-new-scope-instances',requiredSatisfied:status==='satisfied'?true:status==='not-applicable'?null:false,acceptanceStatus:status,instances,executionErrors:instances.filter(i=>i.status==='error').length};
 });
 return {...metricPolicySummary(checks),runId:index.runId,indexFiles:outputCost.files,fieldChecks:checks,
  integrity:{rawSchemaValid:index.files.every(f=>f.state==='scanned'&&!f.invalid),aggregationComplete:index.aggregation.complete,unexplainedLoss:index.lossEvidence.positiveCounters>0,collectionIssuesByKind:index.collectionIssuesByKind},
  scope:'Versioned metric requirements only; collection integrity, product execution, cleanup and provenance remain separate hard gates'};
}
