import { createCollectionWindowRouter, authorizeCollectionWindow, startupCollectionRetention, collectionParticipantCoverage } from '../collection-windows';
import { captureCollectionScope, withCollectionScope, configureCollectionPolicy } from '../collection-context';
import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { setCollectionSink, observeCollection, metric, collectionDiagnostics, collectionEnabled } from '../collection-context';
import { startCollectionRecorder, RECORDER_SOURCE } from '../collection-recorder';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { performanceCatalog } from '@cindy/maker-shared/performance-catalog';
import { resolveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';
import { createContinuousResourceCollector, type ResourceMetric } from '../../process-monitor/continuous-collection';
import type { PerformanceObservation } from '@cindy/maker-shared/performance-observation';
import { recordRendererCollection } from '../collection-renderer';
import { exportCollectionWindow } from '../collection-export';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app, ipcMain, BrowserWindow, utilityProcess } from 'electron';
import { startDesktopCollection } from '../collection-desktop';
import * as resources from '../../process-monitor/continuous-collection';
import * as trustedRenderer from '../../security/trustedAppRenderer';
import * as exporter from '../collection-export';
import { setCollectionScope } from '../collection-context';
import { PERFORMANCE_COLLECTION_CONTROL_CHANNEL } from '../../../shared/performanceTrace';

// Collection contract: the production recorder must bound IPC backlog and reject invalid
// measurements, while resource sampling distinguishes PID reuse from negative CPU deltas.
// Existing trace tests cover user-started traces, not continuous retention. Minimal failures:
// Startup burst with delayed ACK; a reused PID; a regressed CPU counter. Tier: unit, fake transport.
afterEach(() => { setCollectionSink(undefined); vi.restoreAllMocks(); vi.useRealTimers(); configureCollectionPolicy(); });
// run03 lost 533 events during a new writer's startup. Existing bounds tests
// assumed an already live consumer. Unit: actual host/recorder/router, fake IPC;
// a delayed ready receipt must keep switch pending, and a failed child must not
// become an active writer. No app or business benchmark runs here.
it('waits for the owned recorder before switching and rejects a failed replacement',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-recorder-ready-'));
 let collection:Awaited<ReturnType<typeof startDesktopCollection>>|undefined;
 try{
  vi.stubEnv('CINDY_PERFORMANCE_COLLECTION','1');vi.stubEnv('CINDY_PERFORMANCE_SOURCE_DIR',path.join(root,'source'));vi.stubEnv('CINDY_PERFORMANCE_DELIVERY_DIR',path.join(root,'export'));vi.stubEnv('CINDY_PERFORMANCE_RENDERER_HEAP_PROBE','0');
  setCollectionScope({runId:'ready-run',buildId:'ready-build',scenarioId:'startup',windowId:'startup'});
  vi.spyOn(BrowserWindow,'getAllWindows').mockReturnValue([]);vi.spyOn(trustedRenderer,'isTrustedAppRendererEvent').mockReturnValue(true);
  vi.spyOn(resources,'startContinuousResourceCollection').mockReturnValue(Object.assign(()=>{},{sample:()=>{}}));
  let control:Parameters<typeof ipcMain.handle>[1]|undefined;vi.spyOn(ipcMain,'handle').mockImplementation((_channel,handler)=>{control=handler;});
  const children:Array<{child:EventEmitter;instance:string;kill:ReturnType<typeof vi.fn>}>=[];
  let forked:()=>void=()=>{};
  vi.spyOn(utilityProcess,'fork').mockImplementation((_file,_args,options)=>{
   const config=JSON.parse(String(Reflect.get(options?.env??{},'CINDY_COLLECTION_CONFIG'))),rows:unknown[]=[];
   const kill=vi.fn(()=>true),child=Object.assign(new EventEmitter(),{kill,postMessage(message:unknown){
    const m=message as {type:string;events:unknown[]};
    if(m.type==='batch'){rows.push(...m.events);queueMicrotask(()=>child.emit('message',{type:'batch-ack'}));}
    if(m.type==='stop')void writeFile(path.join(config.directory,'window-0.jsonl'),rows.map(e=>JSON.stringify(e)).join('\n')+'\n').then(()=>child.emit('message','closed'));
   }});
   children.push({child,instance:config.instance,kill});
   if(children.length===1)queueMicrotask(()=>child.emit('message',{type:'ready',sinkId:config.instance}));
   forked();return child as unknown as ReturnType<typeof utilityProcess.fork>;
  });
  collection=await startDesktopCollection(()=>null);
  const begin=async(id:string)=>{
   const directory=path.join(root,'windows',id);await mkdir(directory,{recursive:true});await writeFile(path.join(directory,'request.json'),JSON.stringify({runId:'ready-run',buildId:'ready-build',scenarioId:id}));
   let onFork!:()=>void;const reached=new Promise<void>(resolve=>{onFork=resolve;});forked=onFork;
   let settled=false;const switching=Promise.resolve(control!({} as Electron.IpcMainInvokeEvent,{command:'switch',windowId:id})).then(value=>{settled=true;return value;});
   await reached;await new Promise<void>(resolve=>setImmediate(resolve));
   expect(settled).toBe(false);return {switching,writer:children.at(-1)!};
  };
  const first=await begin('delayed');
  first.writer.child.emit('message',{type:'ready',sinkId:'foreign'});await Promise.resolve();
  first.writer.child.emit('message',{type:'ready',sinkId:first.writer.instance});
  expect(await first.switching).toMatchObject({switched:true,windowId:'delayed'});
  const failed=await begin('failed');failed.writer.child.emit('error',Error('fixture-startup'));
  expect(await failed.switching).toMatchObject({switched:false});expect(failed.writer.kill).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await readFile(path.join(root,'collection-transition-state.json'),'utf8'))).toMatchObject({partial:true,failures:['window-open-failed']});
 }finally{await collection?.close();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});
// SDK-AUDIT-02: successful-close tests miss rejected initialization. Unit tier:
// call the production host with a file instead of a directory or a failed fork;
// the observable collection gate and IPC registration must return to baseline.
it.each(['directory','fork','handler','ready'] as const)('rolls back collection after %s startup failure',async(failure)=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-collection-startup-'));
 const source=path.join(root,'source');
 const listeners=ipcMain.listeners(PERFORMANCE_COLLECTION_CONTROL_CHANNEL);
 try{
  vi.stubEnv('CINDY_PERFORMANCE_COLLECTION','1');
  vi.stubEnv('CINDY_PERFORMANCE_SOURCE_DIR',source);
  vi.stubEnv('CINDY_PERFORMANCE_DELIVERY_DIR','');
  vi.stubEnv('CINDY_PERFORMANCE_EXPORT_DIR','');
  vi.stubEnv('CINDY_PERFORMANCE_RENDERER_HEAP_PROBE','0');
  const stopResources=vi.fn();
  vi.spyOn(resources,'startContinuousResourceCollection').mockReturnValue(Object.assign(stopResources,{sample:vi.fn()}));
  vi.spyOn(BrowserWindow,'getAllWindows').mockReturnValue([]);
  const recorderMessages:string[]=[];
  if(failure==='directory')await writeFile(source,'not a directory');
  else if(failure==='fork')vi.spyOn(utilityProcess,'fork').mockImplementation(()=>{throw Error('fixture-fork-failed');});
  else{
   if(failure==='handler')vi.spyOn(ipcMain,'handle').mockImplementation(()=>{throw Error('fixture-handler-conflict');});
   vi.spyOn(utilityProcess,'fork').mockImplementation((_file,_args,options)=>{
    const config=JSON.parse(String(Reflect.get(options?.env??{},'CINDY_COLLECTION_CONFIG')));
    const child=Object.assign(new EventEmitter(),{kill(){return true;},postMessage(message:unknown){
     const {type} = message as {type:string};recorderMessages.push(type);
     queueMicrotask(()=>child.emit('message',type==='batch'?{type:'batch-ack'}:type==='stop'?'closed':'pulse-ack'));
    }});queueMicrotask(()=>failure==='ready'?child.emit('error',Error('fixture-recorder-startup')):child.emit('message',{type:'ready',sinkId:config.instance}));return child as unknown as ReturnType<typeof utilityProcess.fork>;
   });
  }
  expect(collectionEnabled()).toBe(false);
  await expect(startDesktopCollection(()=>null)).rejects.toThrow();
  expect(collectionEnabled()).toBe(false);
  expect(ipcMain.listeners(PERFORMANCE_COLLECTION_CONTROL_CHANNEL)).toEqual(listeners);
  if(failure==='handler'){expect(stopResources).toHaveBeenCalledTimes(1);expect(recorderMessages).toContain('stop');}
  if(failure==='ready')expect(stopResources).not.toHaveBeenCalled();
 }finally{
  for(const listener of ipcMain.listeners(PERFORMANCE_COLLECTION_CONTROL_CHANNEL))if(!listeners.includes(listener))ipcMain.removeListener(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,listener);
  vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});
 }
});
// D15: evaluate the actual isolated writer with real temp-file I/O and a fake
// IPC/clock host. This proves byte endpoints and sampler cadence, not a live package.
it('accounts final recorder bytes once including stop and measures its own heartbeat interval',async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'cindy-recorder-accounting-'));
 try{
  const callbacks=new Map<number,()=>void>(),messages:unknown[]=[];let receive:(m:unknown)=>void=()=>{},osDone:(_e:null,stdout:string)=>void=()=>{},now=10,osCalls=0;
  const nativeRequire=createRequire(import.meta.url),policy=resolveCollectionPolicy({defaultEnabled:true});
  const config={directory,instance:'test-sink',maxBytes:65536,slots:2,maxAgeMs:100000,heartbeatMs:1000,tier:'fixture',runId:'run',buildId:'build',scenarioId:'scene',policy,catalog:performanceCatalog};
  const processHost={env:{CINDY_COLLECTION_CONFIG:JSON.stringify(config)},pid:9876,platform:'win32',parentPort:{on:(_name:string,fn:(m:unknown)=>void)=>{receive=fn;},postMessage:(m:unknown)=>messages.push(m)},on(){},exit(){},cpuUsage:()=>({user:20,system:10}),memoryUsage:()=>({rss:100})};
  runInNewContext(RECORDER_SOURCE,{process:processHost,Buffer,Date,console,require:(name:string)=>name==='node:perf_hooks'?{performance:{now:()=>now}}:name==='node:child_process'?{execFile:(_file:unknown,_args:unknown,_opts:unknown,callback:typeof osDone)=>{osCalls++;osDone=callback;}}:nativeRequire(name),setInterval:(fn:()=>void,ms:number)=>{callbacks.set(ms,fn);return ms;},clearInterval(){}});
  expect(messages).toContainEqual({type:'ready',sinkId:'test-sink'});
  osDone(null,JSON.stringify({rows:[{pid:42,ppid:1,start:'621355968001239999',workingSetBytes:10,privateCommitBytes:5,cpuMs:1}],systemCommitBytes:100,systemCommitLimitBytes:200}));
  expect(osCalls).toBe(1);expect(messages.find(m=>(m as {type?:string}).type==='process-birth')).toMatchObject({pid:42,processCreationUnixMs:123,precisionMs:1});
  callbacks.get(1000)!();now=1010;callbacks.get(1000)!();
  const input={schemaVersion:'collection-v1',eventName:'collection.scene-boundary',capability:'D15',source:'fixture',processInstanceId:'main',processRole:'main',clockDomain:'main',monotonicMs:1,wallClockAnchor:{unixMs:1,monotonicMs:1,uncertaintyMs:null},measurements:[],attributes:{},quality:{status:'collected',tier:'fixture'}};
  receive({data:{type:'batch',events:[input]}});receive({data:{type:'stop',dropped:0,invalid:0}});
  const closed=messages.find(m=>(m as {type?:string}).type==='closed') as {accounting:{receivedSerializedBytes:number;writtenRecordBytes:number;retainedRecordBytes:number;evictedBytes:number;recorderCpuUserUs:number;recorderCpuSystemUs:number}};
  expect(closed.accounting.receivedSerializedBytes).toBe(Buffer.byteLength(JSON.stringify(input)));
  let bytes=0;const records:PerformanceObservation[]=[];
  for(let slot=0;slot<2;slot++){const content=await readFile(path.join(directory,`window-${slot}.jsonl`)).catch(()=>Buffer.alloc(0));bytes+=content.length;records.push(...content.toString().split('\n').filter(Boolean).map(line=>JSON.parse(line)));}
  expect(closed.accounting.retainedRecordBytes).toBe(bytes);expect(closed.accounting.writtenRecordBytes).toBe(bytes+closed.accounting.evictedBytes);
  expect(closed.accounting.recorderCpuUserUs+closed.accounting.recorderCpuSystemUs).toBe(30);
  const heartbeats=records.filter(e=>e.eventName==='collector.heartbeat');expect(heartbeats).toHaveLength(2);
  expect(heartbeats[0].measurements.find(m=>m.name==='actualInterval')?.value).toBeNull();
  expect(heartbeats[1].measurements.find(m=>m.name==='actualInterval')).toMatchObject({value:1000,unit:'ms',status:'collected'});
 }finally{await rm(directory,{recursive:true,force:true});}
});
// OBS-01: production close formerly checked its tail only before the asynchronous
// recorder close/export. Existing router tests never invoked desktop final close.
// Unit: actual desktop/router/recorder/export, injected IPC writer (no Electron/process).
it('seals callbacks arriving during final close, bounds repeated late tails, and retains failed delivery', async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-final-tail-'));
 const originalMetrics=Object.getOwnPropertyDescriptor(app,'getAppMetrics');
 try{
  vi.spyOn(resources,'startContinuousResourceCollection').mockReturnValue(Object.assign(()=>{},{sample:()=>{}}));
  // Electron forbids duplicate handle registrations; its shared noop stub would
  // hide a missing removeHandler when collection starts again after close.
  const handlers=new Set<string>();
  vi.spyOn(ipcMain,'handle').mockImplementation(channel=>{if(handlers.has(channel))throw Error('duplicate-handler');handlers.add(channel);});
  vi.spyOn(ipcMain,'removeHandler').mockImplementation(channel=>{handlers.delete(channel);});
  vi.spyOn(trustedRenderer,'isTrustedAppRendererEvent').mockReturnValue(true);
  vi.spyOn(trustedRenderer,'isTrustedAppRendererWindow').mockReturnValue(true);
  vi.spyOn(trustedRenderer,'isTrustedCindyRendererWindow').mockReturnValue(true);
  const main=new BrowserWindow();Object.assign(main.webContents,{id:12,send:(_channel:string,_enabled:boolean,token?:string)=>{if(token)queueMicrotask(()=>ipcMain.emit(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,{sender:main.webContents},token));}});
  vi.spyOn(BrowserWindow,'getAllWindows').mockReturnValue([main]);
  for(const mode of ['once','forever','self-only','export-failed','heap-close','heap-disabled'] as const){
   const dir=path.join(root,mode),source=path.join(dir,'source'),destination=path.join(dir,'export');
   vi.stubEnv('CINDY_PERFORMANCE_SOURCE_DIR',source);vi.stubEnv('CINDY_PERFORMANCE_DELIVERY_DIR',destination);
   vi.stubEnv('CINDY_PERFORMANCE_COLLECTION','1');setCollectionScope({runId:'tail-run',buildId:'tail-build',scenarioId:'original',windowId:'startup'});
   // Real desktop host -> opt-in probe -> recorder. A pending CDP command must
   // receive a closed receipt before final freeze; disabled policy never attaches.
   const heapRequested=mode==='heap-close'||mode==='heap-disabled';
   vi.stubEnv('CINDY_PERFORMANCE_RENDERER_HEAP_PROBE',heapRequested?'1':'0');
   let heapAttached=false,finishHeap:(value:unknown)=>void=()=>{};
   const heapCommand=vi.fn(()=>new Promise(resolve=>{finishHeap=resolve;}));
   const debuggerPort=Object.assign(new EventEmitter(),{isAttached:()=>heapAttached,attach(){heapAttached=true;},detach(){heapAttached=false;},sendCommand:heapCommand});
   Object.assign(main.webContents,{getOSProcessId:()=>31,debugger:debuggerPort});
   Object.assign(app,{getAppMetrics:()=>[{pid:31,creationTime:1,type:'Tab',cpu:{percentCPUUsage:0,idleWakeupsPerSecond:0,cumulativeCPUUsage:0},memory:{workingSetSize:1,peakWorkingSetSize:1}}]});
   let closes=0;const saved:PerformanceObservation[][]=[],children:EventEmitter[]=[],serviceNames:string[]=[];
   vi.spyOn(utilityProcess,'fork').mockImplementation((_file,_args,options)=>{
    // The shared stub only describes cwd; use Electron's actual local ForkOptions.
    const forkOptions:Electron.ForkOptions|undefined=options;
    const rawConfig:unknown=Reflect.get(forkOptions?.env??{},'CINDY_COLLECTION_CONFIG');
    if(typeof rawConfig!=='string'||!forkOptions?.serviceName)throw Error('missing-recorder-fork-options');
    const config=JSON.parse(rawConfig),rows:PerformanceObservation[]=[];saved.push(rows);serviceNames.push(forkOptions.serviceName);
    const child=Object.assign(new EventEmitter(),{pid:700+saved.length,kill(){return true;},postMessage(message:unknown){
     const m=message as {type:string;events:PerformanceObservation[]};
     if(m.type==='batch'){rows.push(...m.events);queueMicrotask(()=>child.emit('message',{type:'batch-ack'}));}
     if(m.type==='pulse')queueMicrotask(()=>child.emit('message','pulse-ack'));
     if(m.type==='stop')void(async()=>{
      closes++;
      if(mode==='forever'||((mode==='once'||mode==='export-failed')&&closes===1))withCollectionScope({runId:'tail-run',buildId:'tail-build',scenarioId:'original',windowId:'startup'},()=>observeCollection('collection.scene-boundary','D15',[],{}, {operationId:'late-original'}));
      // Actual Electron Details has name/serviceName but NO pid. fork.serviceName
      // is documented to appear as Details.name, not the non-localized serviceName.
      app.emit('child-process-gone',{}, {name:forkOptions.serviceName,type:'Utility',reason:'clean-exit',exitCode:0} satisfies Electron.Details);
      await writeFile(path.join(config.directory,'window-0.jsonl'),rows.map(e=>JSON.stringify(e)).join('\n')+'\n');
      child.emit('message',{type:'closed',sdkDiagnostics:{}});
     })();
    }});children.push(child);queueMicrotask(()=>child.emit('message',{type:'ready',sinkId:config.instance}));return child as unknown as ReturnType<typeof utilityProcess.fork>;
   });
   const originalExport=exporter.exportCollectionWindow;
   const exportSpy=mode==='export-failed'?vi.spyOn(exporter,'exportCollectionWindow').mockRejectedValueOnce(Error('fixture-export-failed')):undefined;
   const collection=await startDesktopCollection(()=>main,mode==='heap-disabled'?{capabilities:{D01:false}}:undefined);
   ipcMain.emit(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,{sender:main.webContents},{type:'collection-ready'});
   // Same prefix, missing display name, and a different process type are not this
   // recorder. In particular serviceName alone cannot masquerade as Details.name.
   for(const details of [
    {name:serviceNames[0]+'-other',type:'Utility',reason:'clean-exit',exitCode:0},
    {serviceName:serviceNames[0],type:'Utility',reason:'clean-exit',exitCode:0},
    {name:serviceNames[0],type:'GPU',reason:'clean-exit',exitCode:0},
   ] satisfies Electron.Details[])app.emit('child-process-gone',{},details);
   let birthOnClose:Promise<unknown>|undefined;
   if(mode==='once'&&process.platform==='win32'){
    let settled=false;const requested=Date.now(),birth=collection.resolveProcessBirth(42).then(value=>{settled=true;return value;});
    children[0].emit('message',{type:'process-birth',pid:42,processCreationUnixMs:1,observedAtUnixMs:requested-1,precisionMs:1});
    children[0].emit('message',{type:'process-birth',pid:43,processCreationUnixMs:1,observedAtUnixMs:Date.now(),precisionMs:1});
    await Promise.resolve();expect(settled).toBe(false);
    children[0].emit('message',{type:'process-birth',pid:42,processCreationUnixMs:1,observedAtUnixMs:Date.now(),precisionMs:1});
    expect(await birth).toMatchObject({pid:42,processCreationUnixMs:1});
    birthOnClose=collection.resolveProcessBirth(44);
   }
   const outcome=await collection.close();
   expect(handlers.has(PERFORMANCE_COLLECTION_CONTROL_CHANNEL)).toBe(false);
   expect(main.webContents.listenerCount('did-finish-load')).toBe(0);
   expect(main.webContents.listenerCount('destroyed')).toBe(0);
   const heapRows=saved.flat().filter(e=>e.eventName==='renderer.heap-probe');
   expect(heapCommand).toHaveBeenCalledTimes(mode==='heap-close'?1:0);
   const collectorManifest=JSON.parse(await readFile(path.join(source,'collector-manifest.json'),'utf8'));
   expect(collectorManifest.rendererHeapProbe).toMatchObject({requested:heapRequested,enabled:mode==='heap-close'});
   if(mode==='heap-close'){
    expect(heapRows).toHaveLength(1);expect(heapRows[0].attributes?.status).toBe('closed');
    expect(heapRows[0].measurements.find(m=>m.name==='embedderHeapUsedSize')?.value).toBeNull();
    finishHeap({embedderHeapUsedSize:128});await Promise.resolve();await Promise.resolve();
    expect(saved.flat().filter(e=>e.eventName==='renderer.heap-probe')).toHaveLength(1);
   }else expect(heapRows).toHaveLength(0);
   expect(new Set(serviceNames).size).toBe(serviceNames.length);
   expect(saved.flat().filter(e=>e.eventName==='electron.child-exit')).toHaveLength(3);
   if(birthOnClose)expect(await birthOnClose).toBeNull();expect(await collection.resolveProcessBirth(42)).toBeNull();
   if(mode==='once'){
    expect(outcome).toMatchObject({frozen:true,exported:true});expect(saved).toHaveLength(2);
    const late=saved[1].find(e=>e.operationId==='late-original');expect(late).toMatchObject({scenarioId:'original',attributes:{operationWindowId:'startup',lateFromWindow:true}});expect(late?.attributes?.captureWindowId).toMatch(/^tail_/);
   }else if((mode==='self-only'||mode==='heap-close'||mode==='heap-disabled')){expect(saved).toHaveLength(1);expect(outcome).toMatchObject({frozen:true,exported:true});}
   else if(mode==='forever'){
    expect(outcome).toMatchObject({frozen:false,exported:false});expect(saved.length).toBeLessThanOrEqual(5);
    const state=JSON.parse(await readFile(path.join(dir,'collection-transition-state.json'),'utf8'));expect(state).toMatchObject({partial:true,buffered:1});expect(state.failures).toContain('unflushed-final-buffer');
    expect((await readFile(path.join(dir,'transition-pending.jsonl'),'utf8')).trim()).not.toBe('');
   }else{expect(outcome.exported).toBe(false);expect(JSON.parse(await readFile(path.join(dir,'collection-transition-state.json'),'utf8')).partial).toBe(true);}
   if(exportSpy){exportSpy.mockRestore();expect(exporter.exportCollectionWindow).toBe(originalExport);}
   expect(await collection.close()).toBe(outcome);vi.unstubAllEnvs();
  }
 }finally{vi.unstubAllEnvs();if(originalMetrics)Object.defineProperty(app,'getAppMetrics',originalMetrics);else Reflect.deleteProperty(app,'getAppMetrics');await rm(root,{recursive:true,force:true});}
});
it('bounds the real recorder send path and reports invalid/dropped samples', async () => {
  const child = new EventEmitter(); const sent: unknown[] = [];
  const readyClock=vi.spyOn(performance,'now').mockReturnValue(100);
  const recorder = startCollectionRecorder({ directory: 'unused', instance: 'fixture',
    spawnRecorder: () => ({ on: (n, f) => child.on(n, f), unref() {}, kill() {}, send: m => {
      sent.push(m); if ((m as { type: string }).type === 'stop') child.emit('message', 'closed');
    } }) });
  setCollectionSink(recorder.emit,{allowCustomPoints:true});
  observeCollection('bad', 'D01', [{ name: 'heap', value: -1, unit: 'bytes', status: 'collected' }]);
  expect(collectionDiagnostics()['invalid-event']).toBe(1); // SDK rejects before sink admission.
  recorder.emit({} as PerformanceObservation); // Direct recorder boundary still validates malformed envelopes.
  for (let i = 0; i < 4097; i++) observeCollection('sample', 'D01', [metric('rss', i, 'bytes')]);
  expect(recorder.stats()).toMatchObject({ pending: 4096, invalid: 1, dropped: 1 });
  expect(recorder.stats().pendingBytes).toBeLessThanOrEqual(4*1024*1024);
  await Promise.resolve();
  expect(sent).toHaveLength(0); // No consumer before its actual readiness receipt.
  readyClock.mockReturnValue(160);
  child.emit('message',{type:'ready',sinkId:'fixture'});expect(await recorder.ready).toEqual({ready:true,reason:null});
  expect(recorder.stats().writerReadiness).toMatchObject({ready:true,waitMs:60,durationBasis:'main-process-monotonic'});
  expect(sent).toHaveLength(1); // At most one unacknowledged batch.
  child.emit('message', {type:'batch-ack'});
  observeCollection('sample', 'D01');
  const closing=recorder.close();
  expect(sent.some(m=>(m as {type:string}).type==='stop')).toBe(false);
  while(recorder.stats().pending) child.emit('message', {type:'batch-ack'});
  expect(await closing).toEqual({frozen:true});
  child.emit('exit',0);
  expect(recorder.stats()).toMatchObject({pending:0,pendingBytes:0,failed:false});
});
// The ready barrier must terminate when its one owned child cannot initialize.
// Existing backlog coverage exercises successful ACKs only. Unit fake timers
// advance the protocol deadline; no elapsed-time or process-speed assumption.
it.each(['timeout','error','exit','close'] as const)('settles recorder readiness and releases its child on %s before ready',async(mode)=>{
 vi.useFakeTimers();
 const child=new EventEmitter(),kill=vi.fn(),sent:unknown[]=[];
 const recorder=startCollectionRecorder({directory:'unused',instance:'ready-failure',spawnRecorder:()=>({on:(n,f)=>child.on(n,f),unref(){},kill,send:m=>sent.push(m)})});
 child.emit('message',{type:'ready',sinkId:'another-sink'});
 expect(recorder.stats().writerReadiness).toMatchObject({ready:false,reason:'pending',waitMs:null});
 let closing:ReturnType<typeof recorder.close>|undefined;
 if(mode==='timeout')await vi.advanceTimersByTimeAsync(5000);
 if(mode==='error')child.emit('error',Error('fixture'));
 if(mode==='exit')child.emit('exit',1);
 if(mode==='close'){closing=recorder.close();await vi.advanceTimersByTimeAsync(2000);}
 expect(await recorder.ready).toMatchObject({ready:false});
 expect(await (closing??recorder.close())).toEqual({frozen:false});
 expect(kill).toHaveBeenCalledTimes(1);expect(recorder.stats().failed).toBe(true);
 expect(recorder.stats().writerReadiness?.waitMs).toBeGreaterThanOrEqual(0);
 child.emit('message',{type:'ready',sinkId:'ready-failure'});expect(sent).toEqual([]);
 expect(vi.getTimerCount()).toBe(0);
});
// Short windows must be measurable without waiting for a 30s timer. The production
// host/recorder/router runs here; only Electron transport and OS metrics are fixtures.
it('samples exact open and freeze CPU boundaries for short windows without crossing scopes or reused PIDs',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-resource-boundary-')),source=path.join(root,'source'),destination=path.join(root,'export');
 const originalMetrics=Object.getOwnPropertyDescriptor(app,'getAppMetrics');
 let collection:Awaited<ReturnType<typeof startDesktopCollection>>|undefined;
 try{
  vi.stubEnv('CINDY_PERFORMANCE_COLLECTION','1');vi.stubEnv('CINDY_PERFORMANCE_SOURCE_DIR',source);vi.stubEnv('CINDY_PERFORMANCE_DELIVERY_DIR',destination);vi.stubEnv('CINDY_PERFORMANCE_RENDERER_HEAP_PROBE','0');
  setCollectionScope({runId:'boundary-run',buildId:'boundary-build',scenarioId:'startup',windowId:'startup'});
  let now=100,birth=1000;vi.spyOn(performance,'now').mockImplementation(()=>now);
  Object.assign(app,{getAppMetrics:()=>[{pid:31,creationTime:birth,type:'Tab',cpu:{percentCPUUsage:0,idleWakeupsPerSecond:0,cumulativeCPUUsage:now/1000},memory:{workingSetSize:1,peakWorkingSetSize:1}}]});
  vi.spyOn(BrowserWindow,'getAllWindows').mockReturnValue([]);vi.spyOn(trustedRenderer,'isTrustedAppRendererEvent').mockReturnValue(true);
  let control:Parameters<typeof ipcMain.handle>[1]|undefined;
  vi.spyOn(ipcMain,'handle').mockImplementation((_channel,handler)=>{control=handler;});
  const saved:PerformanceObservation[][]=[];
  vi.spyOn(utilityProcess,'fork').mockImplementation((_file,_args,options)=>{
   const config=JSON.parse(String(Reflect.get(options?.env??{},'CINDY_COLLECTION_CONFIG'))),rows:PerformanceObservation[]=[];saved.push(rows);
   const child=Object.assign(new EventEmitter(),{kill(){return true;},postMessage(message:unknown){
    const m=message as {type:string;events:PerformanceObservation[]};
    if(m.type==='batch'){rows.push(...m.events);queueMicrotask(()=>child.emit('message',{type:'batch-ack'}));}
    if(m.type==='pulse')queueMicrotask(()=>child.emit('message','pulse-ack'));
    if(m.type==='stop')void writeFile(path.join(config.directory,'window-0.jsonl'),rows.map(e=>JSON.stringify(e)).join('\n')+'\n').then(()=>child.emit('message',{type:'closed',sdkDiagnostics:{}}));
   }});queueMicrotask(()=>child.emit('message',{type:'ready',sinkId:config.instance}));return child as unknown as ReturnType<typeof utilityProcess.fork>;
  });
  collection=await startDesktopCollection(()=>null);
  const invoke=(command:string,windowId?:string)=>control!({} as Electron.IpcMainInvokeEvent,{command,windowId});
  const register=async(windowId:string)=>{const directory=path.join(root,'windows',windowId);await mkdir(directory,{recursive:true});await writeFile(path.join(directory,'request.json'),JSON.stringify({runId:'boundary-run',buildId:'boundary-build',scenarioId:windowId}));};
  await register('short');now=1100;expect(await invoke('switch','short')).toMatchObject({switched:true});
  now=2100;await invoke('freeze');const samples=()=>saved.flat().filter(e=>e.eventName==='resource.sample');
  const beforeRepeat=samples().length;await invoke('freeze');expect(samples()).toHaveLength(beforeRepeat);
  await register('reuse');now=3100;expect(await invoke('switch','reuse')).toMatchObject({switched:true});
  birth=2000;now=4100;await collection.close();const beforeCloseRepeat=samples().length;await collection.close();expect(samples()).toHaveLength(beforeCloseRepeat);
  expect(saved).toHaveLength(3);
  for(const [i,windowId]of ['startup','short','reuse'].entries()){
   const rows=saved[i].filter(e=>e.eventName==='resource.sample');expect(rows).toHaveLength(2);
   expect(rows.every(e=>e.attributes?.operationWindowId===windowId&&e.attributes?.captureWindowId===windowId)).toBe(true);
   expect(rows[0].measurements.find(m=>m.name==='cpuDelta')?.value).toBeNull();
   expect(rows[1].measurements.find(m=>m.name==='cpuDelta')?.value).toBe(i===2?null:1000);
   expect(rows[1].measurements.find(m=>m.name==='cpuWallInterval')?.value).toBe(i===2?null:1000);
   expect(rows[1].processInstanceId===rows[0].processInstanceId).toBe(i!==2);
  }
 }finally{await collection?.close();vi.unstubAllEnvs();if(originalMetrics)Object.defineProperty(app,'getAppMetrics',originalMetrics);else Reflect.deleteProperty(app,'getAppMetrics');await rm(root,{recursive:true,force:true});}
});

it('keeps boundary sampling lazy while disabled and stops exactly once without sampling after disposal',()=>{
 vi.useFakeTimers();
 for(const policy of [{enabled:false},{modules:{'desktop.resources':false,'desktop.main-loop':false}}]){
  configureCollectionPolicy(policy);const metrics=vi.fn(()=>[]),stop=resources.startContinuousResourceCollection(metrics);
  stop.sample();stop();stop.sample();stop();expect(metrics).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
 }
 configureCollectionPolicy({modules:{'desktop.main-loop':false}});setCollectionSink(()=>{});
 const metrics=vi.fn(()=>[]),stop=resources.startContinuousResourceCollection(metrics);expect(metrics).toHaveBeenCalledTimes(1);
 stop.sample();expect(metrics).toHaveBeenCalledTimes(2);stop();stop.sample();stop();vi.advanceTimersByTime(60_000);
 expect(metrics).toHaveBeenCalledTimes(2);expect(vi.getTimerCount()).toBe(0);
});

it('keeps native and JS metrics separate and flags invalid CPU deltas and PID reuse', () => {
  const events: PerformanceObservation[] = []; setCollectionSink(e => events.push(e));
  let now = 100; vi.spyOn(performance, 'now').mockImplementation(() => now);
  let row: ResourceMetric = { pid: 12, creationTime: 1000, type: 'Tab', cpu: { cumulativeCPUUsage: 3 }, memory: { workingSetSize: 4096, privateBytes: 8192 } };
  const sample = createContinuousResourceCollector(() => [row]); sample(); now = 1100;
  row.cpu!.cumulativeCPUUsage = 2; sample(); now = 2100;
  row = { ...row, creationTime: 2000 }; sample();
  const samples = events.filter(e => e.eventName === 'resource.sample');
  expect(samples[0].measurements).toContainEqual(metric('privateCommit', 8192 * 1024, 'bytes'));
  expect(samples[1].measurements).toContainEqual({ name: 'cpuDelta', value: null, unit: 'ms', status: 'invalid', missingReason: 'negative-cpu-delta' });
  expect(samples[2].processInstanceId).not.toBe(samples[1].processInstanceId);
  expect(samples[2].measurements.find(m => m.name === 'cpuDelta')?.value).toBeNull();
  expect(samples[2].measurements.find(m => m.name === 'cpuWallInterval')?.value).toBeNull();
  withCollectionScope({...captureCollectionScope(),windowId:'next-window'}, () => {
    now = 3100; sample();
    for(const [name, measurement] of [['resource.sample','cpuWallInterval'],['resource.main-js','actualInterval']]){
      const first = events.filter(e=>e.eventName===name).at(-1)?.measurements.find(m=>m.name===measurement);
      expect(first).toMatchObject({value:null,missingReason:'first-sample'});
    }
    now = 4100; sample();
    expect(events.filter(e=>e.eventName==='resource.sample').at(-1)?.measurements.find(m=>m.name==='cpuWallInterval')?.value).toBe(1000);
  });
  expect(events.find(e => e.eventName === 'resource.main-js')?.measurements.some(m => m.name === 'arrayBuffer')).toBe(true);
});
it('does not let sink failures escape the real observation boundary', () => {
  setCollectionSink(() => { throw new Error('offline'); },{allowCustomPoints:true});
  expect(() => observeCollection('input', 'D03')).not.toThrow();
});
it('accepts only bounded numeric renderer records and strips text and invented operation IDs', () => {
  const events: PerformanceObservation[] = []; setCollectionSink(e => events.push(e));
  recordRendererCollection(1, 42, [{ name: 'input.handler', at: 12, origin: 1234, hidden: false,
    operationId: 'PRIVATE', text: 'PRIVATE', durationMs: 3 },
    { name: 'PRIVATE', at: 1, origin: 1, hidden: false }]);
  expect(events).toHaveLength(1); expect(JSON.stringify(events)).not.toContain('PRIVATE');
  expect(events[0].processRole).toBe('renderer');
  recordRendererCollection(1, 42, Array(65).fill({ name: 'input.handler', at: 1, origin: 1, hidden: false }));
  expect(events).toHaveLength(1);
});
it('exports only complete records, marks a truncated tail and refuses to overwrite an export', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'collection-export-'));
  try {
    await writeFile(path.join(root, 'window-0.jsonl'), '{"complete":true}\n{"partial"');
    const target = path.join(root, 'export');
    const manifest = await exportCollectionWindow(root, target);
    expect(manifest.partial).toBe(true);
    expect(manifest.observerExportAccounting.sourceReadBytes).toBe(Buffer.byteLength('{"complete":true}\n{"partial"'));
    expect(manifest.observerExportAccounting.destinationWrittenBytes).toBe(Buffer.byteLength('{"complete":true}\n'));
    expect(await readFile(path.join(target, 'window-0.jsonl'), 'utf8')).toBe('{"complete":true}\n');
    await expect(exportCollectionWindow(root, target)).rejects.toMatchObject({ code: 'EEXIST' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('keeps producer sequences independent of resource subjects and renderer clocks', () => {
  const events: PerformanceObservation[]=[]; setCollectionSink(e=>events.push(e),{allowCustomPoints:true});
  observeCollection('sample','D01',[],{}, {processInstanceId:'observed-pid'});
  recordRendererCollection(1,42,[{name:'stream.recv',at:2,origin:1000000000000,hidden:false,sequence:7,operationId:'stream:1000000000000:1'}]);
  observeCollection('sample','D01');
  expect(events[2].sequence).toBe(events[0].sequence!+1);
  expect(events[0].attributes?.producerId).toBe(events[2].attributes?.producerId);
  expect(events[1].sequence).toBe(7);
  expect(events[1].attributes?.producerId).not.toBe(events[0].attributes?.producerId);
  expect(events.every(e=>e.wallClockAnchor.uncertaintyMs===null)).toBe(true);
});
it('exports retained sequence ranges by producer without guessing timestamp order', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'collection-ranges-'));
  try {
    const row=(producerId:string,sequence:number,at:number)=>JSON.stringify({attributes:{producerId},sequence,clockDomain:'main',monotonicMs:at});
    await writeFile(path.join(root,'window-0.jsonl'),[row('A',4,200),row('B',1,100),row('A',6,50)].join('\n')+'\n');
    await writeFile(path.join(root,'window-1.jsonl'),row('A',5,300)+'\n');
    const manifest=await exportCollectionWindow(root,path.join(root,'export'),{frozen:true,runId:'test'});
    expect(manifest.frozen).toBe(true);expect(manifest.partial).toBe(false);
    expect(manifest.continuity.find(p=>p.producerId==='A')).toMatchObject({sequenceRanges:[[4,6]],internalGaps:[],prefix:'not-retained-or-not-observed'});
  } finally {await rm(root,{recursive:true,force:true});}
});

it('joins stream stages by validated ingress identity while never persisting raw identifiers', () => {
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e),{allowCustomPoints:true});
  recordRendererCollection(1,2,[{name:'stream.recv',at:1,origin:1000000000000,hidden:false,sequence:1,operationId:'stream:1000000000000:99',sessionId:'PRIVATE_SESSION',persistId:'PRIVATE_MESSAGE'},
    {name:'stream.parse',at:2,origin:1000000000000,hidden:false,sequence:2,operationId:'stream:1000000000000:99'}]);
  expect(rows[0].attributes?.sessionFingerprint).toBe(rows[1].attributes?.sessionFingerprint);
  expect(rows[0].attributes?.sessionFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(rows)).not.toContain('PRIVATE');
});

it('keeps the initial sink reference live across a freeze gap and preserves old operation ownership', () => {
  const router=createCollectionWindowRouter(), saved=router.emit;
  const first:PerformanceObservation[]=[],second:PerformanceObservation[]=[];
  const a={runId:'suite',scenarioId:'scene-a',buildId:'build',windowId:'a'};
  const b={...a,scenarioId:'scene-b',windowId:'b'};
  router.attach(a,e=>first.push(e));setCollectionSink(saved,{allowCustomPoints:true});
  observeCollection('operation.start','D05',[],{}, {operationId:'old'});
  router.detach();
  observeCollection('operation.late-gap','D05',[],{}, {operationId:'old'});
  expect(router.stats().buffered).toBe(1);
  router.attach(b,e=>second.push(e));
  observeCollection('operation.new','D05',[],{}, {operationId:'new'});
  observeCollection('operation.late-after','D05',[],{}, {operationId:'old'});
  expect(first).toHaveLength(1);expect(second.map(e=>e.scenarioId)).toEqual(['scene-a','scene-b','scene-a']);
  expect(second.every(e=>e.attributes?.captureWindowId==='b')).toBe(true);
  expect(second[0].attributes).toMatchObject({operationWindowId:'a',lateFromWindow:true});
});
it('bounds frozen-window buffering and reports overflow rather than hiding gap loss', () => {
  const router=createCollectionWindowRouter();router.attach({windowId:'gap'},()=>{});setCollectionSink(router.emit,{allowCustomPoints:true});router.detach();
  for(let i=0;i<326;i++)observeCollection('gap','D15'); // Actual candidate transition burst exceeded 256 by70.
  expect(router.stats()).toMatchObject({buffered:326,bufferedDropped:0});
  for(let i=326;i<4100;i++)observeCollection('gap','D15');
  expect(router.stats()).toMatchObject({buffered:4096,bufferedDropped:4});
  const rows:PerformanceObservation[]=[];router.attach({windowId:'next'},e=>rows.push(e));
  expect(rows).toHaveLength(4096);expect(router.stats().buffered).toBe(0);
  router.detach();for(let i=0;i<400;i++)observeCollection('gap','D15',[],{fixture:'x'.repeat(14000)});
  expect(router.stats().buffered).toBeLessThan(300);expect(router.stats().bufferedDropped).toBeGreaterThan(4);
});
it('accepts only suite-registered window identities beneath the host staging root', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'collection-auth-'));
  const baseline={runId:'run',buildId:'build',scenarioId:'first',windowId:'startup'};
  try {
    await mkdir(path.join(root,'windows','allowed'),{recursive:true});
    const file=path.join(root,'windows','allowed','request.json');
    await writeFile(file,JSON.stringify({runId:'run',buildId:'build',scenarioId:'second'}));
    expect((await authorizeCollectionWindow(root,'allowed',baseline))?.scope.scenarioId).toBe('second');
    const retention={maxBytes:2*1024*1024,slots:8};
    await writeFile(file,JSON.stringify({runId:'run',buildId:'build',scenarioId:'second',retention}));
    expect((await authorizeCollectionWindow(root,'allowed',baseline))?.retention).toEqual(retention);
    for(const invalid of [{...retention,slots:17},{maxBytes:4*1024*1024,slots:16},{...retention,slots:2.5},{...retention,maxBytes:0},{...retention,extra:true}]){
      await writeFile(file,JSON.stringify({runId:'run',buildId:'build',scenarioId:'second',retention:invalid}));
      expect(await authorizeCollectionWindow(root,'allowed',baseline)).toBeUndefined();
    }
    await writeFile(path.join(root,'request.json'),JSON.stringify({...baseline,retention}));
    expect(await startupCollectionRetention(path.join(root,'export'),baseline)).toEqual(retention);
    await expect(startupCollectionRetention(path.join(root,'export'),{...baseline,buildId:'foreign'})).rejects.toThrow('invalid-collection-request');
    expect(await authorizeCollectionWindow(root,'../allowed',baseline)).toBeUndefined();
    await writeFile(file,JSON.stringify({runId:'foreign',buildId:'build',scenarioId:'second'}));
    expect(await authorizeCollectionWindow(root,'allowed',baseline)).toBeUndefined();
  }finally{await rm(root,{recursive:true,force:true});}
});
it('pins explicitly captured async scope across a later window switch', async () => {
  const router=createCollectionWindowRouter(),rows:PerformanceObservation[]=[];setCollectionSink(router.emit,{allowCustomPoints:true});
  router.attach({windowId:'one',scenarioId:'one'},e=>rows.push(e));const captured=captureCollectionScope();
  router.attach({windowId:'two',scenarioId:'two'},e=>rows.push(e));
  await withCollectionScope(captured,async()=>{await Promise.resolve();observeCollection('async.complete','D05');});
  expect(rows[0].scenarioId).toBe('one');expect(rows[0].attributes?.captureWindowId).toBe('two');
});

it('never assigns a buffered explicitly unknown engine event to the later scene', () => {
  const router=createCollectionWindowRouter(),source:PerformanceObservation[]=[],rows:PerformanceObservation[]=[];
  setCollectionSink(e=>source.push(e),{allowCustomPoints:true});observeCollection('engine.unknown','D15');
  router.attach({windowId:'a',scenarioId:'scene-a'},()=>{});router.detach();
  router.emit({...source[0],scenarioId:undefined,operationId:undefined,attributes:{windowId:null}});
  router.attach({windowId:'b',scenarioId:'scene-b'},e=>rows.push(e));
  expect(rows[0].scenarioId).toBeUndefined();expect(rows[0].attributes).toMatchObject({operationWindowId:'unattributed',captureWindowId:'b'});
});

it('does not claim the current scene for a renderer explicitly carrying an unknown window', () => {
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e),{allowCustomPoints:true});
  recordRendererCollection(1,2,[{name:'renderer.heartbeat',at:1,origin:1000000000000,hidden:false,sequence:1,collectionWindowId:'unknown'}],()=>undefined);
  expect(rows[0].scenarioId).toBeUndefined();expect(rows[0].attributes?.operationWindowId).toBe('unattributed');
  expect(rows[0].attributes?.windowScopeReason).toBe('unknown-or-unregistered-window');
});

// Specialized preloads cannot ACK: require the primary observer, track only actual participants.
it('requires primary registration while explicitly accounting for auxiliary windows',()=>{
  expect(collectionParticipantCoverage(2,false,[1,2,3],[])).toMatchObject({mainReady:false,unregisteredWindows:3});
  expect(collectionParticipantCoverage(2,true,[1,2,3],[2])).toMatchObject({mainReady:true,participantCount:1,unregisteredWindows:2});
  expect(collectionParticipantCoverage(4,true,[1,3,4],[1])).toMatchObject({mainReady:false});
  expect(collectionParticipantCoverage(null,true,[],[])).toMatchObject({mainReady:true});
});
