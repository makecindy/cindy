// Missing candidate/profile prerequisites must not launch UI or become a functional success.
// These are admission fixtures; they are not client workload receipts.
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {createHash} from 'node:crypto';
import {withCollectionConfiguration,collectionEnvironment} from './collection-handoff.mjs';
import {withDelivery} from './suite-deliveries.mjs';
import {clientDriverPlan,runClientDrivers,runClientAction,withClientCleanup} from './collection-client-drivers.mjs';
import {analyzeHeap} from './memory-heap-analysis.mjs';
import {capturePrivateHeap} from './real-usage/memory-lifecycle.mjs';
import {EventEmitter} from 'node:events';
// Unit: the real driver lifetime must await cleanup before handoff, including
// failure paths. An open client otherwise leaves its final capture unfrozen.
test('client lifetime closes before returning and preserves action and cleanup failures',async()=>{
 const order=[],ctx={clientOptions:{},closeAccount:async()=>{await Promise.resolve();order.push('closed');}};
 assert.equal(await withClientCleanup(ctx,async()=>{order.push('action');return 42;}),42);
 assert.deepEqual(order,['action','closed']);assert.equal(ctx.closeAccount,null);
 const actionError=Error('action'),closeError=Error('close');let closed=false;
 await assert.rejects(()=>withClientCleanup({closeAccount:async()=>{closed=true;}},async()=>{throw actionError;}),e=>e===actionError);
 assert.equal(closed,true);
 const failed={closeAccount:async()=>{throw closeError;}};
 await assert.rejects(()=>withClientCleanup(failed,async()=>{throw actionError;}),e=>e instanceof AggregateError && e.errors[0]===actionError && e.errors[1]===closeError);
 assert.equal(typeof failed.closeAccount,'function');
 await assert.rejects(()=>withClientCleanup(failed,async()=>42),e=>e===closeError);
});
test('missing isolated candidate and unauthorized provider keep driver blocked before any execution',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-client-admission-'));let calls=0;
 try{
  const out=path.join(root,'run'),result=await runClientDrivers({config:{},out,execute:async()=>{calls++;throw Error('unexpected launch');}});
  assert.equal(calls,0);assert.equal(result.exitCode,2);assert.ok(result.blocked.length);assert.equal(result.acceptance,undefined);
  assert.equal(JSON.parse(await readFile(path.join(out,'preflight.json'),'utf8')).supported,false);
  const cancel=await runClientAction('cancel',{page:{evaluate:async()=>({})},config:{}});assert.equal(cancel.blocked,'provider-run-not-authorized-in-driver-config');
  await assert.rejects(()=>clientDriverPlan({messageRows:140001}),/bounded/);
 }finally{await rm(root,{recursive:true,force:true});}
});

// Regression: collection-client JSON silently discarded SDK off; a report could
// label normal capture as off. Production runClientDrivers -> execute options ->
// launch configuration writes a real request here, without launching the app.
// Existing admission tests never reached this path. Minimal input: enabled:false.
// Tier: unit, one bounded temp fixture; local file runtime below 1 second.
test('client collection policy reaches the actual launch environment and request', {skip:process.platform!=='win32'},async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-client-policy-'));
 try{
  const dir=path.join(root,'package-reply'),profile=path.join(dir,'profile'),ui=path.join(dir,'ui');
  await mkdir(profile,{recursive:true});await mkdir(ui);
  const put=(file,value)=>writeFile(file,JSON.stringify(value));
  const build={exeSha256:'a'.repeat(64),asarSha256:'b'.repeat(64),buildSourceDigest:'c'.repeat(64),sourceRevision:'d'.repeat(40)};
  const runId='fixture-profile',marker='suite-'+runId,created='2026-12-03T00:00:00.000Z';
  const owner={...build,runId,mainCreatedUtc:created,auth:{allowed:true,before:{mode:'signed-out',authenticated:false},after:{mode:'local',authenticated:false,canEnter:true},consentAction:'clicked-visible-test-profile-agree'}};
  await put(path.join(ui,'ownership.json'),owner);
  await put(path.join(dir,'launch.json'),{...build,schema:'cindy-packaged-launch-v1',sceneId:'package-reply',runId,marker,profileDir:profile,mainPid:93,mainCreatedUtc:created});
  await put(path.join(ui,'receipt.json'),{schema:'cindy-packaged-ui-v1',sceneId:'package-reply',passed:true,runId,marker,profileDir:profile,mainPid:93,sources:[{file:'ownership.json',sha256:createHash('sha256').update(JSON.stringify(owner)).digest('hex')}]});
  await put(path.join(dir,'cleanup.json'),{mainPid:93,mainExited:true,observedCreation:created});
  await put(path.join(profile,'app-session.json'),{activeMode:'local'});
  await put(path.join(profile,'analytics-settings.json'),{privacyConsentAccepted:true});
  const manifest=path.join(root,'build.json');await put(manifest,build);
  for(const [name,collectionConfig,collectionEnabled,enabled]of [['json-off',{enabled:false},undefined,false],['normal',{enabled:true},undefined,true],['absolute-off',{enabled:true},false,false]]){
   const out=path.join(root,name);await mkdir(out);
   const config={manifest,profileSource:path.join(dir,'launch.json'),drivers:['memory'],privateMemoryDiagnostics:false,collectionEnabled,collectionConfig};
   await runClientDrivers({config,out,execute:async(selection,options)=>{
    assert.equal(options.collectionEnabled,collectionEnabled);assert.deepEqual(options.collectionConfig,collectionConfig);
    const ctx={...options,runId:'run-'+name};
    return withCollectionConfiguration(ctx,()=>withDelivery({root:out,runId:ctx.runId,sceneId:selection.scenes[0].id},async()=>{
     const env=collectionEnvironment({candidateBuild:build,collectionRequired:true});
     const receipt=JSON.parse(await readFile(path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),'utf8'));
     assert.equal(JSON.parse(env.CINDY_PERFORMANCE_CONFIG).enabled,enabled);
     assert.equal(receipt.collectionPolicy.enabled,enabled);assert.equal(receipt.required,enabled);
     if(collectionEnabled===false)assert.equal(env.CINDY_PERFORMANCE_COLLECTION,'0');
    }));
   }});
  }
 }finally{await rm(root,{recursive:true,force:true});}
});

test('client preflight rejects ignored settings and malformed or contradictory diagnostic policy',async()=>{
 for(const config of [{collectionConfig:{enable:false}},{collectionConfig:{enabled:'false'}},{collectionEnabled:'false'},{collectionConfigByScene:{}},{unrecognized:true},{collectionEnabled:false,privateMemoryDiagnostics:true}]){
  await assert.rejects(()=>clientDriverPlan(config),/collection|config|diagnostic/i);
 }
});

// Pure graph unit fixture: totals/paths must not turn weak references into an
// ownership claim. No prior test exercised a heap graph or redacted its strings.
test('heap inventory keeps shallow totals and omits contents, and never follows weak edges',()=>{
 const snapshot={snapshot:{meta:{node_fields:['type','name','id','self_size','edge_count'],node_types:[['synthetic','object','string']],
  edge_fields:['type','name_or_index','to_node'],edge_types:[['property','weak']]}},
  strings:['root','Map','CindyMemoryPayload:secret','owner','content'],
  nodes:[0,0,1,0,2, 1,1,2,32,1, 2,2,3,64,0, 2,2,4,16,0],
  edges:[0,3,5, 1,4,15, 0,4,10]};
 const result=analyzeHeap(snapshot);
 assert.equal(result.totalSelfBytes,112);assert.equal(result.syntheticPayload.count,2);
 assert.equal(result.syntheticPayload.examples[0].path.at(-1).via,'content');
 assert.equal(result.syntheticPayload.examples[1].path,null);
 assert.equal(result.topGroups.find(g=>g.name==='Map').selfBytes,32);
 assert.equal(result.topDominators.find(g=>g.name==='Map').nonWeakGraphRetainedBytes,96);
 assert(!JSON.stringify(result).includes('secret'));
 assert.throws(()=>analyzeHeap({...snapshot,edges:[]}),/Edge count mismatch/);
});
test('shared descendants and cycles are counted once at the common graph dominator',()=>{
 const snapshot={snapshot:{meta:{node_fields:['type','name','id','self_size','edge_count'],node_types:[['synthetic','object']],
  edge_fields:['type','name_or_index','to_node'],edge_types:[['property']]}},strings:['root','A','B','shared','edge'],
  nodes:[0,0,1,0,2, 1,1,2,10,1, 1,2,3,20,1, 1,3,4,40,1],edges:[0,4,5,0,4,10, 0,4,15, 0,4,15, 0,4,5]};
 const result=analyzeHeap(snapshot);const byName=Object.fromEntries(result.topDominators.map(n=>[n.name,n.nonWeakGraphRetainedBytes]));
 assert.deepEqual(byName,{shared:40,B:20,A:10});assert.equal(result.totalSelfBytes,70);
});
// Artifact protocol integration using a tiny fake CDP producer: only a completed
// command with nonempty chunks may receive a sealed filename and SHA.
test('private snapshot seals complete chunks and retains failures as partial',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-memory-artifact-'));
 const target=new EventEmitter();
 try{
  target.send=async()=>{target.emit('HeapProfiler.addHeapSnapshotChunk',{chunk:'{"snapshot":{}}'});};
  const file=path.join(root,'complete.heapsnapshot'),receipt=await capturePrivateHeap(target,file);
  assert.equal(receipt.bytes,15);assert.match(receipt.sha256,/^[a-f0-9]{64}$/);
  assert.equal(await readFile(file,'utf8'),'{"snapshot":{}}');
  target.send=async()=>{throw Error('closed');};
  const failed=path.join(root,'failed.heapsnapshot');await assert.rejects(()=>capturePrivateHeap(target,failed),/closed/);
  await assert.rejects(()=>readFile(failed),{code:'ENOENT'});assert.equal(target.listenerCount('HeapProfiler.addHeapSnapshotChunk'),0);
  target.send=async()=>{target.emit('HeapProfiler.addHeapSnapshotChunk',{chunk:'too-large'});};
  const capped=path.join(root,'capped.heapsnapshot');await assert.rejects(()=>capturePrivateHeap(target,capped,{maxBytes:1}),/byte-limit/);
  await assert.rejects(()=>readFile(capped),{code:'ENOENT'});assert.equal(target.listenerCount('HeapProfiler.addHeapSnapshotChunk'),0);
 }finally{await rm(root,{recursive:true,force:true});}
});
