import type { CollectionOverrides } from '@cindy/maker-shared/performance-sdk';
import { app, ipcMain, BrowserWindow } from 'electron';
// eslint-disable-next-line no-restricted-imports -- Independent diagnostics writer has no DB access.
import { utilityProcess } from 'electron';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { RECORDER_SOURCE, startCollectionRecorder, type ProcessBirthReceipt } from './collection-recorder';
import { captureCollectionScope, collectionIdentity, metric, observeCollection, setCollectionSink, configureCollectionPolicy, collectionDiagnostics, collectionRejections, collectionCompatibility } from './collection-context';
import { authorizeCollectionWindow, startupCollectionRetention, collectionParticipantCoverage, createCollectionWindowRouter, type CollectionWindow } from './collection-windows';
import { startContinuousResourceCollection } from '../process-monitor/continuous-collection';
import { isTrustedAppRendererEvent, isTrustedAppRendererWindow, isTrustedCindyRendererWindow } from '../security/trustedAppRenderer';
import { recordRendererCollection } from './collection-renderer';
import { startRendererHeapProbe } from './collection-renderer-heap';
import { startPrivateMainMemoryDiagnostic } from './collection-private-memory';
import { startWindowMemoryCollection } from './collection-window-memory';
import { captureNativeMemory } from './collection-native-memory';
import { captureDbWorkerMemory } from '../localDb/client/privateWorkerMemory';
import { exportCollectionWindow } from './collection-export';
import { PERFORMANCE_COLLECTION_CONTROL_CHANNEL, PERFORMANCE_COLLECTION_CHANNEL } from '../../shared/performanceTrace';
import { readQuotaTraySurface } from './collection-ui-surface';
import type { QuotaTraySurface } from '../../shared/performanceTrace';

export async function startDesktopCollection(getMainWindow: () => BrowserWindow | null, overrides?: CollectionOverrides, engineSdkDiagnostics?: () => unknown, readTraySurface?: () => QuotaTraySurface | undefined) {
  const policy=configureCollectionPolicy(overrides);
  if (!policy.enabled) return { policy, close: async () => ({ frozen: false, exported: false }), emit: undefined, resolveProcessBirth:async(_pid:number)=>null };
  const disposers:Array<()=>void>=[];
  const own=(release:()=>void)=>{
    let released=false;
    const once=()=>{if(!released){released=true;release();}};
    disposers.push(once);return once;
  };
  const dispose=()=>{for(const release of disposers.splice(0).reverse())try{release();}catch{/* Continue releasing independently owned resources. */}};
  let abortRecorder:(()=>Promise<unknown>)|undefined;
  try{
  const delivery=process.env.CINDY_PERFORMANCE_DELIVERY_DIR??process.env.CINDY_PERFORMANCE_EXPORT_DIR;
  const destination=delivery&&path.isAbsolute(delivery)?delivery:undefined;
  const configuredSource=process.env.CINDY_PERFORMANCE_SOURCE_DIR;
  const source=configuredSource&&path.isAbsolute(configuredSource)?configuredSource:path.join(app.getPath('userData'),'diagnostics','collection',...(destination?[collectionIdentity()]:[]));
  const baseline={...captureCollectionScope(),windowId:'startup'};
  const router=createCollectionWindowRouter();
  const heapProbeRequested=process.env.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE==='1';
  const heapProbeEnabled=heapProbeRequested&&policy.capabilities.D01!==false&&policy.modules['desktop.renderer']!==false;
  const heapBeforeDriver=heapProbeEnabled && process.platform==='win32' && baseline.scenarioId==='idle-login' &&
    !!destination && process.env.CINDY_PERFORMANCE_RENDERER_HEAP_BEFORE_DRIVER==='1';
  let heapProbe:ReturnType<typeof startRendererHeapProbe>|undefined;
  let windowMemory:ReturnType<typeof startWindowMemoryCollection>|undefined;
  let active: {window:CollectionWindow;recorder:ReturnType<typeof startCollectionRecorder>} | undefined;
  let resources:ReturnType<typeof startContinuousResourceCollection>|undefined;
  let shutdown=false, rendererLost=false;
  const recorderNames=new Set<string>();
  let excludedRecorderExits=0;
  const birthWaiters=new Set<{pid:number;requestedAt:number;finish:(receipt:ProcessBirthReceipt|null)=>void}>();
  own(()=>{shutdown=true;for(const waiter of birthWaiters)waiter.finish(null);});
  abortRecorder=async()=>{router.detach();await active?.recorder.close();active=undefined;};
  const resolveProcessBirth=(pid:number):Promise<ProcessBirthReceipt|null>=>{
    if(shutdown||process.platform!=='win32'||!Number.isSafeInteger(pid)||pid<=0||birthWaiters.size>=256||policy.capabilities.D01===false||policy.modules['desktop.resources']===false)return Promise.resolve(null);
    return new Promise(resolve=>{
      const waiter={pid,requestedAt:Date.now(),finish:(receipt:ProcessBirthReceipt|null)=>{clearTimeout(timeout);birthWaiters.delete(waiter);resolve(receipt);}};
      // One existing 30s sampling cycle plus the existing bounded 10s OS query.
      // No cache predating the request, no new timer-driven OS probes.
      const timeout=setTimeout(()=>waiter.finish(null),40_000);timeout.unref();birthWaiters.add(waiter);
    });
  };
  const processBirth=(receipt:ProcessBirthReceipt)=>{for(const waiter of birthWaiters)if(waiter.pid===receipt.pid&&receipt.observedAtUnixMs>=waiter.requestedAt)waiter.finish(receipt);};
  let lastDrain: {lost:boolean;mainReady:boolean;unregisteredWindows:number;targets:Array<{webContentsId:number;status:string;elapsedMs:number}>}={lost:false,mainReady:false,unregisteredWindows:0,targets:[]};
  let lastReceipt={frozen:false,exported:false};
  const transitionFailures:string[]=[];
  const persistTransitionState=async(reason:string)=>{
    transitionFailures.push(reason);if(transitionFailures.length>64)transitionFailures.shift();
    const root=destination?path.dirname(destination):source;
    try{
      await mkdir(root,{recursive:true,mode:0o700});
      await writeFile(path.join(root,'collection-transition-state.json'),JSON.stringify({runId:baseline.runId,buildId:baseline.buildId,
        partial:true,...router.stats(),failures:transitionFailures}),{mode:0o600});
      const pending=router.pendingSnapshot();
      if(pending.length)await writeFile(path.join(root,'transition-pending.jsonl'),pending.map(e=>JSON.stringify(e)).join('\n')+'\n',{mode:0o600});
    }catch{/* No fallback to renderer-selected paths. The failed control response remains explicit. */}
  };
  const used=new Set<string>();
  let serial=Promise.resolve();
  const serialized=<T,>(fn:()=>Promise<T>):Promise<T>=>{const next=serial.then(fn);serial=next.then(()=>{},()=>{});return next;};
  const watched=new Map<Electron.WebContents,{loaded:()=>void;destroyed:()=>void}>();
  const seen=new Set<Electron.WebContents>();
  let mainEverReady=false;
  let rendererCoverage=collectionParticipantCoverage(null,false,[],[]);
  const registered=(event:Electron.IpcMainEvent,value:unknown)=>{
    if(shutdown||!value||typeof value!=='object'||(value as {type?:string}).type!=='collection-ready'||!isTrustedAppRendererEvent(event))return;
    seen.add(event.sender);
    if(event.sender===getMainWindow()?.webContents){mainEverReady=true;void heapProbe?.sample();}
  };
  ipcMain.on(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,registered);
  own(()=>ipcMain.removeListener(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,registered));
  const announce=()=>{
    if(!active||shutdown)return; // A writer gap must never disable live renderer observers.
    for(const win of BrowserWindow.getAllWindows())if(isTrustedAppRendererWindow(win)){
      win.webContents.send(PERFORMANCE_COLLECTION_CHANNEL,!!active,undefined,active?.window.scope.windowId,undefined,policy);
    }
  };
  const open=async(window:CollectionWindow,exclusive:boolean,notify=true)=>{
    await mkdir(window.source,{recursive:!exclusive,mode:0o700});
    const script=path.join(window.source,'recorder.cjs');await writeFile(script,RECORDER_SOURCE,{mode:0o600});
    await writeFile(path.join(window.source,'collector-manifest.json'),JSON.stringify({schemaVersion:'collection-v1',collectorId:'desktop-continuous',...window.scope,
      effectiveRetention:window.retention??{maxBytes:2*1024*1024,slots:4},retentionSource:window.retention?'suite-request':'default',effectivePolicy:policy,sdkCompatibility:collectionCompatibility(),captureWindowId:window.scope.windowId,platform:process.platform,sourceImplemented:true,packageIncluded:app.isPackaged?true:null,processInstanceId:collectionIdentity(),
      recorderSourceSha256:createHash('sha256').update(RECORDER_SOURCE).digest('hex'),capabilities:['D01','D02','D03','D04','D05','D11'].map(capability=>({capability,supported:true})),
      rendererHeapProbe:{requested:heapProbeRequested && (!heapBeforeDriver || window.scope.windowId==='startup'),
        enabled:heapProbeEnabled && (!heapBeforeDriver || window.scope.windowId==='startup'),intervalMs:heapBeforeDriver?null:30000,
        ...(heapBeforeDriver && window.scope.windowId==='startup'?{mode:'once-before-driver'}:{}),deadlineMs:1000,boundary:'target-isolate-cppgc-brief-not-all-blink-memory'},
      limitations:['renderer-gc-and-oilpan-unavailable','cross-process-clocks-not-calibrated']}),{mode:0o600,flag:exclusive?'wx':'w'});
    const recorder=startCollectionRecorder({directory:window.source,instance:randomUUID(),...window.scope,...window.retention,policy,onProcessBirth:processBirth,spawnRecorder:(_source,config)=>{
      // Electron exposes fork.serviceName as child-process-gone Details.name.
      // Details has no PID; use an exact per-writer name, never a Utility/prefix filter.
      const serviceName=`performance-collector-${randomUUID()}`;
      const child=utilityProcess.fork(script,[],{serviceName,stdio:'ignore',env:{SystemRoot:process.env.SystemRoot,CINDY_COLLECTION_CONFIG:config}});
      recorderNames.add(serviceName);
      return {on:(name,fn)=>child.on(name as never,fn),send:msg=>child.postMessage(msg),kill:()=>child.kill(),unref:()=>{}};
    }});
    // A new utility process may take longer to initialize than the first UI
    // action's entire event burst. Keep the existing bounded router buffer
    // until its writer has opened the file and installed the receive handler.
    const readiness=await recorder.ready;
    if(!readiness.ready){await recorder.close();throw Error(readiness.reason??'recorder-not-ready');}
    active={window,recorder};used.add(window.scope.windowId);router.attach(window.scope,recorder.emit);
    observeCollection('collection.start','D15',[],{captureWindowId:window.scope.windowId,...router.stats(),maxBytes:recorder.stats().maxBytes,slots:recorder.stats().slots});
    // Attach first so this synchronous baseline belongs to the new exact scope.
    // Startup receives its baseline when the resource collector starts below.
    if(!shutdown)resources?.sample();
    if(notify)announce();
  };
  setCollectionSink(router.emit);
  own(()=>setCollectionSink(undefined));
  await open({scope:baseline,source,destination,retention:await startupCollectionRetention(destination,baseline)},false);
  heapProbe=startRendererHeapProbe(()=>getMainWindow()?.webContents??null,()=>app.getAppMetrics(),{enabled:heapProbeEnabled&&heapBeforeDriver,
    beforeDriver:heapBeforeDriver ? receipt=>{
      // The driver checks ownDebuggerReleased before attaching. The raw D01
      // event remains the metric authority, including null/error outcomes.
      const file=path.join(source,'heap-probe-settled.json');
      void writeFile(file+'.tmp',JSON.stringify({...baseline,mainPid:process.pid,...receipt}),{flag:'wx',mode:0o600})
        .then(()=>rename(file+'.tmp',file)).catch(()=>{}); // Missing handoff is reported by the waiting driver.
    } : undefined});
  const stopHeap=own(()=>heapProbe?.close());
  if(mainEverReady)void heapProbe.sample();
  resources=startContinuousResourceCollection(()=>app.getAppMetrics());
  const stopResources=own(resources);
  windowMemory=startWindowMemoryCollection({getWindows:()=>BrowserWindow.getAllWindows(),getMetrics:()=>app.getAppMetrics(),
    getMainWindow,isOwnedWindow:isTrustedCindyRendererWindow,onWindowCreated:listener=>{
      const created=(_event:Electron.Event,win:BrowserWindow)=>listener(win);
      app.on('browser-window-created',created);return()=>{app.removeListener('browser-window-created',created);};
    }},{heapProbeEnabled:heapProbeEnabled&&!heapBeforeDriver});
  const stopWindowMemory=own(()=>windowMemory?.close());
  if (process.env.CINDY_PERFORMANCE_PRIVATE_MEMORY === '1' && policy.capabilities.D01 !== false && policy.modules['desktop.resources']!==false)
    own(startPrivateMainMemoryDiagnostic(process.env.CINDY_PERFORMANCE_PRIVATE_MEMORY_DIR,{
      captureNative:captureNativeMemory,
      captureWorkers:({directory,stage,identity})=>captureDbWorkerMemory({directory:path.join(directory,`db-${stage}`),stage,identity,releaseSqlite:stage==='archived-idle'}),
    }));
  const renderer=(event:Electron.IpcMainEvent,values:unknown)=>{
    if(!isTrustedAppRendererEvent(event))return;
    recordRendererCollection(event.sender.id,event.sender.getOSProcessId(),values,router.scope);
  };
  ipcMain.on(PERFORMANCE_COLLECTION_CHANNEL,renderer);
  own(()=>ipcMain.removeListener(PERFORMANCE_COLLECTION_CHANNEL,renderer));
  const watch=(_event:unknown,contents:Electron.WebContents)=>{
    const loaded=()=>announce();
    const destroyed=()=>{watched.delete(contents);if(seen.delete(contents))rendererLost=true;};
    watched.set(contents,{loaded,destroyed});contents.on('did-finish-load',loaded);contents.once('destroyed',destroyed);
  };
  own(()=>{for(const [contents,{loaded,destroyed}] of watched)if(!contents.isDestroyed()){
    contents.removeListener('did-finish-load',loaded);contents.removeListener('destroyed',destroyed);
  }watched.clear();});
  for(const win of BrowserWindow.getAllWindows())watch(null,win.webContents);
  app.on('web-contents-created',watch);
  own(()=>app.removeListener('web-contents-created',watch));
  const drain=async(stop=false)=>{
    const targets=[...seen].filter(contents=>!contents.isDestroyed());
    const lost=rendererLost||targets.length!==seen.size;
    const primary=getMainWindow();
    rendererCoverage=collectionParticipantCoverage(primary&&!primary.isDestroyed()?primary.webContents.id:null,mainEverReady,
      BrowserWindow.getAllWindows().filter(isTrustedAppRendererWindow).map(win=>win.webContents.id),targets.map(contents=>contents.id));
    const {mainReady,unregisteredWindows}=rendererCoverage;
    const receipts:typeof lastDrain.targets=[];
    const results=await Promise.all(targets.map(contents=>new Promise<boolean>(resolve=>{
      const token=randomUUID();
      const started=performance.now();let finished=false;
      const finish=(ok:boolean,status:string)=>{if(finished)return;finished=true;clearTimeout(timeout);ipcMain.removeListener(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,ack);if(receipts.length<64)receipts.push({webContentsId:contents.id,status,elapsedMs:performance.now()-started});resolve(ok);};
      const ack=(event:Electron.IpcMainEvent,value:unknown)=>{if(event.sender===contents&&value===token){if(isTrustedAppRendererEvent(event))finish(true,'acknowledged');else finish(false,'untrusted-ack');}};
      const timeout=setTimeout(()=>finish(false,'timeout'),500);ipcMain.on(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,ack);
      try{contents.send(PERFORMANCE_COLLECTION_CHANNEL,false,token,undefined,stop?'stop':'flush');}catch{finish(false,'send-failed');}
    })));
    lastDrain={lost,mainReady,unregisteredWindows,targets:receipts};
    rendererLost=false;return mainReady&&!lost&&results.every(Boolean);
  };
  const freeze=async(stop=false)=>{
    if(!active){if(stop){stopResources();await drain(true);}return lastReceipt;}
    const current=active;const rendererDrained=await drain(stop);
    // Seal a real same-window interval even when no periodic tick occurred.
    // No await separates the sample from its scope's terminal event and detach.
    resources?.sample();if(stop)stopResources();
    observeCollection('collection.stop','D02',[],{rendererDrained,captureWindowId:current.window.scope.windowId});
    active=undefined;router.detach();const closed=await current.recorder.close();
    let exported=false;
    if(current.window.destination)try{
      await exportCollectionWindow(current.window.source,current.window.destination,{...current.window.scope,...closed,rendererDrained,rendererDrain:lastDrain,rendererCoverage,
        windowMemoryCoverage:windowMemory?.coverage(),
        effectiveRetention:current.window.retention??{maxBytes:2*1024*1024,slots:4},retentionSource:current.window.retention?'suite-request':'default',effectivePolicy:policy,sdkCompatibility:collectionCompatibility(),sdkDiagnostics:collectionDiagnostics(),sdkRejections:collectionRejections(),engineSdkDiagnostics:engineSdkDiagnostics?.(),captureWindowId:current.window.scope.windowId,transitionDropped:router.stats().bufferedDropped,observerLifecycle:{excludedRecorderExits,boundary:'exact-collector-child-exit-not-product-process'},...current.recorder.stats()});exported=true;
    }catch{/* Preserve source and return an explicit failed delivery. */}
    return lastReceipt={...closed,exported};
  };
  ipcMain.handle(PERFORMANCE_COLLECTION_CONTROL_CHANNEL,async(event,value:unknown)=>{
    if(shutdown||!isTrustedAppRendererEvent(event)||!value||typeof value!=='object')return {frozen:false,exported:false,switched:false};
    const command=value as {command?:unknown;windowId?:unknown};
    if(command.command==='quota-tray-surface')return serialized(()=>Promise.resolve(readQuotaTraySurface({
      activeWindow:active?.window,requestedWindowId:command.windowId,mainSender:event.sender===getMainWindow()?.webContents,
      shutdown,mainPid:process.pid,processInstanceId:collectionIdentity(),read:readTraySurface,
    })));
    if(command.command==='boundary')return serialized(async()=>{if(shutdown||!active||command.windowId!==active.window.scope.windowId)return {marked:false};observeCollection('collection.scene-boundary','D15',[],{captureWindowId:active.window.scope.windowId});return {marked:true,windowId:active.window.scope.windowId};});
    if(command.command==='freeze')return serialized(()=>shutdown?Promise.resolve({frozen:false,exported:false}):freeze());
    if(command.command!=='switch')return {frozen:false,exported:false,switched:false};
    return serialized(async()=>{
      if(shutdown)return {frozen:false,exported:false,switched:false};
      const next=await authorizeCollectionWindow(destination?path.dirname(destination):undefined,command.windowId,baseline);
      if(!next||used.has(next.scope.windowId)||used.size>=256)return {frozen:false,exported:false,switched:false};
      const previous=await freeze();
      try{await open(next,true);return {...previous,switched:true,windowId:next.scope.windowId};}
      catch{await persistTransitionState('window-open-failed');return {...previous,switched:false};}
    });
  });
  own(()=>ipcMain.removeHandler(PERFORMANCE_COLLECTION_CONTROL_CHANNEL));
  const gone=(_e:unknown,contents:Electron.WebContents,details:Electron.RenderProcessGoneDetails)=>{
    if(seen.has(contents))rendererLost=true;
    observeCollection('renderer.exit','D02',[metric('exitCode',details.exitCode>=0?details.exitCode:null,'count','negative-exit-code')],{webContentsId:contents.id,reason:details.reason,exitCode:details.exitCode});
  };
  app.on('render-process-gone',gone);
  own(()=>app.removeListener('render-process-gone',gone));
  const childGone=(_e:unknown,details:Electron.Details)=>{
    // Recorder stop is already persisted. Observing its own exit by spawning
    // another recorder would produce an endless chain of observer-only tails.
    if(details.type==='Utility'&&details.name&&recorderNames.delete(details.name)){excludedRecorderExits++;return;}
    observeCollection('electron.child-exit','D02',[],{reason:details.reason,exitCode:details.exitCode,type:details.type});
  };
  app.on('child-process-gone',childGone);
  own(()=>app.removeListener('child-process-gone',childGone));
  const timer=setInterval(()=>{if(active){const stats=active.recorder.stats();observeCollection('collector.queue','D15',[metric('pending',stats.pending,'count'),metric('dropped',stats.dropped,'count')],{...router.stats(),failed:stats.failed});}},5000);timer.unref();
  const stopTimer=own(()=>clearInterval(timer));
  // Lifecycle final close removes producers; freeze alone permits another authorized window.
  let closing:Promise<{frozen:boolean;exported:boolean}>|undefined;
  const close=()=>closing??=serialized(async()=>{
    try{
    shutdown=true;for(const waiter of birthWaiters)waiter.finish(null);stopHeap();stopWindowMemory();stopTimer();await drain(true);
    let result=await freeze(true);
    let frozen=result.frozen,exported=result.exported;
    // Recheck AFTER every asynchronous seal. Bound additional writers; the router
    // retains its independent 4096-record / 4-MiB limit. Never overwrite a window.
    const deadline=performance.now()+8000;let tails=0;
    if(!result.frozen||(destination&&!result.exported))await persistTransitionState('final-window-not-sealed');
    while(router.stats().buffered>0&&destination&&tails<4&&performance.now()<deadline){
      tails++;
      try{
      const windowId=`tail_${randomUUID()}`,directory=path.join(path.dirname(destination),'windows',windowId);
      await mkdir(directory,{recursive:true,mode:0o700});
      const scope={...captureCollectionScope(),windowId};
      await writeFile(path.join(directory,'request.json'),JSON.stringify({...scope,hostGenerated:true}),{flag:'wx',mode:0o600});
      await open({scope,source:path.join(directory,'source'),destination:path.join(directory,'export'),retention:await startupCollectionRetention(destination,baseline)},true,false);
      result=await freeze(true);frozen&&=result.frozen;exported&&=result.exported;
      if(!result.frozen||!result.exported)await persistTransitionState('final-window-not-sealed');
      }catch{frozen=false;exported=false;await persistTransitionState('final-tail-open-failed');break;}
    }
    const unfinished=router.stats().buffered>0||router.stats().bufferedDropped>0;
    if(unfinished)await persistTransitionState(router.stats().buffered>0?'unflushed-final-buffer':'final-transition-dropped');
    // No await between the final successful check and disabling ingress. This is
    // the capture cutoff, not a claim that future product callbacks cannot exist.
    return unfinished?{frozen:false,exported:false}:{frozen,exported};
    }finally{dispose();}
  });
  return {emit:router.emit,close,policy,resolveProcessBirth};
  }catch(error){
    // Initialization can reject before a caller receives close(). Roll back only
    // resources this attempt acquired, and preserve the original startup error.
    dispose();try{await abortRecorder?.();}catch{/* Original failure remains authoritative. */}
    throw error;
  }
}
