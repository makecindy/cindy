import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {createDesktopFinalizer,recordDesktopAction,runDesktopFinalStep,withOwnedDesktopReopen,stopOwnedDesktopChild} from './desktop-workload-lifetime.mjs';
import {verifyClear,verifyLifecycle,ownedProcessIdentity,verifyProcessTransition,clearOwnedSession,waitForPageReceipt,recordProcessReopenEvidence} from './lifecycle-workload.mjs';
import {runDesktopWorkload,selectHistoryEntry,desktopRuntimeCleanupFacts} from './desktop-workload.mjs';
import {connectProfileBrowser,runUi,desktopFailureReceipt,isCandidateMainPage} from './candidate-ui.mjs';
import {historyDataset,prepareHistory,prepareHistoryRoute,releaseHistoryRoute} from './history-workload.mjs';
import {reloadOwnedFixturePage} from './history-workload-actions.mjs';
import {assessWorkloadAction,assessWorkloadRecovery,assessSdkApplicability} from './workload-evidence.mjs';
import {indexDesktopExports,mapDesktopObservations,evidenceRef,collectQuotaApplicability} from './desktop-workload-evidence.mjs';
import {withDelivery} from '../suite-deliveries.mjs';
import {collectionEnvironment,importFrozenRuntimeWindows} from '../collection-handoff.mjs';
// Tier: quick contract fixtures. These do not count as UI. Failure inputs are missing
// clear confirmation, live PID reuse, cancellation overlap and a wrong result operation.
// Three real CDP pages in probe06; only main has no query and full bridge. This
// tests production URL ownership, not a claim that prior runs selected sidebar.
test('shared runtime exit confirmation stays independent of failed product clear',()=>{
 const before={pid:10,processInstanceId:'native-generation',createdUtc:'2026-12-03T00:00:00Z'},closed={...before,exited:true,released:true,disposition:'os-exit',exitUtc:'2026-12-03T00:01:00Z'},verdict={confirmed:false,reasons:['clear-not-confirmed']};
 const facts=desktopRuntimeCleanupFacts({before,closed,verdict});assert.equal(facts.confirmed,true);assert.equal(facts.released,true);assert.equal(facts.productLifecycle.confirmed,false);assert.deepEqual(facts.productLifecycle.reasons,['clear-not-confirmed']);
 for(const patch of [{pid:11},{processInstanceId:'other-generation'},{createdUtc:'2026-12-02T00:00:00Z'},{exited:false},{released:false},{disposition:'resident'},{exitUtc:null}]){const bad=desktopRuntimeCleanupFacts({before,closed:{...closed,...patch},verdict:{confirmed:true,reasons:[]}});assert.equal(bad.confirmed,false);assert.equal(bad.productLifecycle.confirmed,true);}
});

test('candidate main page excludes auxiliary and foreign entry points',()=>{
 const root=path.resolve('owned','Cindy');
 const url=pathToFileURL(path.join(root,'resources','app.asar','.vite','renderer','main_window','index.html')).href;
 assert(isCandidateMainPage(url+'#/bots/owned',root));
 for(const suffix of ['?sidebarWindow=1#/sidebar-window','#/sidebar-window','#/resource-usage-window','?popup=1'])assert(!isCandidateMainPage(url+suffix,root));
 assert(!isCandidateMainPage(url.replace('/owned/','/other/'),root));assert(!isCandidateMainPage('about:blank',root));
});
// run02's fixture reload held production env/DB startup for 44 seconds. A ready
// document is not a ready buddy control. Unit Promise gates test the real helper
// and its separate setup receipt, without starting an application or a clock wait.
test('fixture reload waits for the production editable gate and records setup separately',async()=>{
 let ready,entered;const gate=new Promise(resolve=>{ready=resolve;}),started=new Promise(resolve=>{entered=resolve;});
 const receipts=[];let finished=false;
 const pending=reloadOwnedFixturePage({reload:async()=>{},waitForFunction:async predicate=>{assert.equal(predicate.name,'editableViewportReady');entered();await gate;}},r=>receipts.push(r)).then(()=>{finished=true;});
 await started;assert.equal(finished,false);assert.equal(receipts.length,0);ready();await pending;
 assert.equal(receipts.length,1);assert.equal(receipts[0].confirmed,true);assert.equal(receipts[0].notScoreMeasurement,true);assert(receipts[0].elapsedMs>=0);
 await assert.rejects(reloadOwnedFixturePage({reload:async()=>{},waitForFunction:async()=>{throw new Error('startup unavailable');}},r=>receipts.push(r)),/startup unavailable/);
 assert.equal(receipts[1].confirmed,false);
});
// 02 regression: Playwright's truthy Promise stops polling after the first false
// IPC reply. Existing pure verifyClear tests cannot exercise that wait boundary.
test('clear waits past delayed false IPC replies before reading its confirmation',async()=>{
 const oldWindow=globalThis.window,oldDocument=globalThis.document;let reads=0;
 const cleared=()=>reads>=4;
 globalThis.window={electronAPI:{localDb:{sessions:{get:async()=>{await Promise.resolve();reads++;return {id:'owned',title:'owned fixture',clearedAt:cleared()?1000:null};}}},maker:{input:{getProjection:async()=>({sessionId:'owned',clearBoundaryMs:cleared()?1000:null,turnInProgress:false,pendingQueue:[]})}}}};
 globalThis.document={querySelectorAll:()=>cleared()?[]:[{dataset:{messageClientId:'tag-1'}}]};
 let sent=false;const page={evaluate:(fn,arg)=>fn(arg),waitForFunction:async(fn,arg)=>fn(arg),getByRole:()=>({click:async()=>{sent=true;}})};
 try{const snapshots=[];const result=await clearOwnedSession({page,editor:{evaluate:async()=>'',fill:async()=>{},press:async()=>{throw Error('Enter only selects the slash command');}},entry:{id:'owned',title:'owned fixture',tag:'tag'},readViewport:async()=>({sessionId:'owned',routeMatches:true,mountedCount:cleared()?0:1}),onReceipt:value=>snapshots.push(value)});assert.equal(result.confirmed,true);assert(reads>=4);assert(sent);assert.equal(snapshots.length,1);assert.equal(snapshots[0].ownedMountedCount,0);assert.equal(snapshots[0].clearBoundaryMs,1000);assert.equal(snapshots[0].confirmed,true);assert(!JSON.stringify(snapshots).includes('owned fixture'));}
 finally{globalThis.window=oldWindow;globalThis.document=oldDocument;}
});
// The same IPC wait must stop on a finite deadline or cancellation, including
// an unresolved transport call. No browser/model process is started by this test.
test('IPC receipt wait times out or aborts without a late success or extra poll',async()=>{
 let calls=0;
 await assert.rejects(waitForPageReceipt({evaluate:async()=>{calls++;return false;}},()=>{},null,{timeoutMs:12,pollMs:2}),{name:'TimeoutError'});
 assert(calls>1);
 let finish;calls=0;const controller=new AbortController();
 const pending=waitForPageReceipt({evaluate:()=>{calls++;return new Promise(resolve=>{finish=resolve;});}},()=>{},null,{timeoutMs:1000,signal:controller.signal});
 await Promise.resolve();controller.abort();await assert.rejects(pending,{name:'AbortError'});finish(true);await Promise.resolve();assert.equal(calls,1);
 await assert.rejects(waitForPageReceipt({evaluate:()=>new Promise(()=>{})},()=>{},null,{timeoutMs:8}),{name:'TimeoutError'});
});
// Regression: candidate-smoke anonymous-desktop-01 rejected history-only at real
// model admission. Existing seam bypasses this API. Quick transport fake executes
// the production page callback; it is not candidate/UI evidence.
test('history preparation admits an owned no-auth local model before creating rows',async()=>{
 let provider,rows=0;const previous=globalThis.window;
 globalThis.window={electronAPI:{maker:{
  listProviders:async()=>({dataOwnerId:null,ownerGeneration:7,providers:provider?[{id:provider.id,name:provider.name,connected:true,routing:{codex:{upstream:provider.runtimes.codex.baseUrl,authStrategy:'none'}},models:{codex:provider.runtimes.codex.models}}]:[]}),
  createCustomProvider:async value=>{assert(value.id.length<=40,'production max provider ID length');assert.match(value.id,/^[a-z0-9_-]+$/);provider=value;return {ok:true};},
  deleteCustomProvider:async(id,ownerScope)=>{assert.deepEqual(ownerScope,{dataOwnerId:null,ownerGeneration:7});assert.equal(id,provider.id);provider=null;return {ok:true};},
 },localDb:{sessions:{create:async body=>{assert(provider,'model admission requires registered provider');assert.equal(body.providerId,provider.id);assert.equal(body.model,provider.runtimes.codex.models[0].id);return {...body,id:'owned-session'};}},messages:{create:async(id,body)=>{assert.equal(id,'owned-session');rows++;return body;}}}}};
 try{const page={evaluate:(fn,arg)=>fn(arg)},ownerId='43784d13-36e0-4619-98ed-b8a148f9ffe3';let owned;
  const result=await prepareHistory({page,ownerId,onProvider:async route=>{owned=route;},dataset:historyDataset({seed:7,rows:2,sessions:1})});assert.equal(rows,2);assert.equal(provider.auth.method,'none');assert.equal(provider.runtimes.codex.baseUrl,'http://127.0.0.1:9/codex/v1');assert.equal(result.entries[0].id,'owned-session');
  await assert.rejects(prepareHistoryRoute(page,ownerId),/ownership-conflict/);
  assert(!JSON.stringify(result).includes('dataOwnerId'));
  assert.equal((await prepareHistoryRoute(page,ownerId,{ownedRoute:owned})).providerId,owned.providerId);
  provider.name='Changed by another owner';await assert.rejects(releaseHistoryRoute(page,owned),/ownership-conflict/);assert(provider);
  provider.name='Owned history fixture';assert.equal((await releaseHistoryRoute(page,owned)).confirmed,true);assert.equal(provider,null);
  assert.equal((await releaseHistoryRoute(page,owned)).alreadyAbsent,true);
 }
 finally{globalThis.window=previous;}
});
// Missing exception stage made three real failed windows indistinguishable. The
// receipt must explain the boundary without persisting provider/DOM error text.
test('failure receipt preserves stage and cause class without private error text',()=>{
 const error=new Error('model "private-model" not available for codex; token=secret C:/private/profile');
 error.stack+='\n at file:///C:/private/history-workload.mjs:51:9';
 const receipt=desktopFailureReceipt(error,'history-session-create');
 assert.equal(receipt.phase,'history-session-create');assert.equal(receipt.reason,'model-not-admitted');assert.equal(receipt.messageSha256,createHash('sha256').update(error.message).digest('hex'));
 assert(receipt.frames.some(f=>f.file==='history-workload.mjs'&&f.line===51));
 assert(!JSON.stringify(receipt).includes('private'));assert(!JSON.stringify(receipt).includes('secret'));
 assert.equal(desktopFailureReceipt(new Error('unrecognized secret'),'action:preview').reason,'unclassified');
 assert.equal(desktopFailureReceipt(new Error('[INVALID_PARAMS] id too long (max 40)'),'history-provider').reason,'provider-id-too-long');
});
test('timeout/finally share one cleanup and cannot publish a post-cancel action',async()=>{
 const abort=new AbortController();let stopped=false,settle,finishClose,closed=0,writes=0;
 const running=new Promise(r=>{settle=r;});const closing=new Promise(r=>{finishClose=r;});
 const cleanup=createDesktopFinalizer({stop:()=>{stopped=true;},settled:()=>running,close:async()=>{closed++;await closing;return {confirmed:true};}});
 abort.abort();const a=cleanup(),b=cleanup();assert.equal(a,b);assert.equal(closed,0);
 assert.equal(await recordDesktopAction({record:async()=>{writes++;},signal:abort.signal,isStopping:()=>stopped},{kind:'late'}),false);
 settle();await Promise.resolve();await Promise.resolve();finishClose();await a;assert.equal(closed,1);assert.equal(writes,0);assert.equal(cleanup(),a);
});

test('final step cancellation retains completed close but prevents next phase and action publication',async()=>{
 const controller=new AbortController(),reason=new Error('cleanup-budget-exhausted');let finish,closed=false,next=0,published=0;
 const task=(async()=>{
  await runDesktopFinalStep(controller.signal,async()=>{await new Promise(resolve=>{finish=resolve;});closed=true;});
  await runDesktopFinalStep(controller.signal,async()=>{next++;});
  published+=3;
 })();
 controller.abort(reason);finish();await assert.rejects(task,error=>error===reason);
 assert.equal(closed,true);assert.equal(next,0);assert.equal(published,0);
 await assert.rejects(runDesktopFinalStep(controller.signal,async()=>{next++;}),error=>error===reason);assert.equal(next,0);
});

test('successful reopen followed by status abort closes only its owned child and never publishes actions',async()=>{
 const controller=new AbortController(),reason=new Error('cleanup-budget-exhausted');let kills=0,published=0,finishStatus;
 const child={pid:123,exitCode:null,signalCode:null,kill(){kills++;this.signalCode='SIGTERM';return true;}},unrelated={pid:456,kill(){throw Error('must not touch another instance');}};
 const receipts=[];
 const task=withOwnedDesktopReopen({signal:controller.signal,onCleanup:async receipt=>{receipts.push(receipt);}},async own=>{
  own(child); // Actual runUi open hands over precisely this spawn handle.
  await runDesktopFinalStep(controller.signal,()=>new Promise(resolve=>{finishStatus=resolve;}));
  published+=3;return {actions:[1,2,3]};
 });
 controller.abort(reason);await Promise.resolve();assert.equal(kills,1,'abort must close even while status has not settled');
 finishStatus();await assert.rejects(task,error=>error===reason);
 assert.equal(kills,1);assert.equal(published,0);assert.equal(receipts.length,1);assert.equal(receipts[0].confirmed,true);assert.equal(receipts[0].pid,123);assert.equal(unrelated.pid,456);
 await stopOwnedDesktopChild(child);assert.equal(kills,1,'runUi catch and outer guard share native close');
});

test('owned reopen normal close never kills; open failure after spawn keeps original failure',async()=>{
 let kills=0,receipts=0;const exited={pid:123,exitCode:0,signalCode:null,kill(){kills++;}};
 const result=await withOwnedDesktopReopen({onCleanup:async()=>{receipts++;}},async own=>{own(exited);return 'normal';});
 assert.equal(result,'normal');assert.equal(kills,0);assert.equal(receipts,0);
 const error=new Error('open-failed-after-spawn'),live={pid:124,exitCode:null,signalCode:null,kill(){kills++;this.signalCode='SIGTERM';}};
 await assert.rejects(withOwnedDesktopReopen({onCleanup:async r=>{receipts++;assert.equal(r.exited,true);}},async own=>{own(live);throw error;}),e=>e===error);
 assert.equal(kills,1);assert.equal(receipts,1);
});

test('owned child failing to exit within existing four second bound stays unconfirmed and failed',async()=>{
 let kills=0,receipt;const child={pid:125,exitCode:null,signalCode:null,kill(){kills++;return false;}},error=new Error('status-failed');
 const start=performance.now();
 await assert.rejects(withOwnedDesktopReopen({onCleanup:async r=>{receipt=r;}},async own=>{own(child);throw error;}),e=>e===error);
 assert.equal(kills,1);assert.equal(receipt.exited,false);assert.equal(receipt.confirmed,false);assert(performance.now()-start>=3900);
});
test('clear requires durable boundary, quiescent exact owner and empty owned DOM',()=>{
 const clear={ownerId:'owned',before:{id:'owned',clearedAt:null},after:{id:'owned',clearedAt:1000},projection:{sessionId:'owned',clearBoundaryMs:1000,turnInProgress:false,pendingQueue:[]},dom:{sessionId:'owned',routeMatches:true,mountedCount:0},confirmed:true};
 assert(verifyClear(clear));assert(!verifyClear({...clear,after:{id:'owned',clearedAt:null}}));assert(!verifyClear({...clear,projection:{...clear.projection,sessionId:'other'}}));assert(!verifyClear({...clear,dom:{...clear.dom,mountedCount:1}}));
 const chain={ownerId:'owned',activityCount:1,clear,before:{processInstanceId:'first',createdUtc:'2026-11-27T00:00:00Z'},close:{processInstanceId:'first',exited:true},reopened:{processInstanceId:'second',createdUtc:'2026-11-27T00:00:01Z'},reopenOwnerId:'owned'};
 assert(verifyLifecycle(chain).confirmed);
 for(const changed of [{activityCount:0},{clear:{...clear,confirmed:false}},{close:{processInstanceId:'first',exited:false}},{reopened:chain.before},{reopenOwnerId:'other'}])assert(!verifyLifecycle({...chain,...changed}).confirmed);
 assert(!verifyProcessTransition({...chain,close:{processInstanceId:'other',exited:true}}).confirmed);
});
test('OS identity includes creation time and never archives raw command line',async()=>{
 const get=created=>async()=>({created,exe:'C:/isolated/Cindy.exe',commandLine:'Cindy --user-data-dir=C:/owned/profile'});
 const a=await ownedProcessIdentity(42,{exe:'C:/isolated/Cindy.exe',profile:'C:/owned/profile'},get('2026-11-27T00:00:00Z'));
 const b=await ownedProcessIdentity(42,{exe:'C:/isolated/Cindy.exe',profile:'C:/owned/profile'},get('2026-11-27T00:01:00Z'));
 assert.notEqual(a.processInstanceId,b.processInstanceId);assert(!('commandLine' in a));
 await assert.rejects(ownedProcessIdentity(42,{exe:'C:/other.exe',profile:'C:/owned/profile'},get('2026-11-27T00:00:00Z')));
});
test('total history distribution is deterministic and never multiplied by session count',()=>{
 const d=historyDataset({seed:7,rows:100,sessions:3,rowsPerSession:[50,20,30]});assert.equal(d.totalRows,100);assert.deepEqual(d,historyDataset({seed:7,rows:100,sessions:3,rowsPerSession:[50,20,30]}));
 assert.throws(()=>historyDataset({seed:7,rows:100,sessions:3,rowsPerSession:[100,100,100]}));
});
// Cold process discovery can precede a usable CPU delta. A bounded reference
// sample must not stop at the first16 nulls when a real later reading exists.
test('SDK references prefer actual complete fields and retain all raw rows',()=>{
 const rows=Array.from({length:18},(_,i)=>({pointId:'desktop-resource.sample',event:{processInstanceId:'main',clockDomain:'monotonic:main',monotonicMs:i,measurements:[{name:'workingSet',value:100,unit:'bytes',status:'collected'},{name:'cpuDelta',value:i===17?1:null,unit:'percent',status:i===17?'collected':'unavailable'}],attributes:{}},ref:{uri:'raw.jsonl',locator:{line:i+1}}}));
 const mapped=mapDesktopObservations({rows,issues:[]},[{pointId:'desktop-resource.sample',fields:['workingSet','cpuDelta'],associationScope:'process-window'}]);
 assert(mapped[0].evidenceRefs.some(ref=>ref.locator.line===18));assert.equal(rows.length,18);
});
test('canonical SDK readback reuses registered bytes and preserves exact source; wrong paths and windows reject',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-workload-index-test-'));
 try{
  let exp;await withDelivery({root,runId:'run',sceneId:'scene',kind:'candidate-launch',explicitScene:true},async()=>{
   exp=collectionEnvironment({runId:'run',candidateBuild:{asarSha256:'build'},collectionRequired:true},'scene').CINDY_PERFORMANCE_DELIVERY_DIR;
  });await mkdir(exp);
  const row={schemaVersion:'collection-v1',eventName:'db.result-accepted',capability:'D05',source:'desktop',runId:'run',scenarioId:'scene',buildId:'build',operationId:'db:1795770000000:1',processInstanceId:'renderer:1:1795770000000',processRole:'renderer',clockDomain:'renderer:1:1795770000000',monotonicMs:4,wallClockAnchor:{unixMs:1795770000000,monotonicMs:0,uncertaintyMs:null},platform:'win32',sequence:1,measurements:[{name:'count',value:0,unit:'count',status:'collected'}],attributes:{producerId:'renderer:1:1795770000000',sequenceScope:'producer',boundary:'accepted-exact-query-result-not-dom-commit'},quality:{status:'collected',tier:'fixture'}};
  const bytes='\n'+JSON.stringify(row)+'\n',hash=createHash('sha256').update(bytes).digest('hex');await writeFile(path.join(exp,'window-0.jsonl'),bytes);
  const manifest={runId:'run',scenarioId:'scene',buildId:'build',frozen:true,rendererDrained:true,files:[{file:'window-0.jsonl',sha256:hash,bytes:Buffer.byteLength(bytes)}]};await writeFile(path.join(exp,'export-manifest.json'),JSON.stringify(manifest));
  row.attributes.captureWindowId='startup';row.attributes.operationWindowId='startup';
  const scopedBytes='\n'+JSON.stringify(row)+'\n';await writeFile(path.join(exp,'window-0.jsonl'),scopedBytes);
  manifest.captureWindowId='startup';manifest.eventScopes=[{scenarioId:'scene',operationWindowId:'startup',count:1}];manifest.files[0].sha256=createHash('sha256').update(scopedBytes).digest('hex');manifest.files[0].bytes=Buffer.byteLength(scopedBytes);await writeFile(path.join(exp,'export-manifest.json'),JSON.stringify(manifest));
  const handoff=await importFrozenRuntimeWindows({raw:root,out:root,runId:'run',buildId:'build'});assert.equal(handoff.windows[0].status,'frozen');
  const args={root,handoff,exports:[exp],runId:'run',buildId:'build',scenarioIds:['scene']},index=await indexDesktopExports(args);assert.equal(index.rows.length,1);assert.equal(index.rows[0].ref.locator.line,2);
  const canonical=path.join(root,index.rows[0].ref.uri);assert.equal(index.rows[0].ref.uri,handoff.files[0]);assert.equal(index.rows[0].ref.sha256,manifest.files[0].sha256);assert.deepEqual(index.rows[0].event,row);assert.deepEqual(index.files,[]);assert.deepEqual(index.rawMembers,handoff.files);
  const again=await indexDesktopExports({...args,handoff:await importFrozenRuntimeWindows({raw:root,out:root,runId:'run',buildId:'build'})});assert.deepEqual(again,index);
  const cancelled=new AbortController(),abortReason=new Error('index-budget-exhausted');cancelled.abort(abortReason);
  await assert.rejects(indexDesktopExports({...args,root:'must-not-read',signal:cancelled.signal}),error=>error===abortReason);
  const duringRead=new AbortController();let reachedRow=false,indexPublished=false;
  await assert.rejects(indexDesktopExports({...args,signal:duringRead.signal,scenarioIds:{includes(){reachedRow=true;duringRead.abort(abortReason);return true;}}}).then(()=>{indexPublished=true;}));
  assert.equal(reachedRow,true);assert.equal(indexPublished,false);
  const sibling=path.join(root,'identical-unregistered');await mkdir(sibling);for(const name of ['export-manifest.json','window-0.jsonl'])await writeFile(path.join(sibling,name),await readFile(path.join(exp,name)));
  await assert.rejects(indexDesktopExports({...args,exports:[sibling]}),/without-frozen-registration/);
  const changed=patch=>({...handoff,windows:handoff.windows.map(w=>({...w,...patch}))});
  await assert.rejects(indexDesktopExports({...args,handoff:changed({manifest:'identical-unregistered/export-manifest.json'})}),/canonical-path-mismatch/);
  for(const patch of [{captureWindowId:'other-window'},{sceneId:'other-scene'},{identity:{runId:'other-run',scenarioId:'scene',buildId:'build'}},{identity:{runId:'run',scenarioId:'scene',buildId:'other-build'}}])await assert.rejects(indexDesktopExports({...args,handoff:changed(patch)}),/canonical-window-identity-mismatch/);
  await assert.rejects(indexDesktopExports({...args,handoff:changed({status:'rejected'})}),/canonical-window-not-accepted/);
  const partial=await indexDesktopExports({...args,handoff:changed({status:'partial',missingReasons:['renderer-not-drained']})});assert.equal(partial.issues[0].missingReasons[0],'renderer-not-drained');
  const canonicalManifest=path.join(root,handoff.windows[0].manifest),originalManifest=await readFile(canonicalManifest);await writeFile(canonicalManifest,Buffer.concat([originalManifest,Buffer.from(' ')]));await assert.rejects(indexDesktopExports(args),/manifest-hash-mismatch/);await writeFile(canonicalManifest,originalManifest);
  const expected=[{pointId:'desktop-db.result-accepted',associationScope:'operation'}];
  assert.equal(mapDesktopObservations(index,expected)[0].status,'missing');assert.equal(mapDesktopObservations(index,expected,{operationId:'db:1795770000000:2'})[0].status,'missing');assert.equal(mapDesktopObservations(index,expected,{operationId:row.operationId})[0].status,'collected');
  await writeFile(canonical,scopedBytes+' ');await assert.rejects(indexDesktopExports(args),/hash-mismatch/);
 }finally{assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));await rm(root,{recursive:true,force:true});}
});

test('account-owned write entry refuses mismatched provenance before opening any runtime',async()=>{
 const result=await runDesktopWorkload({ctx:{'package-build':'never-opened',workloadClientProfile:'account',workloadOwnedSyntheticOnly:true,workloadProfileProvenance:{kind:'anonymous',validated:true,candidateBuildHash:'hash'},candidateBuild:{asarSha256:'hash'}},workload:{config:{adapter:'candidate',clientProfile:'account'}}});assert.match(result.blocked,/provenance mismatch/);
 const anonymous=await runDesktopWorkload({ctx:{'package-build':'never-opened',workloadIsolatedClient:true,workloadProfileProvenance:{kind:'account',validated:true}},workload:{config:{adapter:'candidate',clientProfile:'anonymous'}}});assert.match(anonymous.blocked,/Anonymous restore/);
});

test('C activity reader requires actual native exit, not only driver confirmed boolean',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-workload-exit-test-'));
 try{
  const identity={runId:'run',processInstanceId:'sdk-main',operationId:null,attemptId:null};
  const journey={defaultStep:{requiredIdentity:['runId','processInstanceId'],terminalRequired:false,activityRequired:true},expectedSdk:[]};
  for(const exited of [false,true]){
   const file=path.join(root,String(exited)+'.json');await writeFile(file,JSON.stringify({...identity,kind:'os-exit-or-resident',confirmed:true,activityCount:1,native:{exited,processInstanceId:'os-pid-created-executable'},requestOnly:false}));
   const ref=await evidenceRef(root,file,{runId:'run'}),action={kind:'os-exit-or-resident',identity,identityEvidence:[ref],evidenceRefs:[{...ref,confirmation:{kind:'os-exit',confirmedPointer:'/confirmed',countPointer:'/activityCount'}}],activityCount:1,productOutcome:'success',triggerObserved:true,observations:[]};
   const judged=await assessWorkloadAction({root,action,journey,runId:'run'});assert.equal(judged.trigger.proven,exited);
  }
 }finally{assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));await rm(root,{recursive:true,force:true});}
});

// Exercise A's actual writer with C's reader; this is a contract fixture, not an
// OS restart. Same-generation residency must not satisfy requested process-reopen.
test('process reopen refs prove native exit and a different SDK/OS generation with owner readback',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-reopen-contract-'));let n=0;
 try{
  const save=async(kind,raw)=>{const file=path.join(root,`${kind}-${n++}.json`);await writeFile(file,Buffer.isBuffer(raw)?raw:JSON.stringify(raw));return evidenceRef(root,file,{runId:'run'});};
  const before={pid:10,createdUtc:'2026-11-27T00:00:00Z',processInstanceId:'os-old'},reopened={pid:20,createdUtc:'2026-11-27T00:01:00Z',processInstanceId:'os-new'};
  const facts={save,runId:'run',ownerId:'driver-owner',dataOwnerId:'owned-session',oldProcessInstanceId:'sdk-old',newProcessInstanceId:'sdk-new',before,closed:{...before,exited:true},reopened,reopenedOwner:{id:'owned-session',clearedAt:1000},verdict:{confirmed:true},exitMonotonicMs:performance.now()};
  for(const [patch,expected]of [[{},true],[{newProcessInstanceId:'sdk-old'},false],[{reopened:before},false],[{reopenedOwner:{id:'unrelated'}},false],[{closed:{...before,exited:false,released:true,residentReason:'background service'},reopened:before},false]]){
   const receipt=await recordProcessReopenEvidence({...facts,...patch});assert.equal(receipt.confirmed,expected);assert.equal((await assessWorkloadRecovery(root,receipt,'run')).complete,expected);
   assert(receipt.evidenceRefs.every(ref=>ref.confirmation.kind!=='fault-restored'));
   if(patch.closed)assert.equal(receipt.disposition,'legitimate-resident');
  }
 }finally{assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));await rm(root,{recursive:true,force:true});}
});

test('history-load reserves an unvisited owner and refuses to relabel cached navigation',()=>{
 const entries=[{id:'long'},{id:'short'}],opened=new Set();
 const entry=selectHistoryEntry(entries,{id:'desktop-entry',actions:['ordinary-open']},opened);assert.equal(entry.id,'short');opened.add(entry.id);
 const history={id:'desktop-history',actions:['history-load']};assert.equal(selectHistoryEntry(entries,history,opened).id,'long');opened.add('long');
 assert.throws(()=>selectHistoryEntry(entries,history,opened),/unvisited owned session/);
});

// Executes the production adapter's awaited preload callback. Fixture only: no
// candidate is launched and no test observation is represented as real UI.
test('quota applicability requires actual booleans and the current host window identity',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-quota-contract-')),prior=globalThis.window;
 const identity={collectorId:'desktop-continuous',runId:'run',scenarioId:'entry:measured',buildId:'build',processInstanceId:'main',captureWindowId:'window',platform:process.platform,effectivePolicy:{enabled:true}};
 const identityFile=path.join(root,'host-manifest.json');let sequence=0;
 const save=async(kind,raw)=>{const file=path.join(root,`${kind}-${sequence++}.json`);await writeFile(file,Buffer.isBuffer(raw)?raw:JSON.stringify(raw));return evidenceRef(root,file,{runId:'run'});};
 const args={page:{evaluate:fn=>fn()},save,identityFile,...identity};
 try{
  for(const [kind,result,expected]of [['false',{available:false,enabled:false},'unsupported'],['true',{available:true,enabled:true},'available'],['malformed',{available:false},'missing'],['throw',null,'missing'],['missing',null,'missing'],['changed-window',{available:false,enabled:false},'missing'],['stale-host',{available:false,enabled:false},'missing']]){
   let windowId='window';await writeFile(identityFile,JSON.stringify({...identity,...(kind==='stale-host'?{scenarioId:'entry:startup'}:{})}));
   globalThis.window={electronAPI:{performanceTrace:{collectionWindowId:()=>windowId},...(kind==='missing'?{}:{windowBehavior:{getMenubarState:async()=>{await Promise.resolve();if(kind==='throw')throw Error('private-text');if(kind==='changed-window')windowId='next';return {...result,privateField:'must-not-persist'};}}})}};
   const receipt=await collectQuotaApplicability(args);assert.equal(receipt.status,expected,kind);assert.equal(receipt.required,true);
   const raw=JSON.parse(await readFile(path.join(root,receipt.evidenceRefs[0].uri),'utf8'));
   assert.equal(raw.confirmed,expected!=='missing',kind);assert(!JSON.stringify(raw).includes('private'));assert.equal(raw.api,'electronAPI.windowBehavior.getMenubarState');
   assert.equal(receipt.evidenceRefs[0].confirmation.kind,'sdk-applicability');assert.equal(receipt.identityEvidence.length,1);assert.deepEqual(await readFile(path.join(root,receipt.identityEvidence[0].uri)),await readFile(identityFile));
   const judged=await assessSdkApplicability({root,journey:{id:'desktop-entry',driver:'desktop',expectedSdk:[{pointId:'desktop-quota.refresh-request',required:true}]},receipts:[receipt],runId:'run',buildId:'build',scenarioId:'entry:measured',driverUnchanged:true,authorizedWindows:[{identity,captureWindowId:'window',status:'frozen'}]});
   assert.equal(judged[0].applicabilityConfirmed,['unsupported','available'].includes(expected)&&process.platform==='win32',kind);assert.equal(judged[0].collected,false);
   if(expected==='available')assert.equal(judged[0].applicable,true);
  }
 }finally{globalThis.window=prior;assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));await rm(root,{recursive:true,force:true});}
});

// Real launcher entry with inert fixture package bytes. The awaited hook fails
// before spawn; neither these bytes nor a candidate/client process is executed.
test('candidate profile preparation is awaited before spawn and preserves failure',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-prepare-profile-')),base=path.join(root,'out'),home=path.join(root,'owned-home'),pkg=path.join(root,'package');
 try{
  await mkdir(path.join(pkg,'resources'),{recursive:true});await mkdir(base);
  const exe=Buffer.from('inert-test-exe'),asar=Buffer.from('inert-test-asar');await writeFile(path.join(pkg,'Cindy.exe'),exe);await writeFile(path.join(pkg,'resources/app.asar'),asar);
  const sha=b=>createHash('sha256').update(b).digest('hex'),manifest=path.join(root,'candidate.json');
  const build={packageDir:pkg,exeSha256:sha(exe),asarSha256:sha(asar)};await writeFile(manifest,JSON.stringify(build));
  let called=false,finished=false;
  await assert.rejects(runUi({id:'00000000-0000-4000-8000-000000000001',base,repo:path.resolve('.'),manifest,ownedHome:home,mode:'open',prepareProfile:async actual=>{called=true;assert.equal(actual.profile,path.join(home,'profile'));assert.deepEqual(actual.build,build);await new Promise(resolve=>setTimeout(resolve,5));finished=true;throw Error('intentional-prepare-failure');}}),/intentional-prepare-failure/);
  assert(called&&finished);await assert.rejects(readFile(path.join(base,'00000000-0000-4000-8000-000000000001-launch.json')),{code:'ENOENT'});
 }finally{assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));await rm(root,{recursive:true,force:true});}
});

test('resource proofs retain each producer capture bounds and exact subject generation',()=>{
 const event=(eventName,time,window)=>({eventName,runId:'run',buildId:'build',processInstanceId:'42:100',clockDomain:'monotonic:main',monotonicMs:time,attributes:{producerId:'desktop-main:main',operationWindowId:window,captureWindowId:window,pid:42,startTimeUnixMs:100},measurements:[{name:'cpuDelta',value:time>10?1:null,status:time>10?'collected':'unsupported'}]});
 const rows=[['process.observed',1,'startup'],['resource.sample',2,'startup'],['resource.sample',30,'measured'],['collection.stop',31,'measured']].map(([n,t,w],i)=>({event:event(n,t,w),pointId:'desktop-'+n,ref:{uri:'original.jsonl',locator:{line:i+1}}}));
 const expected=[{pointId:'desktop-resource.sample',fields:['cpuDelta'],associationScope:'process-window'}];
 const all=mapDesktopObservations({rows,issues:[]},expected)[0];assert.deepEqual(all.association.evidenceRefs.map(r=>r.locator.line).sort((a,b)=>a-b),[1,2,3,4]);
 const final=mapDesktopObservations({rows,issues:[]},expected,{captureWindowId:'measured',mainProcessInstanceId:'main'})[0];assert.deepEqual(final.evidenceRefs.map(r=>r.locator.line),[3]);assert(final.association.evidenceRefs.some(r=>r.locator.line===1));
 assert.equal(mapDesktopObservations({rows,issues:[]},expected,{captureWindowId:'measured',mainProcessInstanceId:'other'})[0].status,'missing');
});

test('resource mapping binds each recorded cold and warm runtime and capture, while renderer evidence keeps its own identity',()=>{
 const make=(main,window,line)=>({pointId:'desktop-resource.sample',event:{eventName:'resource.sample',runId:'run',buildId:'build',processInstanceId:line+':100',clockDomain:'monotonic:'+main,monotonicMs:line,attributes:{producerId:'desktop-main:'+main,captureWindowId:window,operationWindowId:window,pid:line,startTimeUnixMs:100},measurements:[{name:'workingSet',value:100,status:'collected'}]},ref:{uri:'original.jsonl',sha256:'a'.repeat(64),locator:{line}}});
 const rows=[make('cold','startup',1),make('warm','startup',2),make('warm','measured',3),{pointId:'desktop-input.handler',event:{processInstanceId:'renderer',attributes:{producerId:'renderer'},measurements:[]},ref:{uri:'renderer.jsonl',locator:{line:1}}}];
 const expected=[{pointId:'desktop-resource.sample',fields:['workingSet'],associationScope:'process-window'},{pointId:'desktop-input.handler',fields:[],associationScope:'process-window'}];
 const pending=[{processInstanceId:'cold',captureWindowId:'startup'},{processInstanceId:'warm',captureWindowId:'measured'}];
 for(const [i,resourceScope]of pending.entries()){
  const mapped=mapDesktopObservations({rows,issues:[]},expected,{resourceScope});assert.deepEqual(mapped[0].evidenceRefs,[rows[i===0?0:2].ref]);assert.deepEqual(mapped[1].evidenceRefs,[rows[3].ref]);
 }
 assert.equal(mapDesktopObservations({rows,issues:[]},expected,{resourceScope:{processInstanceId:'cold',captureWindowId:'measured'}})[0].status,'missing');
 assert.equal(mapDesktopObservations({rows,issues:[]},expected,{resourceScope:{processInstanceId:'warm',captureWindowId:null}})[0].status,'missing');
});

function profileHandshakeFixture() {
  const profile = path.resolve('owned-test-profile'), exe = path.resolve('Cindy.exe');
  const marker = 'suite-8de6bdbe-0448-41ff-9067-1ad14a3a0618';
  const processIdentity = {pid: 109, createdUtc: '2026-12-02T01:22:54.3537522Z'};
  const record = '43123\r\n/devtools/browser/d3aa8460-7b89-4515-a811-31879eab42e0\r\n';
  const os = {exe, createdUtc:processIdentity.createdUtc, switches:['--no-protocol-registration',
    '--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--user-data-dir='+profile,
    '--cindy-benchmark-marker='+marker], listen:[{LocalAddress:'127.0.0.1', OwningProcess:109}]};
  let elapsed = 0, connections = 0, disconnects = 0;
  const cdp = {send:async command=>{
    assert.equal(command,'SystemInfo.getProcessInfo');
    return {processInfo:[{type:'browser',id:109}]};
  }};
  const browser = {newBrowserCDPSession:async()=>cdp,close:async()=>{disconnects++;}};
  const options = {profile,exe,processIdentity,marker,timeoutMs:1000,now:()=>elapsed,
    wait:async ms=>{elapsed+=ms;},read:async()=>record,inspect:async()=>os,identify:async()=>processIdentity,
    connect:async endpoint=>{
      assert.equal(endpoint,'ws://127.0.0.1:43123/devtools/browser/d3aa8460-7b89-4515-a811-31879eab42e0');
      connections++; return browser;
    }};
  return {options,os,record,cdp,browser,connections:()=>connections,disconnects:()=>disconnects};
}

// Windows #47 exited on its first read-only EBUSY, before any account action.
test('shared candidate handshake retries locked or partial profile records and uses the verified socket',async()=>{
  const f=profileHandshakeFixture();
  const records=[Object.assign(Error(),{code:'ENOENT'}),Object.assign(Error(),{code:'EBUSY'}),'43123\n',f.record];
  f.options.read=async(file,encoding)=>{
    assert.equal(file,path.join(f.options.profile,'DevToolsActivePort'));assert.equal(encoding,'utf8');
    const value=records.shift();if(value instanceof Error)throw value;return value;
  };
  const result=await connectProfileBrowser(f.options);assert.equal(result.browser,f.browser);
  assert.equal(result.cdp,f.cdp);assert.equal(f.connections(),1);assert.equal(f.disconnects(),0);
});
test('shared candidate handshake ignores stale or public listeners before connecting',async()=>{
  const f=profileHandshakeFixture();const listeners=[[],[{LocalAddress:'127.0.0.1',OwningProcess:108}],
    [{LocalAddress:'0.0.0.0',OwningProcess:109}],f.os.listen];
  f.options.inspect=async owner=>{assert.equal(owner.cdpPort,43123);return {...f.os,listen:listeners.shift()};};
  await connectProfileBrowser(f.options);assert.equal(f.connections(),1);assert.equal(listeners.length,0);
});
test('shared candidate handshake refuses a recycled PID, different executable, profile or marker',async()=>{
  for (const change of [{createdUtc:'2026-12-01T00:00:00Z'},{exe:'different.exe'},
    {switches:['--user-data-dir=other']},{switches:[]}]) {
    const f=profileHandshakeFixture();
    if(change.switches?.length===0)change.switches=f.os.switches.filter(s=>!s.startsWith('--cindy-benchmark-marker'));
    f.options.inspect=async()=>({...f.os,...change});
    await assert.rejects(connectProfileBrowser(f.options),/main-identity|main-switches/);assert.equal(f.connections(),0);
  }
});
test('PID reuse between listener inspection and the CDP response rejects the established connection',async()=>{
  const f=profileHandshakeFixture();
  f.options.identify=async()=>({...f.options.processIdentity,createdUtc:'2026-12-02T01:22:56Z'});
  await assert.rejects(connectProfileBrowser(f.options),/generation changed/);
  assert.equal(f.connections(),1);assert.equal(f.disconnects(),1);
});
test('legacy launch receipts retain exact switch and PID checks without a marker',async()=>{
  const f=profileHandshakeFixture();delete f.options.marker;
  f.os.switches=f.os.switches.filter(s=>!s.startsWith('--cindy-benchmark-marker'));
  await connectProfileBrowser(f.options);assert.equal(f.connections(),1);
});
test('a changed CDP PID after an owned listener check never exposes a page or closes the browser process',async()=>{
  const f=profileHandshakeFixture();
  f.cdp.send=async command=>{assert.equal(command,'SystemInfo.getProcessInfo');return {processInfo:[{id:777,type:'browser'}]};};
  await assert.rejects(connectProfileBrowser(f.options),/ownership handshake timed out/);
  assert(f.disconnects()>0);assert.equal(f.connections(),f.disconnects());
});
test('permanent busy, permissions, malformed records and cancellation fail without a connection',async()=>{
  for(const code of ['EBUSY','EACCES']){
    const f=profileHandshakeFixture();let n=0;
    f.options.read=async()=>{n++;throw Object.assign(Error(code),{code});};
    await assert.rejects(connectProfileBrowser(f.options),e=>e.code===code);
    assert.equal(f.connections(),0);assert.equal(n,code==='EACCES'?1:4);
    if(code==='EBUSY'){
      const receipt=desktopFailureReceipt(Object.assign(Error('locked'),{code}),'candidate-cdp-connect');
      assert.equal(receipt.reason,'port-file-busy');assert.equal(receipt.code,code);
    }
  }
  for(const record of ['0\n/devtools/browser/abc','65536\n/devtools/browser/d3aa8460-7b89-4515-a811-31879eab42e0','43123\nws://example.com/']){
    const f=profileHandshakeFixture();f.options.read=async()=>record;
    await assert.rejects(connectProfileBrowser(f.options),/timed out/);assert.equal(f.connections(),0);
  }
  const f=profileHandshakeFixture();const controller=new AbortController();f.options.signal=controller.signal;
  f.options.read=async()=>{controller.abort(Error('stopped'));throw Object.assign(Error(),{code:'EBUSY'});};
  await assert.rejects(connectProfileBrowser(f.options),/stopped/);assert.equal(f.connections(),0);
});
