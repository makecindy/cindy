// F01: same real child across two scene deliveries. Production authorizer/router/recorder/export,
// synthetic event ingress. No accounts, Electron preload or packaged-client claim.
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,cp,mkdir} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {createHash} from 'node:crypto';
import {fork} from 'node:child_process';import {once} from 'node:events';
import {withDelivery} from './suite-deliveries.mjs';
import {collectionEnvironment,recordRuntimeHandoff} from './collection-handoff.mjs';
import {withCollectionWindow} from './collection-window.mjs';
import {scanObservationFiles} from './collection-observations.mjs';
test('same child preserves gap, switching and late old-operation scopes across frozen scene windows',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-scene-window-'));let child;
 try{
  let env;await withDelivery({root,runId:'run',sceneId:'startup',kind:'process'},async()=>{env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},'startup');});
  const launch=path.join(root,'launch.json');await writeFile(launch,JSON.stringify({collectionDeliveryDirectory:env.CINDY_PERFORMANCE_DELIVERY_DIR}));
  const base=new URL('../../src/main/performance-trace/',import.meta.url),url=n=>JSON.stringify(new URL(n,base).href);
  const script=path.join(root,'child.mjs');await writeFile(script,`
import {mkdir,writeFile} from 'node:fs/promises';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {authorizeCollectionWindow,createCollectionWindowRouter} from ${url('collection-windows.ts')};
import {setCollectionSink,observeCollection,captureCollectionScope} from ${url('collection-context.ts')};
import {startCollectionRecorder} from ${url('collection-recorder.ts')};
import {exportCollectionWindow} from ${url('collection-export.ts')};
const root=path.dirname(process.env.CINDY_PERFORMANCE_DELIVERY_DIR),baseline={runId:'run',scenarioId:'startup',buildId:'b',windowId:'startup'},router=createCollectionWindowRouter();
let current;setCollectionSink(router.emit,{allowCustomPoints:true});
async function open(window){await mkdir(window.source,{recursive:true});await writeFile(path.join(window.source,'collector-manifest.json'),JSON.stringify({schemaVersion:'collection-v1',collectorId:'test',...window.scope,capabilities:[{capability:'D15',supported:true}]}));const recorder=startCollectionRecorder({directory:window.source,instance:randomUUID(),...window.scope});current={window,recorder};router.attach(window.scope,recorder.emit);}
async function freeze(){if(!current)return;const old=current;current=null;router.detach();const closed=await old.recorder.close();await exportCollectionWindow(old.window.source,old.window.destination,{...old.window.scope,...closed,rendererDrained:true,captureWindowId:old.window.scope.windowId});}
await open({scope:baseline,source:process.env.CINDY_PERFORMANCE_SOURCE_DIR,destination:process.env.CINDY_PERFORMANCE_DELIVERY_DIR});
observeCollection('startup','D15',[]);
globalThis.window={electronAPI:{performanceTrace:{
 switchCollectionWindow:async id=>{const next=await authorizeCollectionWindow(root,id,baseline);if(!next)return {switched:false};
  const prior=current?.window.scope.scenarioId,pending=freeze();if(prior==='scene-a')observeCollection('during-switch-old','D15',[],{}, {operationId:'old'});await pending;await open(next);return {switched:true,windowId:id,frozen:true,exported:true};},
 markCollectionWindowBoundary:async id=>({marked:current?.window.scope.windowId===id,windowId:current?.window.scope.windowId})
}}};
process.on('message',async message=>{try{
 if(message.command==='evaluate'){const value=await (0,eval)('('+message.code+')')(message.arg);process.send({ok:true,pid:process.pid,value});return;}
 else if(message.command==='switch'){
  const window=await authorizeCollectionWindow(root,message.id,baseline);if(!window)throw Error('unauthorized-window');
  const pending=freeze();if(message.bufferOld)observeCollection('during-switch-old','D15',[],{}, {operationId:'old'});await pending;await open(window);
 }else if(message.command==='emit')observeCollection(message.name,'D15',[],{}, {operationId:message.operation});
 else if(message.command==='close'){await freeze();setCollectionSink(undefined);process.send({ok:true,pid:process.pid});process.disconnect();return;}
 process.send({ok:true,pid:process.pid});
}catch(error){process.send({ok:false,error:error.message});}});process.send({ready:true,pid:process.pid});`);
  child=fork(script,[],{env:{...process.env,...env},execArgv:['--import',new URL('../../../../node_modules/tsx/dist/loader.mjs',import.meta.url).href],windowsHide:true,stdio:['ignore','ignore','pipe','ipc']});
  let childErrors='';child.stderr.on('data',chunk=>{childErrors=(childErrors+chunk).slice(-4096);});
  const receive=()=>new Promise((resolve,reject)=>{
    const cleanup=()=>{child.off('message',message);child.off('exit',exit);};
    const message=value=>{cleanup();resolve(value);};const exit=code=>{cleanup();reject(Error('Window child exited '+code+': '+childErrors));};
    child.once('message',message);child.once('exit',exit);
  });
  const ready=await receive(),pid=ready.pid;
  const command=async message=>{const response=receive();child.send(message);const r=await response;assert.equal(r.ok,true,r.error);assert.equal(r.pid,pid);return r;};
  const page={evaluate:async(fn,arg)=>(await command({command:'evaluate',code:fn.toString(),arg})).value};
  let a,b;const boundaries=[];
  const save=(name,data)=>{if(name==='collection-window-start'){if(data.request.scenarioId==='scene-a')a=data.request;else b=data.request;}if(name==='collection-window-end')boundaries.push(data);};
  await withDelivery({root,runId:'run',sceneId:'scene-a'},async()=>{
   await withCollectionWindow({page,launchFile:launch,runId:'run',buildId:'b',sceneId:'scene-a',save},()=>command({command:'emit',name:'start-old',operation:'old'}));
  });
  // Scene A has ended, but capture must remain alive during the inter-scene gap.
  await command({command:'emit',name:'between-scenes-old',operation:'old'});
  await withDelivery({root,runId:'run',sceneId:'scene-b'},async()=>{
   await withCollectionWindow({page,launchFile:launch,runId:'run',buildId:'b',sceneId:'scene-b',save},async()=>{
   await command({command:'emit',name:'after-switch-old',operation:'old'});await command({command:'emit',name:'new-operation',operation:'new'});
   });
  });
  assert.equal(boundaries.length,2);for(const row of boundaries){assert.equal(row.receipt.marked,true);assert.equal(row.receipt.windowId,row.windowId);assert.equal(row.captureContinues,true);}
  const exited=once(child,'exit');await command({command:'close'});await exited;
  const h=await recordRuntimeHandoff({raw:root,out:root,runId:'run',buildId:'b'});
  assert.equal(h.complete,true,JSON.stringify(h.windows));assert.equal(h.singleSceneComplete,false);assert.equal(h.windows.length,3);
  const mixed=h.windows.find(w=>w.captureWindowId===b.windowId);assert.equal(mixed.mixedScopes,true);
  const records=[];for(const f of h.files)for(const line of (await readFile(path.join(root,f),'utf8')).trim().split('\n'))if(line)records.push(JSON.parse(line));
  for(const name of ['between-scenes-old','during-switch-old','after-switch-old']){
   const e=records.find(r=>r.eventName===name);assert.ok(e,name);assert.equal(e.scenarioId,'scene-a');assert.equal(e.attributes.operationWindowId,a.windowId);
   assert.equal(e.attributes.captureWindowId,name==='between-scenes-old'?a.windowId:b.windowId);
  }
  const index=await scanObservationFiles({raw:root,files:h.files,runId:'run',authorizedScopes:h.authorizedScopes});assert.equal(index.collectionIssuesByKind['unauthorized-event-scope'],undefined);
  const replay=await recordRuntimeHandoff({raw:root,out:path.join(root,'replay'),runId:'run',buildId:'b'});assert.equal(replay.complete,true);assert.equal(replay.singleSceneComplete,false);
  if(process.env.CINDY_COLLECTION_WINDOW_TEST_OUT){await writeFile(path.join(root,'test-scope.json'),JSON.stringify({tier:'fixture-ingress-real-child-production-modules',pid,boundaries,scope:'C account wrapper; IPC transport is test fixture, not Electron preload/account proof'}));await cp(root,process.env.CINDY_COLLECTION_WINDOW_TEST_OUT,{recursive:true,errorOnExist:true,force:false});}
 }finally{if(child?.connected)child.kill();await rm(root,{recursive:true,force:true});}
});
test('boundary receipts with wrong window fail and are saved once',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-window-boundary-'));
 try{
  let env;await withDelivery({root,runId:'r',sceneId:'s'},async()=>{env=collectionEnvironment({runId:'r',buildId:'b'},'s');});
  const launchFile=path.join(root,'launch.json');await writeFile(launchFile,JSON.stringify({collectionDeliveryDirectory:env.CINDY_PERFORMANCE_DELIVERY_DIR}));
  const receipts=[];let calls=0;
  const page={evaluate:async(fn,arg)=>{calls++;return calls===1?true:calls===2?{switched:true,windowId:arg}:{marked:true,windowId:'different'};}};
  await withDelivery({root,runId:'r',sceneId:'s'},()=>assert.rejects(()=>withCollectionWindow({page,launchFile,runId:'r',sceneId:'s',buildId:'b',save:(name,row)=>receipts.push({name,row})},async()=>({done:true})),/boundary receipt/));
  assert.equal(receipts.filter(r=>r.name==='collection-window-end').length,1);assert.match(receipts.at(-1).row.missingReason,/mismatched/);
 }finally{await rm(root,{recursive:true,force:true});}
});

// Regression: growth closed its owned candidate inside action(), then the wrapper
// tried to read the boundary from a dead page. Integration tier, no account calls.
test('owned shutdown marks the boundary once before closing the page',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-window-close-'));
 try{
  let env;await withDelivery({root,runId:'r',sceneId:'s'},async()=>{env=collectionEnvironment({runId:'r',buildId:'b'},'s');});
  const launchFile=path.join(root,'launch.json');await writeFile(launchFile,JSON.stringify({collectionDeliveryDirectory:env.CINDY_PERFORMANCE_DELIVERY_DIR}));
  const receipts=[];let calls=0,closed=false;
  const page={evaluate:async(fn,arg)=>{assert.equal(closed,false,'read after owned shutdown');calls++;return calls===1?true:calls===2?{switched:true,windowId:arg}:{marked:true,windowId:arg};}};
  const result=await withDelivery({root,runId:'r',sceneId:'s'},()=>withCollectionWindow({page,launchFile,runId:'r',sceneId:'s',buildId:'b',save:(name,row)=>receipts.push({name,row})},async({beforeClose})=>{await beforeClose();closed=true;return 'done';}));
  assert.equal(result,'done');assert.equal(calls,3);
  assert.equal(receipts.filter(r=>r.name==='collection-window-end').length,1);
  assert.equal(receipts.at(-1).row.boundaryReason,'before-owned-shutdown');
 }finally{await rm(root,{recursive:true,force:true});}
});
test('declared and actual foreign operation scopes cannot enter accepted field aggregates',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-window-scope-'));
 try{
  await withDelivery({root,runId:'r',sceneId:'s'},async()=>{
   const env=collectionEnvironment({runId:'r',buildId:'b',collectionRequired:true},'s');await mkdir(env.CINDY_PERFORMANCE_DELIVERY_DIR);
   const event={schemaVersion:'collection-v1',eventName:'sample',capability:'D15',source:'fixture',processInstanceId:'p',processRole:'main',clockDomain:'p',monotonicMs:1,
    wallClockAnchor:{unixMs:1,monotonicMs:0,uncertaintyMs:null},runId:'r',scenarioId:'foreign',buildId:'b',operationId:'old',attributes:{operationWindowId:'unregistered',captureWindowId:'startup'},measurements:[{name:'bytes',value:1,unit:'bytes',status:'collected'}],quality:{status:'collected',tier:'fixture'}};
   const data=JSON.stringify(event)+'\n';await writeFile(path.join(env.CINDY_PERFORMANCE_DELIVERY_DIR,'window-0.jsonl'),data);
   await writeFile(path.join(env.CINDY_PERFORMANCE_DELIVERY_DIR,'export-manifest.json'),JSON.stringify({runId:'r',scenarioId:'s',buildId:'b',captureWindowId:'startup',frozen:true,rendererDrained:true,
    eventScopes:[{scenarioId:'foreign',operationWindowId:'unregistered',count:1}],files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex')}]}));
  });
  const h=await recordRuntimeHandoff({raw:root,out:root,runId:'r',buildId:'b'});assert.equal(h.complete,false);assert.equal(h.partialFiles.length,1);assert.ok(h.windows[0].missingReasons.includes('unauthorized-event-scope'));
  const index=await scanObservationFiles({raw:root,files:h.files,runId:'r',authorizedScopes:h.authorizedScopes});assert.equal(index.fields.length,0);assert.equal(index.collectionIssuesByKind['unauthorized-event-scope'],1);
 }finally{await rm(root,{recursive:true,force:true});}
});
