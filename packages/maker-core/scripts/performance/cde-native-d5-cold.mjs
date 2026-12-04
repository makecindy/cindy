// Strictly serial process-cold native resume. No Desktop, real provider, OS cache eviction, or timing benchmark.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const [engine,outArg,sizeArg]=process.argv.slice(2),size=Number(sizeArg);
assert(['codex','claude'].includes(engine)&&outArg&&[4096,65536].includes(size),'codex|claude NEW_OUTPUT 4096|65536');
const root=process.cwd(),out=path.resolve(outArg);await mkdir(out);
const sha=v=>createHash('sha256').update(v).digest('hex');
const worker=fileURLToPath(new URL('./cde-native-d5-cold-worker.mjs',import.meta.url));
const report={purpose:'functional-native-D5-process-cold-resume',engine,resultBytes:size,phases:[],passed:false,physicalDiskCacheEviction:false,
 directDiskSyscallObservation:false,unknown:{internalReconstructionMs:null,historyRestoreMs:null,physicalReadMs:null,fsync:null},formalSamples:0,providerUsage:null};
try{
 for(const phase of ['seed','resume']){
  if(phase==='resume'){
   const seed=JSON.parse(await readFile(path.join(out,'seed','report.json'),'utf8'));assert(seed.passed&&seed.nativeProcessesExited&&seed.stdioProcessesExited);
   const checks=[...seed.processes.map(p=>p.pid),...seed.stdioExitChecks.map(p=>p.pid)];
   report.preResumeExitChecks=checks.map(pid=>{let absent=false;try{process.kill(pid,0);}catch(e){absent=e.code==='ESRCH';}assert(absent,'seed process still exists');return {pid,absent};});
  }
  const row={phase,startedAt:performance.now()};report.phases.push(row);
  const child=spawn(process.execPath,[worker,engine,out,String(size),phase],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});row.observerPid=child.pid;
  const stdout=[],stderr=[];child.stdout.on('data',c=>stdout.push(c));child.stderr.on('data',c=>stderr.push(c));
  const [code,signal]=await once(child,'close');Object.assign(row,{exitCode:code,signal,closedAt:performance.now()});
  await writeFile(path.join(out,phase+'-stdout.txt'),Buffer.concat(stdout),{flag:'wx'});await writeFile(path.join(out,phase+'-stderr.txt'),Buffer.concat(stderr),{flag:'wx'});
  assert.equal(code,0,'worker failed: '+Buffer.concat(stderr).toString().slice(-1000));
  const file=path.join(out,phase,'report.json'),raw=await readFile(file),data=JSON.parse(raw);assert(data.passed&&data.nativeProcessesExited&&data.stdioProcessesExited);
  row.report={path:phase+'/report.json',sha256:sha(raw)};row.nativeHandleId=data.nativeHandleId;row.nativePids=data.processes.map(p=>p.pid);
  assert.equal(row.observerPid,data.observerPid);assert.throws(()=>process.kill(child.pid,0),e=>e.code==='ESRCH');row.observerExited=true;
 }
 const [seed,resume]=report.phases;assert.notEqual(seed.observerPid,resume.observerPid);assert(resume.startedAt>seed.closedAt);assert.equal(seed.nativeHandleId,resume.nativeHandleId);
 assert(seed.nativePids.every(pid=>!resume.nativePids.includes(pid)),'native process reused');report.passed=true;
}catch(e){report.error={name:e.name,message:e.message};process.exitCode=1;}
report.driverSha256=sha(await readFile(fileURLToPath(import.meta.url)));await writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify({engine,resultBytes:size,passed:report.passed,error:report.error}));
