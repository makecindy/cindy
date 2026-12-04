import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { readFile, writeFile, realpath, mkdir, mkdtemp, appendFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { validatePerformanceObservation } from '../../../../packages/maker-shared/src/performance/generated/observation.mjs';
import { performanceCatalog } from '../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
import { pointNames } from '../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
import { collectionEnabled } from '../../../../packages/maker-shared/src/performance/generated/config.mjs';
import { collectionFieldDefinitions, collectionFieldRows, relatedFieldObservations, fieldReportContract, applyMetricPolicy, finalizeMetricPolicy } from './collection-field-definitions.mjs';
import { recordProducerRange, verifyCollectionContinuity } from './collection-continuity.mjs';
import { collectionLines } from './collection-lines.mjs';
import { readObserverAccounting, observerSamplerIntervals, observerCostLedger, samplerEvidence } from './collection-observer-accounting.mjs';
import { incrementCounts } from './collection-increment-counts.mjs';
import { gzipSync } from 'node:zlib';
import { measurementPartitions } from './collection-measurement-partitions.mjs';

export const collectionContract = { schemaVersion: 'collection-v1', sourceImplemented: true, packageIncluded: null,
  packageMissingReason: 'Requires a receipt from the actual running build; source availability is not package proof' };
const ids = Array.from({ length: 15 }, (_, i) => 'D' + String(i + 1).padStart(2, '0'));
const definitionsByName=new Map(performanceCatalog.flatMap(p=>pointNames(p).map(name=>[name,p])));
const validPolicy=p=>p?.schemaVersion==='collection-policy-v1'&&typeof p.enabled==='boolean'&&p.capabilities&&p.modules&&typeof p.capabilities==='object'&&typeof p.modules==='object'&&Object.values(p.capabilities).every(v=>typeof v==='boolean')&&Object.values(p.modules).every(v=>typeof v==='boolean');
const escape = value => String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');

// Only a frozen detector from the same verified candidate can attest to its OS.
export function verifiedDesktopTarget(target,runId,registered,manifests) {
  if (target?.kind!=='local-desktop-package' || target.runId!==runId ||
      !['win32','darwin','linux'].includes(target.platform) || !/^[a-f0-9]{64}$/.test(target.buildId??'') ||
      !/^[a-f0-9]{64}$/.test(target.officialBuildInfoSha256??'')) return null;
  const paths=new Set(registered.map(f=>path.normalize(f)));
  const receipts=manifests.filter(m=>paths.has(path.normalize(m.file)) &&
    m.collectorId==='desktop-continuous' && m.packageIncluded===true);
  if (!receipts.length || receipts.some(m=>m.runId!==runId || m.buildId!==target.buildId || m.platform!==target.platform || !/^[a-f0-9]{64}$/.test(m.sha256??''))) return null;
  const {file,sha256}=receipts[0];
  return {...target,manifest:file,manifestSha256:sha256};
}

/** Full JSONL scan. Keep bounded examples, exact counters, and source line locators. */
export async function scanObservationFiles({ raw, files, runId, operationIds, authorizedScopes, collectionTarget, accountingWindows, frozenTargetManifests=[], policies=[], required = ids, maxSeries=4096, catalog=performanceCatalog, attributePartition, operationPartition, incrementPartition, measurementPartition, measurementExamples=8 }) {
  const cpu = process.cpuUsage(), started = performance.now();
  let collectorManifestReadBytes=0;
  const result = { schemaVersion:'collection-v1', runId, files:[], fields:[], issues:[], issueCount:0,
    capabilities:ids.map(capability=>({capability,required:required.includes(capability),applicable:null,triggered:false,
      supported:null,collected:false,attributed:false,records:0,tiers:{},packageIncluded:null,missingReason:'no-runtime-receipt'})) };
  const samplerInventory=samplerEvidence(maxSeries);
  const fields = new Map(), clocks = new Map(), sequences = new Map(), operationClocks = new Map(), attributes = new Map(),producerRanges=new Map();
  incrementPartition??=incrementCounts(null,maxSeries);
  result.events={};result.manifests=[];result.collectionIssuesByKind={};
  result.attributePartitions=[];
  // A rejected cumulative-budget spill cannot recover while this map remains full.
  let attributePartitionExhausted=false;
  result.timestampOrder={gcStartTimeInversions:0,otherInversions:0};
  result.lossEvidence={positiveCounters:0,examples:[]};
  result.catalog={unknownEvents:0,retiredEvents:0,unknownAttributes:0,unknownMeasurements:0,invalidUnits:0,examples:[]};
  const lookup=catalog===performanceCatalog?definitionsByName:new Map(catalog.flatMap(p=>pointNames(p).map(name=>[name,p])));
  result.effectivePolicies=[];result.policyReceipts={records:0,unique:0,omitted:0,complete:true};
  const policyKeys=new Set();
  const retainPolicy=p=>{
    if(!validPolicy(p))return;
    result.policyReceipts.records++;
    const normalized={schemaVersion:p.schemaVersion,enabled:p.enabled,capabilities:Object.fromEntries(Object.entries(p.capabilities).sort()),modules:Object.fromEntries(Object.entries(p.modules).sort()),invalidOverrides:p.invalidOverrides??0};
    const key=JSON.stringify(normalized);if(policyKeys.has(key))return;
    if(policyKeys.size>=128){result.policyReceipts.omitted++;result.policyReceipts.complete=false;return;}
    policyKeys.add(key);result.policyReceipts.unique++;result.effectivePolicies.push(normalized);
  };
  policies.forEach(retainPolicy);
  result.aggregation={maxSeries,omittedMeasurements:0,omittedAttributes:0,omittedOperationClocks:0,omittedEventNames:0,complete:true};
  const issue = item => { result.issueCount++;result.collectionIssuesByKind[item.kind]=(result.collectionIssuesByKind[item.kind]??0)+1; if(result.issues.length<200)result.issues.push(item); };
  const base = await realpath(raw);
  const manifests=new Map();
  for(const directory of new Set(files.map(f=>path.dirname(f)))) {
    const file=path.join(directory,'collector-manifest.json');
    try {
      const resolved=await realpath(path.resolve(base,file)),relative=path.relative(base,resolved);
      if(relative.startsWith('..')||path.isAbsolute(relative))continue;
      const bytes=await readFile(resolved);collectorManifestReadBytes+=bytes.length;
      const manifest=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
      if(manifest.schemaVersion!=='collection-v1'||!Array.isArray(manifest.capabilities))continue;
      if(manifest.runId&&manifest.runId!==runId){issue({file,kind:'manifest-run-mismatch'});continue;}
      const receipt={file,runId:manifest.runId??null,sha256:createHash('sha256').update(bytes).digest('hex'),collectorId:manifest.collectorId,
        rendererHeapProbe:manifest.rendererHeapProbe??null,buildId:manifest.buildId??null,platform:manifest.platform,packageIncluded:manifest.packageIncluded??null,
        processInstanceId:manifest.processInstanceId??null,capabilities:manifest.capabilities.filter(c=>ids.includes(c.capability)).map(c=>({capability:c.capability,supported:c.supported??null,missingReason:c.missingReason??null}))};
      result.manifests.push(receipt);if(receipt.processInstanceId)manifests.set(receipt.processInstanceId,receipt);
      retainPolicy(manifest.effectivePolicy);
    }catch(error){if(error.code!=='ENOENT')issue({file,kind:'manifest-unreadable'});}
  }
  result.measuredTarget = verifiedDesktopTarget(collectionTarget,runId,frozenTargetManifests,result.manifests);
  for(const file of [...new Set(files)].sort()) {
    // Rotating windows need a producer continuity manifest before cross-file order can be asserted.
    clocks.clear();sequences.clear();
    const ledger={file,records:0,observationRecords:0,invalid:0,bytes:0,state:'scanned'};
    result.files.push(ledger);
    try {
      const absolute=await realpath(path.resolve(base,file)), rel=path.relative(base,absolute);
      if(rel.startsWith('..') || path.isAbsolute(rel))throw Error('outside-raw-root');
      if(!/\.(jsonl|ndjson)$/i.test(file)){ledger.state='unsupported-format';ledger.missingReason='observation reader requires JSONL/NDJSON';continue;}
      const hash=createHash('sha256');
      const input=createReadStream(absolute); input.on('data',chunk=>{ledger.bytes+=chunk.length;hash.update(chunk);});
      const lines=collectionLines(input);
      try { for await(const {text,line,oversize} of lines) {
        if(oversize){ledger.records++;ledger.invalid++;ledger.omittedOversizeRecords=(ledger.omittedOversizeRecords??0)+1;issue({file,line,kind:'record-memory-budget',missingReason:'record-exceeds-4MiB; content-not-processed'});continue;}
        if(!text.trim())continue;ledger.records++;
        let event;
        try { event=JSON.parse(text.replace(/^\uFEFF/,'')); } catch { ledger.invalid++;issue({file,line,kind:'invalid-json'});continue; }
        const embeddedPolicy=validPolicy(event)?event:event?.args?.find?.(validPolicy);
        if(embeddedPolicy){retainPolicy(embeddedPolicy);continue;}
        // Existing mobile diagnostic wrapper is also a valid transport for a full envelope.
        if(event?.schemaVersion!=='collection-v1') event=event?.args?.find?.(x=>x?.schemaVersion==='collection-v1');
        if(!event)continue;
        ledger.observationRecords++;
        const errors=validatePerformanceObservation(event);
        if(errors.length){ledger.invalid++;issue({file,line,kind:'invalid-event',errors});continue;}
        const definition=lookup.get(event.eventName);
        const metadata=(kind,name)=>{result.catalog[kind]++;if(result.catalog.examples.length<50)result.catalog.examples.push({file,line,kind,eventName:event.eventName,name});};
        if(!definition)metadata('unknownEvents');
        else {
          if(definition.lifecycle.removed||definition.lifecycle.deprecated)metadata('retiredEvents');
          for(const name of Object.keys(event.attributes??{}))if(!definition.attributes[name])metadata('unknownAttributes',name);
          for(const m of event.measurements){if(!definition.measurements[m.name])metadata('unknownMeasurements',m.name);else if(definition.measurements[m.name].unit!==m.unit)metadata('invalidUnits',m.name);}
        }
        if(event.attributes?.sinkId)ledger.hasRecorderSink=true;
        const viteEvent=event.source==='vite-plugin'&&event.capability==='D14';
        ledger.viteBuildOnly=(ledger.viteBuildOnly??true)&&viteEvent;
        const cap=result.capabilities.find(c=>c.capability===event.capability);
        if(event.runId && event.runId!==runId){issue({file,line,kind:'run-mismatch'});continue;}
        if(authorizedScopes&&event.attributes?.operationWindowId&&!authorizedScopes.some(s=>s.runId===event.runId&&s.buildId===event.buildId&&s.scenarioId===event.scenarioId&&s.operationWindowId===event.attributes.operationWindowId)){
          issue({file,line,kind:'unauthorized-event-scope'});continue;
        }
        cap.applicable=true;cap.triggered=true;cap.records++;cap.tiers[event.quality.tier]=(cap.tiers[event.quality.tier]??0)+1;
        await incrementPartition.add(event,file,line);
        for(const m of event.measurements){
          if(m.value>0&&((event.eventName==='renderer.heartbeat'&&m.name==='count')||(/^collector\.(heartbeat|stop)$/.test(event.eventName)&&['dropped','parentDropped','parentInvalid','sdkInvalid','sdkUnknown','evictedBytes'].includes(m.name)))){
            ledger.positiveLossCounters=(ledger.positiveLossCounters??0)+1;
            // Exact, constant-size proof for this ring member; display examples
            // may already be exhausted by earlier files or captures.
            if(m.name==='evictedBytes' && Number.isSafeInteger(m.value) && m.status==='collected' && m.unit==='bytes' &&
              event.source==='desktop.recorder' && event.processInstanceId===event.attributes?.writerId &&
              event.attributes?.producerId==='recorder:'+event.processInstanceId && event.clockDomain===event.attributes.producerId){
              const summary=ledger.recorderEvictions??={writerId:event.processInstanceId,count:0,maxBytes:0};
              if(summary.writerId!==event.processInstanceId)summary.writerId=null;
              summary.count++;
              summary.maxBytes=Math.max(summary.maxBytes,m.value);
            }
            result.lossEvidence.positiveCounters++;if(result.lossEvidence.examples.length<32)result.lossEvidence.examples.push({file,line,eventName:event.eventName,measurement:m.name,value:m.value});
          }
        }
        if(event.eventName==='collection.start')result.manifests.push({file,line,buildId:event.buildId??event.attributes?.buildId??null,
          packageIncluded:event.attributes?.packageIncluded??null,processInstanceId:event.processInstanceId,tier:event.quality.tier});
        if(['package','platform'].includes(event.quality.tier) && event.buildId)cap.packageIncluded=true;
        const manifest=manifests.get(event.processInstanceId);
        if(manifest?.capabilities.some(c=>c.capability===event.capability)&&event.quality.tier!=='fixture')cap.packageIncluded=manifest.packageIncluded;
        const eventKey=event.capability+':'+event.eventName;
        if(eventKey in result.events || Object.keys(result.events).length<maxSeries)result.events[eventKey]=(result.events[eventKey]??0)+1;
        else {result.aggregation.omittedEventNames++;result.aggregation.complete=false;}
        const hasValue=event.measurements.some(m=>m.status==='collected' && m.value!==null);
        cap.collected ||= hasValue;cap.supported=event.quality.status==='unsupported'?cap.supported??false:true;
        const unknownScope=event.attributes?.operationWindowId==='unattributed';
        if(unknownScope)issue({file,line,kind:'operation-window-unattributed'});
        const attributed=Boolean(!unknownScope && event.runId===runId && event.operationId && (!operationIds || operationIds.includes(event.operationId)));
        cap.attributed ||= attributed;
        for(const [name,value] of Object.entries(event.attributes??{})) {
          // Producer-specific attributes are not presumed privacy-safe; retain only this fact allowlist.
          if(!definition?.attributes[name]&&!/^(operationWindowId|captureWindowId|lateFromWindow|phase|state|reason|exitCode|exitReason|lastExitReason|lastExitUnixMs|effectiveReasoning|requestedReasoning|selection|wire|httpStatus|errorClass|layer|boundary|compression|encoding|imageOrigin|systemCacheHit|cacheRetention|markerPresent|segmentLimitReached|traversalComplete|nativePackageIncluded|nativeBuildId|nativeAvailable|ioAccounting)$/.test(name))continue;
          const field=definition?.attributes[name];
          if(field&&value!==null&&(typeof value!==field.type||typeof value==='string'&&value.length>(field.maxLength??256)||field.privacy==='hashed'&&!/^[a-f0-9]{64}$/i.test(value)||field.values&&!field.values.includes(value)))continue;
          const key=JSON.stringify([event.capability,event.eventName,name,event.processInstanceId,event.route,event.quality.tier,event.scenarioId,event.attributes?.operationWindowId,event.attributes?.captureWindowId]);
          if(!attributes.has(key)&&attributes.size>=maxSeries){
            if(attributePartition&&!attributePartitionExhausted){const receipt=await attributePartition([...attributes.values()]);if(receipt){result.attributePartitions.push(receipt);attributes.clear();}else attributePartitionExhausted=true;}
            if(attributes.size>=maxSeries){result.aggregation.omittedAttributes++;result.aggregation.complete=false;continue;}
          }
          let row=attributes.get(key);if(!row){row={capability:event.capability,eventName:event.eventName,name,processInstanceId:event.processInstanceId,route:event.route??null,tier:event.quality.tier,scenarioId:event.scenarioId??null,operationWindowId:event.attributes?.operationWindowId??null,captureWindowId:event.attributes?.captureWindowId??null,records:0,examples:[]};attributes.set(key,row);}
          row.records++;if(row.examples.length<8)row.examples.push({file,line,pointer:'/attributes/'+name,value,operationId:event.operationId??null,attemptId:event.attemptId??null});
          if(value!==null && !['unknown','unsupported','unavailable'].includes(value)){cap.collected=true;cap.attributeRecords=(cap.attributeRecords??0)+1;}
        }
        cap.missingReason=cap.collected?null:event.quality.missingReason??'no-collected-value';
        if(event.operationId && operationIds && !operationIds.includes(event.operationId))issue({file,line,kind:'unknown-operation'});
        if(event.operationId){
          if(operationPartition)await operationPartition.add([event.operationId,event.clockDomain,event.wallClockAnchor.uncertaintyMs===null,file,line]);
          else {const prior=operationClocks.get(event.operationId);if(prior && prior!==event.clockDomain && event.wallClockAnchor.uncertaintyMs===null)issue({file,line,kind:'uncalibrated-cross-domain-operation'});if(prior||operationClocks.size<maxSeries)operationClocks.set(event.operationId,event.clockDomain);else{result.aggregation.omittedOperationClocks++;result.aggregation.complete=false;}}
        }
        if(event.quality.dropped){ledger.positiveLossCounters=(ledger.positiveLossCounters??0)+1;issue({file,line,kind:'dropped',count:event.quality.dropped});}
        const producer=event.sequenceScope??event.attributes?.producerId;
        recordProducerRange(producerRanges,file,event,maxSeries);
        const key=JSON.stringify([event.clockDomain,producer]);
        if(producer && (clocks.has(key)||clocks.size<maxSeries)){
          if(event.monotonicMs<(clocks.get(key)??-Infinity)){issue({file,line,kind:'producer-timestamp-out-of-order'});result.timestampOrder[event.eventName==='main.gc'?'gcStartTimeInversions':'otherInversions']++;}
          clocks.set(key,event.monotonicMs);
          if(event.sequence!==undefined){const previous=sequences.get(key);if(previous!==undefined && event.sequence!==previous+1){ledger.sequenceGap=true;issue({file,line,kind:'sequence-gap',sequenceScope:producer,previous,current:event.sequence});}sequences.set(key,event.sequence);}
        }else if(event.sequence!==undefined)issue({file,line,kind:producer?'producer-series-limit':'sequence-scope-unknown'});
        if(event.wallClockAnchor.uncertaintyMs===null)issue({file,line,kind:'clock-uncertainty-unknown'});
        if(samplerInventory.accepts(event))samplerInventory.add(event,{file,line,pointer:''},createHash('sha256').update(text).digest('hex'));
        for(const [i,m] of event.measurements.entries()) {
          // Never combine unlike units, roles, routes, builds, tiers or clock domains.
          const measuredProcess=event.attributes?.observedProcessInstanceId??event.processInstanceId;
          const reportContract=fieldReportContract(event,m),producerId=event.attributes?.producerId??event.sequenceScope??null,sinkId=event.attributes?.sinkId??null;
          const fieldKey=JSON.stringify([producerId,sinkId,reportContract,event.capability,event.eventName,event.source,m.name,m.unit,measuredProcess,event.clockDomain,event.route,event.buildId,event.quality.tier,event.scenarioId,event.attributes?.operationWindowId,event.attributes?.captureWindowId]);
          if(!fields.has(fieldKey)&&fields.size>=maxSeries){
            if(measurementPartition && await measurementPartition.spill(fields))fields.clear();
            else {result.aggregation.omittedMeasurements++;result.aggregation.complete=false;continue;}
          }
          let f=fields.get(fieldKey);
          if(!f){f={producerId,sinkId,reportContract,capability:event.capability,eventName:event.eventName,source:event.source,name:m.name,unit:m.unit,processInstanceId:measuredProcess,
            clockDomain:event.clockDomain,route:event.route??null,platform:event.platform??null,buildId:event.buildId??null,tier:event.quality.tier,
            scenarioId:event.scenarioId??null,operationWindowId:event.attributes?.operationWindowId??null,captureWindowId:event.attributes?.captureWindowId??null,
            samples:0,missing:0,errorSamples:0,attributedSamples:0,first:null,last:null,min:null,max:null,examples:[]};fields.set(fieldKey,f);}
          const ref={file,line,pointer:'/measurements/'+i,value:m.value,monotonicMs:event.monotonicMs,
            operationId:event.operationId??null,attemptId:event.attemptId??null,status:m.status,missingReason:m.missingReason??null};
          if(m.status==='collected'){f.samples++;if(!f.first||ref.monotonicMs<f.first.monotonicMs)f.first=ref;if(!f.last||ref.monotonicMs>=f.last.monotonicMs)f.last=ref;if(!f.min||m.value<f.min.value)f.min=ref;if(!f.max||m.value>f.max.value)f.max=ref;}
          else f.missing++;
          if(m.status==='invalid'||/^(command-failed|attach-failed|debugger-busy|deadline|target-changed|probe-failed|invalid-value|process-identity-unavailable)$/.test(m.missingReason??''))f.errorSamples++;
          if(m.status==='collected'&&attributed)f.attributedSamples++;
          if(f.examples.length<measurementExamples)f.examples.push(ref);
        }
      }} finally {input.destroy();}
      ledger.sha256=hash.digest('hex');
      if(ledger.invalid)ledger.state='partial';
    }catch(error){ledger.state='unread';ledger.missingReason=error.code??error.message;issue({file,kind:'read-failed'});}
  }
  result.fields=measurementPartition ? await measurementPartition.finish(fields) : [...fields.values()];
  if(measurementPartition){
    result.measurementAggregation={...measurementPartition.cost,examplesPerSeries:measurementExamples};
    result.aggregation.omittedMeasurements+=measurementPartition.cost.omittedMeasurements;
    if(result.aggregation.omittedMeasurements)result.aggregation.complete=false;
  }
  fields.clear();
  result.incrementCounts=await incrementPartition.finish();
  if(!result.incrementCounts.complete){result.aggregation.complete=false;issue({kind:'increment-count-incomplete',omitted:result.incrementCounts.omittedRecords,conflicts:result.incrementCounts.conflicts,missingIdentity:result.incrementCounts.missingIdentity});}
  if(operationPartition){
    result.operationClockAggregation=await operationPartition.finish(issue);
    result.aggregation.omittedOperationClocks+=result.operationClockAggregation.omittedRecords;
    if(!result.operationClockAggregation.complete)result.aggregation.complete=false;
  }
  if(!result.aggregation.complete)issue({kind:'aggregate-cardinality-limit',missingReason:'raw records scanned; some field aggregates and attribution checks omitted',...result.aggregation});
  if(!attributePartitionExhausted&&result.attributePartitions.length&&attributes.size){const receipt=await attributePartition([...attributes.values()]);if(receipt){result.attributePartitions.push(receipt);attributes.clear();}}
  result.attributeFields=[...attributes.values()];
  result.attributeAggregation={mode:result.attributePartitions.length?'additive-partitions':'inline',key:'capability/event/name/process/route/tier/scene/operationWindow/captureWindow',complete:result.aggregation.omittedAttributes===0,examplesPerPartition:8};
  result.fieldChecks=collectionFieldDefinitions.map(def=>{
    const rows=collectionFieldRows(def,result.fields,catalog);
    const points=catalog.filter(p=>def.pointIds?.includes(p.id));
    const disabled=result.policyReceipts.complete&&result.effectivePolicies.length>0&&result.effectivePolicies.every(policy=>points.length?points.every(p=>!collectionEnabled(policy,p)):!policy.enabled||def.sourceCapabilities.every(c=>policy.capabilities[c]===false));
    const retired=points.length>0&&points.every(p=>p.lifecycle.removed);
    const semanticGap=def.resolution?.kind==='unresolved-semantic-gap';
    const relatedObservations=relatedFieldObservations(def,result.fields,catalog);
    return {...def,relatedObservations,disabled,configurationStatus:disabled?'disabled':result.effectivePolicies.length?'enabled-or-mixed':'unknown',applicable:rows.length?true:disabled||retired?false:null,triggered:rows.length>0,
      supported:rows.some(r=>r.samples)?true:rows.length&&rows.every(r=>r.examples.every(e=>e.status==='unsupported'))?false:null,
      collected:rows.some(r=>r.samples),attributed:rows.some(r=>r.attributedSamples),
      evidenceStatus:rows.some(r=>r.samples)?'observed':rows.length?'explicit-missing':disabled?'disabled':semanticGap?'semantic-gap':result.aggregation.omittedMeasurements?'aggregation-incomplete':'not-observed',
      samples:rows.reduce((n,r)=>n+r.samples,0),missingReason:rows.some(r=>r.samples)?null:rows[0]?.examples[0]?.missingReason??(disabled?'disabled-by-policy':retired?'retired-definition':semanticGap?def.resolution.reason:def.expectationStatus==='legacy-expectation-no-current-point'?'legacy-expectation-no-current-point':'field-not-collected'),
      refs:rows.flatMap(r=>r.examples.slice(0,1))};
  });
  for(const cap of result.capabilities){
    const points=catalog.filter(p=>p.capability===cap.capability&&!p.lifecycle.removed);
    const decisions=result.effectivePolicies.flatMap(policy=>points.map(p=>collectionEnabled(policy,p)));
    cap.configurationStatus=!result.policyReceipts.complete||!decisions.length?'unknown':decisions.every(v=>!v)?'disabled':decisions.some(v=>!v)?'partially-disabled':'enabled';
    if(cap.configurationStatus==='disabled'&&!cap.records){cap.applicable=false;cap.missingReason='disabled-by-policy';}
  }
  result.observerAccounting=await readObserverAccounting(base,result.files,runId,maxSeries,accountingWindows,result.manifests);
  result.samplerIntervals=observerSamplerIntervals(result.fields);
  result.samplerEvidence=samplerInventory.finish();
  result.continuity=await verifyCollectionContinuity(base,result.files,[...producerRanges.values()]);
  if(!result.continuity.receipts.length)result.continuity={...result.continuity,scope:'within-file',crossFile:'unverified-without-producer-continuity-manifest'};
  const used=process.cpuUsage(cpu),rawBytes=result.files.reduce((n,f)=>n+f.bytes,0);
  const stages=[['raw-jsonl-read','read',rawBytes],['collector-manifest-read','read',collectorManifestReadBytes],
    ['accounting-validation-read','read',result.observerAccounting.io.bytesRead],['continuity-validation-read','read',result.continuity.io.bytesRead],
    ['operation-partition','read',result.operationClockAggregation?.bytesRead??0],['operation-partition','write',result.operationClockAggregation?.bytesWritten??0],
    ...(result.measurementAggregation ? [['measurement-partition','read',result.measurementAggregation.bytesRead],
      ['measurement-partition','write',result.measurementAggregation.bytesWritten]] : []),
    ['increment-partition','read',result.incrementCounts.bytesRead??0],['increment-partition','write',result.incrementCounts.bytesWritten??0],
    ['attribute-partition','write',result.attributePartitions.reduce((n,p)=>n+(p.bytes??0),0)]].map(([stage,direction,bytes])=>({stage,direction,bytes}));
  result.observer={schemaVersion:'observer-scan-cost-v2',wallMs:performance.now()-started,cpuUs:used.user+used.system,bytesRead:rawBytes,
    cpuSource:'node-process.cpuUsage-delta',cpuAttribution:'shared-process-interval-not-exclusive-observer',
    intervalBoundary:'scanner-invocation-through-continuity-before-report-render',legacyBytesReadBoundary:'raw-jsonl-only; io includes metadata and partitions',
    io:{bytesRead:stages.filter(s=>s.direction==='read').reduce((n,s)=>n+s.bytes,0),bytesWritten:stages.filter(s=>s.direction==='write').reduce((n,s)=>n+s.bytes,0),stages},
    summaryExamplesBounded:true,rawRecordsFullyScanned:result.files.every(f=>['scanned','partial'].includes(f.state)&&!f.omittedOversizeRecords)};
  result.observerCostLedger=observerCostLedger(result);
  for(const field of result.fieldChecks)if(field.capability==='D15'&&['observerCpu','observerBytes','sampleInterval'].includes(field.name)){
    field.relatedCostEvidence={satisfiesRequired:false,pointer:field.name==='sampleInterval'?'/samplerIntervals':'/observerCostLedger/components',unit:field.unit,
      boundary:field.name==='sampleInterval'?'actual-individual-sampler-cadence':'separate-scoped-components-not-whole-chain-total'};
  }
  applyMetricPolicy(result,catalog);
  result.issueExamplesOmitted=Math.max(0,result.issueCount-result.issues.length);
  return result;
}

export function observationPage(index) {
  const display = index.measurementAggregation ? index.fields.slice(0,index.aggregation.maxSeries) : index.fields;
  const ref=r=>r?'<a href="'+escape((index.sourceBase?index.sourceBase+'/':'')+r.file)+'">'+escape(r.file)+':'+r.line+'</a> '+escape(r.operationId):'—';
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Collection evidence</title>'+
    '<style>:root{color-scheme:light dark}body{font:15px system-ui;margin:2rem}table{border-collapse:collapse;width:100%}td,th{padding:.5rem;border:1px solid #888;text-align:left}pre{white-space:pre-wrap}a{overflow-wrap:anywhere}</style>'+
    '<h1>Collection evidence</h1><p>No performance verdict. Summary examples are bounded; processing states below describe the full scan.</p><a href="collection.json">Machine index</a>'+
    '<h2>Measurements and source records</h2>'+(display.length<index.fields.length?'<p>Showing '+display.length+' of '+index.fields.length+' rows. All indexed rows are available in the machine index.</p>':'')+'<table><tr><th>Capability / field</th><th>Unit / tier</th><th>Samples / missing</th><th>First → last</th><th>Source</th></tr>'+
    display.map(f=>'<tr><td>'+escape(f.capability+' '+f.eventName+' / '+f.name)+'<br><small>'+escape('scene='+(f.scenarioId??'unknown')+' operationWindow='+(f.operationWindowId??'unknown')+' captureWindow='+(f.captureWindowId??'unknown'))+'</small>'+'</td><td>'+escape(f.unit+' / '+f.tier)+'</td><td>'+f.samples+' / '+f.missing+'</td><td>'+escape(f.first?.value)+' → '+escape(f.last?.value)+'</td><td>'+ref(f.last??f.examples[0])+'</td></tr>'+
      '<tr><td colspan="5"><details><summary>Timeline examples · '+escape(f.clockDomain)+'</summary><table>'+f.examples.map(r=>'<tr><td>'+escape(r.monotonicMs)+' ms</td><td>'+escape(r.value)+' '+escape(f.unit)+'</td><td>'+escape(r.status)+' '+escape(r.missingReason)+'</td><td>'+ref(r)+'</td></tr>').join('')+'</table></details></td></tr>').join('')+'</table>'+
    '<h2>Report metric policy</h2><pre>'+escape(JSON.stringify({...index.metricPolicy,measuredTarget:index.measuredTarget},null,2))+'</pre><a href="collection-cost.json">Final policy validation and output accounting</a>'+
    '<h2>Field collection checks</h2><table><tr><th>Field / declaration</th><th>Policy / acceptance / replacements</th><th>Triggered / supported / collected / attributed</th><th>Missing reason</th></tr>'+
    (index.fieldChecks??[]).map(f=>'<tr><td>'+escape(f.capability+' '+f.name+' ('+f.unit+')')+'<br><small>'+escape(f.reportExpectation?('Declared report metric · required='+f.required):'Automatic catalog field · outside declared metric count')+'</small></td><td>'+escape(f.policyStatus??(f.reportExpectation?'unchanged':'catalog-only'))+'<br>'+escape(f.acceptanceStatus??'not-a-report-requirement')+'<br>'+escape((f.replacementRefs??[]).join(', '))+'</td><td>'+[f.triggered,f.supported,f.collected,f.attributed].map(v=>v===null?'unknown':String(v)).join(' / ')+'</td><td>'+escape(f.missingReason)+
      (f.resolution?'<br><small>'+escape(f.resolution.boundary)+'</small>':'')+
      ((f.relatedObservations??[]).some(r=>r.samples||r.missing)?'<details><summary>Related evidence only · does not satisfy this requirement</summary>'+f.relatedObservations.map(r=>'<p>'+escape(r.pointId+' / '+r.field+' · original sample occurrences='+r.samples+' · omitted scope groups='+r.omittedScopeGroups)+'</p>'+r.scopeGroups.map(g=>'<p>'+escape('scene='+g.scenarioId+' operationWindow='+g.operationWindowId+' captureWindow='+g.captureWindowId+' unit='+g.unit)+' '+ref(g.ref)+'</p>').join('')).join('')+'</details>':'')+'</td></tr>').join('')+'</table>'+
    '<h2>Attribute aggregate partitions</h2>'+(index.attributePartitions??[]).map(p=>'<p><a href="'+escape(p.file)+'">'+escape(p.file)+'</a> · '+p.rows+' additive rows · '+escape(p.sha256)+'</p>').join('')+'<h2>Effective collection policy and catalog metadata</h2><pre>'+escape(JSON.stringify({policies:index.effectivePolicies,catalog:index.catalog},null,2))+'</pre><h2>Event phases and counts</h2><pre>'+escape(JSON.stringify(index.events,null,2))+'</pre><h2>Recorded choices and outcomes</h2><pre>'+escape(JSON.stringify(index.attributeFields,null,2))+'</pre><h2>Capabilities and gaps</h2><pre>'+escape(JSON.stringify(index.capabilities,null,2))+'</pre>'+
    '<h2>Retained unique increment counts</h2><pre>'+escape(JSON.stringify(index.incrementCounts,null,2))+'</pre>'+
    '<h2>Observer stages and sampler intervals</h2><p>Stage bytes are not added together. Recorder CPU excludes shared-process and OS query child CPU. Unknown physical costs stay unknown.</p><pre>'+escape(JSON.stringify({costLedger:index.observerCostLedger,accounting:index.observerAccounting,samplerIntervals:index.samplerIntervals},null,2))+'</pre>'+
    '<h2>File processing and collector cost</h2><pre>'+escape(JSON.stringify({files:index.files,observer:index.observer,continuity:index.continuity,issueCount:index.issueCount,collectionIssuesByKind:index.collectionIssuesByKind,issues:index.issues},null,2))+'</pre></html>';
}
// Partition by the full operation identity, retaining order within each partition.
// Hash selects a bucket only: actual strings are compared, never hashes as identity.
async function operationClockPartitions(out,maxSeries,maxBytes=64*1024*1024,compactSources=false){
  if(!Number.isSafeInteger(maxSeries)||maxSeries<1||maxSeries>4096||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>64*1024*1024)throw Error('invalid-operation-partition-budget');
  const count=256,buffers=new Map(),written=new Map(),sourceIds=new Map();let directory,bufferBytes=0;
  const cost={mode:'exact-hash-partitions',maxSeries,partitionLimit:count,maxDiskBytes:maxBytes,maxReadBytes:maxBytes,bufferLimitBytes:65536,
    records:0,checkedRecords:0,omittedRecords:0,bytesQueued:0,bytesWritten:0,bytesRead:0,peakSeries:0,peakBufferBytes:0,partitions:[],complete:true};
  const flush=async()=>{
    if(!buffers.size)return;
    directory??=await mkdtemp(path.join(out,'collection-operation-clocks-'));
    for(const [bucket,text] of buffers){
      const file=path.join(directory,String(bucket).padStart(3,'0')+'.jsonl');
      await appendFile(file,text);written.set(bucket,file);
      const bytes=Buffer.byteLength(text);cost.bytesWritten+=bytes;bufferBytes-=bytes;buffers.delete(bucket);
    }
    buffers.clear();bufferBytes=0;
  };
  return {async add(row){
    cost.records++;
    // Each locator uses an exact file-table ordinal instead of repeating an
    // often-200-byte path for every operation observation.
    if(compactSources){
      let sourceId=sourceIds.get(row[3]);
      if(sourceId===undefined&&sourceIds.size<4096){sourceId=sourceIds.size;sourceIds.set(row[3],sourceId);}
      if(sourceId!==undefined)row[3]=sourceId;
    }
    const text=JSON.stringify(row)+'\n',bytes=Buffer.byteLength(text);
    if(bytes>65536||cost.bytesQueued+bytes>maxBytes){cost.omittedRecords++;cost.complete=false;return;}
    if(bufferBytes+bytes>65536)await flush();
    const bucket=createHash('sha256').update(row[0]).digest()[0];
    buffers.set(bucket,(buffers.get(bucket)??'')+text);bufferBytes+=bytes;cost.bytesQueued+=bytes;cost.peakBufferBytes=Math.max(cost.peakBufferBytes,bufferBytes);
    if(bufferBytes>=65536)await flush();
  },async finish(issue){
    if(compactSources){cost.locatorFormat='source-path-or-table-ordinal-v1';cost.sources=[...sourceIds.keys()];}
    try{
      await flush();
      for(const file of written.values()){
        const clocks=new Map(),hash=createHash('sha256');let bytes=0,records=0;
        for await(const row of collectionLines(createReadStream(file))){
          if(row.oversize)throw Error('operation-partition-record-budget');
          const text=row.text+'\n';bytes+=Buffer.byteLength(text);cost.bytesRead+=Buffer.byteLength(text);hash.update(text);
          if(cost.bytesRead>maxBytes)throw Error('operation-partition-read-budget');
          if(!row.text.trim())continue;
          const [operation,domain,uncalibrated,sourceId,line]=JSON.parse(row.text);records++;
          const source=typeof sourceId==='string'?sourceId:cost.sources?.[sourceId];
          if(typeof source!=='string')throw Error('operation-partition-source');
          if(!clocks.has(operation)&&clocks.size>=maxSeries){cost.omittedRecords++;cost.complete=false;continue;}
          const prior=clocks.get(operation);
          if(prior&&prior!==domain&&uncalibrated)issue({file:source,line,kind:'uncalibrated-cross-domain-operation'});
          clocks.set(operation,domain);cost.checkedRecords++;cost.peakSeries=Math.max(cost.peakSeries,clocks.size);
        }
        cost.partitions.push({file:path.relative(out,file).split(path.sep).join('/'),bytes,records,sha256:hash.digest('hex')});
      }
    }catch(error){cost.complete=false;cost.failure=error.code??error.message;}
    cost.omittedRecords=Math.max(cost.omittedRecords,cost.records-cost.checkedRecords);
    if(cost.omittedRecords)cost.complete=false;
    return cost;
  }};
}

export async function writeObservationIndex(args) {
  let partitionBytes=0,partitions=0;
  const combined=new Set((args.authorizedScopes??[]).map(s=>s.scenarioId)).size>1;
  const measurementExamples=combined?2:8;
  const measurementPartition=combined?measurementPartitions(args.out,args.maxSeries??4096,measurementExamples,args.maxMeasurementSpillBytes):null;
  const operationPartition=await operationClockPartitions(args.out,args.maxSeries??4096,args.maxOperationSpillBytes,combined);
  const incrementPartition=incrementCounts(args.out,args.maxSeries??4096,args.maxIncrementSpillBytes);
  const index=await scanObservationFiles({...args,operationPartition,incrementPartition,measurementExamples,measurementPartition,attributePartition:async rows=>{
    const decoded=Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    if(combined&&decoded.length>24*1024*1024)return null;
    const bytes=combined?gzipSync(decoded,{level:1}):decoded;
    // Bound both metadata and disk. Overflow stays explicitly incomplete, with raw originals intact.
    if(partitions>=256||partitionBytes+bytes.length>64*1024*1024)return null;
    const file='collection-attributes/part-'+String(partitions++).padStart(4,'0')+(combined?'.jsonl.gz':'.jsonl');
    await mkdir(path.join(args.out,'collection-attributes'),{recursive:true});await writeFile(path.join(args.out,file),bytes);
    partitionBytes+=bytes.length;return {file,rows:rows.length,bytes:bytes.length,encoding:combined?'gzip':'identity',decodedBytes:decoded.length,sha256:createHash('sha256').update(bytes).digest('hex'),scope:'additive aggregate fragment; raw references retain physical line'};
  }});
  index.sourceBase=path.relative(args.out,args.raw).split(path.sep).join('/');
  // Count the very strings being written, not a second serialization for accounting.
  // The finite sidecar excludes itself, avoiding recursive self-observation.
  const outputStart=performance.now(),outputCpu=process.cpuUsage(),outputs=[];
  for(const [file,render]of [['collection.json',()=>JSON.stringify(index,null,combined?undefined:2)+'\n'],['collection.html',()=>observationPage(index)]]){
    const bytes=Buffer.from(render());await writeFile(path.join(args.out,file),bytes);
    outputs.push({file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
  }
  const outputUsed=process.cpuUsage(outputCpu);
  const outputCost={schemaVersion:'observer-output-accounting-v1',runId:args.runId,files:outputs,
    logicalBytesWritten:outputs.reduce((n,f)=>n+f.bytes,0),wallMs:performance.now()-outputStart,
    processCpuUs:outputUsed.user+outputUsed.system,cpuSource:'node-process.cpuUsage-delta',cpuAttribution:'shared-process-interval-not-exclusive-observer',
    boundary:'render-hash-write-json-html-excludes-receipt-self',excludesSelf:true,wholeChainComplete:false,observerExclusiveCpu:null,physicalDiskBytes:null};
  outputCost.metricPolicyValidation=finalizeMetricPolicy(index,outputCost);
  await writeFile(path.join(args.out,'collection-cost.json'),JSON.stringify(outputCost,null,combined?undefined:2)+'\n');
  return index;
}


/** Validate the separate, finite output-cost receipt before consuming final metric
 * requirements. Hash the actual bytes, not a reconstructed JSON representation. */
export async function readMetricPolicyValidation({out,runId,maxOutputBytes=128*1024*1024}){
 const sidecar=path.join(out,'collection-cost.json');
 if((await stat(sidecar)).size>4*1024*1024)throw Error('policy-receipt-budget');
 const bytes=await readFile(sidecar),cost=JSON.parse(bytes.toString('utf8'));
 if(cost.runId!==runId||cost.metricPolicyValidation?.runId!==runId||cost.schemaVersion!=='observer-output-accounting-v1'||cost.files?.length!==2||new Set(cost.files.map(f=>f.file)).size!==2)throw Error('policy-receipt-identity');
 let index=null,readBytes=bytes.length;
 for(const f of cost.files){
  if(!['collection.json','collection.html'].includes(f.file)||!Number.isSafeInteger(f.bytes)||f.bytes<0)throw Error('policy-receipt-member');
  const file=path.join(out,f.file),size=(await stat(file)).size;
  if(readBytes+size>maxOutputBytes)throw Error('policy-output-budget');
  const data=await readFile(file);readBytes+=data.length;
  if(data.length!==f.bytes||createHash('sha256').update(data).digest('hex')!==f.sha256)throw Error('policy-output-hash-mismatch');
  if(f.file==='collection.json')index=JSON.parse(data.toString('utf8'));
 }
 if(index?.runId!==runId||index.metricPolicy?.version!==cost.metricPolicyValidation.version)throw Error('policy-index-identity');
 return {validation:finalizeMetricPolicy(index,cost),receipt:{file:'collection-cost.json',sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length},bytesRead:readBytes};
}
