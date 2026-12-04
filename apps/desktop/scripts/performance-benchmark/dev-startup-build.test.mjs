import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { build } from 'vite';
import { devStartupBuildPlugin } from './dev-startup-build-plugin.mjs';
import { withDevStartupBuild } from './dev-startup-build-window.mjs';
import { recordRuntimeHandoff } from './collection-handoff.mjs';
import { scanObservationFiles } from './collection-observations.mjs';

test('first development build records and freezes exactly its own graph and Win32 PID sample', {skip:process.platform!=='win32'}, async()=>{
  const out=await mkdtemp(path.join(os.tmpdir(),'cindy-dev-build-'));
  const runId=randomUUID(),buildId='controlled-source',scenarioId='dev-startup';
  try {
    const entry=path.join(out,'input.mjs');
    const source='export const value = 42;\n';
    await writeFile(entry,source);
    await withDevStartupBuild({out,runId,buildId},scenarioId,async env=>{
      const context={...env,CINDY_SUITE_RUN_ID:runId,CINDY_SUITE_SCENE:scenarioId,
        XDT_PERF_HIDDEN_MAIN_WINDOW:'1',CINDY_PERFORMANCE_BUILD_ID:buildId};
      assert.throws(()=>devStartupBuildPlugin({...context,CINDY_SUITE_RUN_ID:randomUUID()}),/identity mismatch/);
      assert.equal(devStartupBuildPlugin({...context,CINDY_SUITE_SCENE:'dev-history'}),null);
      const plugin=devStartupBuildPlugin(context);
      await build({configFile:false,logLevel:'silent',plugins:[plugin],
        build:{write:false,lib:{entry,formats:['es'],fileName:'tiny'},minify:false}});
      // Subsequent watcher callbacks for the same config cannot rewrite the closed graph.
      await plugin.buildStart();plugin.transform('extra');await plugin.buildEnd();
    });
    const handoff=await recordRuntimeHandoff({raw:out,out,runId,buildId});
    assert.equal(handoff.complete,true,JSON.stringify(handoff.issues));
    assert.equal(handoff.windows.length,1);
    const index=await scanObservationFiles({raw:out,files:handoff.acceptedCompleteFiles,runId,authorizedScopes:handoff.authorizedScopes});
    const events=(await readFile(path.join(out,handoff.files[0]),'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(new Set(events.map(e=>e.eventName)),new Set(['build.process-start','vite.build-start','vite.build-end','vite.close-bundle']));
    assert.equal(events.length,4);
    const [request]=handoff.requirements;
    for(const event of events){
      assert.equal(event.runId,runId);assert.equal(event.buildId,buildId);assert.equal(event.scenarioId,scenarioId);
      assert.equal(event.operationId,request.launchCallId);assert.equal(event.attributes.captureWindowId,'startup');
    }
    const sampled=events.find(e=>e.eventName==='build.process-start');
    assert.equal(sampled.attributes.pid,process.pid);assert.ok(sampled.attributes.observedProcessInstanceId.startsWith(process.pid+':'));
    assert.ok(sampled.measurements.every(m=>m.status==='collected'&&Number.isFinite(m.value)));
    const modules=events.find(e=>e.eventName==='vite.build-end').measurements;
    assert.equal(modules.find(m=>m.name==='modules').value,1);
    assert.equal(modules.find(m=>m.name==='moduleSourceBytes').value,Buffer.byteLength(source));
    const checks=index.fieldChecks.filter(f=>f.capability==='D14'&&f.required);
    assert.equal(checks.length,6);
    assert.ok(checks.every(f=>f.collected===true&&f.requiredSatisfied===true),JSON.stringify(checks));
    assert.equal(index.catalog.unknownAttributes,0);
  } finally {await rm(out,{force:true,recursive:true});}
});

test('an interrupted or failed graph keeps its original events outside complete files', {skip:process.platform!=='win32'}, async()=>{
  for(const kind of ['interrupted','failed']){
    const out=await mkdtemp(path.join(os.tmpdir(),'cindy-partial-build-')),runId=randomUUID(),buildId='controlled-source';
    try{
      await assert.rejects(withDevStartupBuild({out,runId,buildId,collectionConfig:{modules:{'build.process':false}}},'dev-startup',async env=>{
        const childEnv={...process.env,...env,CINDY_SUITE_RUN_ID:runId,CINDY_SUITE_SCENE:'dev-startup',
          CINDY_PERFORMANCE_BUILD_ID:buildId,XDT_PERF_HIDDEN_MAIN_WINDOW:'1'};
        const code=`import {devStartupBuildPlugin} from ${JSON.stringify(new URL('./dev-startup-build-plugin.mjs',import.meta.url).href)};
          const plugin=devStartupBuildPlugin();await plugin.buildStart();plugin.transform('started');
          ${kind==='failed'?"await plugin.buildEnd(Error('transform failed'));" : ''}process.exit(7);`;
        await promisify(execFile)(process.execPath,['--input-type=module','-e',code],{env:childEnv,windowsHide:true});
      }),error=>error.code===7);
      const handoff=await recordRuntimeHandoff({raw:out,out,runId,buildId});
      assert.equal(handoff.complete,false);assert.equal(handoff.windows[0].status,'partial');
      assert.equal(handoff.acceptedCompleteFiles.length,0);
      const events=(await readFile(path.join(out,handoff.partialFiles[0]),'utf8')).trim().split('\n').map(JSON.parse);
      assert.deepEqual(events.map(e=>e.eventName),kind==='failed'?['vite.build-start','vite.build-failed']:['vite.build-start']);
      assert.ok(events.every(e=>e.measurements.length===0));
    }finally{await rm(out,{force:true,recursive:true});}
  }
});

test('disabled and untriggered development builds create no attributed data',async()=>{
  for (const enabled of [true,false]) {
    const out=await mkdtemp(path.join(os.tmpdir(),'cindy-no-build-')),runId=randomUUID();
    try {
      await withDevStartupBuild({out,runId,collectionEnabled:enabled},'dev-startup',async env=>{
        assert.equal(Boolean(env.CINDY_DEV_STARTUP_BUILD_REQUEST),enabled);
      });
      const readback=await recordRuntimeHandoff({raw:out,out,runId});
      assert.deepEqual(readback.files,[]);assert.equal(readback.requirements[0].required,false);
      const dirs=await readdir(path.join(out,'.collection-staging',readback.requirements[0].id));
      assert.deepEqual(dirs,['request.json']);
    } finally {await rm(out,{force:true,recursive:true});}
  }
});
