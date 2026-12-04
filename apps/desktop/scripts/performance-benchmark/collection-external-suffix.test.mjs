import test from 'node:test';
import assert from 'node:assert/strict';
import {observerMetricInstances} from './collection-observer-accounting.mjs';

const file='owned/window-0.jsonl', manifest='owned/export-manifest.json';
const producerId='recorder:W', clockDomain=producerId, baseline=1731000000000;
const ticks=String(621355968000000000n+BigInt(baseline+150)*10000n);
const domain={source:'desktop.recorder',producerId,clockDomain,buildId:'b',scenarioId:'scene',operationWindowId:'cap',captureWindowId:'cap',tier:'real-path'};
const end=(n,t)=>({file,line:n-10,writerId:'W',writeSequence:n,sequence:n,runId:'r',unixMs:baseline+t,monotonicMs:t});
function fixture(){
 const first={...end(13,200),firstSample:true,nativeFirst:true}, last={...first};
 const subject={...domain,samplerPoint:'resource.external-process',processInstanceId:'7:'+ticks,identityValid:true,records:1,firstSampleRecords:1,first,last};
 const heartbeat={...domain,samplerPoint:'collector.heartbeat',processInstanceId:'W',first:end(11,100),last:end(14,300),records:2,identityValid:true};
 const stop={...domain,...end(15,400),processInstanceId:'W',zeroDrops:true,writesAgree:true,evictedBytes:3000};
 const writer={writerId:'W',evictions:[{writerId:'W',firstWrite:1,lastWrite:10,bytes:3000}],evictionRangesTruncated:0,
   retained:[{slot:0,first:11,last:15}],evictedBytes:3000};
 const r={file:manifest,status:'verified',frozen:true,drops:{sinkId:'W',count:0,ranges:[],rangesTruncated:0},
   collectionIntegrity:{invalid:0,transitionDropped:0,failed:false,rendererDrained:true,recorderSdkDiagnostics:{}},
   retentionReceipt:{file:'owned/retention.json',data:writer},
   producers:[{producerId,clockDomain,status:'range-count-matched',rangesMatch:true,overlap:false,internalGaps:[],ranges:[[11,15]]}]};
 const sink={sinkId:'W',runId:'r',buildId:'b',scenarioId:'scene',captureWindowId:'cap',manifest,evictedBytes:3000};
 const index={runId:'r',aggregation:{complete:true},manifests:[],observerAccounting:{sinks:[sink]},observerCostLedger:{components:[]},samplerIntervals:[],
   samplerEvidence:{complete:true,scopes:[heartbeat,subject],recorderStops:[stop]},continuity:{receipts:[r]},
   files:[{file,records:5,state:'scanned',invalid:0,positiveLossCounters:1}],
   lossEvidence:{examples:[{file,eventName:'collector.stop',measurement:'evictedBytes',value:3000}]}};
 return {index,first,stop,subject,heartbeat,writer,r,sink};
}
function outcome(v){return observerMetricInstances(v.index,'sampler-intervals-v1').find(x=>x.sampler==='resource.external-process');}
test('verified writer suffix can explain one post-eviction native birth, and never creates an interval',()=>{
 const result=outcome(fixture());
 assert.equal(result.status,'not-applicable');assert.equal(result.samples,0);assert.equal(result.endpointCount,1);
 assert.equal(result.opportunityProof.close.file,file);
});
for(const [name,damage] of Object.entries({
 'old process':v=>{v.subject.processInstanceId='7:'+String(BigInt(ticks)-1000000n);},
 'unknown native first':v=>{delete v.first.nativeFirst;},
 'other writer':v=>{v.stop.writerId='sibling';},
 'other window':v=>{v.stop.captureWindowId='other';},
 'other scenario':v=>{v.sink.scenarioId='other';},
 'no physical stop':v=>{v.index.samplerEvidence.recorderStops=[];},
 'post-stop producer records':v=>{v.r.producers[0].ranges[0][1]++;},
 'clock discontinuity':v=>{v.stop.unixMs+=100;},
 'unknown clock anchor':v=>{v.heartbeat.first.unixMs=null;},
 'late eviction':v=>{v.writer.evictions[0].lastWrite=13;},
 'undocumented loss':v=>{v.index.files[0].positiveLossCounters++;},
 'sampler dropped':v=>{v.stop.zeroDrops=false;},
 'unseen additional retained slot':v=>{v.writer.retained.push({slot:2,first:16,last:19});},
 'truncated retention ledger':v=>{v.writer.evictionRangesTruncated++;},
 'producer sequence gap':v=>{v.r.producers[0].internalGaps=[[12,12]];},
 'SDK validation failure':v=>{v.r.collectionIntegrity.recorderSdkDiagnostics.invalid=1;},
 'counterexample from second producer':v=>{v.stop.producerId='recorder:other';},
})){
 test('first-only evidence stays incomplete with '+name,()=>{const v=fixture();damage(v);assert.equal(outcome(v).status,'incomplete');});
}

test('same-writer exact counts determine eligibility regardless of which capture filled display examples',()=>{
 const v=fixture(), f=v.index.files[0];
 f.positiveLossCounters=35;
 f.recorderEvictions={writerId:'W',count:35,maxBytes:3000};
 for(const other of [0,16,32]){
   v.index.lossEvidence.examples=Array.from({length:32},(_,i)=>({file:i<other?'sibling/window-0.jsonl':file,
     measurement:'evictedBytes',eventName:'collector.heartbeat',value:2000}));
   assert.equal(outcome(v).status,'not-applicable');
 }
 for(const inconsistent of [undefined,{writerId:'other',count:35,maxBytes:3000},
   {writerId:'W',count:34,maxBytes:3000},{writerId:'W',count:35,maxBytes:3001}]){
   f.recorderEvictions=inconsistent;
   assert.equal(outcome(v).status,'incomplete');
 }
});
