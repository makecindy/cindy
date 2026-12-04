import {open,realpath} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

const counters=['receivedRecords','receivedSerializedBytes','writtenRecordBytes','retainedRecordBytes','evictedBytes','recorderCpuUserUs','recorderCpuSystemUs'];
const safe=v=>Number.isSafeInteger(v)&&v>=0;
const hash=b=>createHash('sha256').update(b).digest('hex');

/** Exact manifest-bound final receipts, not sums of periodic cumulative snapshots.
 * Logical bytes at different stages remain separate; physical IPC/disk costs are unknown. */
export async function readObserverAccounting(base,files,runId,maxSeries=4096,windows,manifests=[]){
 const ledger=new Map(files.map(f=>[path.resolve(base,f.file),f])),sinks=new Map(),issues=[];
 let bytesRead=0,duplicates=0,omitted=0;const maxReadBytes=32*1024*1024,maxFileBytes=4*1024*1024;
 const read=async p=>{
  const resolved=await realpath(p),rel=path.relative(base,resolved);if(rel.startsWith('..')||path.isAbsolute(rel))throw Error('outside-root');
  const h=await open(resolved,'r');try{const before=await h.stat();if(before.size>maxFileBytes||bytesRead+before.size>maxReadBytes)throw Error('accounting-read-budget');
   const b=await h.readFile();bytesRead+=b.length;const after=await h.stat();if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('accounting-source-changed');return b;
  }finally{await h.close();}
 };
 const scopeDir=file=>path.dirname(path.resolve(base,file));
 const registered=new Map((windows??[]).map(w=>[scopeDir(w.manifest),w]));
 const owners=new Map(manifests.filter(m=>m.collectorId).map(m=>[scopeDir(m.file),m]));
 const dirs=windows ? new Set([...registered.keys(),...files.filter(f=>f.hasRecorderSink).map(f=>scopeDir(f.file)),
   ...[...owners].filter(([,m])=>m.collectorId==='desktop-continuous'||m.collectorId==='source-control').map(([dir])=>dir)])
   : new Set(files.map(f=>scopeDir(f.file)));
 for(const dir of dirs){
  const manifestFile=path.join(dir,'export-manifest.json'),relative=path.relative(base,manifestFile).replaceAll('\\','/');
  if(sinks.size>=maxSeries||issues.length>=maxSeries){omitted++;continue;}
  try{
   const bytes=await read(manifestFile),m=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')),a=m.recorderAccounting,x=m.observerExportAccounting;
   if(m.schemaVersion!=='collection-export-v1'||m.runId!==runId||typeof m.buildId!=='string'||!Array.isArray(m.files))throw Error('invalid-accounting-manifest');
   if(windows){
    const w=registered.get(dir);
    if(!w||!['frozen','partial','duplicate-suppressed'].includes(w.status)||w.identity?.runId!==m.runId
      ||w.identity?.buildId!==m.buildId||w.identity?.scenarioId!==m.scenarioId)throw Error('accounting-window-unregistered');
    if(w.status==='partial'||m.partial||m.frozen!==true)throw Error('accounting-window-not-complete');
    // Vite's registered, file-bound build producer has no desktop recorder.
    // The SDK scanner and any build observer cost are still reported separately.
    const owner=owners.get(dir), scopedFiles=files.filter(f=>scopeDir(f.file)===dir);
    if(owner?.collectorId==='dev-startup-vite-main'&&owner.runId===m.runId&&owner.buildId===m.buildId
      &&owner.packageIncluded===false&&owner.capabilities?.length===1&&owner.capabilities[0].capability==='D14'
      &&m.files.some(item=>item.file==='collector-manifest.json'&&item.sha256===owner.sha256)
      &&!m.sinkId&&!a&&scopedFiles.length&&scopedFiles.every(f=>f.state==='scanned'&&!f.invalid
        &&f.observationRecords>0&&f.viteBuildOnly===true&&!f.hasRecorderSink
        &&m.files.some(item=>item.file===path.basename(f.file)&&item.sha256===f.sha256&&item.bytes===f.bytes)))continue;
   }
   if(typeof m.sinkId!=='string')throw Error('invalid-accounting-manifest');
   if(!a){issues.push({file:relative,reason:'legacy-no-final-recorder-accounting'});continue;}
   if(a.schemaVersion!=='observer-accounting-v1'||a.sinkId!==m.sinkId||a.boundary!=='recorder-process-cumulative-after-stop-fsync'||counters.some(k=>!safe(a[k])))throw Error('invalid-recorder-accounting');
   if(m.frozen!==true||m.partial!==false)throw Error('accounting-window-not-complete');
   let copied=0,retained=0;const seen=new Set();
   for(const f of m.files){
    if(typeof f.file!=='string'||path.basename(f.file)!==f.file||seen.has(f.file)||!safe(f.bytes)||!/^[a-f0-9]{64}$/.test(f.sha256)||f.partial)throw Error('invalid-accounting-member');
    seen.add(f.file);copied+=f.bytes;if(!safe(copied))throw Error('accounting-byte-overflow');const p=path.join(dir,f.file);
    if(/\.(jsonl|ndjson)$/.test(f.file)){const actual=ledger.get(p);if(!actual||actual.sha256!==f.sha256||actual.bytes!==f.bytes||actual.invalid||actual.state!=='scanned')throw Error('accounting-raw-member-mismatch');retained+=f.bytes;}
    else{const b=await read(p);if(b.length!==f.bytes||hash(b)!==f.sha256)throw Error('accounting-metadata-member-mismatch');}
   }
   if(a.retainedRecordBytes!==retained||a.writtenRecordBytes!==retained+a.evictedBytes)throw Error('accounting-byte-balance');
   if(!safe(m.acceptedSerializedBytes)||m.acceptedSerializedBytes!==a.receivedSerializedBytes)throw Error('accounting-ingress-not-fully-received');
   if(x?.boundary!=='export-members-only-excludes-self-manifest'||x.sourceReadBytes!==copied||x.destinationWrittenBytes!==copied)throw Error('accounting-export-mismatch');
   const value={runId:m.runId,buildId:m.buildId,sinkId:m.sinkId,scenarioId:m.scenarioId??null,captureWindowId:m.captureWindowId??null,...Object.fromEntries(counters.map(k=>[k,a[k]])),acceptedSerializedBytes:m.acceptedSerializedBytes,exportMemberReadBytes:copied,exportMemberWrittenBytes:copied};
   const key=JSON.stringify([m.runId,m.buildId,m.sinkId]),prior=sinks.get(key),signature=JSON.stringify(value);
   if(prior){if(prior.signature!==signature){prior.conflict=true;throw Error('conflicting-sink-final-receipt');}duplicates++;continue;}
   sinks.set(key,{...value,signature,manifest:relative,manifestSha256:hash(bytes),conflict:false});
  }catch(error){issues.push({file:relative,reason:error.code==='ENOENT'?'no-export-accounting-receipt':/^(outside-root|accounting-|invalid-|conflicting-)/.test(error.message)?error.message:'accounting-unreadable'});}
 }
 const rows=[...sinks.values()].map(({signature,...r})=>r),valid=rows.filter(r=>!r.conflict);
 const totals=Object.fromEntries([...counters,'acceptedSerializedBytes','exportMemberReadBytes','exportMemberWrittenBytes'].map(k=>{
  const total=valid.reduce((n,r)=>n+r[k],0);if(safe(total))return [k,total];
  issues.push({reason:'accounting-total-overflow',field:k});return [k,null];
 }));
 return {schemaVersion:'observer-stage-accounting-v1',sinks:rows,duplicates,omitted,issues,
  knownStagesComplete:rows.length>0&&!issues.length&&!omitted,wholeObserverCostComplete:false,
  totals,
  aggregation:'unique-run/build/sink-final-receipt; conflicting sinks excluded; stage totals never added to one observerBytes',
  missing:{physicalIpcBytes:'node-ipc-wire-size-not-exposed',physicalDiskBytes:'filesystem-cache-and-device-write-amplification-not-exposed',mainOrRendererObserverCpu:'shared-process-observer-cpu-not-isolated',futureCallbacks:'capture-cutoff-not-product-lifecycle-completion'},
  io:{bytesRead,maxReadBytes,maxFileBytes,maxSeries},
  cpuBoundary:'recorder process user/system CPU only, excludes OS-query child CPU; scanner CPU separately in observer.cpuUs; neither is whole-app or whole-observer-chain CPU'};
}

/** Each row is its own actual sampler/subject/window and retains null first sample.
 * A configured interval is not an observed interval. No cross-clock subtraction. */
export function observerSamplerIntervals(fields){
 const allowed=new Map([['resource.main-js','actualInterval'],['resource.external-process','wallIntervalMs'],['resource.sample','cpuWallInterval'],['collector.heartbeat','actualInterval']]);
 return fields.filter(f=>allowed.get(f.eventName)===f.name&&f.unit==='ms').map(f=>({samplerPoint:f.eventName,producerId:f.producerId??null,sinkId:f.sinkId??null,measurement:f.name,unit:f.unit,source:f.source,processInstanceId:f.processInstanceId,clockDomain:f.clockDomain,buildId:f.buildId,tier:f.tier,scenarioId:f.scenarioId,operationWindowId:f.operationWindowId,captureWindowId:f.captureWindowId,samples:f.samples,missing:f.missing,errorSamples:f.errorSamples??0,first:f.first,last:f.last,min:f.min,max:f.max,examples:f.examples,boundary:'actual-successive-sampler-observations-not-configured-or-global-cadence'}));
}

/** Cost components are scoped accounting facts, not a performance verdict. Distinct
 * byte stages may count the same payload; they must never be summed as observerBytes.
 * Recorder CPU is dedicated process CPU, while scanner CPU includes concurrent work. */
export function observerCostLedger(index){
 const accounting=index.observerAccounting,components=[];
 const add=(stage,metric,value,unit,scope,source,ref=null,reason=null,attribution='logical-stage-counter')=>components.push({stage,metric,value,unit,scope,source,ref,
  status:value===null?'unavailable':'collected',missingReason:value===null?reason:null,attribution});
 const recorderMetrics=[['receivedSerializedBytes','bytes','receivedSerializedBytes'],['writtenRecordBytes','bytes','writtenRecordBytes'],
  ['retainedRecordBytes','bytes','retainedRecordBytes'],['evictedBytes','bytes','evictedBytes'],['cpuUser','us','recorderCpuUserUs'],['cpuSystem','us','recorderCpuSystemUs']];
 for(const sink of accounting.sinks){
  const scope={runId:sink.runId,buildId:sink.buildId,sinkId:sink.sinkId,scenarioId:sink.scenarioId,captureWindowId:sink.captureWindowId,
   boundary:'recorder-process-cumulative-after-stop-fsync',clockDomain:null,clockMissingReason:'process-cpu-counter-not-cross-clock-time'};
  for(const [metric,unit,field]of recorderMetrics)add('recorder-final',metric,sink.conflict?null:sink[field],unit,scope,
   unit==='us'?'node-process.cpuUsage-cumulative':'validated-final-recorder-receipt',
   {file:sink.manifest,sha256:sink.manifestSha256,pointer:'/recorderAccounting/'+field},'conflicting-sink-final-receipt',
   unit==='us'?'dedicated-recorder-process-excludes-os-query-child':'logical-stage-counter');
  for(const [metric,field]of [['readBytes','exportMemberReadBytes'],['writtenBytes','exportMemberWrittenBytes']])add('runtime-export',metric,sink.conflict?null:sink[field],'bytes',
   {...scope,boundary:'export-members-only-excludes-self-manifest'},'validated-export-receipt',
   {file:sink.manifest,sha256:sink.manifestSha256,pointer:'/observerExportAccounting/'+(metric==='readBytes'?'sourceReadBytes':'destinationWrittenBytes')},'conflicting-sink-final-receipt');
 }
 if(!accounting.sinks.length)for(const [metric,unit]of recorderMetrics)add('recorder-final',metric,null,unit,{runId:index.runId,sinkId:null},'no-validated-final-receipt',null,'no-validated-final-recorder-accounting');
 const scope={runId:index.runId,boundary:'scanner-invocation-through-continuity-before-report-render',processId:process.pid,clockDomain:'node-performance-now:'+process.pid};
 for(const row of index.observer.io.stages)add(row.stage,row.direction==='read'?'readBytes':'writtenBytes',row.bytes,'bytes',scope,'actual-filesystem-api-bytes',null,null,'logical-io-not-physical-device-bytes');
 add('scanner-process','cpu',index.observer.cpuUs,'us',scope,'node-process.cpuUsage-delta',null,null,'shared-process-interval-not-exclusive-observer');
 add('scanner-process','wallDuration',index.observer.wallMs,'ms',scope,'node-performance.now-delta',null,null,'elapsed-includes-async-waits');
 return {schemaVersion:'observer-cost-ledger-v1',components,
  knownRecorderStagesComplete:accounting.knownStagesComplete,issues:accounting.issues,omittedSinks:accounting.omitted,
  wholeChain:{complete:false,observerBytes:null,observerCpu:null,sampleInterval:null,
   missingReasons:['no-single-additive-byte-boundary','shared-main-renderer-observer-cpu-not-isolated','os-query-child-cpu-not-reported','no-global-sampler-cadence','physical-ipc-disk-cost-not-exposed']},
  observerExclusiveCpu:{value:null,unit:'us',status:'unavailable',missingReason:'shared-main-renderer-and-report-process-work-not-isolated'},
  samplerIntervalsRef:'/samplerIntervals',samplerScopeGroups:index.samplerIntervals.length,
  rules:{sinkDeduplication:'run/build/sink-final-receipt; conflicts remain unavailable',byteAggregation:'do-not-add-stages-or-periodic-cumulative-snapshots',
   samplerAggregation:'no-cross-subject-clock-window-or-sampler-merging',legacyTotals:'observerAccounting.totals are sums of validated subset; zero with no validated sinks is not measured zero'},
  finalReportWrites:{status:'separate-receipt',file:'collection-cost.json',boundary:'render-and-write-collection-json-html-excludes-receipt-self'}};
}

// Report policy selectors are finite, exact contracts, not wildcard "related" evidence.
// A component instance retains its scope and counter semantics; no component sum is a
// CPU/byte total for the whole observation chain.
// An evicted prefix predating the native process creation cannot contain an
// observation of that process instance. Require the uninterrupted, same-writer
// suffix through its physical stop. This explains a lone first sample only.
function externalRetainedSuffix(index, subject, sink, receipt, heartbeat, stop) {
 if(subject.samplerPoint!=='resource.external-process'||!subject.first.nativeFirst||!heartbeat||!stop||stop.conflict)return false;
 const diagnostics=receipt.collectionIntegrity?.recorderSdkDiagnostics;
 if(!diagnostics||Object.values(diagnostics).some(value=>value!==0))return false;
 const first=subject.first, anchor=heartbeat.first;
 const writer=sink.sinkId, dir=path.posix.dirname(sink.manifest.replaceAll('\\','/'));
 const normalized=f=>f.replaceAll('\\','/');
 const retention=receipt.retentionReceipt?.data, entries=retention?.evictions, retained=retention?.retained;
 if(!retention || retention.writerId!==writer || retention.evictionRangesTruncated!==0
   || retention.evictedBytes!==sink.evictedBytes || !(sink.evictedBytes>0)
   || !Array.isArray(entries)||!entries.length||!Array.isArray(retained)||!retained.length)return false;
 if(heartbeat.processInstanceId!==writer||stop.processInstanceId!==writer||receipt.drops?.sinkId!==writer
   ||receipt.drops.rangesTruncated!==0||receipt.drops.ranges?.length!==0)return false;
 if([anchor,first,stop].some(e=>e.writerId!==writer||e.runId!==index.runId
   ||path.posix.dirname(normalized(e.file))!==dir||!Number.isSafeInteger(e.writeSequence)
   ||!Number.isSafeInteger(e.unixMs)||!Number.isFinite(e.monotonicMs)))return false;
 if(sink.captureWindowId!==subject.captureWindowId||sink.scenarioId!==subject.scenarioId
   ||!stop.zeroDrops||stop.evictedBytes!==sink.evictedBytes||!stop.writesAgree)return false;
 const ticks=subject.processInstanceId.split(':')[1];
 if(!/^\d{1,20}$/.test(ticks))return false;
 const birthTicks=BigInt(ticks)-621355968000000000n;
 if(birthTicks<=BigInt(anchor.unixMs)*10000n+9999n||birthTicks>BigInt(first.unixMs)*10000n+9999n)return false;
 if(!(anchor.sequence<first.sequence&&first.sequence<stop.sequence
   &&anchor.writeSequence<first.writeSequence&&first.writeSequence<stop.writeSequence
   &&anchor.monotonicMs<first.monotonicMs&&first.monotonicMs<stop.monotonicMs))return false;
 // Wall and monotonic timestamps here are emitted together by this recorder.
 // Reject discontinuities instead of subtracting unrelated clocks.
 if([first,stop].some(e=>Math.abs((e.unixMs-anchor.unixMs)-(e.monotonicMs-anchor.monotonicMs))>2))return false;
 const p=receipt.producers.find(p=>p.producerId===subject.producerId&&p.clockDomain===subject.clockDomain);
 if(p?.ranges?.length!==1||p.ranges[0][0]>anchor.sequence||p.ranges[0][1]!==stop.sequence)return false;
 let last=0, bytes=0;
 for(const e of entries){
   if(e.writerId!==writer||e.firstWrite!==last+1||!Number.isSafeInteger(e.lastWrite)
     ||e.lastWrite<e.firstWrite||!(e.bytes>0))return false;
   last=e.lastWrite;bytes+=e.bytes;
 }
 if(last>=anchor.writeSequence||bytes!==sink.evictedBytes)return false;
 const members=new Map(index.files.filter(f=>path.posix.dirname(normalized(f.file))===dir)
   .map(f=>[path.posix.basename(normalized(f.file)),f]));
 const slots=new Set();
 for(const chunk of [...retained].sort((a,b)=>a.first-b.first)){
   const f=members.get('window-'+chunk.slot+'.jsonl');
   if(slots.has(chunk.slot)||!f||f.state!=='scanned'||f.invalid||f.sequenceGap
     ||chunk.first!==last+1||!Number.isSafeInteger(chunk.last)||f.records!==chunk.last-chunk.first+1)return false;
   slots.add(chunk.slot); last=chunk.last;
   const lossCount=f.positiveLossCounters??0;
   if(lossCount===0 && !f.recorderEvictions)continue;
   const summary=f.recorderEvictions;
   if(summary){
     if(summary.writerId!==writer || !Number.isSafeInteger(summary.count) || summary.count<=0 ||
       summary.count!==lossCount || !Number.isSafeInteger(summary.maxBytes) || summary.maxBytes<=0 ||
       summary.maxBytes>sink.evictedBytes)return false;
   }else{
     // Legacy indexes can prove the full breakdown only when every positive
     // counter was retained as an example; incomplete legacy evidence stays open.
     const losses=index.lossEvidence?.examples?.filter(e=>normalized(e.file)===normalized(f.file))??[];
     if(losses.length!==lossCount||losses.some(e=>e.measurement!=='evictedBytes'
       ||!['collector.heartbeat','collector.stop'].includes(e.eventName)||e.value>sink.evictedBytes))return false;
   }
 }
 if(last!==stop.writeSequence||[...members.keys()].filter(name=>/^window-\d+\.jsonl$/.test(name)).length!==slots.size)return false;
 return {kind:'external-process-born-in-complete-retained-suffix',anchor:{file:anchor.file,line:anchor.line},
   close:{file:stop.file,line:stop.line},retention:receipt.retentionReceipt.file};
}

export function observerMetricInstances(index,selector,outputCost=null){
 const instances=[],components=index.observerCostLedger.components;
 const component=(stage,metric,unit)=>{
  const rows=components.filter(c=>c.stage===stage&&c.metric===metric&&c.unit===unit);
  if(!rows.length){instances.push({stage,metric,unit,status:'incomplete',reason:'declared-component-missing'});return;}
  for(const c of rows)instances.push({...c,status:c.status==='collected'&&Number.isFinite(c.value)&&c.value>=0?'satisfied':'incomplete',reason:c.missingReason,executionErrors:0});
 };
 const desktop=index.manifests.some(m=>m.rendererHeapProbe||String(m.collectorId??'').includes('desktop'))||index.observerAccounting.sinks.length>0;
 if(selector==='sampler-intervals-v1'){
  const evidence=index.samplerEvidence,rows=index.samplerIntervals;
  // A null first endpoint can only be explained by the integrity of its own
  // frozen sink. Other captures may have evictions or missing final receipts.
  const norm=file=>path.posix.normalize(file.replaceAll('\\','/'));
  const sinks=new Map(index.observerAccounting.sinks.map(s=>[s.sinkId,s]));
  const byManifest=new Map(index.observerAccounting.sinks.map(s=>[norm(s.manifest),s]));
  const continuity=new Map(index.continuity.receipts.map(r=>[norm(r.file),r]));
  const cleanDirs=new Map();
  for(const f of index.files){
   const dir=path.posix.dirname(norm(f.file));
   cleanDirs.set(dir,(cleanDirs.get(dir)??true)&&f.state==='scanned'&&!f.invalid&&!f.positiveLossCounters&&!f.sequenceGap);
  }
  const domainKey=s=>JSON.stringify([s.source,s.producerId,s.clockDomain,s.buildId,s.scenarioId,s.operationWindowId,s.captureWindowId,s.tier]);
  const hearts=new Map((evidence?.scopes??[]).filter(s=>s.samplerPoint==='collector.heartbeat').map(s=>[domainKey(s),s]));
  const stops=new Map((evidence?.recorderStops??[]).map(s=>[domainKey(s),s]));
  const sealed=s=>{
   const dir=path.posix.dirname(norm(s.first.file));
   const fileOwner=byManifest.get(path.posix.join(dir,'export-manifest.json'));
   const sink=s.sinkId?sinks.get(s.sinkId):s.source==='desktop.recorder'&&fileOwner
     &&s.producerId==='recorder:'+fileOwner.sinkId&&s.clockDomain===s.producerId ? fileOwner : null;
   if(!sink||sink.conflict||sink.runId!==index.runId||sink.buildId!==s.buildId)return false;
   const file=norm(sink.manifest);
   if(path.posix.dirname(file)!==dir)return false;
   const r=continuity.get(file), integrity=r?.collectionIntegrity;
   return r?.status==='verified'&&r.frozen===true&&r.drops.count===0&&integrity?.invalid===0
    &&integrity.transitionDropped===0&&integrity.failed===false&&integrity.rendererDrained===true
    &&r.producers.some(p=>p.producerId===s.producerId&&p.clockDomain===s.clockDomain)
    &&r.producers.every(p=>p.status==='range-count-matched'&&p.rangesMatch&&!p.overlap&&!p.internalGaps?.length)
    &&(sink.evictedBytes===0&&cleanDirs.get(dir)||s.source==='desktop.recorder'&&s.producerId==='recorder:'+sink.sinkId
      &&s.clockDomain===s.producerId&&externalRetainedSuffix(index,s,sink,r,hearts.get(domainKey(s)),stops.get(domainKey(s))));
  };
  const scopes=evidence?.scopes??[];
  for(const s of scopes){
   const matches=rows.filter(r=>samplerKey(r)===samplerKey(s));
   const scope={source:s.source,producerId:s.producerId,sinkId:s.sinkId,processInstanceId:s.processInstanceId,subjectIdentitySource:s.subjectIdentitySource,clockDomain:s.clockDomain,buildId:s.buildId,scenarioId:s.scenarioId,operationWindowId:s.operationWindowId,captureWindowId:s.captureWindowId,tier:s.tier};
   const samples=matches.reduce((n,r)=>n+r.samples,0),missing=matches.reduce((n,r)=>n+r.missing,0),errors=matches.reduce((n,r)=>n+(r.errorSamples??0),0);
   const inventoryComplete=s.inventoryComplete??evidence.complete;
   const paired=inventoryComplete&&s.identityValid&&s.records>=2&&s.first.monotonicMs<s.last.monotonicMs;
   const firstOnly=inventoryComplete&&s.identityValid&&s.records===1&&s.firstSampleRecords===1&&sealed(s);
   instances.push({sampler:s.samplerPoint,metric:samplerFields.get(s.samplerPoint),unit:'ms',scope,samples,missing,endpointCount:s.records,firstSampleRecords:s.firstSampleRecords,
    status:errors?'error':paired&&samples?'satisfied':firstOnly?'not-applicable':'incomplete',reason:errors?'executed-sampler-error':paired&&samples?null:firstOnly?'insufficient-sampling-opportunity':!s.identityValid?'sampler-identity-missing':'two-same-scope-endpoints-not-proven',
    ...(typeof firstOnly==='object'?{opportunityProof:firstOnly}:{}),
    refs:[s.first,s.last,...matches.map(r=>r.last??r.examples[0])].filter(Boolean),executionErrors:errors});
  }
  if(!instances.length)instances.push({status:desktop?'incomplete':'not-applicable',reason:desktop?'desktop-sampler-evidence-missing':'no-declared-desktop-sampler-executed'});
  if(evidence&&!evidence.complete)instances.push({status:'incomplete',reason:'sampler-inventory-budget-or-conflict',omitted:evidence.omitted,conflicts:evidence.conflicts});
 }else{
  if(selector==='component-cpu-v1'){
   component('scanner-process','cpu','us');
   if(desktop)for(const metric of ['cpuUser','cpuSystem'])component('recorder-final',metric,'us');
  }else if(selector==='stage-bytes-v1'){
   for(const [stage,metric]of [['raw-jsonl-read','readBytes'],['collector-manifest-read','readBytes'],['accounting-validation-read','readBytes'],['continuity-validation-read','readBytes'],['operation-partition','readBytes'],['operation-partition','writtenBytes'],['increment-partition','readBytes'],['increment-partition','writtenBytes'],['attribute-partition','writtenBytes']])component(stage,metric,'bytes');
   if(index.measurementAggregation || components.some(c=>c.stage==='measurement-partition')){
    component('measurement-partition','readBytes','bytes');
    component('measurement-partition','writtenBytes','bytes');
   }
   if(desktop){for(const metric of ['receivedSerializedBytes','writtenRecordBytes','retainedRecordBytes','evictedBytes'])component('recorder-final',metric,'bytes');for(const metric of ['readBytes','writtenBytes'])component('runtime-export',metric,'bytes');}
  }else throw Error('unknown-observer-metric-selector');
  if(desktop&&!index.observerAccounting.knownStagesComplete)instances.push({stage:'recorder-final',status:'incomplete',reason:'not-all-final-sinks-validated',issues:index.observerAccounting.issues,omitted:index.observerAccounting.omitted});
  // The build wrapper's own process interval/serialized output is a distinct stage.
  // Missing that terminal receipt cannot be replaced by the report scanner's CPU.
  if(Object.keys(index.events).some(k=>k==='D14:build.process-sample'||k==='D14:build.exit')){
   const metric=selector==='component-cpu-v1'?'observerCpu':'observerBytes',unit=selector==='component-cpu-v1'?'us':'bytes';
   const rows=index.fields.filter(f=>f.capability==='D14'&&f.eventName==='build.observer-cost'&&f.name===metric&&f.unit===unit);
   if(!rows.length)instances.push({stage:'build-observer',metric,unit,status:'incomplete',reason:'build-observer-terminal-cost-missing'});
   for(const row of rows)instances.push({stage:'build-observer',metric,unit,value:row.last?.value??null,scope:{producerId:row.producerId,processInstanceId:row.processInstanceId,clockDomain:row.clockDomain,buildId:row.buildId,tier:row.tier},status:row.errorSamples?'error':row.samples===1?'satisfied':'incomplete',reason:row.samples===1?null:'unique-final-build-cost-required',ref:row.last,attribution:unit==='us'?'build-observer-node-process-interval-excludes-os-probe-child':'serialized-output-before-cost-receipt-excludes-itself'});
  }
  const cpu=selector==='component-cpu-v1',output={stage:'report-render-write',metric:cpu?'processCpu':'logicalBytesWritten',unit:cpu?'us':'bytes',scope:{runId:index.runId,boundary:'render-hash-write-json-html-excludes-receipt-self'},ref:{file:'collection-cost.json',pointer:cpu?'/processCpuUs':'/logicalBytesWritten'},attribution:cpu?'shared-process-interval-not-exclusive-observer':'logical-json-html-bytes-excludes-sidecar'};
  if(!outputCost)instances.push({...output,status:'pending-output-receipt',reason:'writer-sidecar-not-yet-produced'});
  else{
   const value=cpu?outputCost.processCpuUs:outputCost.logicalBytesWritten;
   const valid=outputCost.schemaVersion==='observer-output-accounting-v1'&&outputCost.runId===index.runId&&outputCost.excludesSelf===true&&outputCost.boundary===output.scope.boundary&&outputCost.cpuAttribution==='shared-process-interval-not-exclusive-observer'&&Number.isFinite(value)&&value>=0&&outputCost.files?.length===2&&outputCost.files.every(f=>['collection.json','collection.html'].includes(f.file)&&Number.isSafeInteger(f.bytes)&&f.bytes>=0&&/^[a-f0-9]{64}$/.test(f.sha256))&&new Set(outputCost.files.map(f=>f.file)).size===2&&outputCost.logicalBytesWritten===outputCost.files.reduce((n,f)=>n+f.bytes,0);
   instances.push({...output,value:valid?value:null,status:valid?'satisfied':'incomplete',reason:valid?null:'invalid-output-cost-receipt'});
  }
 }
 if(!index.aggregation.complete)instances.push({status:'incomplete',reason:'aggregation-budget-omitted-evidence'});
 return instances;
}

const samplerFields=new Map([['resource.main-js','actualInterval'],['resource.external-process','wallIntervalMs'],['resource.sample','cpuWallInterval'],['collector.heartbeat','actualInterval']]);
const samplerKey=r=>JSON.stringify([r.samplerPoint,r.source,r.producerId,r.sinkId,r.processInstanceId,r.clockDomain,r.buildId,r.scenarioId,r.operationWindowId,r.captureWindowId,r.tier]);
/** Exact bounded sampler event inventory, including first OS samples which omit the
 * interval measurement. This is not a new cadence estimate or a cross-clock subtraction. */
export function samplerEvidence(maxEntries=4096,maxWindows=256){
 // Independent collectors can each use their record budget. A scope always maps
 // to the same partition, even if an export is registered in several directories.
 const windows=new Map();let omitted=0,conflicts=0,duplicates=0,uniqueRecords=0;
 return {accepts:event=>samplerFields.has(event.eventName)||event.eventName==='collector.stop',add(event,ref,signature){
  const a=event.attributes??{},scope={samplerPoint:event.eventName,source:event.source,producerId:a.producerId??event.sequenceScope??null,sinkId:a.sinkId??null,processInstanceId:a.observedProcessInstanceId??event.processInstanceId,subjectIdentitySource:a.observedProcessInstanceId?'attributes.observedProcessInstanceId':'event.processInstanceId',clockDomain:event.clockDomain,buildId:event.buildId??null,scenarioId:event.scenarioId??null,operationWindowId:a.operationWindowId??null,captureWindowId:a.captureWindowId??null,tier:event.quality.tier};
  const clockEvidence={writerId:a.writerId,writeSequence:a.writeSequence,runId:event.runId,
    unixMs:event.wallClockAnchor&&event.wallClockAnchor.monotonicMs===event.monotonicMs?event.wallClockAnchor.unixMs:null};
  const windowKey=JSON.stringify([event.runId,scope.buildId,scope.scenarioId,scope.captureWindowId,scope.sinkId]);
  let window=windows.get(windowKey);
  if(!window){
    if(windows.size>=maxWindows){omitted++;return;}
    window={scopes:new Map(),stops:new Map(),seen:new Map(),complete:true};windows.set(windowKey,window);
  }
  const {stops,seen,scopes}=window;
  if(event.eventName==='collector.stop'){
    const key=samplerKey(scope),previous=stops.get(key);
    if(previous){
      if(previous.signature!==signature){previous.conflict=true;window.complete=false;conflicts++;}
      return;
    }
    if(stops.size>=maxEntries){omitted++;window.complete=false;return;}
    const measured=n=>event.measurements.find(m=>m.name===n&&m.status==='collected')?.value;
    stops.set(key,{...scope,...ref,...clockEvidence,signature,sequence:event.sequence,monotonicMs:event.monotonicMs,
      zeroDrops:['dropped','parentDropped','parentInvalid'].every(n=>measured(n)===0),
      writesAgree:measured('writes')===a.writeSequence-1,evictedBytes:measured('evictedBytes')});
    return;
  }
  const key=samplerKey(scope),eventKey=JSON.stringify([key,event.sequence]);
  const previous=seen.get(eventKey);if(previous){if(previous!==signature){conflicts++;window.complete=false;}else duplicates++;return;}
  if(seen.size>=maxEntries){omitted++;window.complete=false;return;}seen.set(eventKey,signature);uniqueRecords++;
  let row=scopes.get(key);if(!row){row={...scope,records:0,firstSampleRecords:0,identityValid:typeof scope.producerId==='string'&&typeof scope.processInstanceId==='string'&&typeof scope.clockDomain==='string'&&typeof scope.captureWindowId==='string'&&scope.captureWindowId!=='unattributed'&&Number.isSafeInteger(event.sequence),first:null,last:null};scopes.set(key,row);}
  const subjectProven=event.eventName==='resource.external-process'?Number.isSafeInteger(a.pid)&&typeof a.startTimeTicks==='string'&&/^[0-9]+$/.test(a.startTimeTicks)&&scope.processInstanceId===a.pid+':'+a.startTimeTicks:event.eventName==='resource.sample'?Number.isSafeInteger(a.pid)&&Number.isFinite(a.startTimeUnixMs)&&scope.processInstanceId===a.pid+':'+a.startTimeUnixMs:true;
  row.identityValid&&=subjectProven&&Number.isSafeInteger(event.sequence);
  row.records++;const m=event.measurements.find(m=>m.name===samplerFields.get(event.eventName));
  const first=a.firstSample===true&&(!m||m.value===null)||m?.value===null&&m.missingReason==='first-sample';
  if(first)row.firstSampleRecords++;
  const endpoint={...ref,...(event.eventName==='resource.external-process'?{nativeFirst:a.firstSample===true&&(!m||m.value===null&&m.missingReason==='first-sample')} : {}),...(['resource.external-process','collector.heartbeat'].includes(event.eventName)?clockEvidence:{}),monotonicMs:event.monotonicMs,sequence:event.sequence,firstSample:first};
  if(!row.first||endpoint.monotonicMs<row.first.monotonicMs)row.first=endpoint;
  if(!row.last||endpoint.monotonicMs>row.last.monotonicMs)row.last=endpoint;
 },finish(){
   const scopes=[],recorderStops=[];
   for(const window of windows.values()){
     for(const row of window.scopes.values())scopes.push({...row,inventoryComplete:window.complete});
     for(const stop of window.stops.values())recorderStops.push(stop);
   }
   return {maxEntries,maxWindows,windowCount:windows.size,uniqueRecords,omitted,conflicts,duplicates,
     complete:!omitted&&!conflicts,scopes,recorderStops};
 }};
}
