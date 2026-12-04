// F01: real child boundary drops AsyncLocalStorage. Existing scanner tests cannot catch identity loss.
// Minimal input: suite launch -> independent Node candidate -> frozen export -> finish handoff.
// Explicit integration tier, isolated temp files/child; synthetic events do not prove packaged client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,readFile,writeFile,mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { collectionEnvironment,recordRuntimeHandoff,collectRuntimeDeliveries,importFrozenRuntimeWindows } from './collection-handoff.mjs';
import { withCollectionWindow,prepareCollectionWindow } from './collection-window.mjs';
import { runWorkloadBatch } from './real-usage/workload-runner.mjs';
import { registeredCollect } from './suite.mjs';
import { withDelivery, publishFile } from './suite-deliveries.mjs';
const exec=promisify(execFile);
// Reproduces the batch -> nested real-ui delivery -> minimal collectionEnvironment
// call shape. A real Node child then loses ALS and must use the persisted request.
test('batch configuration reaches nested UI launch, child inheritance, windows and final close without leaking runs',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-config-chain-'));
 try{
  const probe=async(name,retention)=>{
   const out=path.join(root,name),seen=[];
   const bridge={root,driverIdentity:async()=>({sha256:'stable'}),inspect:async selection=>selection,registeredCollect};
   await runWorkloadBatch({out,bridge,input:{adapter:'isolated-native',journeys:['engine-project'],collectionConfig:{enabled:true},...(retention?{collectionRetention:retention}:{}),parameters:{durationMs:10000,stepTimeoutMs:5000,cleanupTimeoutMs:3000}},drivers:{engine:async({ctx})=>{
    const open=async(explicit={},owner={})=>withDelivery({root:out,runId:ctx.runId,sceneId:'original-scene',...owner,kind:'real-ui/open'},async()=>{
     const env=collectionEnvironment({candidateBuild:{asarSha256:'build'},collectionRequired:true,...explicit});
     const request=JSON.parse(await readFile(path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),'utf8'));
     seen.push(request);return {env,request};
    });
    const startup=await open();
    const code=`import {collectionEnvironment} from ${JSON.stringify(new URL('./collection-handoff.mjs',import.meta.url).href)};import {readFileSync} from 'node:fs';import path from 'node:path';const env=collectionEnvironment({candidateBuild:{asarSha256:'build'},collectionRequired:true});process.stdout.write(readFileSync(path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),'utf8'));`;
    const child=await exec(process.execPath,['--input-type=module','-e',code],{env:{...process.env,...startup.env},windowsHide:true});
    assert.deepEqual(JSON.parse(child.stdout).retention,retention);assert.equal(JSON.parse(child.stdout).scenarioId,startup.request.scenarioId);
    const launchFile=path.join(out,'launch.json');await writeFile(launchFile,JSON.stringify({collectionDeliveryDirectory:startup.env.CINDY_PERFORMANCE_DELIVERY_DIR}));
    await withDelivery({root:out,runId:ctx.runId,sceneId:'next-window'},async()=>{
     const window=await prepareCollectionWindow({launchFile,sceneId:'next-window',runId:ctx.runId,buildId:'build'});assert.deepEqual(window.retention,retention);
    });
    const override=await open({collectionRetention:{maxBytes:1048576,slots:2},collectionConfig:{enabled:false}});assert.equal(override.request.retention.slots,2);assert.equal(override.request.collectionPolicy.enabled,false);
    ctx.closeAccount=async()=>{const final=await open();assert.deepEqual(final.request.retention,retention);return null;};
    return {files:[],workload:{execution:{}}};
   }}});
   const state=JSON.parse(await readFile(path.join(out,'run.json'),'utf8'));
   assert.deepEqual(state.windows[0].receipt.failures,[]);assert.equal(seen.length,3);assert.deepEqual(seen[0].retention,retention);
   assert.equal(state.cleanup.find(c=>c.name==='closeAccount').completed,true);
   await withDelivery({root:out,runId:'foreign',sceneId:'after-batch'},async()=>{
    const env=collectionEnvironment({});const request=JSON.parse(await readFile(path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),'utf8'));assert.equal(request.retention,undefined);
   });
  };
  await Promise.all([probe('explicit',{maxBytes:2097152,slots:8}),probe('default',undefined)]);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('scoped host enabled cannot override legacy absolute-off at the real child boundary',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-config-off-'));
 try{
  const code=`import {withCollectionConfiguration,collectionEnvironment} from ${JSON.stringify(new URL('./collection-handoff.mjs',import.meta.url).href)};import {withDelivery} from ${JSON.stringify(new URL('./suite-deliveries.mjs',import.meta.url).href)};import {readFileSync} from 'node:fs';import path from 'node:path';await withCollectionConfiguration({out:process.argv[1],runId:'off',collectionConfig:{enabled:true},collectionRetention:{maxBytes:2097152,slots:8}},()=>withDelivery({root:process.argv[1],runId:'off',sceneId:'scene'},async()=>{const env=collectionEnvironment({collectionRequired:true,collectionEnabled:true});process.stdout.write(readFileSync(path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),'utf8'));}));`;
  const child=await exec(process.execPath,['--input-type=module','-e',code,root],{env:{...process.env,CINDY_PERFORMANCE_COLLECTION:'0'},windowsHide:true});
  const request=JSON.parse(child.stdout);assert.equal(request.collectionPolicy.enabled,false);assert.equal(request.required,false);assert.equal(request.retention.slots,8);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('child candidate preserves suite identity and registers one frozen window without missing auxiliary calls',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'cindy-handoff-'));
  try{
    let env;
    await withDelivery({root,runId:'run',sceneId:'scene',kind:'process'},async()=>{env=collectionEnvironment({runId:'run',buildId:'build'},'scene');
      const code=`import {collectionEnvironment} from ${JSON.stringify(new URL('./collection-handoff.mjs',import.meta.url).href)};
        import {withDelivery} from ${JSON.stringify(new URL('./suite-deliveries.mjs',import.meta.url).href)};
        import {mkdir,writeFile} from 'node:fs/promises';import {createHash} from 'node:crypto';
        let env;await withDelivery({root:process.env.CINDY_PERFORMANCE_SOURCE_DIR+'/helper',runId:'helper-run',sceneId:'helper-scene'},async()=>{env=collectionEnvironment({collectionRequired:true});});
        const data='{}\\n',dir=env.CINDY_PERFORMANCE_DELIVERY_DIR;await mkdir(dir);
        await writeFile(dir+'/window-0.jsonl',data);
        await writeFile(dir+'/export-manifest.json',JSON.stringify({runId:env.CINDY_PERFORMANCE_RUN_ID,scenarioId:env.CINDY_PERFORMANCE_SCENARIO_ID,buildId:env.CINDY_PERFORMANCE_BUILD_ID,frozen:true,partial:false,files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex'),partial:false}]}));`;
      await exec(process.execPath,['--input-type=module','-e',code],{env:{...process.env,...env},windowsHide:true});
    });
    await withDelivery({root,runId:'run',sceneId:'auxiliary',kind:'process'},async()=>{collectionEnvironment({runId:'run'},'auxiliary');});
    const result=await recordRuntimeHandoff({raw:root,out:root,runId:'run',buildId:'build'});
    assert.equal(result.complete,true);assert.equal(result.windows.length,1);assert.equal(result.windows[0].identity.scenarioId,'scene');
    assert.ok(result.staged.find(s=>s.status==='registered').launchCallId);
    assert.equal(result.staged.filter(s=>s.status==='not-required').length,1);
    // Same staging is idempotent, without registering a second delivery call.
    const repeat=await recordRuntimeHandoff({raw:root,out:root,runId:'run',buildId:'build'});
    assert.equal(repeat.complete,true);assert.equal(repeat.windows.length,1);assert.equal(repeat.files.length,1);assert.ok(repeat.staged.some(w=>w.status==='already-registered'));
    const other=await collectRuntimeDeliveries({raw:root,runId:'other'});assert.equal(other.files.length,0);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('one complete export plus one required missing export stays incomplete on replay',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'cindy-handoff-error-'));
  try{
    for(const reason of ['missing','complete'])await withDelivery({root,runId:'run',sceneId:reason,kind:'process'},async()=>{
      const env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},reason),dir=env.CINDY_PERFORMANCE_DELIVERY_DIR;
      if(reason==='missing')return;
      await mkdir(dir);const data='{}\n';await writeFile(path.join(dir,'window-0.jsonl'),data);
      await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({runId:reason==='cross-run'?'another':'run',scenarioId:reason,buildId:'b',frozen:true,partial:false,rendererDrained:true,files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex')}]}));
    });
    const result=await recordRuntimeHandoff({raw:root,out:root,runId:'run',buildId:'b'});
    assert.equal(result.complete,false);assert.equal(result.files.length,1);assert.equal(result.partialFiles.length,0);assert.equal(result.acceptedCompleteFiles.length,1);
    assert.ok(result.staged.some(s=>s.missingReason==='ENOENT'));
    const replay=await recordRuntimeHandoff({raw:root,out:path.join(root,'replay'),runId:'run',buildId:'b'});
    assert.equal(replay.complete,false);assert.equal(replay.acceptedCompleteFiles.length,1);assert.equal(replay.staged.length,2);
    assert.ok(replay.staged.some(s=>s.missingReason==='ENOENT'));
  }finally{await rm(root,{recursive:true,force:true});}
});
test('foreign run export is rejected before registering its data',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'cindy-crossrun-'));
  try{
    await withDelivery({root,runId:'run',sceneId:'scene',kind:'process'},async()=>{
      const env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},'scene'),dir=env.CINDY_PERFORMANCE_DELIVERY_DIR;
      await mkdir(dir);await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({runId:'foreign',scenarioId:'scene',buildId:'b',frozen:true,files:[]}));
    });
    const result=await recordRuntimeHandoff({raw:root,out:root,runId:'run'});
    assert.equal(result.files.length,0);assert.equal(result.complete,false);assert.equal(result.staged[0].missingReason,'staging-identity-mismatch');
  }finally{await rm(root,{recursive:true,force:true});}
});
test('frozen recorder without renderer drain preserves records but never claims complete',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'cindy-drain-'));
  try{
    await withDelivery({root,runId:'run',sceneId:'scene',kind:'process'},async()=>{
      const env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},'scene'),dir=env.CINDY_PERFORMANCE_DELIVERY_DIR;
      await mkdir(dir);const data='{}\n';await writeFile(path.join(dir,'window-0.jsonl'),data);
      await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({runId:'run',scenarioId:'scene',buildId:'b',frozen:true,partial:false,rendererDrained:false,files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex')}]}));
    });
    const result=await recordRuntimeHandoff({raw:root,out:root,runId:'run'});
    assert.equal(result.complete,false);assert.equal(result.partialFiles.length,1);assert.ok(result.windows[0].missingReasons.includes('renderer-not-drained'));
  }finally{await rm(root,{recursive:true,force:true});}
});
test('abrupt exit retains verified source windows through partial recovery and replay',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'cindy-retained-'));
  try{
    await withDelivery({root,runId:'run',sceneId:'crash',kind:'process'},async()=>{
      const env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},'crash'),source=env.CINDY_PERFORMANCE_SOURCE_DIR;
      await mkdir(source);await writeFile(path.join(source,'collector-manifest.json'),JSON.stringify({runId:'run',scenarioId:'crash',buildId:'b'}));
      await writeFile(path.join(source,'window-0.jsonl'),'{}\npartial-tail');
    });
    const result=await recordRuntimeHandoff({raw:root,out:root,runId:'run'});
    assert.equal(result.complete,false);assert.equal(result.partialFiles.length,1);
    assert.equal(await readFile(path.join(root,result.partialFiles[0]),'utf8'),'{}\n');
    const replay=await recordRuntimeHandoff({raw:root,out:path.join(root,'replay'),runId:'run'});
    assert.equal(replay.complete,false);assert.equal(replay.partialFiles.length,1);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('host-generated tail is authorized through parent launch and transition failures remain readable and incomplete',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-host-tail-'));
 try{
  let directory;const tail='tail_'+randomUUID();
  await withDelivery({root,runId:'run',sceneId:'scene',kind:'process'},async()=>{
   const env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},'scene');directory=path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR);
   const data='{}\n';
   for(const [folder,extra] of [[path.join(directory,'export'),{}],[path.join(directory,'windows',tail,'export'),{}]]){
    await mkdir(folder,{recursive:true});await writeFile(path.join(folder,'window-0.jsonl'),data);
    await writeFile(path.join(folder,'export-manifest.json'),JSON.stringify({runId:'run',scenarioId:'scene',buildId:'b',frozen:true,rendererDrained:true,files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex')}],...extra}));
   }
   await writeFile(path.join(directory,'windows',tail,'request.json'),JSON.stringify({runId:'run',scenarioId:'scene',buildId:'b',windowId:tail,hostGenerated:true}));
   await writeFile(path.join(directory,'collection-transition-state.json'),JSON.stringify({runId:'run',buildId:'b',partial:true,failures:['window-open-failed'],bufferedDropped:1}));
   await writeFile(path.join(directory,'transition-pending.jsonl'),'{}\n');
  });
  const first=await recordRuntimeHandoff({raw:root,out:root,runId:'run',buildId:'b'});
  assert.equal(first.windows.length,2);assert.equal(first.complete,false);assert.ok(first.partialFiles.some(f=>f.endsWith('transition-pending.jsonl')));
  assert.ok(first.requirements.some(r=>r.hostGenerated&&r.required&&r.windowId===tail));
  assert.ok(first.issues.some(i=>JSON.stringify(i).includes('transition-incomplete')));
  const again=await recordRuntimeHandoff({raw:root,out:root,runId:'run',buildId:'b'});assert.equal(again.windows.length,2);assert.equal(again.complete,false);
  const replay=await recordRuntimeHandoff({raw:root,out:path.join(root,'replay'),runId:'run',buildId:'b'});assert.equal(replay.complete,false);assert.equal(replay.windows.length,2);
 }finally{await rm(root,{recursive:true,force:true});}
});

// SDK configuration crosses a real Node helper boundary, not ALS; disabled windows
// still run business work without invoking unavailable renderer collection APIs.
test('disabled policy survives child helper and scene window without required collector or UI calls',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-off-handoff-'));
 try{
  let env;
  await withDelivery({root,runId:'off-run',sceneId:'scene-a',kind:'process'},async()=>{
   env=collectionEnvironment({runId:'off-run',buildId:'build',collectionRequired:true,collectionConfig:{enabled:false}},'scene-a');
  });
  const code=`import {collectionEnvironment} from ${JSON.stringify(new URL('./collection-handoff.mjs',import.meta.url).href)};console.log(JSON.stringify(collectionEnvironment({collectionRequired:true},'wrong-helper-scene')));`;
  const {stdout}=await exec(process.execPath,['--input-type=module','-e',code],{env:{...process.env,...env},windowsHide:true});
  const forwarded=JSON.parse(stdout);assert.equal(forwarded.CINDY_PERFORMANCE_SCENARIO_ID,'scene-a');assert.equal(JSON.parse(forwarded.CINDY_PERFORMANCE_CONFIG).enabled,false);
  const request=JSON.parse(await readFile(path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),'utf8'));assert.equal(request.required,false);
  const launchFile=path.join(root,'launch.json');await writeFile(launchFile,JSON.stringify({collectionDeliveryDirectory:env.CINDY_PERFORMANCE_DELIVERY_DIR}));
  let receipt;
  await withDelivery({root,runId:'off-run',sceneId:'scene-b',kind:'scene'},async()=>{
   const value=await withCollectionWindow({page:{evaluate(){throw Error('disabled must not call UI');}},launchFile,sceneId:'scene-b',runId:'off-run',buildId:'build',save:(name,data)=>{receipt=data;}},async()=>42);
   assert.equal(value,42);
  });
  assert.equal(receipt.status,'disabled');assert.equal(receipt.request.required,false);
 }finally{await rm(root,{recursive:true,force:true});}
});

// Incremental imports must not seal the final required list while another real suite launch is active.
test('incremental frozen import is idempotent, skips active windows and preserves final hash/registry checks',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-incremental-'));
 try{
  const dirs=[];
  for(const name of ['frozen','active'])await withDelivery({root,runId:'run',sceneId:name,kind:'process'},async()=>{
   const env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},name),dir=env.CINDY_PERFORMANCE_DELIVERY_DIR;dirs.push(dir);await mkdir(dir);
   if(name==='frozen'){const data='{}\n';await writeFile(path.join(dir,'window-0.jsonl'),data);await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({runId:'run',scenarioId:name,buildId:'b',frozen:true,rendererDrained:true,files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex')}]}));}
  });
  const args={raw:root,out:root,runId:'run',buildId:'b'};
  const first=await importFrozenRuntimeWindows(args),second=await importFrozenRuntimeWindows(args);
  assert.equal(first.complete,false);assert.equal(first.files.length,1);assert.deepEqual(second.files,first.files);assert.equal(second.windows.length,1);
  assert.ok(second.staged.some(r=>r.status==='active-not-imported'));
  await assert.rejects(readFile(path.join(root,'collection-required.json')),e=>e.code==='ENOENT');
  await assert.rejects(readFile(path.join(root,'collection-handoff.json')),e=>e.code==='ENOENT');
  const final=await recordRuntimeHandoff(args);assert.equal(final.complete,false);assert.equal(final.requirements.length,2);assert.equal(final.files.length,1);
  const bytes=await readFile(path.join(dirs[0],'export-manifest.json'),'utf8');await writeFile(path.join(dirs[0],'export-manifest.json'),bytes+' ');
  const changed=await importFrozenRuntimeWindows(args);assert.ok(changed.staged.some(r=>r.missingReason==='staging-changed-after-registration'));
  assert.equal(JSON.parse(await readFile(path.join(root,'collection-required.json'),'utf8')).requirements.length,2);
 }finally{await rm(root,{recursive:true,force:true});}
});

// Incremental imports run inside an active later scene; ALS must not relabel earlier frozen exports.
test('many prior stages share one verified snapshot per import without trusting later mutations or ignoring abort',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-import-snapshot-'));
 try{
  const make=async name=>{let dir;await withDelivery({root,runId:'run',sceneId:name,kind:'process'},async()=>{
   dir=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},name).CINDY_PERFORMANCE_DELIVERY_DIR;await mkdir(dir);const data=JSON.stringify({stage:name})+'\n';
   await writeFile(path.join(dir,'window-0.jsonl'),data);await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({runId:'run',scenarioId:name,buildId:'b',frozen:true,rendererDrained:true,files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex')}]}));
  });return dir;};
  for(let i=0;i<6;i++)await make('prior-'+i);
  const args={raw:root,out:root,runId:'run',buildId:'b'},first=await importFrozenRuntimeWindows(args),again=await importFrozenRuntimeWindows(args);
  assert.deepEqual(again.files,first.files);assert.equal(again.registryReadCost.priorSnapshots,1);assert.equal(again.registryReadCost.finalScans,1);assert.equal(again.registryReadCost.priorStages,6);
  await make('new-stage');const added=await importFrozenRuntimeWindows(args);assert.equal(added.files.length,7);assert.equal(added.registryReadCost.priorSnapshots,1);assert.equal(added.registryReadCost.newRegistrations,1);
  await writeFile(path.join(root,first.files[0]),'tampered\n');const changed=await importFrozenRuntimeWindows(args);assert.ok(changed.staged.some(s=>s.missingReason==='registered-window-missing-or-changed'));assert.ok(changed.issues.length||changed.windows.some(w=>w.status!=='frozen'));
  const pending=await make('cancelled-stage'),controller=new AbortController(),reason=Error('cancel-import');controller.abort(reason);
  await assert.rejects(importFrozenRuntimeWindows({...args,signal:controller.signal}),e=>e===reason);await assert.rejects(readFile(path.join(path.dirname(pending),'registered.json')),e=>e.code==='ENOENT');
  const during=new AbortController();
  // real-wait: Abort actual asynchronous filesystem traversal; fake time cannot stop its streams.
  setImmediate(()=>during.abort(reason));
  await assert.rejects(importFrozenRuntimeWindows({...args,signal:during.signal}),e=>e===reason);await assert.rejects(readFile(path.join(path.dirname(pending),'registered.json')),e=>e.code==='ENOENT');
 }finally{await rm(root,{recursive:true,force:true});}
});

// Incremental imports run inside an active later scene; ALS must not relabel earlier frozen exports.
test('nested incremental handoff preserves authorized old scene instead of current delivery scene',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-nested-handoff-'));
 try{
  await withDelivery({root,runId:'run',sceneId:'old',kind:'process'},async()=>{
   const env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true},'old'),dir=env.CINDY_PERFORMANCE_DELIVERY_DIR;await mkdir(dir);const data='{}\n';await writeFile(path.join(dir,'window-0.jsonl'),data);await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({runId:'run',scenarioId:'old',buildId:'b',frozen:true,rendererDrained:true,files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex')}]}));
  });
  await withDelivery({root,runId:'run',sceneId:'current'},async()=>{
   const result=await importFrozenRuntimeWindows({raw:root,out:root,runId:'run',buildId:'b'});assert.equal(result.files.length,1);assert.equal(result.windows[0].identity.scenarioId,'old');assert.equal(result.windows[0].status,'frozen');
   await assert.rejects(withDelivery({root,runId:'other',sceneId:'old',explicitScene:true},async()=>{}),/run\/root/);
  });
  assert.equal((await recordRuntimeHandoff({raw:root,out:root,runId:'run',buildId:'b'})).complete,true);
 }finally{await rm(root,{recursive:true,force:true});}
});

// Joint03: a byte-identical action-evidence export is nested in a different scene.
// Real handoff/registry must verify the alias and retain the canonical partial verdict.
test('verified export copies do not relabel a window or hide a partial canonical receipt',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-export-alias-'));
 try{
  let dir;
  await withDelivery({root,runId:'run',sceneId:'original'},async()=>{
   const env=collectionEnvironment({runId:'run',buildId:'b',collectionRequired:true,collectionRetention:{maxBytes:2097152,slots:8}},'original');dir=env.CINDY_PERFORMANCE_DELIVERY_DIR;
   assert.deepEqual(JSON.parse(await readFile(path.join(path.dirname(dir),'request.json'),'utf8')).retention,{maxBytes:2097152,slots:8});
   await mkdir(dir);const data='{}\n';await writeFile(path.join(dir,'window-0.jsonl'),data);
   await writeFile(path.join(dir,'export-manifest.json'),JSON.stringify({runId:'run',scenarioId:'original',buildId:'b',frozen:true,rendererDrained:false,files:[{file:'window-0.jsonl',sha256:createHash('sha256').update(data).digest('hex')}]}));
  });
  await importFrozenRuntimeWindows({raw:root,out:root,runId:'run',buildId:'b'});
  await withDelivery({root,runId:'run',sceneId:'later'},async call=>{
   const folder=path.join(call.dir,'copy');await mkdir(folder);
   for(const name of ['export-manifest.json','window-0.jsonl'])await publishFile({...call,dir:folder},dir,path.join(dir,name));
  });
  const result=await recordRuntimeHandoff({raw:root,out:root,runId:'run',buildId:'b'});
  assert.equal(result.windows.length,1);assert.equal(result.duplicateExports.length,1);assert.equal(result.files.length,1);
  assert.equal(result.complete,false);assert.equal(result.windows[0].status,'partial');assert.ok(result.windows[0].missingReasons.includes('renderer-not-drained'));
 }finally{await rm(root,{recursive:true,force:true});}
});

test('the idle login opt-in selects only one Windows candidate and respects explicit controls',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-heap-before-driver-'));
 try {
  let n=0;
  for(const [scene,opt,flag,enabled,wanted,once,config] of [
    ['idle-login',true,undefined,true,process.platform==='win32',process.platform==='win32'],
    ['idle-login',false,undefined,true,false,false],['package-startup',true,undefined,true,false,false],
    ['idle-login',true,'0',true,false,false],['idle-login',true,'1',true,true,false],
    ['idle-login',true,undefined,false,false,false],
    ['idle-login',true,undefined,true,process.platform==='win32',false,{capabilities:{D01:false}}],
    ['idle-login',true,undefined,true,process.platform==='win32',false,{modules:{'desktop.renderer':false}}],
  ]){
   const env={...process.env,CINDY_PERFORMANCE_COLLECTION:enabled?'1':'0'};
   if(config)env.CINDY_PERFORMANCE_CONFIG=JSON.stringify(config);else delete env.CINDY_PERFORMANCE_CONFIG;
   if(flag===undefined)delete env.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE;else env.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE=flag;
   const script=`import {collectionEnvironment} from ${JSON.stringify(new URL('./collection-handoff.mjs',import.meta.url).href)};
    import {withDelivery} from ${JSON.stringify(new URL('./suite-deliveries.mjs',import.meta.url).href)};
    await withDelivery({root:process.argv[1],runId:'test',sceneId:process.argv[2]},async()=>withDelivery(
      {root:process.argv[1]+'/launch',runId:'owned-launch',sceneId:'open'},async()=>
      process.stdout.write(JSON.stringify(collectionEnvironment({idleLoginHeapOnce:process.argv[3]==='true'})))));`;
   const child=await exec(process.execPath,['--input-type=module','-e',script,path.join(root,String(n++)),scene,String(opt)],{env,windowsHide:true});
   const actual=JSON.parse(child.stdout);
   assert.equal(actual.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE,wanted?'1':'0');
   assert.equal(actual.CINDY_PERFORMANCE_RENDERER_HEAP_BEFORE_DRIVER,once?'1':undefined);
  }
 } finally {await rm(root,{recursive:true,force:true});}
});

// Opt-in CDP must survive the common launch->independent helper boundary. Production
// collectionEnvironment on both sides; off/foreign request never enables a debugger.
test('heap probe explicit environment and inherited request agree across the real helper boundary',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-heap-handoff-'));
 try{
  const entry=new URL('./collection-handoff.mjs',import.meta.url).href,delivery=new URL('./suite-deliveries.mjs',import.meta.url).href;
  const create=`import {collectionEnvironment} from ${JSON.stringify(entry)};import {withDelivery} from ${JSON.stringify(delivery)};await withDelivery({root:process.argv[1],runId:'heap-run',sceneId:'real-scene'},async()=>process.stdout.write(JSON.stringify(collectionEnvironment({buildId:'build'}))));`;
  const inherit=`import {collectionEnvironment} from ${JSON.stringify(entry)};process.stdout.write(JSON.stringify(collectionEnvironment({candidateBuild:{asarSha256:'build'}})));`;
  for(const [label,flag,global,requested,enabled]of [['on','1','1',true,'1'],['off','0','1',false,'0'],['typo','true','1',false,'0'],['absolute-off','1','0',true,'0']]){
   const child=await exec(process.execPath,['--input-type=module','-e',create,path.join(root,label)],{env:{...process.env,CINDY_PERFORMANCE_RENDERER_HEAP_PROBE:flag,CINDY_PERFORMANCE_COLLECTION:global},windowsHide:true});
   const env=JSON.parse(child.stdout),request=JSON.parse(await readFile(path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),'utf8'));
   assert.equal(request.rendererHeapProbeRequested,requested);assert.equal(env.CINDY_PERFORMANCE_RENDERER_HEAP_PROBE,enabled);
   const forwarded=await exec(process.execPath,['--input-type=module','-e',inherit],{env:{...process.env,...env},windowsHide:true});
   assert.equal(JSON.parse(forwarded.stdout).CINDY_PERFORMANCE_RENDERER_HEAP_PROBE,enabled);
   if(!requested)await assert.rejects(exec(process.execPath,['--input-type=module','-e',inherit],{env:{...process.env,...env,CINDY_PERFORMANCE_RENDERER_HEAP_PROBE:'1'},windowsHide:true}),/Inherited heap probe request mismatch/);
   await assert.rejects(exec(process.execPath,['--input-type=module','-e',inherit],{env:{...process.env,...env,CINDY_PERFORMANCE_BUILD_ID:'foreign'},windowsHide:true}),/Inherited collection identity mismatch/);
  }
 }finally{await rm(root,{recursive:true,force:true});}
});
