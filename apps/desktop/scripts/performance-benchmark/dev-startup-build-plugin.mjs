import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildObservationPlugin, processSnapshot } from './build-observation.mjs';
import { createPerformanceSdk, collectionMeasurement, collectionEnabled } from '../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
import { performanceCatalog } from '../../../../packages/maker-shared/src/performance/generated/catalog.mjs';

// Only the first transform graph of the suite-owned Windows main-process dev build.
// Rollup watch can rebuild in this process. A long-lived renderer dev server has no equivalent bundle.
export function devStartupBuildPlugin(environment=process.env) {
  const file = environment.CINDY_DEV_STARTUP_BUILD_REQUEST;
  if (!file || process.platform!=='win32' || environment.CINDY_SUITE_SCENE!=='dev-startup' ||
    environment.XDT_PERF_HIDDEN_MAIN_WINDOW!=='1' || environment.CINDY_PERFORMANCE_COLLECTION==='0') return null;
  const directory = path.dirname(file);
  if (!path.isAbsolute(file) || path.basename(file)!=='request.json' ||
    path.basename(path.dirname(directory))!=='.collection-staging') throw Error('Invalid dev build request path');
  const request = JSON.parse(readFileSync(file,'utf8'));
  const {runId,scenarioId,buildId,launchCallId:operationId,collectionPolicy:policy} = request;
  if (runId!==environment.CINDY_SUITE_RUN_ID || scenarioId!=='dev-startup' ||
    buildId!==environment.CINDY_PERFORMANCE_BUILD_ID || operationId!==path.basename(directory) ||
    !/^[a-f0-9-]{36}$/.test(operationId)) throw Error('Dev build request identity mismatch');
  const countModules = collectionEnabled(policy,{capability:'D14',module:'build.vite'});
  const sampleProcess = collectionEnabled(policy,{capability:'D14',module:'build.process'});
  if (!countModules && !sampleProcess) return null;
  const processInstanceId = randomUUID();
  const wallClockAnchor = {unixMs:Date.now(),monotonicMs:performance.now(),uncertaintyMs:null};
  const source = path.join(directory,'source');
  let sequence=0,writes=Promise.resolve();
  const sdk = createPerformanceSdk({catalog:performanceCatalog,policy,sink:event=>{
    writes=writes.then(()=>appendFile(path.join(source,'window-0.jsonl'),JSON.stringify(event)+'\n'));
    writes.catch(()=>{}); // Freeze checks the original promise.
  }});
  const envelope = (eventName,measurements,attributes,quality={status:'collected',tier:'real-path'})=>({
    schemaVersion:'collection-v1',eventName,capability:'D14',source:'vite-plugin',
    processRole:'build',processInstanceId,clockDomain:processInstanceId,sequenceScope:processInstanceId,
    sequence:++sequence,monotonicMs:performance.now(),wallClockAnchor,runId,scenarioId,buildId,operationId,
    route:'forge-dev-main-build',platform:process.platform,measurements,
    attributes:{...attributes,operationWindowId:'startup',captureWindowId:'startup'},quality});
  const hooks = buildObservationPlugin(({stage,modules,moduleBytes})=>{
    if (!countModules) return;
    if (stage==='build-start') sdk.emit('vite.build-start',()=>envelope('vite.build-start',[],{phase:stage}));
    if (stage==='build-end') sdk.emit('vite.build-end',()=>envelope('vite.build-end',[
      collectionMeasurement('modules',modules,'count'),collectionMeasurement('moduleSourceBytes',moduleBytes,'bytes'),
    ],{phase:stage}));
    if (stage==='build-failed') sdk.emit('vite.build-failed',()=>envelope('vite.build-failed',[],{phase:stage},
      {status:'unavailable',tier:'real-path',missingReason:'dev-build-failed'}));
    if (stage==='close-bundle') sdk.emit('vite.close-bundle',()=>envelope('vite.close-bundle',[],{phase:stage}));
  });
  let started=false,active=false,ended=false,sampling,graphFailed=false,written=false;
  async function manifest(graphStatus){
    const file=path.join(source,'collector-manifest.json');
    await writeFile(file+'.tmp',JSON.stringify({
      schemaVersion:'collection-v1',collectorId:'dev-startup-vite-main',runId,scenarioId,buildId,operationId,
      processInstanceId,pid:process.pid,platform:process.platform,packageIncluded:false,effectivePolicy:policy,
      sdkDiagnostics:sdk.diagnostics(),capabilities:[{capability:'D14',supported:true}],graphStatus,
      moduleCounts:'transform-invocations-and-input-utf8-bytes',
      resourceScope:'first observed Vite host PID snapshot; cumulative process CPU and logical transfers, instantaneous working set',
    }),{flag:'wx'});
    await rename(file+'.tmp',file);
  }
  async function freeze(){
    if(written)return;
    written=true;
    await writes;
    await manifest(graphFailed?'failed':'completed');
  }
  return {name:'cindy-dev-startup-build-observation',apply:'build',
    async buildStart(){
      if (started) return;
      started=true;
      // Exclusive claim also handles a second config process under the same launch.
      try {await mkdir(source);} catch(error){if(error.code==='EEXIST')return;throw error;}
      await manifest('started');
      active=true;hooks.buildStart();
      await writes;
      if (sampleProcess) sampling=processSnapshot(process.pid).then(rows=>{
        const row=rows.find(item=>item.pid===process.pid && item.started);
        if(!row) throw Error('process-unavailable');
        sdk.emit('build.process-start',()=>envelope('build.process-start',[
          collectionMeasurement('cpuCumulative',row.cpuUs,'us'),collectionMeasurement('workingSet',row.rss,'bytes'),
          collectionMeasurement('ioRead',row.readBytes,'bytes'),collectionMeasurement('ioWrite',row.writeBytes,'bytes'),
        ],{pid:row.pid,parentPid:row.ppid,processStart:row.started,observedProcessInstanceId:row.pid+':'+row.started,
          ioAccounting:'process-transfer',tool:'forge-vite-main'}));
      }).catch(()=>sdk.emit('build.sampling-unavailable',()=>envelope('build.sampling-unavailable',[],{tool:'forge-vite-main',reason:'process-probe-failed'},
        {status:'unavailable',tier:'real-path',missingReason:'process-probe-failed'})));
    },
    transform(code){ if(active && countModules)hooks.transform(code);return null; },
    async buildEnd(error){
      if (!active) return;
      active=false;ended=true;hooks.buildEnd(error);await sampling;
      if(error){ graphFailed=true; await freeze(); }
    },
    renderError(){ if(active || ended)graphFailed=true; },
    async closeBundle(){
      if (!ended || written) return;
      hooks.closeBundle();
      await freeze();
    },
  };
}
