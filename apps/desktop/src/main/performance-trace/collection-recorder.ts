import { recorderSdkSource } from '@cindy/maker-shared/performance-recorder-sdk';
import { performanceCatalog } from '@cindy/maker-shared/performance-catalog';
import type { EffectiveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';
import { collectionPolicy } from './collection-context';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { validatePerformanceObservation, type PerformanceObservationSink } from '@cindy/maker-shared/performance-observation';

/** Independent process persists before ACK and records IPC disconnect on parent exit.
 * No credentials/environment are inherited. Electron RunAsNode availability is reported
 * as a collector failure if disabled by the packaged runtime. */
export const RECORDER_SOURCE = recorderSdkSource + String.raw`
const workerData = JSON.parse(process.env.CINDY_COLLECTION_CONFIG);
const electronPort=process.parentPort;
const parentPort = electronPort ? {on:(name,fn)=>electronPort.on(name,e=>fn(e.data)),postMessage:value=>electronPort.postMessage(value),close:()=>process.exit(0)} : {on:(name,fn)=>process.on(name,fn),postMessage:value=>{if(process.connected)process.send(value)},close:()=>process.disconnect()};
const fs = require('node:fs'); const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { execFile } = require('node:child_process');
const { directory, maxBytes, slots, maxAgeMs, heartbeatMs, instance, tier } = workerData;
if(!workerData.policy.enabled)process.exit(0);
const ownPoints=new Map(workerData.catalog.flatMap(point=>collectionSdk.pointNames(point).map(name=>[name,point])));
const ownSdk=collectionSdk.createPerformanceSdk({catalog:workerData.catalog,policy:workerData.policy,sink:write});
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const lock=path.join(directory,'writer.lock');
// One recorder per local directory. A second shared-profile instance must not truncate
// the active writer's windows. PID reuse conservatively keeps the lock unavailable.
try { const old=JSON.parse(fs.readFileSync(lock,'utf8')); let alive=true;
  try {process.kill(old.pid,0)}catch(e){if(e.code==='ESRCH')alive=false}
  if(!alive)fs.unlinkSync(lock);
}catch(e){if(e.code!=='ENOENT')throw e}
const lockFd=fs.openSync(lock,'wx',0o600);fs.writeSync(lockFd,JSON.stringify({pid:process.pid,instance}));fs.closeSync(lockFd);
let slot = 0, size = 0, writes = 0, dropped = 0, lastSeen = performance.now(), lastWriteMs = 0, openedAt=Date.now();
let parentDropped=0,parentInvalid=0,parentPending=0,evictedBytes=0,writtenBytes=0,lastSyncMs=0,receivedSerializedBytes=0,receivedRecords=0;
let lastHeartbeatAt;
let fd; let producerSequence=0, writeSequence=0;
const retained=new Map(), evictions=[];let evictionRangesTruncated=0;
function rememberEviction(i,bytes,reason){const range=retained.get(i);evictions.push({slot:i,bytes,reason,writerId:range?instance:null,firstWrite:range?.first??null,lastWrite:range?.last??null});retained.delete(i);if(evictions.length>64){evictions.shift();evictionRangesTruncated++;}}
function retention(){fs.writeFileSync(path.join(directory,'retention.json'),JSON.stringify({writerId:instance,evictions,evictionRangesTruncated,retained:[...retained].map(([slot,range])=>({slot,...range})),evictedBytes}),{mode:0o600});}
const filename = i => path.join(directory, 'window-' + i + '.jsonl');
function expire() {
  for (let i=0;i<slots;i++) { const f=filename(i); try {
    if (Date.now()-fs.statSync(f).mtimeMs>maxAgeMs && i!==slot) {const bytes=fs.statSync(f).size;evictedBytes+=bytes;rememberEviction(i,bytes,'age');fs.unlinkSync(f);retention();}
  } catch {} }
}
// Preserve previous windows on restart; overwrite only the oldest slot.
const ages = Array.from({length:slots}, (_,i)=> {try{return fs.statSync(filename(i)).mtimeMs}catch{return 0}});
slot = ages.indexOf(Math.min(...ages));
function open() { try{const bytes=fs.statSync(filename(slot)).size;evictedBytes+=bytes;rememberEviction(slot,bytes,'rotation-or-restart')}catch{} fd=fs.openSync(filename(slot),'w',0o600); size=0; openedAt=Date.now(); expire(); retention(); }
open();
function write(event) {
  event={...event,attributes:{...event.attributes,writeSequence:++writeSequence,writerId:instance}};
  const line=JSON.stringify(event)+'\n'; const bytes=Buffer.byteLength(line);
  if(bytes>maxBytes){dropped++;return;}
  if(size+bytes>maxBytes || Date.now()-openedAt>maxAgeMs){fs.fsyncSync(fd);fs.closeSync(fd);slot=(slot+1)%slots;open();}
  const start=performance.now(); fs.writeSync(fd,line); size+=bytes; writtenBytes+=bytes; writes++; lastWriteMs=performance.now()-start;const range=retained.get(slot);if(range)range.last=writeSequence;else retained.set(slot,{first:writeSequence,last:writeSequence});
}
function own(name, values, attrs={}, capability='D15', subject=instance) {
  ownSdk.emit(name,()=>{const now=performance.now(); return {schemaVersion:'collection-v1',eventName:name,capability,source:'desktop.recorder',
    processInstanceId:subject,processRole:capability==='D01'?'observed-process':'collector-process',clockDomain:'recorder:'+instance,monotonicMs:now,
    wallClockAnchor:{unixMs:Date.now(),monotonicMs:now,uncertaintyMs:null},
    measurements:Object.entries(values).map(([field,value])=>collectionSdk.collectionMeasurement(field,value,ownPoints.get(name)?.measurements[field]?.unit,{missingStatus:'unavailable',missingReason:field==='actualInterval'?'first-heartbeat-or-clock-error':'os-field-unavailable'})),
    runId:workerData.runId,scenarioId:workerData.scenarioId,buildId:workerData.buildId,
    sequence:++producerSequence,attributes:{producerId:'recorder:'+instance,sequenceScope:'producer',operationWindowId:workerData.windowId||'startup',captureWindowId:workerData.windowId||'startup',clockCalibration:'uncalibrated-local-anchor',...attrs},quality:{status:'collected',tier}};});
}
let closed=false;
let scanBusy=false; const priorProcesses=new Map();
function scan() {
  if(closed||scanBusy)return;
  if(process.platform!=='win32'){own('collector.os-capability',{}, {status:'unsupported',reason:'external-os-adapter-windows-only'});return;}
  scanBusy=true; const start=performance.now();
  // Numeric OS metadata only; command lines, usernames and paths are never queried.
  const script='$rows=Get-CimInstance Win32_Process; $ids=[System.Collections.Generic.HashSet[int]]::new(); [void]$ids.Add('+workerData.parentPid+'); do {$added=$false; foreach($r in $rows){if($ids.Contains([int]$r.ParentProcessId) -and $ids.Add([int]$r.ProcessId)){$added=$true}}}while($added); $selected=@($rows | Where-Object {$ids.Contains([int]$_.ProcessId)} | ForEach-Object { @{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;start=$_.CreationDate.ToUniversalTime().Ticks.ToString();workingSetBytes=[double]$_.WorkingSetSize;privateCommitBytes=[double]$_.PrivatePageCount;cpuMs=([double]$_.UserModeTime+[double]$_.KernelModeTime)/10000} }); $mem=Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory; @{rows=$selected;systemCommitBytes=$(if($null -ne $mem.CommittedBytes){[double]$mem.CommittedBytes}else{$null});systemCommitLimitBytes=$(if($null -ne $mem.CommitLimit){[double]$mem.CommitLimit}else{$null})} | ConvertTo-Json -Compress -Depth 4';
  execFile(workerData.powershellPath||'powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:10000,maxBuffer:1024*1024},(error,stdout)=>{
    scanBusy=false;if(closed)return;
    if(error){own('collector.os-sample-failed',{}, {status:'unavailable',reason:'os-query-failed',code:'os-error'});return;}
    try {const parsed=JSON.parse(stdout);const rows=Array.isArray(parsed.rows)?parsed.rows:[parsed.rows];const alive=new Set();const observedAtUnixMs=Date.now();
      own('resource.system',{systemCommitBytes:parsed.systemCommitBytes,systemCommitLimitBytes:parsed.systemCommitLimitBytes},{scope:'system-not-process'},'D01','system');
      for(const row of rows){const id=row.pid+':'+row.start;alive.add(id);const old=priorProcesses.get(id);
        // Existing OS scan only. 100-ns .NET UTC ticks -> Unix milliseconds;
        // report integer-ms precision, never reinterpret ticks as JS floating point.
        if(Number.isSafeInteger(row.pid)&&row.pid>0&&typeof row.start==='string'&&/^[0-9]{1,20}$/.test(row.start)){
          const ticks=BigInt(row.start)-621355968000000000n,ms=ticks/10000n;
          if(ticks>=0n&&ms<=BigInt(Number.MAX_SAFE_INTEGER)&&Number(ms)<=observedAtUnixMs)parentPort.postMessage({type:'process-birth',pid:row.pid,processCreationUnixMs:Number(ms),observedAtUnixMs,precisionMs:1});
        }
        if(!old)own('process.os-observed',{}, {pid:row.pid,ppid:row.ppid,startTimeTicks:row.start},'D02',id);
        const values={workingSetBytes:row.workingSetBytes,privateCommitBytes:row.privateCommitBytes,cpuCumulativeMs:row.cpuMs,sampleCostMs:performance.now()-start};
        if(old){const delta=row.cpuMs-old.cpuMs;if(delta>=0)values.cpuDeltaMs=delta;else own('resource.cpu-invalid',{}, {reason:'negative-cpu-delta',pid:row.pid},'D01',id);values.wallIntervalMs=performance.now()-old.at;}
        own('resource.external-process',values,{pid:row.pid,ppid:row.ppid,startTimeTicks:row.start,cpuBasis:'cumulative-single-process',firstSample:!old},'D01',id);
        priorProcesses.set(id,{cpuMs:row.cpuMs,at:performance.now()});
      }
      for(const id of priorProcesses.keys())if(!alive.has(id)){own('process.os-no-longer-observed',{}, {reason:'absent-from-parent-subtree-exit-or-reparent',exitCode:null},'D02',id);priorProcesses.delete(id);}
    }catch{own('collector.os-sample-failed',{}, {status:'invalid',reason:'os-response-invalid'});}
  });
}
const osEnabled=collectionSdk.collectionEnabled(workerData.policy,{capability:'D01',module:'desktop.resources'});
const osTimer=osEnabled?setInterval(scan,workerData.osIntervalMs||30000):undefined;if(osEnabled)scan();
const timer=setInterval(()=>{ const at=performance.now(),actualInterval=lastHeartbeatAt===undefined||at<lastHeartbeatAt?null:at-lastHeartbeatAt;lastHeartbeatAt=at;
 const cpu=process.cpuUsage(),diagnostics=ownSdk.diagnostics();own('collector.heartbeat',{actualInterval,sdkDisabled:diagnostics.disabled||0,sdkInvalid:diagnostics['invalid-event']||0,sdkUnknown:diagnostics['unknown-point']||0,mainSilenceMs:performance.now()-lastSeen,writes,dropped,parentDropped,parentInvalid,parentPending,evictedBytes,writtenBytes,lastWriteMs,lastSyncMs,cpuUserUs:cpu.user,cpuSystemUs:cpu.system,rssBytes:process.memoryUsage().rss});const syncStart=performance.now();fs.fsyncSync(fd);lastSyncMs=performance.now()-syncStart;expire(); },heartbeatMs);
function close(reason){if(closed)return;closed=true;clearInterval(timer);clearInterval(osTimer);own('collector.stop',{writes,dropped,parentDropped,parentInvalid,evictedBytes,writtenBytes},{reason});fs.fsyncSync(fd);fs.closeSync(fd);retention();try{if(JSON.parse(fs.readFileSync(lock,'utf8')).instance===instance)fs.unlinkSync(lock)}catch{}}
process.on('disconnect',()=>{close('parent-disconnect');process.exit(0)});
function accept(event){receivedSerializedBytes+=Buffer.byteLength(JSON.stringify(event));receivedRecords++;write(event);}
function accounting(){let retainedRecordBytes=0;for(let i=0;i<slots;i++){try{retainedRecordBytes+=fs.statSync(filename(i)).size;}catch{}}
 const cpu=process.cpuUsage();return {schemaVersion:'observer-accounting-v1',sinkId:instance,receivedRecords,receivedSerializedBytes,writtenRecordBytes:writtenBytes,retainedRecordBytes,evictedBytes,
 recorderCpuUserUs:cpu.user,recorderCpuSystemUs:cpu.system,boundary:'recorder-process-cumulative-after-stop-fsync',physicalIpcBytes:null,physicalIpcMissingReason:'node-ipc-wire-size-not-exposed'};}
parentPort.on('message', message=>{
  if(message.type==='event'){accept(message.event);parentPort.postMessage('ack');}
  if(message.type==='batch'){for(const event of message.events)accept(event);parentPort.postMessage({type:'batch-ack'});}
  if(message.type==='pulse'){lastSeen=performance.now();parentDropped=message.dropped;parentInvalid=message.invalid;parentPending=message.pending;parentPort.postMessage('pulse-ack');}
  if(message.type==='stop'){parentDropped=message.dropped;parentInvalid=message.invalid;close('normal');parentPort.postMessage({type:'closed',sdkDiagnostics:ownSdk.diagnostics(),accounting:accounting()});parentPort.close();}
});
// The file is open and the receive handler is installed. A fork/spawn receipt
// alone does not mean a new window can yet accept its business event burst.
parentPort.postMessage({type:'ready',sinkId:instance});
`;

export interface RecorderProcess {
  on(name: string, listener: (...args: unknown[]) => void): unknown;
  send(message: unknown): void;
  kill(): unknown;
  unref(): void;
}
export interface RecorderAccounting {
  schemaVersion:'observer-accounting-v1';sinkId:string;receivedRecords:number;receivedSerializedBytes:number;
  writtenRecordBytes:number;retainedRecordBytes:number;evictedBytes:number;recorderCpuUserUs:number;recorderCpuSystemUs:number;
  boundary:'recorder-process-cumulative-after-stop-fsync';physicalIpcBytes:null;physicalIpcMissingReason:'node-ipc-wire-size-not-exposed';
}
export interface ProcessBirthReceipt {pid:number;processCreationUnixMs:number;observedAtUnixMs:number}
function validatedAccounting(value:unknown,sinkId:string):RecorderAccounting|null {
  if(!value||typeof value!=='object')return null;
  const r=value as RecorderAccounting;
  if(r.schemaVersion!=='observer-accounting-v1'||r.sinkId!==sinkId||r.boundary!=='recorder-process-cumulative-after-stop-fsync')return null;
  const fields=['receivedRecords','receivedSerializedBytes','writtenRecordBytes','retainedRecordBytes','evictedBytes','recorderCpuUserUs','recorderCpuSystemUs'] as const;
  if(fields.some(k=>!Number.isSafeInteger(r[k])||r[k]<0))return null;
  return {schemaVersion:r.schemaVersion,sinkId,boundary:r.boundary,...Object.fromEntries(fields.map(k=>[k,r[k]])),physicalIpcBytes:null,physicalIpcMissingReason:'node-ipc-wire-size-not-exposed'} as RecorderAccounting;
}
export function startCollectionRecorder(options: { directory: string; instance: string; runId?: string; scenarioId?: string; buildId?: string; windowId?: string; policy?: EffectiveCollectionPolicy; maxBytes?: number; slots?: number; maxAgeMs?: number; heartbeatMs?: number; osIntervalMs?: number; tier?: 'real-path' | 'fixture'; onProcessBirth?: (receipt:ProcessBirthReceipt)=>void; spawnRecorder?: (source: string, config: string) => RecorderProcess }) {
  const maxPendingBytes = 4 * 1024 * 1024, maxPendingRecords = 4096;
  const maxBytes = Math.max(4096, Math.min(options.maxBytes ?? 2 * 1024 * 1024, 8 * 1024 * 1024));
  const slots = Math.max(2, Math.min(options.slots ?? 4, 16));
  const policy=options.policy??collectionPolicy();
  if(process.env.CINDY_PERFORMANCE_COLLECTION==='0'||!policy.enabled)return {emit:((_event)=>{}) as PerformanceObservationSink,
    ready:Promise.resolve({ready:false,reason:'disabled'}),
    stats:()=>({pending:0,pendingBytes:0,maxPendingBytes,maxPendingRecords,dropped:0,invalid:0,failed:false,maxBytes,slots,droppedRanges:[] as number[][],droppedRangesTruncated:0,sinkId:options.instance,recorderSdkDiagnostics:{} as Record<string,number>,recorderAccounting:null as RecorderAccounting|null,acceptedSerializedBytes:0,disabled:true,writerReadiness:{ready:false,reason:'disabled',waitMs:null,startedAtUnixMs:null,settledAtUnixMs:null,durationBasis:'main-process-monotonic'}}),
    close:async()=>({frozen:false})};
  const readyStartedAt=performance.now(),readyStartedAtUnixMs=Date.now();
  const { spawnRecorder,onProcessBirth, ...data } = options;
  const systemRoot = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'systemroot')?.[1];
  const config = { ...data, policy, catalog:performanceCatalog.filter(point=>point.producers.some(producer=>producer.file.endsWith('collection-recorder.ts')&&producer.symbol==='own')), parentPid: process.pid, maxBytes, slots,
    powershellPath: systemRoot ? path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : undefined,
    maxAgeMs: Math.max(1000, options.maxAgeMs ?? 24 * 60 * 60_000), heartbeatMs: options.heartbeatMs ?? 1000, tier: options.tier ?? 'real-path' };
  const worker: RecorderProcess = spawnRecorder ? spawnRecorder(RECORDER_SOURCE, JSON.stringify(config)) : (() => {
  const child = spawn(process.execPath, ['-e', RECORDER_SOURCE], { windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { SystemRoot: process.env.SystemRoot,
      ELECTRON_RUN_AS_NODE: '1', CINDY_COLLECTION_CONFIG: JSON.stringify(config) } });
  return { on: (name, listener) => child.on(name, listener), unref: () => child.unref(), kill: () => child.kill(),
    send: message => { if (child.connected) child.send(message as never, error => { if (error) failed = true; }); else failed = true; } };
  })();
  const post = (message: unknown) => { try { worker.send(message); } catch { failed = true; } };
  let pending = 0, dropped = 0, invalid = 0, stopped = false, failed = false,acceptedSerializedBytes=0;
  let recorderAccounting:RecorderAccounting|null=null;
  // Same 4 MiB worst-case payload budget as the former 256 x 16 KiB
  // transport, now shared by small events instead of dropping at 256 records.
  let pendingBytes = 0, inFlight: Array<{ event: unknown; bytes: number }> = [];
  const queue: Array<{ event: unknown; bytes: number }> = [];
  let scheduled = false, stopSent = false, closed = false;
  let writerReady=false,readySettled=false,killed=false;
  let readiness:{ready:boolean;reason:string|null;waitMs:number|null;startedAtUnixMs:number;settledAtUnixMs:number|null;durationBasis:string}={ready:false,reason:'pending',waitMs:null,startedAtUnixMs:readyStartedAtUnixMs,settledAtUnixMs:null,durationBasis:'main-process-monotonic'};
  let pulse:ReturnType<typeof setInterval>|undefined;
  let resolveReady!:(result:{ready:boolean;reason:string|null})=>void;
  const ready=new Promise<{ready:boolean;reason:string|null}>(resolve=>{resolveReady=resolve;});
  const killOwned=()=>{if(!killed){killed=true;try{worker.kill();}catch{/* Failure remains explicit. */}}};
  const finishReady=(ok:boolean,reason:string|null)=>{
    if(readySettled)return;readySettled=true;writerReady=ok;clearTimeout(readyTimeout);
    const elapsed=performance.now()-readyStartedAt;readiness={...readiness,ready:ok,reason,waitMs:Number.isFinite(elapsed)&&elapsed>=0?elapsed:null,settledAtUnixMs:Date.now()};
    if(!ok){failed=true;clearInterval(pulse);killOwned();}
    resolveReady({ready:ok,reason});
  };
  const readyTimeout=setTimeout(()=>finishReady(false,'recorder-ready-timeout'),5000);readyTimeout.unref();
  const drain = () => {
    scheduled = false;
    if (failed || !writerReady || inFlight.length) return;
    if (queue.length) {
      inFlight = queue.splice(0, 64);
      post({type:'batch',events:inFlight.map(item=>item.event)});
    } else if (stopped && !stopSent) {
      stopSent = true; post({type:'stop',dropped,invalid});
    }
  };
  let pulseInFlight = false, ingestSequence = 0;
  const droppedRanges: Array<[number, number]> = []; let droppedRangesTruncated = 0;
  const noteDrop = () => { dropped++; const last = droppedRanges.at(-1); if (last && last[1]+1 === ingestSequence) last[1]=ingestSequence;
    else { droppedRanges.push([ingestSequence,ingestSequence]); if (droppedRanges.length>64) { droppedRanges.shift(); droppedRangesTruncated++; } } };
  let closePromise: Promise<{ frozen: boolean }> | undefined;
  let sdkDiagnostics:Record<string,number>={};
  worker.on('error', () => { failed = true;finishReady(false,'recorder-startup-error'); });
  worker.on('exit', () => { if (!closed) {failed = true;finishReady(false,'recorder-exited-before-ready');} });
  worker.on('message', message => {
    if(message&&typeof message==='object'&&(message as {type?:unknown}).type==='ready'&&(message as {sinkId?:unknown}).sinkId===options.instance){
      finishReady(true,null);drain();return;
    }
    if(!stopped&&message&&typeof message==='object'&&(message as {type?:unknown}).type==='process-birth'){
      const r=message as ProcessBirthReceipt&{precisionMs?:unknown};
      if(r.precisionMs===1&&Number.isSafeInteger(r.pid)&&r.pid>0&&Number.isSafeInteger(r.processCreationUnixMs)&&r.processCreationUnixMs>=0&&Number.isSafeInteger(r.observedAtUnixMs)&&r.observedAtUnixMs>=r.processCreationUnixMs){
        try{onProcessBirth?.({pid:r.pid,processCreationUnixMs:r.processCreationUnixMs,observedAtUnixMs:r.observedAtUnixMs});}catch{/* Optional observation consumers cannot fail the writer. */}
      }
    }
    if (message && typeof message==='object' && (message as {type?:string}).type==='batch-ack') {
      pending -= inFlight.length; pendingBytes -= inFlight.reduce((sum,item)=>sum+item.bytes,0); inFlight=[]; drain();
    }
    if (message === 'pulse-ack') pulseInFlight = false;
  });
  worker.unref();
  pulse = setInterval(() => { if (!failed && !stopped && writerReady && !pulseInFlight) { pulseInFlight = true; post({ type: 'pulse', dropped, invalid, pending }); } }, 1000);
  pulse.unref();
  const emit: PerformanceObservationSink = original => {
    const event = { ...original, attributes: { ...original.attributes, producerId: original.attributes?.producerId ?? `${original.source}:${original.processInstanceId}:${original.clockDomain}`, sequenceScope: 'producer', ingestSequence: ++ingestSequence, sinkId: options.instance } };
    if (stopped || failed) { noteDrop(); return; }
    if (validatePerformanceObservation(event).length) { invalid++; return; }
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes > 16_384) { invalid++; return; }
    if (pending >= maxPendingRecords || pendingBytes + bytes > maxPendingBytes) { noteDrop(); return; }
    pending++; pendingBytes += bytes; acceptedSerializedBytes+=bytes;queue.push({event,bytes});
    if (!scheduled) { scheduled = true; queueMicrotask(drain); }
  };
  return { emit, ready, stats: () => ({ pending, pendingBytes, maxPendingBytes, maxPendingRecords, dropped, invalid, failed, maxBytes, slots, droppedRanges: droppedRanges.map(range => [...range]), droppedRangesTruncated, sinkId: options.instance, recorderSdkDiagnostics:sdkDiagnostics,recorderAccounting,acceptedSerializedBytes,disabled:false,writerReadiness:{...readiness} }),
    close(): Promise<{ frozen: boolean }> {
      if (closePromise) return closePromise;
      stopped = true; clearInterval(pulse);
      closePromise = failed ? Promise.resolve({ frozen: false }) : new Promise(resolve => {
        const timeout = setTimeout(() => { failed=true;finishReady(false,'recorder-close-before-ready');killOwned();resolve({ frozen: false }); }, 2000);
        worker.on('message', message => { if (message === 'closed' || (message && typeof message==='object' && (message as {type?:unknown}).type==='closed')) { closed=true;if(typeof message==='object'){sdkDiagnostics=(message as {sdkDiagnostics:Record<string,number>}).sdkDiagnostics;recorderAccounting=validatedAccounting((message as {accounting?:unknown}).accounting,options.instance);}clearTimeout(timeout); resolve({ frozen: true }); } });
        drain();
      });
      return closePromise;
    } };
}
