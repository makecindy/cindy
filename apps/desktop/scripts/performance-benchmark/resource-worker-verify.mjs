/** Verify isolated genuine file-worker receipts; never starts Electron. */
import assert from 'node:assert/strict';
import {readFile,writeFile,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
const [dirArg,output]=process.argv.slice(2);assert(dirArg&&output);const dir=await realpath(dirArg),sha=b=>createHash('sha256').update(b).digest('hex');const hash=async f=>sha(await readFile(f));
const bytes=await readFile(path.join(dir,'report.json')),r=JSON.parse(bytes);assert(r.passed&&r.closed&&r.mainExited&&r.sourcesStable);assert.equal(r.mainPid,r.mainIdentity.pid);
assert.equal(await realpath(r.mainIdentity.userData),await realpath(path.join(dir,'runtime/profile')));assert.equal(r.workerStart.pid,r.mainPid);assert(r.workerStart.fileWorker&&r.workerStart.queryReplyVerified);
assert.equal(await hash(path.join(dir,'runtime/adapter.cjs')),r.build.adapterSha256);assert.equal(await hash(path.join(dir,'runtime/dbWorker.cjs')),r.build.workerSha256);assert.deepEqual(r.sourceBefore,r.sourceAfter);
assert.deepEqual(r.samples.map(s=>s.phase),['before-worker','worker-ready','after-queries','worker-closed']);
let previous;
for(const s of r.samples){assert.deepEqual(JSON.parse(await readFile(path.join(dir,'resources-'+s.phase+'.json'),'utf8')),s);assert.equal(s.mainPid,r.mainPid);assert.equal(s.processes.find(p=>p.role==='main').pid,r.mainPid);
 for(const p of s.processes){assert(p.createdAt&&Number.isFinite(p.cpuSeconds)&&p.cpuSeconds>=0&&p.workingSetKB>0);if(previous){const old=previous.processes.find(o=>o.role===p.role);assert.equal(old.pid,p.pid);assert.equal(old.createdAt,p.createdAt);assert(p.cpuSeconds>=old.cpuSeconds);}}
 if(s.worker.status==='present'){assert.equal(s.worker.pid,r.mainPid);assert.equal(s.worker.nodeThreadId,r.workerStart.nodeThreadId);assert.equal(s.worker.sharedWorkingSetWithPid,r.mainPid);assert.equal(s.worker.workingSetKB,null);if(s.worker.cpu)assert(s.worker.cpu.totalSeconds>=0&&s.worker.cpu.totalSeconds===(s.worker.cpu.userMicroseconds+s.worker.cpu.systemMicroseconds)/1000000);if(s.worker.heap)assert(s.worker.heap.usedBytes>=0&&s.worker.heap.totalBytes>=s.worker.heap.usedBytes);}
 previous=s;
}
assert.equal(r.samples[0].worker.status,'not-present');const last=r.samples.at(-1).worker;assert.equal(last.status,'exited');assert.equal(last.nodeThreadId,-1);assert(last.exitObserved);
assert.equal(r.queries.attempted,10);assert.equal(r.queries.completed,10);assert.equal(r.queries.failed,0);
const result={schema:'cindy-worker-resource-verification',passed:true,reportSha256:sha(bytes),adapterSha256:r.build.adapterSha256,workerSha256:r.build.workerSha256,nativeBindingSha256:r.nativeBindingSha256??null,sourceBeforeAfterStable:true,main:{pid:r.mainPid,createdAt:r.samples[0].processes.find(p=>p.role==='main').createdAt,userData:r.mainIdentity.userData,physicalExitReported:r.mainExited},launcher:{pid:r.launcherPid,physicalExitReported:r.launcherExited},renderer:{pid:r.samples[0].rendererPid,createdAt:r.samples[0].processes.find(p=>p.role==='renderer').createdAt},worker:{nodeThreadId:r.workerStart.nodeThreadId,sharedMainPid:r.mainPid,physicalExitEvent:true,independentWorkingSet:null,cpuExposed:r.samples[1].worker.cpu!==null,heapExposed:r.samples[1].worker.heap!==null},denominator:{bootstrapQueries:1,loopAttempted:10,loopCompleted:10,loopFailed:0},boundaries:['Production file Worker module and transport; no full Desktop bootstrap/DbClient boundary','In-memory synthetic database; no persistence workload','Single functional profile, no resource distribution','Main working set includes Worker; do not add again','Known CN login instance not sampled']};
await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({passed:true,reportSha256:result.reportSha256,verificationSha256:await hash(output),worker:result.worker}));
