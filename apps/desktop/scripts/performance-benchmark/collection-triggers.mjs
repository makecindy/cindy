import { readFile,writeFile,mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

// Bounded component loads are not substitutes for the issue's client/platform trigger.
export const triggerAdapters={
  D01:{driver:'memory',scope:'Node controlled allocation',limit:'8 MiB JS + 8 MiB native; no soak',requires:'Full client 8/24/72h, activity/idle/close and macOS require dedicated runtime window'},
  D02:{driver:'lifecycle',scope:'owned Node child lifecycle',limit:'3 child exits',requires:'Three native engines 20–100 normal/cancel/reconnect cycles require candidate runtime'},
  D03:{driver:'schema',scope:'production MCP discovery output-schema compiler',limit:'existing isolated structured-driver-error test, one production getValidator call',requires:'Large-schema scaling and real composer/input/IME/GC join require client UI'},
  D04:{driver:null,requires:'macOS native menubar hide/show/unchanged setter and Windows polling UI; needs running candidate with native host'},
  D05:{driver:'database',scope:'production WorkerThreadTransport and file worker SQLite with synthetic schema',limit:'191/500/1000 sessions and140k messages; on/off, queued page, failure',requires:'Actual client messages.list/view schema/renderer scale still requires prepared client database; synthetic page is not that receipt'},
  D06:{driver:'outbound',scope:'production createOutboundTransport direct/proxy and local receiver',limit:'20 observed requests +2 disabled controls; bounded31 images, failure/cancel/recovery',requires:'Native host/SDK retry attempts and UI gateway require full runtime; driver recovery is not SDK retry'},
  D07:{driver:'queue',scope:'production async queue synthetic ingress',limit:'20,000 items; clear and end',requires:'Native message_update/reconnect/terminal stream receipts require SDK/client'},
  D08:{driver:'outbound',scope:'production outbound body bytes versus local receiver',limit:'31 valid generated PNGs each 1–4MiB; same shared direct/proxy workload as D06',requires:'Actual attachment/downscale/Pi native direct route requires candidate; generated images are not user attachments'},
  D09:{driver:'prompt',scope:'production request structure observer',limit:'group sizes 1/10/100; A-B-A',requires:'Real skill/roster assembly and provider cache hit require native source provenance/server receipt'},
  D10:{driver:'reasoning',scope:'production outgoing request observer',limit:'default/explicit off/low/high',requires:'Actual provider reasoning behavior/fallback require provider request receipts'},
  D11:{driver:'markdown',scope:'production StreamingMarkdownChunk and continuous collection entry',limit:'existing jsdom render/chunk and stale-row identity tests',requires:'Actual renderer stream/layout/scroll needs candidate CDP; jsdom cannot prove compositor/layout timing; frozen suite scenes now integrated'},
  D12:{driver:'files',scope:'production snapshot scan and isolated Git invocation',limit:'existing 0/1000/10000 untracked files, unchanged repeat and failed Git harness',requires:'Cold-warm skill source attribution and all-engine tools still require runtime'},
  D13:{driver:null,requires:'iOS/Android installed native module/device plus thousands-message/scroll workflow; Windows cannot supply native device proof'},
  D14:{driver:'build',scope:'real isolated Vite module build',limit:'shared observation contract entry, module transform and bundle stages',requires:'Forge/Swift full build, settings prewarm and restart descendant scenarios require toolchain/runtime'},
  D15:{driver:'integrity',scope:'production observation scanner negative controls',limit:'4 deliberately malformed/missing records',requires:'Full runtime drop/eviction and cross-process clock calibration receipts remain separate'}
};
export async function triggerPlan(issues){
  const registry=JSON.parse(await readFile(new URL('./collection-scenarios.json',import.meta.url),'utf8'));
  if(issues?.some(id=>!registry.issues.some(r=>r.issue===id)))throw Error('Unknown issue');
  const client={D01:['memory'],D02:['lifecycle','cancel'],D03:['blank-input'],D04:['menubar'],D05:['messages','buddy-preview','task-create'],D06:['cancel'],D07:['cancel'],D08:['messages'],D09:['task-create'],D10:['cancel'],D11:['messages','memory'],D12:['buddy-preview'],D14:['settings-prewarm']};
  return registry.issues.filter(r=>!issues||issues.includes(r.issue)).map(r=>({...r,
    executable:r.capabilities.map(capability=>({capability,...triggerAdapters[capability],
      clientDrivers:client[capability]??[],clientCommand:client[capability]?'node --import tsx apps/desktop/scripts/performance-benchmark/suite.mjs collection-client --config ISOLATED_CANDIDATE_CONFIG --out NEW_DIRECTORY':null,
      clientBoundary:'Actual client driver is implemented; needs accepted anonymous profile + rebuilt candidate capability. Driver completion is not proof of every original issue condition.',
      buildCommands:capability==='D14'?['forge-package','forge-make','forge-cancel','forge-restart','swift'].map(driver=>'node --import tsx apps/desktop/scripts/performance-benchmark/suite.mjs collection-build --driver '+driver+' --out NEW_DIRECTORY'):capability==='D04'?['collection-build --driver native-menubar --out NEW_DIRECTORY']:[]})),
    command:`node --import tsx apps/desktop/scripts/performance-benchmark/collection-triggers.mjs --issues ${r.issue} --out NEW_DIRECTORY`,
    clientTriggerStatus:'not-verified'}));
}
export async function executeTriggers({out,issues,drivers}){
  const plan=await triggerPlan(issues);await mkdir(out,{recursive:false});
  const runId=randomUUID(),records=[],runs=[];
  const {configureEngineObservation}=await import('../../../../packages/maker-core/src/observability.ts');
  const {runTriggerLoad}=await import('./collection-trigger-loads.mjs');
  const selected=[...new Set(plan.flatMap(r=>r.executable.map(a=>a.driver).filter(Boolean)))].filter(d=>!drivers||drivers.includes(d));
  for(const driver of selected){
    const paired=[];
    for(const enabled of [false,true]){
      const beforeCpu=process.cpuUsage(),started=performance.now(),first=records.length;
      const dispose=configureEngineObservation(enabled?{sink:e=>records.push(e),processInstanceId:'trigger-'+runId,runId,scenarioId:driver,tier:'fixture'}:undefined);
      try{const result=await runTriggerLoad(driver,{out,runId,enabled});const cpu=process.cpuUsage(beforeCpu);paired.push({enabled,result,wallMs:performance.now()-started,cpuUs:cpu.user+cpu.system,observationRecords:records.length-first});}
      catch(error){paired.push({enabled,status:'failed',reason:error.message});}
      finally{dispose();}
    }
    runs.push({driver,paired,tier:'component-controlled-load',comparison:'descriptive-on-off; single samples not overhead estimator'});
  }
  await writeFile(path.join(out,'trigger-observations.jsonl'),records.map(JSON.stringify).join('\n')+'\n',{flag:'wx'});
  const receipts=plan.map(row=>({issue:row.issue,clientTriggered:false,clientTriggerStatus:'not-verified',
    components:row.executable.map(adapter=>({ ...adapter,execution:adapter.driver?runs.find(r=>r.driver===adapter.driver)??{status:'not-selected'}:{status:'requires-platform-or-runtime'},
      triggerEvidence:adapter.driver&&runs.some(r=>r.driver===adapter.driver)?'trigger-runs.json':null})),
    missingReason:'Bounded component evidence does not prove historical client issue trigger'}));
  await writeFile(path.join(out,'trigger-runs.json'),JSON.stringify({runId,runs},null,2),{flag:'wx'});
  await writeFile(path.join(out,'issue-trigger-receipts.json'),JSON.stringify({runId,issues:receipts},null,2),{flag:'wx'});
  const failures=runs.flatMap(r=>r.paired.filter(p=>p.status==='failed').map(p=>({driver:r.driver,enabled:p.enabled,reason:p.reason})));
  return {runId,issues:receipts.length,drivers:runs.length,records:records.length,failures,exitCode:failures.length?1:0};
}
export async function triggerMain(args){
  const get=key=>args[args.indexOf(key)+1];
  if(!args.includes('--out'))throw Error('Expected --out NEW_DIRECTORY');
  const issues=args.includes('--issues')?get('--issues').split(',').map(Number):undefined;
  if(args.includes('--plan')){const plan=await triggerPlan(issues);await writeFile(path.resolve(get('--out')),JSON.stringify(plan,null,2),{flag:'wx'});return {out:path.resolve(get('--out')),issues:plan.length,exitCode:0};}
  else return executeTriggers({out:path.resolve(get('--out')),issues,drivers:args.includes('--drivers')?get('--drivers').split(','):undefined});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){const result=await triggerMain(process.argv.slice(2));console.log(JSON.stringify(result));process.exitCode=result.exitCode??0;}
