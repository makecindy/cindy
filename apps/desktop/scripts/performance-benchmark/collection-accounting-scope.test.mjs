import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {scanObservationFiles} from './collection-observations.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
const window=(dir,status='frozen')=>({manifest:dir+'/export-manifest.json',status,identity:{runId:'r1',buildId:'b',scenarioId:'scene'}});
const sample=(sink)=>({schemaVersion:'collection-v1',eventName:'resource.sample',capability:'D01',source:'desktop',runId:'r1',
 buildId:'b',scenarioId:'scene',processInstanceId:'10:100',clockDomain:'clock',processRole:'main',sequence:1,monotonicMs:10,
 wallClockAnchor:{unixMs:1000,monotonicMs:0,uncertaintyMs:0},quality:{status:'collected',tier:'real-path'},
 attributes:{producerId:'producer',sinkId:sink,captureWindowId:'w',operationWindowId:'w',pid:10,startTimeUnixMs:100},
 measurements:[{name:'cpuWallInterval',value:null,status:'unsupported',unit:'ms',missingReason:'first-sample'}]});

test('actual registered recorder and build exports remain distinct from specialist JSONL and unsealed recorder',async t=>{
 const raw=await mkdtemp(path.join(os.tmpdir(),'cindy-ledger-scope-'));
 t.after(()=>rm(raw,{recursive:true,force:true}));
 for(const dir of ['healthy','partial','build','specialist'])await mkdir(path.join(raw,dir));
 const files=[];
 for(const [dir,e] of [['healthy',sample('ok')],['partial',sample('partial')],['build',{...sample('build'),eventName:'vite.build-start',capability:'D14',source:'vite-plugin',attributes:{operationWindowId:'w',captureWindowId:'w'},measurements:[]}],['specialist',{business:'other-event'}]]){
  const f=dir+'/events.jsonl',body=JSON.stringify(e)+'\n',bytes=Buffer.byteLength(body);
  await writeFile(path.join(raw,f),body);files.push(f);
  if(dir==='specialist')continue;
  const members=[{file:'events.jsonl',bytes,sha256:hash(body),partial:false}];
  let sinkId,recorderAccounting;
  if(dir==='build'){
   const collector=JSON.stringify({schemaVersion:'collection-v1',collectorId:'dev-startup-vite-main',runId:'r1',buildId:'b',packageIncluded:false,capabilities:[{capability:'D14',supported:true}]});
   await writeFile(path.join(raw,dir,'collector-manifest.json'),collector);
   members.push({file:'collector-manifest.json',bytes:Buffer.byteLength(collector),sha256:hash(collector),partial:false});
  }else {
   sinkId=e.attributes.sinkId;
   recorderAccounting={schemaVersion:'observer-accounting-v1',sinkId,boundary:'recorder-process-cumulative-after-stop-fsync',
    receivedRecords:1,receivedSerializedBytes:bytes,writtenRecordBytes:bytes,retainedRecordBytes:bytes,evictedBytes:0,recorderCpuUserUs:1,recorderCpuSystemUs:2};
  }
  const copied=members.reduce((n,v)=>n+v.bytes,0);
  const m={schemaVersion:'collection-export-v1',scenarioId:'scene',buildId:'b',runId:'r1',sinkId,recorderAccounting,
   frozen:dir!=='partial',partial:dir==='partial',dropped:0,invalid:0,transitionDropped:0,failed:false,rendererDrained:true,acceptedSerializedBytes:bytes,
   continuity:dir==='build'?[]:[{producerId:'producer',clockDomain:'clock',first:1,last:1,count:1,sequenceRanges:[[1,1]],internalGaps:[]}],
   files:members,observerExportAccounting:{boundary:'export-members-only-excludes-self-manifest',sourceReadBytes:copied,destinationWrittenBytes:copied}};
  await writeFile(path.join(raw,dir,'export-manifest.json'),JSON.stringify(m));
 }
 const scan=(windows)=>scanObservationFiles({raw,runId:'r1',files,accountingWindows:windows});
 const windows=[window('healthy'),window('partial','partial'),window('build')];
 const indexed=await scan(windows);
 assert.deepEqual(indexed.observerAccounting.sinks.map(s=>s.sinkId),['ok']);
 assert.deepEqual(indexed.observerAccounting.issues,[{file:'partial/export-manifest.json',reason:'accounting-window-not-complete'}]);
 const intervals=indexed.fieldChecks.find(f=>f.name==='samplerActualIntervals').instances;
 assert.equal(intervals.find(v=>v.scope?.sinkId==='ok').reason,'insufficient-sampling-opportunity');
 assert.equal(intervals.find(v=>v.scope?.sinkId==='partial').status,'incomplete');
 assert.equal(indexed.fieldChecks.find(f=>f.name==='stageBytes').requiredSatisfied,false);
 const rejected=await scan([window('healthy'),window('build'),window('partial','rejected')]);
 assert.ok(rejected.observerAccounting.issues.some(v=>v.reason==='accounting-window-unregistered'));
 const body=JSON.stringify(sample('unexpected'));
 await writeFile(path.join(raw,'specialist','events.jsonl'),body);
 const unknown=await scan(windows);
 assert.ok(unknown.observerAccounting.issues.some(v=>v.file==='specialist/export-manifest.json'));
});
