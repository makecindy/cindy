import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {collectionEnvironment,withCollectionConfiguration} from './collection-handoff.mjs';
import {prepareCollectionWindow} from './collection-window.mjs';
import {validateCollectionRetention} from './real-usage/workload-config.mjs';
import {parseCollectionRetention,startupCollectionRetention,authorizeCollectionWindow} from '../../src/main/performance-trace/collection-windows.ts';

test('managed budgets follow the authorized scene on startup and switches and ordinary captures retain their limit',async t=>{
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'cindy-retention-scene-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const history={maxBytes:8*1024*1024,slots:12},restore={maxBytes:4*1024*1024,slots:16},base={maxBytes:4*1024*1024,slots:8};
 const budget={'package-history':history,'tool-result-restore':restore,'codex-native-stdio':restore};
 const call=async(sceneId)=>{const id=randomUUID(),dir=path.join(root,id);await mkdir(dir);return {id,root,runId:'run',sceneId,dir};};
 const logged=await call('package-history');
 const baseline={runId:'run',buildId:'build',sceneId:'package-history',windowId:'startup'};
 const env=await withCollectionConfiguration({runId:'run',out:root,collectionRetention:base,collectionRetentionByScene:budget},()=>collectionEnvironment({buildId:'build'},'package-history',logged));
 const exp=env.CINDY_PERFORMANCE_DELIVERY_DIR,dir=path.dirname(exp),launchFile=path.join(root,'launch.json');
 await writeFile(launchFile,JSON.stringify({collectionDeliveryDirectory:exp}));
 assert.deepEqual(await startupCollectionRetention(exp,{...baseline,scenarioId:baseline.sceneId}),history);
 for(const [sceneId,want] of [['tool-result-restore',restore],['codex-native-stdio',restore],['generic',base],['package-history',history]]){
   const child=await call(sceneId);
   const req=await prepareCollectionWindow({launchFile,sceneId,runId:'run',buildId:'build'},child);
   assert.deepEqual(req.retention,want);
   assert.deepEqual((await authorizeCollectionWindow(dir,child.id,baseline)).retention,want);
 }
 for(const parse of [validateCollectionRetention,parseCollectionRetention]){
   assert.throws(()=>parse(history));
   assert.throws(()=>parse(history,'tool-result-restore'));
   assert.throws(()=>parse(history,'codex-native-stdio'));
   assert.throws(()=>parse(restore,'claude-native-stdio'));
   assert.throws(()=>parse({...history,slots:13},'package-history'));
   assert.deepEqual(parse(base),base);
 }
 const noOverrides=await call('package-history');
 const unchanged=collectionEnvironment({runId:'run',buildId:'build'},'package-history',noOverrides);
 const standard=JSON.parse(await readFile(path.join(path.dirname(unchanged.CINDY_PERFORMANCE_DELIVERY_DIR),'request.json'),'utf8'));
 assert.equal(standard.retention,undefined);
});
