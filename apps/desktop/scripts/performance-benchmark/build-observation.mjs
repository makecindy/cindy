import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createPerformanceSdk, resolveCollectionPolicy, collectionEnabled, collectionMeasurement } from '../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
import { performanceCatalog } from '../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
const exec=promisify(execFile);
const windowsScript = (pid) => `$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process ${pid ? `-Filter 'ProcessId=${pid}'` : ''} | ForEach-Object { [pscustomobject]@{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;started=$_.CreationDate.ToUniversalTime().ToString('o');cpuUs=if($null -ne $_.KernelModeTime -and $null -ne $_.UserModeTime){([double]$_.KernelModeTime+[double]$_.UserModeTime)/10};rss=$_.WorkingSetSize;readBytes=$_.ReadTransferCount;writeBytes=$_.WriteTransferCount} }) | ConvertTo-Json -Compress`;
/** No command lines or user paths leave the OS probe. PID + creation time is the identity. */
export async function processSnapshot(pid) {
  if(pid!==undefined && (!Number.isSafeInteger(pid)||pid<=0))throw Error('Invalid process ID');
  if(process.platform==='win32') {
    const {stdout}=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',windowsScript(pid)],{windowsHide:true,maxBuffer:16*1024*1024,timeout:15000});
    const rows=JSON.parse(stdout.replace(/^\uFEFF/,'').trim()||'[]');return Array.isArray(rows)?rows:[rows];
  }
  const {stdout}=await exec('ps',['-axo','pid=,ppid=,lstart=,time=,rss='],{maxBuffer:16*1024*1024,timeout:15000});
  return Promise.all(stdout.trim().split('\n').filter(Boolean).map(async line=>{
    const m=line.trim().match(/^(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+([\d:.-]+)\s+(\d+)$/);
    if(!m)return null;
    const time=m[4].split('-'),days=time.length>1?Number(time.shift()):0;
    const parts=time[0].split(':').map(Number).reverse();
    const row={pid:Number(m[1]),ppid:Number(m[2]),started:m[3],cpuUs:(days*86400+(parts[2]??0)*3600+(parts[1]??0)*60+parts[0])*1e6,rss:Number(m[5])*1024};
    if(process.platform==='linux')try{const io=await readFile('/proc/'+row.pid+'/io','utf8');for(const [key,name] of [['read_bytes','readBytes'],['write_bytes','writeBytes']])row[name]=Number(io.match(new RegExp('^'+key+': (\\d+)','m'))?.[1]);}catch{}
    return row;
  })).then(rows=>rows.filter(Boolean));
}
export function selectProcessTree(rows,rootPid,known=new Set()) {
  const picked=new Map();let changed=true;
  for(const row of rows)if(known.has(`${row.pid}:${row.started}`))picked.set(row.pid,row);
  if(!known.size){const root=rows.find(r=>r.pid===rootPid);if(root)picked.set(root.pid,root);}
  while(changed){changed=false;for(const row of rows)if(!picked.has(row.pid)&&picked.has(row.ppid)){picked.set(row.pid,row);changed=true;}}
  return [...picked.values()];
}
/** Explicit dev-build wrapper. It does not relabel build peaks as application residency. */
export async function observeBuild({command,args=[],cwd=process.cwd(),out,tool='build',runId=randomUUID(),intervalMs=1000,signal,probe=processSnapshot,afterExitMs=0,collectionConfig,environment=process.env}) {
  if(!Number.isFinite(afterExitMs)||afterExitMs<0||afterExitMs>30000)throw Error('Invalid bounded post-exit observation');
  const policy=resolveCollectionPolicy({defaultEnabled:true,host:collectionConfig,environment});
  if(!policy.enabled){
    // The requested build still runs; no observer probe/timer/output is created.
    const child=spawn(command,args,{cwd,stdio:'ignore',windowsHide:true});let cancelRequested=false;
    const cancel=()=>{cancelRequested=true;child.kill('SIGTERM');};signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();
    const result=await new Promise(resolve=>{child.once('error',error=>resolve({code:null,reason:error.code??'spawn-failed'}));child.once('exit',(code,signal)=>resolve({code,signal}));});
    signal?.removeEventListener('abort',cancel);return {runId,file:null,...result,cancelRequested,disabled:true,effectivePolicy:policy,scope:'development-build'};
  }
  const sampleEnabled=collectionEnabled(policy,{capability:'D14',module:'build.process'});
  await mkdir(out,{recursive:true});const file=path.join(out,'build-observations.jsonl');
  const instance=randomUUID(),operationId=randomUUID(),anchor={unixMs:Date.now(),monotonicMs:performance.now(),uncertaintyMs:null};
  let sequence=0,writes=Promise.resolve(),bytes=0;const cpu=process.cpuUsage();
  const sdk=createPerformanceSdk({catalog:performanceCatalog,policy,sink:event=>{
    const line=JSON.stringify(event)+'\n';bytes+=Buffer.byteLength(line);writes=writes.then(()=>appendFile(file,line));
  }});
  const emit=(eventName,measurements=[],attributes={},extra={})=>{
    sdk.emit(eventName,()=>({schemaVersion:'collection-v1',eventName,capability:'D14',source:'build-wrapper',processInstanceId:instance,
      processRole:'build-observer',clockDomain:instance,monotonicMs:performance.now(),wallClockAnchor:anchor,runId,operationId,
      platform:process.platform,route:'development-build',sequenceScope:instance,sequence:++sequence,measurements,attributes:{tool,...attributes},quality:{status:'collected',tier:'real-path'},...extra}));
  };
  const metric=(name,value,unit)=>collectionMeasurement(name,value,unit,{invalidStatus:'unsupported',missingReason:'platform-process-api-unavailable'});
  emit('build.start');
  const child=spawn(command,args,{cwd,stdio:'ignore',windowsHide:true});
  child.once('spawn',()=>emit('build.spawn',[metric('osStartTime',null,'ms')],{pid:child.pid,parentPid:process.pid}));
  const completed=new Promise(resolve=>{child.once('error',error=>resolve({code:null,reason:error.code??'spawn-failed'}));child.once('exit',(code,sig)=>resolve({code,signal:sig}));});
  let cancelRequested=false;
  const cancel=()=>{cancelRequested=true;emit('build.cancel-request');child.kill('SIGTERM');};
  signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();
  const known=new Set(),last=new Map();let sampling=Promise.resolve(),stopped=false;
  const sample=async()=>{
    if(!sampleEnabled)return;
    const before=performance.now();
    try {
      const rows=selectProcessTree(await probe(),child.pid,known),alive=new Set();
      for(const row of rows){const id=`${row.pid}:${row.started}`;alive.add(id);known.add(id);
        emit(last.has(id)?'build.process-sample':'build.process-start',[
          metric('cpuCumulative',row.cpuUs,'us'),metric('workingSet',row.rss,'bytes'),metric('ioRead',row.readBytes,'bytes'),metric('ioWrite',row.writeBytes,'bytes'),
          metric('sampleInterval',last.has(id)?performance.now()-last.get(id):undefined,'ms')],{pid:row.pid,parentPid:row.ppid,processStart:row.started,observedProcessInstanceId:id,
            ioAccounting:process.platform==='win32'?'process-transfer':process.platform==='linux'?'proc-physical-bytes':'unsupported'});last.set(id,performance.now());}
      for(const id of [...last.keys()])if(!alive.has(id)){emit('build.process-exit-observed',[],{observedProcessInstanceId:id,exitReason:'unavailable'});last.delete(id);}
      emit('build.observer-sample',[metric('probeWall',performance.now()-before,'ms')]);
    }catch(error){emit('build.sampling-unavailable',[],{reason:error.code??'probe-failed'},{quality:{status:'unavailable',tier:'real-path',missingReason:'process-probe-failed'}});}
  };
  const tick=()=>{sampling=sampling.then(()=>stopped?undefined:sample());};tick();
  // Do not queue probes when the OS sampler takes longer than the requested interval.
  let busy=false;const timer=sampleEnabled?setInterval(()=>{if(busy)return;busy=true;sampling=sampling.then(sample).finally(()=>{busy=false;});},intervalMs):null;
  const result=await completed;stopped=true;if(timer)clearInterval(timer);signal?.removeEventListener('abort',cancel);
  await sampling;await sample();emit('build.exit',[],{exitCode:result.code,signal:result.signal??null,reason:result.reason??null,remainingObservedProcesses:last.size});
  const tailEnd=performance.now()+afterExitMs;
  while(afterExitMs&&last.size&&performance.now()<tailEnd){await new Promise(resolve=>setTimeout(resolve,Math.min(intervalMs,Math.max(0,tailEnd-performance.now()))));await sample();}
  if(afterExitMs)emit('build.post-exit-window',[],{requestedMs:afterExitMs,remainingObservedProcesses:last.size,retainedSubtree:last.size>0});
  const used=process.cpuUsage(cpu);emit('build.observer-cost',[metric('observerCpu',used.user+used.system,'us'),metric('observerBytes',bytes,'bytes')]);await writes;
  await writeFile(path.join(out,'collector-manifest.json'),JSON.stringify({schemaVersion:'collection-v1',collectorId:'build-wrapper',processInstanceId:instance,runId,platform:process.platform,packageIncluded:false,effectivePolicy:policy,sdkDiagnostics:sdk.diagnostics(),capabilities:[{capability:'D14',supported:true}]}));
  return {runId,operationId,file,...result,cancelRequested,remainingObservedProcesses:last.size,effectivePolicy:policy,tier:'real-path',scope:'development-build',nativeBuildVerified:false};
}
/** Optional Vite plugin: records stage/module counts only, never module names or source. */
export function buildObservationPlugin(emit) {
  let modules=0,moduleBytes=0;const safe=(stage)=>{try{emit({stage,modules,moduleBytes,clockDomain:'vite-process',monotonicMs:performance.now()});}catch{}};
  return {name:'cindy-build-observation',buildStart(){modules=0;moduleBytes=0;safe('build-start');},transform(code){modules++;moduleBytes+=Buffer.byteLength(code);return null;},buildEnd(error){safe(error?'build-failed':'build-end');},closeBundle(){safe('close-bundle');}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const argv=process.argv.slice(2),split=argv.indexOf('--');
  if(split<1)throw Error('Usage: node build-observation.mjs OUTPUT -- EXECUTABLE [ARGS]');
  observeBuild({out:path.resolve(argv[0]),command:argv[split+1],args:argv.slice(split+2)})
    .then(result=>console.log(JSON.stringify(result,null,2)))
    .catch(error=>{console.error(error);process.exitCode=1;});
}
