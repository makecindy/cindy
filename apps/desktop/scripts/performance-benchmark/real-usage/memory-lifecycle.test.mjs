import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {validatePrivateMemoryStage} from './memory-lifecycle.mjs';

// Artifact protocol integration tier, synthetic tiny files only. Production
// stage acceptance previously passed with missing Native/DB originals. Existing
// CDP chunk tests do not exercise subreceipts or native coverage. Minimal failure:
// valid Main snapshot plus a failed native subreceipt must reject completion.
// No package, SQLite, subprocess or real timer is used. Budget: <5 seconds.
// Measured with existing driver/analyzer regressions: 0.42 seconds, 12 tests.
async function fixture(stage='baseline') {
  const directory=await mkdtemp(path.join(os.tmpdir(),'cindy-private-stage-'));
  const identity={runId:'run',buildId:'build',scenarioId:'memory',windowId:'window',requestId:'request',pid:7,stage};
  const artifact=async(relative,data)=>{
    const file=path.join(directory,relative),bytes=Buffer.from(typeof data==='string'?data:JSON.stringify(data));
    await writeFile(file,bytes);return {file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  };
  await mkdir(path.join(directory,stage));await mkdir(path.join(directory,`db-${stage}`));
  const main=await artifact(`main-${stage}.heapsnapshot`,'{"private":"heap-content"}');
  const attr={type:'scalar',units:'bytes',value:'10'};
  const trace={traceEvents:[7,9].flatMap(pid=>[
    {ph:'v',pid,id:'dump',ts:1,args:{dumps:{allocators:{[pid===9?'gpu':'malloc']:{guid:String(pid),attrs:{size:attr}}}}}},
    {ph:'v',pid,id:'sample',ts:2,args:{dumps:{heaps_v2:{allocators:{malloc:{sizes:[100000],nodes:[1],counts:[1]}},maps:{private:'native-private-map'}}}}},
  ])};
  const native={schema:'cindy-private-native-memory-v1',...identity,mainPid:7,status:'collected',bufferFull:false,
    stableProcessIdentities:[{pid:7,creationTime:10,role:'Browser'},{pid:9,creationTime:11,role:'GPU'}],
    virtualMemory:{status:'collected',processes:[{pid:7,status:'collected'},{pid:9,status:'collected'}]},
    ...await artifact(path.join(stage,'native-memory.json'),trace)};
  const counters={cacheUsedBytes:128,schemaUsedBytes:64,statementUsedBytes:16,lookasideUsedSlots:0};
  const release=stage==='archived-idle';
  const worker={...identity,status:'collected',threadId:1,generation:'generation-1',
    heap:await artifact(path.join(`db-${stage}`,'worker-1.heapsnapshot'),'worker-private-heap'),
    sqlite:{status:'collected',sqlite:{before:counters,after:release?{...counters,cacheUsedBytes:0}:null,
      releaseRequested:release,releaseResult:release?0:null,extensionSha256:'a'.repeat(64)}}};
  const workers={schema:'cindy-private-db-memory-v1',...identity,status:'collected',releaseSqliteRequested:release,workers:[worker]};
  const receipt={schema:'cindy-private-main-heap-v2',...identity,status:'collected',mainStatus:'collected',...main,native,workers};
  const sync=async()=>{
    await writeFile(path.join(directory,stage,'receipt.json'),JSON.stringify(receipt.native));
    await writeFile(path.join(directory,`db-${stage}`,'receipt.json'),JSON.stringify(receipt.workers));
  };
  await sync();
  return {directory,receipt,trace,artifact,sync,validate:()=>validatePrivateMemoryStage(receipt,{directory,stage,identity,mainPid:7,requestId:'request'}),
    cleanup:async()=>{assert(path.dirname(directory)===path.resolve(os.tmpdir())&&path.basename(directory).startsWith('cindy-private-stage-'));await rm(directory,{recursive:true,force:true});}};
}
test('complete originals return only verified counters and references, without private native maps or heap strings',async()=>{
  const f=await fixture();try{const value=await f.validate();assert.equal(value.status,'collected');
    assert.equal(value.native.coverage.complete,true);assert.equal(value.workers.length,1);
    assert.match(value.main.sha256,/^[a-f0-9]{64}$/);assert(!JSON.stringify(value).includes('native-private-map'));assert(!JSON.stringify(value).includes('heap-content'));
  }finally{await f.cleanup();}
});
test('main success cannot conceal native failure, wrong request identity, missing DB workers or missing native coverage',async()=>{
  const f=await fixture();try{
    const original=structuredClone(f.receipt);
    for(const mutate of [r=>{r.native.status='capture-failed';},r=>{r.native.requestId='other';},r=>{r.workers.workers=[];},
      r=>{r.workers.workers[0].runId='other';},r=>{r.native.virtualMemory.status='unavailable';}]){
      Object.assign(f.receipt,structuredClone(original));mutate(f.receipt);await f.sync();await assert.rejects(f.validate);
    }
  }finally{await f.cleanup();}
});
test('subartifact tampering, substituted paths and independently changed receipt cannot be accepted',async()=>{
  const f=await fixture();try{
    await writeFile(f.receipt.native.file,'x');await assert.rejects(f.validate,/size mismatch/);
    Object.assign(f.receipt.native,await f.artifact(path.join('baseline','native-memory.json'),f.trace));await f.sync();
    await writeFile(path.join(f.directory,'baseline','receipt.json'),JSON.stringify({...f.receipt.native,status:'incomplete'}));
    await assert.rejects(f.validate,/receipt differs/);await f.sync();
    f.receipt.workers.workers[0].heap.file=path.join(f.directory,'outside.heapsnapshot');await f.sync();await assert.rejects(f.validate,/artifact path/);
    f.receipt.workers.workers[0].heap.file=path.join(f.directory,'db-baseline','worker-1.heapsnapshot');
    f.receipt.workers.workers[0].heap.sha256='0'.repeat(64);await f.sync();await assert.rejects(f.validate,/SHA mismatch/);
    f.receipt.native.requestId='changed-after-original';await assert.rejects(f.validate,/Unbound/);
  }finally{await f.cleanup();}
});
test('archive requires successful SQLite release with measured after counters and matching worker stage',async()=>{
  const f=await fixture('archived-idle');try{
    assert.equal((await f.validate()).workers[0].sqlite.releaseResult,0);
    const sqlite=f.receipt.workers.workers[0].sqlite.sqlite;
    sqlite.releaseResult=1;await f.sync();await assert.rejects(f.validate,/release result/);
    sqlite.releaseResult=0;sqlite.after=null;await f.sync();await assert.rejects(f.validate,/release result/);
    sqlite.after=sqlite.before;f.receipt.workers.workers[0].stage='loaded';await f.sync();await assert.rejects(f.validate,/worker identity/);
  }finally{await f.cleanup();}
});
