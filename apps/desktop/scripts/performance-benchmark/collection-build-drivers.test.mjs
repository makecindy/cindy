// A real nonzero child is not success. Expected cancellation must be observed, not inferred
// from having scheduled a timer. No Forge/global build output is used for this boundary test.
import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,stat,readFile,writeFile,readdir} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {configuredViteObservationPlugin} from './build-observation-vite.mjs';
import {observeBuild} from './build-observation.mjs';import {classifyBuildRun} from './collection-build-drivers.mjs';

// Forge loads the real TypeScript configs as CJS. Direct ESM plugin tests do
// not catch top-level await in imported command-line entry points.
test('actual main and renderer configs load through the Forge Vite config loader',async()=>{
 const desktop=fileURLToPath(new URL('../../',import.meta.url));
 const require=createRequire(new URL('../../package.json',import.meta.url));
 const {loadConfigFromFile}=require('vite');
 for(const name of ['vite.main.config.ts','vite.renderer.config.ts']){
  const loaded=await loadConfigFromFile({command:'build',mode:'production'},path.join(desktop,name),desktop,'silent');
  assert(loaded?.config);
  assert(Array.isArray(loaded.config.plugins));
 }
});

// Actual Vite hook integration: default/off must not write observations; opted-in
// config produces scalar transform counts without retaining source or module IDs.
test('configured build observer records real Vite transforms only when explicitly enabled',async()=>{
 const tmp=await mkdtemp(path.join(os.tmpdir(),'cindy-vite-hook-'));
 try{
  assert.equal(configuredViteObservationPlugin('main',{}),null);
  const out=path.join(tmp,'observations');
  assert.equal(configuredViteObservationPlugin('main',{CINDY_BUILD_OBSERVATION_DIR:out,CINDY_PERFORMANCE_COLLECTION:'0'}),null);
  await assert.rejects(stat(out),{code:'ENOENT'});
  const entry=path.join(tmp,'private-entry.mjs');await writeFile(entry,'export const privateLiteral = "SECRET_BUILD_CONTENT";');
  const require=createRequire(new URL('../../package.json',import.meta.url));
  const {build}=require('vite');
  await build({configFile:false,logLevel:'silent',plugins:[configuredViteObservationPlugin('main',{CINDY_BUILD_OBSERVATION_DIR:out})],
    build:{outDir:path.join(tmp,'bundle'),lib:{entry,formats:['es'],fileName:'test'},minify:false}});
  const file=(await readdir(out)).find(name=>name.endsWith('.jsonl'));
  const text=await readFile(path.join(out,file),'utf8'),events=text.trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e=>e.eventName),['vite.build-start','vite.build-end','vite.close-bundle']);
  assert(events.at(-1).measurements.some(m=>m.name==='modules'&&m.value===1));
  assert(events.at(-1).measurements.some(m=>m.name==='moduleSourceBytes'&&m.value>0));
  assert(!text.includes('SECRET_BUILD_CONTENT')&&!text.includes('private-entry')&&!text.includes(tmp));
  const manifest=JSON.parse(await readFile(path.join(out,(await readdir(out)).find(name=>name.endsWith('-manifest.json'))),'utf8'));
  assert.equal(manifest.sdkDiagnostics.invalid??manifest.sdkDiagnostics['invalid-event']??0,0);
 }finally{await rm(tmp,{recursive:true,force:true});}
});
test('actual child nonzero exit and cancellation are distinguished from normal success',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-build-outcome-'));
 try{
  const run=await observeBuild({command:process.execPath,args:['-e','process.exit(7)'],out:path.join(root,'failure'),probe:async()=>[]});
  assert.equal(run.code,7);assert.equal(classifyBuildRun(run).status,'failed');assert.equal(classifyBuildRun(run,true).reason,'expected-cancellation-not-observed');
  // real-wait: cancellation must reach an actual spawned OS process; fake timers cannot advance its lifecycle.
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),200);
  let cancel;try{cancel=await observeBuild({command:process.execPath,args:['-e','setInterval(()=>{},100)'],out:path.join(root,'cancel'),probe:async()=>[],signal:controller.signal});}finally{clearTimeout(timer);}
  assert.equal(cancel.cancelRequested,true);assert.equal(classifyBuildRun(cancel,true).status,'expected-cancelled');assert.equal(classifyBuildRun(cancel).status,'failed');
  const ok=await observeBuild({command:process.execPath,args:['-e','process.exit(0)'],out:path.join(root,'ok'),probe:async()=>[]});assert.equal(classifyBuildRun(ok).status,'succeeded');
 }finally{await rm(root,{recursive:true,force:true});}
});

// SDK global off must preserve the actual command outcome without collector output;
// module off preserves lifecycle but must avoid OS probes. Integration tier: actual Node child.
test('disabled build collection preserves command failure and module-off lifecycle without probes',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'cindy-build-policy-'));let probes=0;
 try{
  const out=path.join(root,'off');
  const off=await observeBuild({command:process.execPath,args:['-e','process.exit(7)'],out,probe:async()=>{probes++;return [];},environment:{CINDY_PERFORMANCE_COLLECTION:'1',CINDY_PERFORMANCE_CONFIG:'{"enabled":false}'}});
  assert.equal(off.code,7);assert.equal(off.file,null);assert.equal(off.disabled,true);assert.equal(probes,0);await assert.rejects(stat(out),{code:'ENOENT'});
  const moduleOff=await observeBuild({command:process.execPath,args:['-e','process.exit(0)'],out:path.join(root,'module'),probe:async()=>{probes++;return [];},collectionConfig:{modules:{'build.process':false}},environment:{}});
  assert.equal(moduleOff.code,0);assert.equal(probes,0);
  const events=(await readFile(moduleOff.file,'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(e=>e.eventName==='build.start'));assert.ok(events.some(e=>e.eventName==='build.exit'));
  assert.equal(events.some(e=>e.eventName==='build.process-sample'),false);
 }finally{await rm(root,{recursive:true,force:true});}
});
