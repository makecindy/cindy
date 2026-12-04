// M02/M11/M13/D15: production scanner must retain tail records and explicit invalid/missing state.
// Existing facts tests only cover small legacy JSON. Minimal failure: a bad event between valid records.
// Tier: unit (temporary local files, no client/accounts); no performance verdict or real-platform claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performanceCatalog } from '../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
import { resolveCollectionPolicy } from '../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
import { writeObservationIndex, scanObservationFiles, readMetricPolicyValidation } from './collection-observations.mjs';
import { applyMetricPolicy } from './collection-field-definitions.mjs';
import { ingestCollection } from './collection-ingest.mjs';
import { selectProcessTree } from './build-observation.mjs';
import { validatePerformanceObservation, emitPerformanceObservation } from '../../../../packages/maker-shared/src/performanceObservation.ts';
import { createHash } from 'node:crypto';
import { triggerPlan } from './collection-triggers.mjs';
import { collectionLines } from './collection-lines.mjs';
import { Readable } from 'node:stream';
import { verifyCollectionContinuity } from './collection-continuity.mjs';
const event={schemaVersion:'collection-v1',eventName:'sample',capability:'D15',source:'fixture',processInstanceId:'p1',processRole:'fixture',
  clockDomain:'p1',sequenceScope:'fixture-p1',monotonicMs:1,wallClockAnchor:{unixMs:1000,monotonicMs:0,uncertaintyMs:0},runId:'r1',operationId:'op',sequence:1,
  measurements:[{name:'cpu',unit:'us',value:10,status:'collected'}],quality:{status:'collected',tier:'fixture'}};
// D11: bounded IPC replay protection is not permanent. Real scanner/writer must dedup
// frozen copies without summing cumulative counters; conflicts and exhausted budgets stay partial.
test('increment counts are exact across copies, scoped by producer/window, and fail closed on conflict or budget',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-increments-'));
 const row=(sequence,window='w',value=1)=>({...event,eventName:'stream.store',capability:'D11',buildId:'b',sequence,
  attributes:{producerId:'renderer:1',operationWindowId:window,captureWindowId:window},measurements:[{name:'flushCount',unit:'count',value,status:'collected'}]});
 try{
  await writeFile(path.join(dir,'a.jsonl'),[row(1),row(2),row(1,'next')].map(JSON.stringify).join('\n'));
  await writeFile(path.join(dir,'b.jsonl'),JSON.stringify({...row(1),attributes:{...row(1).attributes,captureWindowId:'later'}}));
  let index=await writeObservationIndex({raw:dir,out:dir,files:['a.jsonl','b.jsonl'],runId:'r1'});
  assert.equal(index.incrementCounts.complete,true);assert.equal(index.incrementCounts.duplicates,1);
  assert.deepEqual(index.incrementCounts.groups.map(g=>g.total).sort(),[1,2]);
  assert.equal(index.fieldChecks.find(f=>f.capability==='D11'&&f.name==='flushCount').collected,true);
  await writeFile(path.join(dir,'conflict.jsonl'),JSON.stringify(row(1,'w',2)));
  index=await writeObservationIndex({raw:dir,out:dir,files:['a.jsonl','conflict.jsonl'],runId:'r1'});
  assert.equal(index.incrementCounts.complete,false);assert.equal(index.incrementCounts.conflicts,1);
  assert.equal(index.incrementCounts.groups.find(g=>g.operationWindowId==='w').total,null);
  index=await writeObservationIndex({raw:dir,out:dir,files:['a.jsonl'],runId:'r1',maxIncrementSpillBytes:1});
  assert.equal(index.incrementCounts.complete,false);assert.equal(index.incrementCounts.omittedRecords,3);
  assert.equal(index.aggregation.complete,false);assert.equal(index.files[0].observationRecords,3);
 }finally{await rm(dir,{recursive:true,force:true});}
});
// D15: production scanner must deduplicate final sink receipts, not periodic counters;
// actual sampler cadence remains distinct from configured/global cadence. Unit raw manifests.
test('observer stages bind complete raw hashes, deduplicate sinks, and reject conflicting finals',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-observer-stages-'));
 try{
  const raw=JSON.stringify({...event,eventName:'resource.main-js',capability:'D01',measurements:[{name:'actualInterval',value:31,unit:'ms',status:'collected'}]})+'\n',bytes=Buffer.byteLength(raw);
  const accounting={schemaVersion:'observer-accounting-v1',sinkId:'sink',boundary:'recorder-process-cumulative-after-stop-fsync',receivedRecords:1,receivedSerializedBytes:100,writtenRecordBytes:bytes,retainedRecordBytes:bytes,evictedBytes:0,recorderCpuUserUs:4,recorderCpuSystemUs:2};
  const manifest={schemaVersion:'collection-export-v1',runId:'r1',buildId:'b',sinkId:'sink',frozen:true,partial:false,acceptedSerializedBytes:100,recorderAccounting:accounting,observerExportAccounting:{boundary:'export-members-only-excludes-self-manifest',sourceReadBytes:bytes,destinationWrittenBytes:bytes},files:[{file:'window-0.jsonl',bytes,sha256:createHash('sha256').update(raw).digest('hex'),partial:false}]};
  for(const name of ['a','copy']){await mkdir(path.join(dir,name));await writeFile(path.join(dir,name,'window-0.jsonl'),raw);await writeFile(path.join(dir,name,'export-manifest.json'),JSON.stringify(manifest));}
  const files=['a/window-0.jsonl','copy/window-0.jsonl'];
  const read=await scanObservationFiles({raw:dir,files,runId:'r1'}),cost=read.observerAccounting;
  assert.equal(cost.sinks.length,1);assert.equal(cost.duplicates,1);assert.equal(cost.totals.writtenRecordBytes,bytes);assert.equal(cost.knownStagesComplete,true);assert.equal(cost.wholeObserverCostComplete,false);
  assert.equal(read.fieldChecks.find(f=>f.name==='componentCpu').acceptanceStatus,'pending-output-receipt');
  assert.equal(read.observerCostLedger.components.find(c=>c.stage==='recorder-final'&&c.metric==='cpuUser').value,4);assert.equal(read.observerCostLedger.wholeChain.complete,false);assert.equal(cost.totals.recorderCpuUserUs,4);assert.equal(read.samplerIntervals[0].last.value,31);assert.equal(read.fieldChecks.find(f=>f.name==='sampleInterval'&&f.capability==='D15').collected,false);
  await writeFile(path.join(dir,'copy/export-manifest.json'),JSON.stringify({...manifest,recorderAccounting:{...accounting,recorderCpuUserUs:8}}));
  const conflict=await scanObservationFiles({raw:dir,files,runId:'r1'});assert.equal(conflict.observerAccounting.knownStagesComplete,false);assert.equal(conflict.fieldChecks.find(f=>f.name==='componentCpu').requiredSatisfied,false);assert.equal(conflict.fieldChecks.find(f=>f.name==='stageBytes').requiredSatisfied,false);assert.equal(conflict.observerAccounting.totals.writtenRecordBytes,0);assert.ok(conflict.observerAccounting.issues.some(i=>i.reason==='conflicting-sink-final-receipt'));
  for(const changed of [{...manifest,partial:true},{...manifest,acceptedSerializedBytes:101},{...manifest,files:[{...manifest.files[0],sha256:'0'.repeat(64)}]},{...manifest,runId:'other'}]){
   await writeFile(path.join(dir,'a/export-manifest.json'),JSON.stringify(changed));const invalid=await scanObservationFiles({raw:dir,files:[files[0]],runId:'r1'});assert.equal(invalid.observerAccounting.knownStagesComplete,false);assert.equal(invalid.observerAccounting.sinks.length,0);
  }
 }finally{await rm(dir,{recursive:true,force:true});}
});
// OBS-02: the production report missed renamed equivalent fields and must not replace
// unmet requirements with a differently scoped measurement. Existing alias tests did not
// exercise point-bound migration. Unit tier: actual scanner, tiny frozen-shape JSONL.
test('semantic field migration binds exact points while preserving different-boundary gaps',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-semantic-fields-'));
 const make=(eventName,capability,name,value,unit='ms',extra={})=>({...event,eventName,capability,...extra,
  scenarioId:'scene',attributes:{operationWindowId:'window',captureWindowId:'window'},
  measurements:[{name,value,unit,status:value===null?'unsupported':'collected',...(value===null?{missingReason:'api-unavailable'}:{})}]});
 const equivalent=[['input.handler','D03','durationMs',7,'ms','inputDelay'],['menubar.native-setters','D04','setters',3,'count','setterCount'],['queue.batch','D07','depth',2,'count','queueDepth'],['stream.store','D11','flushCount',1,'count','flushCount'],['stream.commit','D11','commitCount',1,'count','commitCount'],['proxy.request.end','D06','chunkCount',2,'count','chunkCount']];
 try{
  const rows=[...equivalent.map(([e,c,n,v,u])=>make(e,c,n,v,u)),make('pi.auto_retry_start','D06','plannedBackoff',100),
   make('pi.request.usage','D10','cacheReadTokens',12,'count'),make('collector.stop','D15','writtenBytes',42,'bytes'),
   make('stream.dom-proxy','D11','durationMs',4),make('resource.main-js','D01','actualInterval',30000),
   make('stream.flush','D11','count',8,'count')];
  await writeFile(path.join(dir,'valid.jsonl'),rows.map(JSON.stringify).join('\n'));
  const result=await scanObservationFiles({raw:dir,files:['valid.jsonl'],runId:'r1'});
  for(const [,cap,,,unit,name]of equivalent){const f=result.fieldChecks.find(f=>f.capability===(name==='chunkCount'?'D11':cap)&&f.name===name);assert.equal(f.required,true);assert.equal(f.unit,unit);assert.equal(f.collected,true);assert.equal(f.resolution.kind,'equivalent-point-field');assert.equal(f.refs[0].value,rows[equivalent.findIndex(e=>e[5]===name)].measurements[0].value);}
  for(const [cap,name]of [['D06','backoff'],['D09','cachedTokens'],['D11','visibilityDelay'],['D15','observerBytes'],['D15','sampleInterval']]){
   const f=result.fieldChecks.find(f=>f.capability===cap&&f.name===name);assert.equal(f.required,false);assert.equal(f.collected,false);assert.equal(f.resolution.kind,'unresolved-semantic-gap');assert.ok(f.relatedObservations.some(r=>r.samples>0));assert.ok(f.missingReason&&!f.missingReason.startsWith('legacy-'));assert.equal(f.refs.length,0);
  }
  // Same spelling/unit on a different point, wrong unit, and unauthorized window cannot bind.
  await writeFile(path.join(dir,'wrong.jsonl'),[
   make('input.raf-proxy','D03','durationMs',5),make('input.handler','D03','durationMs',5,'count'),
   make('menubar.native-setters','D04','setters',null,'count'),make('queue.batch','D07','depth',2,'count',{runId:'other'})
  ].map(JSON.stringify).join('\n'));
  const wrong=await scanObservationFiles({raw:dir,files:['wrong.jsonl'],runId:'r1'});
  assert.equal(wrong.fieldChecks.find(f=>f.name==='inputDelay').collected,false);
  const unsupported=wrong.fieldChecks.find(f=>f.name==='setterCount');assert.equal(unsupported.supported,false);assert.equal(unsupported.missingReason,'api-unavailable');
  assert.equal(wrong.fieldChecks.find(f=>f.name==='queueDepth').collected,false);
  const unauthorized=await scanObservationFiles({raw:dir,files:['valid.jsonl'],runId:'r1',authorizedScopes:[]});
  assert.equal(unauthorized.fieldChecks.find(f=>f.name==='inputDelay').collected,false);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('full scan retains tail, mismatched attribution, sequence loss and invalid CPU without inventing zero',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-collection-'));
  try {
    await writeFile(path.join(dir,'events.jsonl'),[event,{...event,measurements:[{name:'cpu',unit:'us',value:-1,status:'collected'}]},
      {...event,sequence:3,monotonicMs:2,operationId:'wrong',measurements:[{name:'heap',value:null,unit:'bytes',status:'unsupported',missingReason:'api-unavailable'}]},
      {...event,sequence:4,monotonicMs:3,measurements:[{name:'cpu',value:99,unit:'us',status:'collected'}]}].map(JSON.stringify).join('\n'));
    const data=await scanObservationFiles({raw:dir,files:['events.jsonl'],runId:'r1',operationIds:['op']});
    assert.equal(data.files[0].records,4);assert.equal(data.files[0].invalid,1);
    assert.equal(data.fields.find(f=>f.name==='cpu').last.value,99);
    assert.equal(data.fields.find(f=>f.name==='heap').missing,1);
    assert.equal(data.fields.find(f=>f.name==='heap').samples,0);
    assert.deepEqual(data.issues.map(i=>i.kind),['invalid-event','unknown-operation','sequence-gap']);
    assert.equal(data.capabilities.find(c=>c.capability==='D01').collected,false);
  }finally{await rm(dir,{recursive:true,force:true});}
});
// six01: DB operation identities exceeded the unrelated in-memory series bound.
// Unit: production writer, four identities and a late cross-domain record; originals must all be checked.
test('disk-partitioned operation clocks retain cross-file checks beyond the in-memory series bound',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-clock-partition-'));
 try{
  const rows=Array.from({length:12},(_,i)=>({...event,operationId:'op-'+i,sequence:i+1}));
  await writeFile(path.join(dir,'a.jsonl'),rows.map(JSON.stringify).join('\n'));
  await writeFile(path.join(dir,'b.jsonl'),JSON.stringify({...event,operationId:'op-0',clockDomain:'other',wallClockAnchor:{...event.wallClockAnchor,uncertaintyMs:null}}));
  const index=await writeObservationIndex({raw:dir,out:dir,files:['a.jsonl','b.jsonl'],runId:'r1',maxSeries:2});
  assert.equal(index.aggregation.omittedOperationClocks,0);
  assert.equal(index.operationClockAggregation.complete,true);
  assert.equal(index.operationClockAggregation.records,13);
  assert.equal(index.collectionIssuesByKind['uncalibrated-cross-domain-operation'],1);
  assert.ok(index.operationClockAggregation.peakSeries<=2);
  for(const receipt of index.operationClockAggregation.partitions)assert.equal(createHash('sha256').update(await readFile(path.join(dir,receipt.file))).digest('hex'),receipt.sha256);
  const limited=await writeObservationIndex({raw:dir,out:dir,files:['a.jsonl'],runId:'r1',maxSeries:2,maxOperationSpillBytes:1});
  assert.equal(limited.operationClockAggregation.complete,false);
  assert.equal(limited.aggregation.complete,false);
  assert.ok(limited.aggregation.omittedOperationClocks>0);
  const bucket=[],target=createHash('sha256').update('collision-0').digest()[0];
  for(let i=0;bucket.length<3;i++)if(createHash('sha256').update('collision-'+i).digest()[0]===target)bucket.push({...event,operationId:'collision-'+i,sequence:bucket.length+1});
  await writeFile(path.join(dir,'collision.jsonl'),bucket.map(JSON.stringify).join('\n'));
  const collided=await writeObservationIndex({raw:dir,out:dir,files:['collision.jsonl'],runId:'r1',maxSeries:2});
  assert.equal(collided.operationClockAggregation.complete,false);
  assert.equal(collided.aggregation.omittedOperationClocks,1);
  assert.equal(collided.operationClockAggregation.peakSeries,2);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('optional observer failures never replace business result and contract rejects missing measurement reason',()=>{
  assert.doesNotThrow(()=>emitPerformanceObservation(()=>{throw Error('disk full');},event));
  assert.deepEqual(validatePerformanceObservation({...event,measurements:[{name:'heap',unit:'bytes',value:null,status:'unsupported'}]}),['heap:missingReason']);
});
test('rotated filenames do not reverse first and last measurement timestamps',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-rotation-'));
  try {
    await writeFile(path.join(dir,'window-0.jsonl'),JSON.stringify({...event,monotonicMs:20,sequence:2}));
    await writeFile(path.join(dir,'window-1.jsonl'),JSON.stringify({...event,monotonicMs:10}));
    const index=await scanObservationFiles({raw:dir,files:['window-1.jsonl','window-0.jsonl'],runId:'r1'});
    assert.equal(index.fields[0].first.monotonicMs,10);
    assert.equal(index.fields[0].last.monotonicMs,20);
    assert.equal(index.fields[0].last.file,'window-0.jsonl');
    assert.equal(index.continuity.crossFile,'unverified-without-producer-continuity-manifest');
    assert.equal(index.issueCount,0);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('process tree follows children after root exits without attributing reused PID',()=>{
  const child={pid:2,ppid:1,started:'old'},reused={pid:1,ppid:0,started:'new'};
  assert.deepEqual(selectProcessTree([child,reused],1,new Set(['1:old','2:old'])),[child]);
});
test('ingest preserves raw bytes and build manifest while rejecting cross-run and uncalibrated clock attribution',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-ingest-'));
  try {
    await writeFile(path.join(dir,'events.jsonl'),[
      event,{...event,sequence:2,clockDomain:'another',wallClockAnchor:{...event.wallClockAnchor,uncertaintyMs:null}},
      {...event,runId:'another-run'},
    ].map(JSON.stringify).join('\n'));
    await writeFile(path.join(dir,'collector-manifest.json'),JSON.stringify({schemaVersion:'collection-v1',collectorId:'fixture',buildId:'fixture-build',
      processInstanceId:'p1',packageIncluded:null,capabilities:[{capability:'D15',supported:true}]}));
    const index=await ingestCollection({source:dir,files:['events.jsonl','collector-manifest.json'],out:path.join(dir,'out'),runId:'r1'});
    assert.equal(index.files[0].observationRecords,3);
    assert.equal(index.capabilities.find(c=>c.capability==='D15').records,2);
    assert.equal(index.manifests[0].packageIncluded,null);
    assert.ok(index.files[0].sha256.match(/^[a-f0-9]{64}$/));
    assert.ok(index.issues.some(i=>i.kind==='uncalibrated-cross-domain-operation'));
    assert.ok(index.issues.some(i=>i.kind==='run-mismatch'));
    assert.equal(index.fields.reduce((n,f)=>n+f.samples,0),2);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('independent producers sharing process clock retain real loss without mixed-counter false positives',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-producers-'));
  try{
    const rows=[{...event,sequenceScope:'a'}, {...event,sequenceScope:'b'}, {...event,sequence:2,sequenceScope:'a'}, {...event,sequence:3,sequenceScope:'b'}, {...event,sequenceScope:undefined}];
    await writeFile(path.join(dir,'events.jsonl'),rows.map(JSON.stringify).join('\n'));
    const result=await scanObservationFiles({raw:dir,files:['events.jsonl'],runId:'r1'});
    assert.equal(result.collectionIssuesByKind['sequence-gap'],1);assert.equal(result.issues.find(i=>i.kind==='sequence-gap').sequenceScope,'b');
    assert.equal(result.collectionIssuesByKind['sequence-scope-unknown'],1);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('frozen producer ranges cross rotation filenames and cardinality budget leaves explicit missing aggregates',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-ranges-'));
  try{
    const files=[];
    for(const [file,sequence] of [['window-0.jsonl',2],['window-1.jsonl',1]]){
      const data=JSON.stringify({...event,sequence,monotonicMs:sequence,measurements:[{name:'field'+sequence,unit:'bytes',value:sequence,status:'collected'}]})+'\n';
      await writeFile(path.join(dir,file),data);files.push({file,sha256:createHash('sha256').update(data).digest('hex')});
    }
    await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({frozen:true,files,continuity:[{producerId:'fixture-p1',clockDomain:'p1',first:1,last:2,count:2,sequenceRanges:[[1,2]],internalGaps:[]}]}));
    const result=await scanObservationFiles({raw:dir,files:files.map(f=>f.file),runId:'r1'});
    assert.equal(result.continuity.crossFile,'manifest-ranges-verified');assert.equal(result.continuity.receipts[0].producers[0].internalGaps.length,0);
    const imported=await ingestCollection({source:dir,files:[...files.map(f=>f.file),'export-manifest.json'],out:path.join(dir,'imported'),runId:'r1'});
    assert.equal(imported.continuity.crossFile,'manifest-ranges-verified');
    const bounded=await scanObservationFiles({raw:dir,files:files.map(f=>f.file),runId:'r1',maxSeries:1});
    assert.equal(bounded.fields.length,1);assert.equal(bounded.aggregation.omittedMeasurements,1);assert.equal(bounded.observer.rawRecordsFullyScanned,true);assert.equal(bounded.aggregation.complete,false);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('issue execution plan exposes a callable load or explicit runtime/platform condition for every requested issue',async()=>{
  const plan=await triggerPlan([7384,5612]);
  assert.ok(plan[0].executable.some(a=>a.driver==='memory'));
  assert.equal(plan[1].executable[0].driver,null);assert.match(plan[1].executable[0].requires,/iOS\/Android/);
  await assert.rejects(()=>triggerPlan([999999999]),/Unknown issue/);
});
test('oversized record is consumed without buffering it and does not hide the next record',async()=>{
  const rows=[];for await(const row of collectionLines(Readable.from([Buffer.from('12345'),Buffer.from('67890\n{}\n')]),8))rows.push(row);
  assert.deepEqual(rows,[{line:1,oversize:true,text:''},{line:2,oversize:false,text:'{}'}]);
});
test('continuity rejects equal count/endpoints with different interiors and undeclared producers',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-range-content-'));
  try{
    const files=[{file:'window-0.jsonl',sha256:'verified-input-hash'}];
    const observed=[{file:files[0].file,producerId:'p',clockDomain:'clock',count:3,ranges:[[1,2],[4,4]],truncated:false}];
    const declared={producerId:'p',clockDomain:'clock',count:3,first:1,last:4,sequenceRanges:[[1,1],[3,4]]};
    await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({frozen:true,files,continuity:[declared]}));
    const mismatch=await verifyCollectionContinuity(dir,files,observed);
    assert.equal(mismatch.crossFile,'unverified-or-partial');assert.equal(mismatch.receipts[0].producers[0].rangesMatch,false);
    await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({frozen:true,files,continuity:[]}));
    const missing=await verifyCollectionContinuity(dir,files,observed);
    assert.equal(missing.receipts[0].status,'partial');assert.equal(missing.receipts[0].undeclaredProducers[0].producerId,'p');
  }finally{await rm(dir,{recursive:true,force:true});}
});

// SDK compatibility rule: old aliases/D04-from-D01 remain report evidence, while
// disabled/retired is distinct from unobserved. Existing tests only covered wire validity.
// Unit tier: real reader and temp raw records, injected catalogue tombstone (no client claim).
test('report preserves alias evidence, missing expectations and explicit disabled/retired states',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-sdk-report-'));
 try{
  const old={...event,eventName:'historical.custom',capability:'D01',measurements:[{name:'workingSetBytes',value:12,unit:'bytes',status:'collected'},{name:'cpuDeltaMs',value:3,unit:'ms',status:'collected'}]};
  await writeFile(path.join(dir,'old.jsonl'),JSON.stringify(old));
  const read=await scanObservationFiles({raw:dir,files:['old.jsonl'],runId:'r1'});
  assert.equal(read.files[0].invalid,0);assert.equal(read.catalog.unknownEvents,1);
  assert.equal(read.fieldChecks.find(f=>f.capability==='D01'&&f.name==='workingSet').collected,true);
  assert.equal(read.fieldChecks.find(f=>f.capability==='D04'&&f.name==='cpuDelta').collected,true);
  const missing=read.fieldChecks.find(f=>f.capability==='D01'&&f.name==='privateCommit');assert.equal(missing.required,true);assert.equal(missing.collected,false);
  const off=resolveCollectionPolicy({defaultEnabled:true,host:{enabled:false}});
  const disabled=await scanObservationFiles({raw:dir,files:[],policies:[off]});
  assert.equal(disabled.fieldChecks.find(f=>f.name==='privateCommit').missingReason,'disabled-by-policy');
  const retired=performanceCatalog.map(p=>({...p,lifecycle:{...p.lifecycle,deprecated:'drill',removed:'drill'}}));
  const empty=await scanObservationFiles({raw:dir,files:[],catalog:retired});
  assert.equal(empty.fieldChecks.find(f=>f.capability==='D01'&&f.name==='workingSet').missingReason,'retired-definition');
  const point=retired.find(p=>p.names?.length&&p.capability==='D01');
  await writeFile(path.join(dir,'retired.jsonl'),JSON.stringify({...old,eventName:point.names[0]}));
  const history=await scanObservationFiles({raw:dir,files:['retired.jsonl'],runId:'r1',catalog:retired});
  assert.equal(history.catalog.retiredEvents,1);assert.equal(history.fields.length,2);assert.equal(history.files[0].invalid,0);
  const policies=Array.from({length:129},(_,i)=>({...off,invalidOverrides:i}));
  const bounded=await scanObservationFiles({raw:dir,files:[],policies});
  assert.equal(bounded.effectivePolicies.length,128);assert.equal(bounded.policyReceipts.complete,false);
  assert.equal(bounded.capabilities[0].configurationStatus,'unknown');assert.equal(bounded.fieldChecks[0].disabled,false);
 }finally{await rm(dir,{recursive:true,force:true});}
});

// Joint03 attribute series crossed4096 despite full raw scan. Disk partitions preserve
// exact aggregate contributions at a small memory cap, never mark discarded rows complete.
test('standard writer spills attribute aggregates with raw locators instead of truncating them',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-attribute-parts-'));
 try{
  const rows=Array.from({length:5},(_,i)=>({...event,sequence:i+1,attributes:{operationWindowId:'w'+i,phase:'sample'},measurements:[]}));
  await writeFile(path.join(dir,'events.jsonl'),rows.map(JSON.stringify).join('\n'));
  const index=await writeObservationIndex({raw:dir,out:dir,files:['events.jsonl'],runId:'r1',maxSeries:2});
  assert.equal(index.aggregation.omittedAttributes,0);assert.equal(index.aggregation.complete,true);assert.ok(index.attributePartitions.length>1);
  const fragments=[];for(const part of index.attributePartitions){const bytes=await readFile(path.join(dir,part.file));assert.equal(createHash('sha256').update(bytes).digest('hex'),part.sha256);fragments.push(...bytes.toString().trim().split('\n').map(JSON.parse));}
  assert.equal(fragments.reduce((n,r)=>n+r.records,0),10);assert.deepEqual([...new Set(fragments.flatMap(r=>r.examples.map(e=>e.line)))],[1,2,3,4,5]);
 }finally{await rm(dir,{recursive:true,force:true});}
});

// Full71 reporter exhausted the cumulative attribute spill budget, then serialized
// the same full map for every unseen key. Existing coverage only accepted spills.
// Unit: real scanner, eight records, two series; reject immediately or after one
// accepted partition. Preserve tail/hash/omission facts while bounding retries.
for(const acceptedPrefix of [0,1])test('exhausted attribute spill is not retried, accepted prefix '+acceptedPrefix,async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-attribute-exhausted-'));
 try{
  const rows=[0,1,2,3,4,5,0,2].map((scene,i)=>({...event,scenarioId:'scene-'+scene,sequence:i+1,monotonicMs:i+1,measurements:[],attributes:{phase:'measured'}}));
  const bytes=Buffer.from(rows.map(JSON.stringify).join('\n')+'\n');await writeFile(path.join(dir,'events.jsonl'),bytes);
  let calls=0;
  const index=await scanObservationFiles({raw:dir,files:['events.jsonl'],runId:'r1',maxSeries:2,attributePartition:async rows=>++calls<=acceptedPrefix?{file:'fixture-part.jsonl',rows:rows.length}:null});
  assert.equal(calls,acceptedPrefix+1);
  assert.equal(index.files[0].records,8);assert.equal(index.files[0].invalid,0);
  assert.equal(index.files[0].sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(index.observer.rawRecordsFullyScanned,true);
  assert.equal(index.aggregation.omittedAttributes,acceptedPrefix?3:5);
  assert.equal(index.aggregation.complete,false);assert.equal(index.attributeAggregation.complete,false);
  assert.equal(index.attributePartitions.length,acceptedPrefix);assert.equal(index.attributeFields.length,2);
  assert.equal(index.attributeFields[0].records,2);
  assert.equal(index.collectionIssuesByKind['aggregate-cardinality-limit'],1);
 }finally{await rm(dir,{recursive:true,force:true});}
});

// D15 consumer contract: a verified local component is not a whole-chain total.
// Production writer, tiny manifest/raw fixture; prior tests did not charge metadata,
// spill reads or report writes, and did not expose CPU attribution to consumers.
test('cost ledger charges real read/write stages without upgrading shared CPU or unknown totals',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-cost-ledger-'));
 try{
  const raw=JSON.stringify({...event,eventName:'stream.store',capability:'D11',buildId:'b',attributes:{producerId:'p',operationWindowId:'w',captureWindowId:'w'},measurements:[{name:'flushCount',unit:'count',value:1,status:'collected'}]})+'\n';
  const meta=JSON.stringify({schemaVersion:'collection-v1',runId:'r1',capabilities:[]});
  await writeFile(path.join(dir,'events.jsonl'),raw);await writeFile(path.join(dir,'collector-manifest.json'),meta);
  const index=await writeObservationIndex({raw:dir,out:dir,files:['events.jsonl'],runId:'r1'});
  const ledger=index.observerCostLedger;
  assert.equal(ledger.schemaVersion,'observer-cost-ledger-v1');
  assert.equal(ledger.wholeChain.complete,false);assert.equal(ledger.wholeChain.observerBytes,null);assert.equal(ledger.wholeChain.observerCpu,null);
  assert.equal(ledger.components.find(c=>c.stage==='recorder-final'&&c.metric==='writtenRecordBytes').value,null);
  assert.equal(ledger.components.find(c=>c.stage==='collector-manifest-read').value,Buffer.byteLength(meta));
  const shared=ledger.components.find(c=>c.stage==='scanner-process'&&c.metric==='cpu');
  assert.equal(shared.attribution,'shared-process-interval-not-exclusive-observer');assert.ok(shared.value>=0);
  assert.equal(ledger.observerExclusiveCpu.value,null);
  assert.equal(index.observer.io.bytesRead,Buffer.byteLength(raw)+Buffer.byteLength(meta)+index.incrementCounts.bytesRead+index.operationClockAggregation.bytesRead);
  assert.equal(index.observer.io.bytesWritten,index.incrementCounts.bytesWritten+index.operationClockAggregation.bytesWritten);
  const output=JSON.parse(await readFile(path.join(dir,'collection-cost.json'),'utf8'));
  let total=0;
  for(const f of output.files){const b=await readFile(path.join(dir,f.file));assert.equal(f.bytes,b.length);assert.equal(f.sha256,createHash('sha256').update(b).digest('hex'));total+=b.length;}
  assert.equal(output.logicalBytesWritten,total);assert.equal(output.wholeChainComplete,false);
  assert.equal(output.observerExclusiveCpu,null);assert.equal(output.excludesSelf,true);
  const final=await readMetricPolicyValidation({out:dir,runId:'r1'});
  assert.equal(final.validation.fieldChecks.find(f=>f.name==='componentCpu').requiredSatisfied,true);
  assert.equal(final.validation.fieldChecks.find(f=>f.name==='stageBytes').requiredSatisfied,true);
  assert.equal(final.validation.wholeObserverChainComplete,false);
  await writeFile(path.join(dir,'collection.html'),'changed');
  await assert.rejects(readMetricPolicyValidation({out:dir,runId:'r1'}),/policy-output-hash-mismatch/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

// D07 revised user requirement is a versioned product-send boundary. Real reader must
// not backfill native receipt duration, accept dispatch failure as terminal, or use
// tool intentions as executed counts. Unit: same-record endpoints and boundary controls.
test('product turn v1 report requires exact send terminal and execution coverage',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-product-summary-'));
 const make=(attrs={},metrics={})=>({...event,eventName:'turn.product-summary',capability:'D07',source:'session.product-turn',
  attributes:{definitionVersion:'product-turn-v1',durationBoundary:'session-send-entry-to-product-terminal',endBoundary:'product-terminal',toolCountBoundary:'actual-execution-unique-id',toolCountCoverage:'complete',...attrs},
  measurements:Object.entries({duration:4,startMonotonicMs:1,endMonotonicMs:5,toolCount:2,...metrics}).map(([name,value])=>({name,value,unit:name==='toolCount'?'count':'ms',status:value===null?'unavailable':'collected',...(value===null?{missingReason:'execution-unproven'}:{})}))});
 try{
  const cases=[['valid',make(),true,true],['old', {...make(),eventName:'turn.native-closed'},false,false],
   ['wrong-version',make({definitionVersion:'native-turn'}),false,false],['undispatched',make({endBoundary:'dispatch-failed'}),false,false],
   ['intent',make({toolCountCoverage:'execution-unproven'}),true,false],['wrong-endpoint',make({},{duration:9}),false,true],
   ['unknown-tools',make({toolCountCoverage:'execution-unproven'},{toolCount:null}),true,false]];
  for(const [name,row,duration,tools]of cases){
   await writeFile(path.join(dir,'events.jsonl'),JSON.stringify(row));const read=await scanObservationFiles({raw:dir,files:['events.jsonl'],runId:'r1'});
   assert.equal(read.fieldChecks.find(f=>f.capability==='D07'&&f.name==='duration').collected,duration,name);
   const check=read.fieldChecks.find(f=>f.capability==='D07'&&f.name==='toolCount');assert.equal(check.collected,tools,name);
   if(name==='unknown-tools')assert.equal(check.missingReason,'execution-unproven');
  }
 }finally{await rm(dir,{recursive:true,force:true});}
});

// Metric policy v2: production scanner/writer, bounded raw fixtures. Versioned optional
// definitions must not hide execution errors, and exact new scopes cannot share a sample.
test('metric policy v2 preserves ten old definitions and requires exact directional and opt-in evidence',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-metric-policy-'));
 const field=(x,n)=>x.fieldChecks.find(f=>f.name===n);
 await mkdir(path.join(dir,'scope'));await mkdir(path.join(dir,'scope/window'));
 const heap=(status='collected',value=12)=>({...event,eventName:'renderer.heap-probe',capability:'D01',buildId:'b',attributes:{boundary:'cdp-isolate-cppgc-brief-not-all-blink-memory',status,pid:10,webContentsId:1,processCreatedAt:100,targetGeneration:1,probeId:'probe',probeStartedAt:1,probeEndedAt:2},measurements:[{name:'embedderHeapUsedSize',unit:'bytes',value,status:value===null?'unsupported':'collected',...(value===null?{missingReason:status}:{})}]});
 const db=direction=>({...event,eventName:'db.encode',capability:'D05',attributes:{direction,boundary:'postMessage-sync-serialization-and-enqueue-not-pure-encode'},measurements:[{name:'postMessageSyncMs',unit:'ms',value:2,status:'collected'}]});
 const run=async(rows,enabled=true)=>{await writeFile(path.join(dir,'scope/window/collector-manifest.json'),JSON.stringify({schemaVersion:'collection-v1',runId:'r1',buildId:'b',capabilities:[],rendererHeapProbe:{requested:enabled,enabled}}));await writeFile(path.join(dir,'scope/window/events.jsonl'),rows.map(JSON.stringify).join('\n'));return scanObservationFiles({raw:dir,files:['scope/window/events.jsonl'],runId:'r1'});};
 try{
  const read=await run([heap(),db('request')]);
  assert.equal(read.metricPolicy.version,'metric-policy-v2-20261201');
  // The 20 added memory observations are reported without expanding the 62 required fields.
  assert.equal(read.metricPolicy.definitionCounts.declared,92);
  assert.equal(read.metricPolicy.definitionCounts.required,62);
  assert.equal(field(read,'oilpan').required,false);assert.equal(field(read,'oilpan').policyStatus,'deprecated-replaced');assert.equal(field(read,'oilpan').collected,false);
  assert.equal(field(read,'targetIsolateCppHeapBytes').requiredSatisfied,true);
  const mixed=structuredClone(read);mixed.manifests[0].file='scope\\window\\collector-manifest.json';applyMetricPolicy(mixed,performanceCatalog);assert.equal(field(mixed,'targetIsolateCppHeapBytes').requiredSatisfied,true);
  mixed.manifests[0].file='other\\window\\collector-manifest.json';applyMetricPolicy(mixed,performanceCatalog);assert.equal(field(mixed,'targetIsolateCppHeapBytes').requiredSatisfied,false);
  assert.equal(field(read,'postMessageRequestSyncMs').requiredSatisfied,true);
  assert.equal(field(read,'postMessageResponseSyncMs').requiredSatisfied,false);
  const off=await run([],false);assert.equal(field(off,'targetIsolateCppHeapBytes').acceptanceStatus,'not-applicable');
  const missing=await run([]);assert.equal(field(missing,'targetIsolateCppHeapBytes').requiredSatisfied,false);
  const unsupported=await run([heap('unsupported-field',null)]);assert.equal(field(unsupported,'targetIsolateCppHeapBytes').acceptanceStatus,'not-applicable');
  const error=await run([heap('command-failed',null)]);assert.equal(field(error,'targetIsolateCppHeapBytes').requiredSatisfied,false);assert.equal(field(error,'targetIsolateCppHeapBytes').executionErrors,1);
  const forged=heap();forged.attributes.boundary='whole-blink';assert.equal(field(await run([forged]),'targetIsolateCppHeapBytes').collected,false);
  const legacy=await run([{...event,eventName:'resource.system',capability:'D01',source:'os',measurements:[{name:'systemCommitBytes',unit:'bytes',value:10,status:'collected'}]},{...event,eventName:'resource.system',capability:'D01',source:'node',measurements:[{name:'systemCommitBytes',unit:'bytes',value:null,status:'unsupported',missingReason:'no-portable-node-commit-api'}]}]);assert.equal(field(legacy,'systemCommit').requiredSatisfied,true);
  const optional=await run([{...event,eventName:'stream.dom-proxy',capability:'D11',measurements:[{name:'visibilityDelay',unit:'ms',value:null,status:'invalid',missingReason:'probe-failed'}]}]);
  assert.equal(field(optional,'visibilityDelay').required,false);assert.equal(field(optional,'visibilityDelay').acceptanceStatus,'optional-error');
 }finally{await rm(dir,{recursive:true,force:true});}
});

// Policy-v2 sampling opportunity: production scan + real frozen hashes/ranges. A
// first-sample null can be inapplicable only with exact subject and sealed lossless
// inventory; a configured cadence or a single interval value is not a second endpoint.
test('sampler policy proves exact subject opportunities without inventing intervals',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cindy-sampler-policy-'));
 const sample=(seq,value=null)=>({...event,eventName:'resource.sample',capability:'D01',buildId:'b',processInstanceId:'10:100',sequence:seq,monotonicMs:seq*10,attributes:{producerId:'fixture-p1',pid:10,startTimeUnixMs:100,operationWindowId:'w',captureWindowId:'w',sinkId:'sink'},measurements:[{name:'cpuWallInterval',unit:'ms',value,status:value===null?'unsupported':'collected',...(value===null?{missingReason:'first-sample'}:{})}]});
 const run=async(rows,change={})=>{
  const data=rows.map(JSON.stringify).join('\n'),bytes=Buffer.byteLength(data);await writeFile(path.join(dir,'events.jsonl'),data);
  await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({schemaVersion:'collection-export-v1',runId:'r1',buildId:'b',sinkId:'sink',frozen:true,partial:false,dropped:0,invalid:0,transitionDropped:0,failed:false,rendererDrained:true,
   acceptedSerializedBytes:bytes,recorderAccounting:{schemaVersion:'observer-accounting-v1',sinkId:'sink',boundary:'recorder-process-cumulative-after-stop-fsync',receivedRecords:rows.length,receivedSerializedBytes:bytes,writtenRecordBytes:bytes,retainedRecordBytes:bytes,evictedBytes:0,recorderCpuUserUs:1,recorderCpuSystemUs:1},observerExportAccounting:{boundary:'export-members-only-excludes-self-manifest',sourceReadBytes:bytes,destinationWrittenBytes:bytes},files:[{file:'events.jsonl',bytes,sha256:createHash('sha256').update(data).digest('hex'),partial:false}],continuity:[{producerId:'fixture-p1',clockDomain:'p1',first:1,last:rows.length,count:rows.length,sequenceRanges:[[1,rows.length]],internalGaps:[]}],...change}));
  return (await scanObservationFiles({raw:dir,files:['events.jsonl'],runId:'r1'})).fieldChecks.find(f=>f.name==='samplerActualIntervals');
 };
 try{
  const only=await run([sample(1)]);assert.equal(only.acceptanceStatus,'not-applicable');assert.equal(only.collected,false);assert.equal(only.instances[0].reason,'insufficient-sampling-opportunity');assert.equal(only.instances[0].scope.processInstanceId,'10:100');
  assert.equal((await run([sample(1),sample(2,10)])).requiredSatisfied,true);
  assert.equal((await run([sample(1)],{dropped:1})).requiredSatisfied,false);
  assert.equal((await run([{...sample(1),processInstanceId:'collector'}])).requiredSatisfied,false);
  assert.equal((await run([sample(1)],{continuity:[]})).requiredSatisfied,false);
  assert.equal((await run([sample(1,10)])).requiredSatisfied,false);
  const contradictory=sample(1,10);contradictory.attributes.firstSample=true;assert.equal((await run([contradictory])).requiredSatisfied,false);
 }finally{await rm(dir,{recursive:true,force:true});}
});
