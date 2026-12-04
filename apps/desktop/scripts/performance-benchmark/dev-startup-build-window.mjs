import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { withDelivery } from './suite-deliveries.mjs';
import { collectionEnvironment } from './collection-handoff.mjs';
import { collectionEnabled } from '../../../../packages/maker-shared/src/performance/generated/config.mjs';

// The development compiler and Electron have different lifetimes and independent exports.
export function withDevStartupBuild(ctx, scenarioId, launch) {
  return withDelivery({root:ctx.out,runId:ctx.runId,sceneId:scenarioId,kind:'dev-build-observation'}, async call=>{
    const env = collectionEnvironment({...ctx,collectionRequired:false},scenarioId);
    const directory = path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR);
    const request = JSON.parse(await readFile(path.join(directory,'request.json'),'utf8'));
    const enabled = ['build.vite','build.process'].some(module=>collectionEnabled(request.collectionPolicy,{capability:'D14',module}));
    const buildEnv = {CINDY_DEV_STARTUP_BUILD_REQUEST:enabled ? path.join(directory,'request.json') : ''};
    try {
      return await launch(buildEnv);
    } finally {
      if (enabled) {
        const source = env.CINDY_PERFORMANCE_SOURCE_DIR;
        const receipt = await readFile(path.join(source,'collector-manifest.json'),'utf8').then(JSON.parse)
          .catch(error=>{if(error.code !== 'ENOENT')throw error;return null;});
        if (receipt) {
          const {runId,scenarioId,buildId} = request;
          if (receipt.runId!==runId || receipt.scenarioId!==scenarioId || receipt.buildId!==buildId ||
            receipt.operationId!==call.id || receipt.collectorId!=='dev-startup-vite-main') throw Error('Dev build receipt identity mismatch');
          collectionEnvironment({...ctx,collectionRequired:true},scenarioId);
          const {exportCollectionWindow} = await import('../../src/main/performance-trace/collection-export.ts');
          await exportCollectionWindow(source,env.CINDY_PERFORMANCE_DELIVERY_DIR,{runId,scenarioId,buildId,
            captureWindowId:'startup',frozen:receipt.graphStatus==='completed',effectivePolicy:request.collectionPolicy});
        }
        await writeFile(path.join(call.dir,'dev-build-status.json'),JSON.stringify({
          runId:request.runId,scenarioId,operationId:call.id,status:receipt?.graphStatus??'unobserved',
          missingReason:receipt?.graphStatus==='completed'?null:receipt?.graphStatus==='failed'?'dev-main-build-failed':'first-dev-main-build-did-not-close',
          scope:'development main Vite transform graph and first OS sample of its host PID',
          sourceReport:scenarioId+'/report.json',packageIncluded:false,
        }),{flag:'wx'});
      }
    }
  });
}
