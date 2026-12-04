import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdir, appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildObservationPlugin } from './build-observation.mjs';
import { createPerformanceSdk, resolveCollectionPolicy, collectionEnabled } from '../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
import { performanceCatalog } from '../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
const require=createRequire(new URL('../../package.json',import.meta.url));
/** Opt-in real Forge/Vite config hook. Every config invocation owns its file;
 * counts are transform calls/source bytes, not unique modules across bundles. */
export function configuredViteObservationPlugin(scope,environment=process.env) {
  const out=environment.CINDY_BUILD_OBSERVATION_DIR;
  if(!out)return null;
  if(!['main','renderer'].includes(scope)||!path.isAbsolute(out))throw Error('Invalid build observation scope/directory');
  const policy=resolveCollectionPolicy({defaultEnabled:true,environment});
  if(!collectionEnabled(policy,{capability:'D14',module:'build.vite'}))return null;
  const instance=randomUUID(),operationId=randomUUID(),runId=environment.CINDY_BUILD_OBSERVATION_RUN_ID??randomUUID();
  const anchor={unixMs:Date.now(),monotonicMs:performance.now(),uncertaintyMs:null};
  const file=path.join(out,`vite-${scope}-${instance}.jsonl`);
  let sequence=0,writes=mkdir(out,{recursive:true});
  const sdk=createPerformanceSdk({catalog:performanceCatalog,policy,sink:event=>{
    writes=writes.then(()=>appendFile(file,JSON.stringify(event)+'\n'));writes.catch(()=>{});
  }});
  const hooks=buildObservationPlugin(data=>sdk.emit('vite.'+data.stage,()=>({
    schemaVersion:'collection-v1',eventName:'vite.'+data.stage,capability:'D14',source:'vite-plugin',
    processInstanceId:instance,processRole:'build',clockDomain:instance,monotonicMs:data.monotonicMs,wallClockAnchor:anchor,
    runId,operationId,sequenceScope:instance,sequence:++sequence,platform:process.platform,route:`forge-${scope}-build`,attributes:{phase:data.stage},
    measurements:[{name:'modules',value:data.modules,unit:'count',status:'collected'},
      {name:'moduleSourceBytes',value:data.moduleBytes,unit:'bytes',status:'collected'}],quality:{status:'collected',tier:'real-path'},
  })));
  return {...hooks,apply:'build',async closeBundle(){
    hooks.closeBundle();await writes;
    await writeFile(path.join(out,`vite-${scope}-${instance}-manifest.json`),JSON.stringify({
      schemaVersion:'collection-v1',collectorId:`forge-vite-${scope}`,processInstanceId:instance,runId,
      file:path.basename(file),platform:process.platform,sdkDiagnostics:sdk.diagnostics(),effectivePolicy:policy,
      scope:`actual Forge ${scope} config; other worker configs not included`,counts:'transform-invocations-and-input-utf8-bytes',
    }),{flag:'wx'});
  }};
}
/** Isolated entry for module/stage observation, usable with a real project input. */
export async function observeViteBuild({entry,out,runId=randomUUID(),collectionConfig,environment=process.env}) {
  await mkdir(out,{recursive:true});const {build}=await import(pathToFileURL(require.resolve('vite')).href);
  const policy=resolveCollectionPolicy({defaultEnabled:true,host:collectionConfig,environment});
  const enabled=collectionEnabled(policy,{capability:'D14',module:'build.vite'});
  const instance=randomUUID(),operationId=randomUUID(),anchor={unixMs:Date.now(),monotonicMs:performance.now(),uncertaintyMs:null};
  let writes=Promise.resolve(),sequence=0;
  const sdk=createPerformanceSdk({catalog:performanceCatalog,policy,sink:event=>{writes=writes.then(()=>appendFile(path.join(out,'vite-observations.jsonl'),JSON.stringify(event)+'\n'));}});
  const plugin=buildObservationPlugin(data=>{
    sdk.emit('vite.'+data.stage,()=>({schemaVersion:'collection-v1',eventName:'vite.'+data.stage,capability:'D14',source:'vite-plugin',
      processInstanceId:instance,processRole:'build',clockDomain:instance,monotonicMs:data.monotonicMs,wallClockAnchor:anchor,
      runId,operationId,sequenceScope:instance,sequence:++sequence,platform:process.platform,route:'development-build',attributes:{phase:data.stage},
      measurements:[{name:'modules',value:data.modules,unit:'count',status:'collected'},{name:'moduleSourceBytes',value:data.moduleBytes,unit:'bytes',status:'collected'}],
      quality:{status:'collected',tier:'real-path'}}));
  });
  try {await build({configFile:false,logLevel:'silent',plugins:enabled?[plugin]:[],build:{emptyOutDir:false,outDir:path.join(out,'bundle'),lib:{entry:path.resolve(entry),formats:['es'],fileName:'observed'},minify:false}});}
  finally {await writes;
    if(policy.enabled)await writeFile(path.join(out,'collector-manifest.json'),JSON.stringify({schemaVersion:'collection-v1',collectorId:'vite-plugin',processInstanceId:instance,runId,platform:process.platform,packageIncluded:false,effectivePolicy:policy,sdkDiagnostics:sdk.diagnostics(),capabilities:[{capability:'D14',supported:true}]}));
  }
  return {runId,operationId,file:enabled?path.join(out,'vite-observations.jsonl'):null,disabled:!enabled,effectivePolicy:policy,tier:'real-path',scope:'isolated-vite-build',fullDesktopBuild:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const [entry,out]=process.argv.slice(2);if(!entry||!out)throw Error('Usage: build-observation-vite.mjs ENTRY OUTPUT');
  observeViteBuild({entry,out:path.resolve(out)})
    .then(result=>console.log(JSON.stringify(result,null,2)))
    .catch(error=>{console.error(error);process.exitCode=1;});
}
