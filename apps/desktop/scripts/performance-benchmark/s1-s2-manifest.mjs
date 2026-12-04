import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { summarize } from './turn-reply-receipts.mjs';

const bench = 'apps/desktop/scripts/performance-benchmark/';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const raw = path.resolve(repo,'../../outputs/cindy-performance-benchmark');
const otel = path.resolve(repo,'../../outputs/cindy-otel');
const engines = ['claude-code','codex','pi'];
const outcomes = ['success','failed','cancelled'];
const states = ['fresh','existing'];
const sha = data => createHash('sha256').update(data).digest('hex');
const probes = {
  A1:['full-desktop-startup.mjs','startup-package-identity.mjs','startup-document-timings.mjs','vite-entry-stages.mjs'],
  A2:['plugin-load.ts'],
  A3:['a3-pi-http-phases.mjs','../a3-mcp-init-receipts.mjs'],
  A4:['../../src/main/maker-host/__tests__/a4ProviderReadiness.test.ts'],
  B1:['observe-desktop-reply-attempt.mjs','foreground-turn-reply.mjs','turn-reply-receipts.mjs'],
  B2:['foreground-turn-reply.mjs','reply-commit-cadence.mjs','turn-reply-receipts.mjs'],
  B3:['turn-reply-receipts.mjs','terminal-row-receipt.mjs','terminal-row-controls.mjs','run-native-turn-reply.mjs'], B4:['turn-reply-receipts.mjs'],
  G1:['run-companion.mjs','companion-scenarios.mjs'], G2:['observe-desktop-reply-attempt.mjs','reply-element-presentation.mjs'],
  G3:['run-markdown.mjs'], G4:['run-composer-input.mjs','composer-input-stages.mjs','composer-composition.mjs'],
};
// Templates describe handoff points. Dry-run never invokes these commands.
const workflow = {
  S1:[
    {step:'boot-pair',metrics:['A1'],entry:'full-desktop-startup.mjs',
      freshArgs:['--profile','fresh','--sandbox','{isolatedSandbox}','--hardware-id','{hardwareId}','--out','{freshOut}'],
      existingArgs:['--profile','existing','--sandbox','{sameSandbox}','--source','{freshOut}/report.json','--hardware-id','{hardwareId}','--out','{existingOut}'],
      outputs:['report.json','startup-lines.log','source-before.json','source-after.json'],
      join:'verify same baseline sandbox/build and distinct process creation; preserve partial/cleanup verdict'},
    {step:'startup-document',metrics:['A1'],entry:'startup-document-timings.mjs',api:'readBoundStartupDocument or readStartupDocumentOverCdp',
      join:'same launcher Main PID, target and loader; enable optional Vite stream/Chromium trace before entry requests'},
    {step:'lazy-preparation',metrics:['A2','A3','A4'],
      join:'retain one parent run ID and independent component operation IDs; mark each untriggered path null even if Desktop is ready',
      operations:[
        {metric:'A2',entry:'plugin-load.ts',standalone:['pnpm','exec','tsx','{entry}','smoke','{browser}','{pluginOut}'],scope:'synthetic runtime'},
        {metric:'A3',entry:'a3-pi-http-phases.mjs',standalone:['pnpm','exec','tsx','{entry}','{newJson}'],scope:'Pi-generated loopback client'},
        {metric:'A4',entry:'a4ProviderReadiness.test.ts',standalone:['pnpm','--dir','apps/desktop','exec','vitest','run','src/main/maker-host/__tests__/a4ProviderReadiness.test.ts'],
          env:{CINDY_A4_JSON:'{newAbsolutePrefix}'},scope:'injected storage, registry and loopback settings fetch'}]},
  ],
  S2:[
    {step:'register',metrics:['B1','B2','B3','B4','G2'],input:'one S2Attempts row per intended case; never replace intended with observed',
      ordering:'for an existing session condition create a separate matched baseline for that engine/case; precondition failure stays not-started'},
    {step:'record',metrics:['B1','B2','B3','B4','G2'],entry:'observe-desktop-reply-attempt.mjs',api:'prepareDesktopReplyAttempt',
      sequence:['start isolated recording','arm probe for created session and engine','dispatch fixed workload and record dispatch success',
        'apply configured terminal control','finish renderer receipt','stop and export report and OTLP; hash both'],
      join:'keep same observationKey, reportId, traceId and turnSpanId; preserve UI failure when stopping the recording'},
    {step:'classify',metrics:['B1','B2','B3','B4','G2'],entry:'turn-reply-receipts.mjs',api:'bindIsolatedRecording + summarize',
      offline:['node','{entry}','{dispatchedAttemptsJson}','{newSummaryJson}'],
      denominator:'count each actual dispatch once by engine, retain missing terminal as unknown, missing measurements as null; report planned/unstarted separately'},
    {step:'fixed-ui-fixtures',metrics:['G1','G3','G4'],scope:'independent synthetic UI fixtures; never join them to engine task.turn',
      operations:[
        {metric:'G1',entry:'run-companion.mjs',args:['--scenario','companion-scroll','--history-rows','3000','--hardware-id','{hardwareId}','--out','{newDir}']},
        {metric:'G3',entry:'run-markdown.mjs',args:['--browser','{browser}','--hardware-id','{hardwareId}','--out','{newDir}']},
        {metric:'G4',entry:'run-composer-input.mjs',args:['--input','composition','--browser','{browser}','--hardware-id','{hardwareId}','--out','{newDir}']}]},
  ],
};
const conditions = {
  S1:{
    A1:{identity:'mainPid + rendererPid/targetId + document loader; revision/source or exe/asar SHA',
      cold:'new isolated profile',hot:'restart the same baseline profile in a new process',unknown:['osColdDisk','moduleEvaluationWithoutIdentity']},
    A2:{identity:'recording + anonymous attempt span + direct child stages',cold:'first sandbox/entry load',
      hot:'reuse the same running plugin; no new load expected',unknown:['pluginBusinessReady']},
    A3:{identity:'recording + scoped client/process + JSON-RPC ID',cold:'new MCP client/process',
      hot:'list/call on same initialized client',unknown:['remoteHandshakeWithoutReceipt','socketReuseWithoutIdentity']},
    A4:{identity:'isolated account state + endpoint scope + socket/operation within run',
      cold:'empty OAuth state cache, empty registry LKG or new socket (separate paths)',
      hot:'same OAuth key, populated registry or same socket; classify origin independently',
      unknown:['realCredentialRead','providerInferenceReady','remoteTlsWithoutTrace']},
  },
  S2:{taskIdentity:'created session engine + attempt + observationKey + stopped reportId + traceId + nearest turnSpanId; exact persistId/DOM element for UI',
    recording:'one controlled task per isolated recording for automatic binding; missing/ambiguous receipts stay null',
    promptTemplate:'Reply with {randomMarker} in the first paragraph, then the fixed numbered workload.',
    terminalControls:{success:'allow normal completion',failed:'controlled terminal failure on an isolated endpoint; label injected failures',
      cancelled:'issue cancel after a confirmed dispatch; use observed cancelled flag for classification'},
    unobservable:['modelTokenRateWithoutUsage','nativeScreenScanout','finalUiCommitWithoutReceipt','perTurnCpuWithoutOwnership'],
    fixtures:{G1:'offscreen 3000 history rows × 24 scroll steps',G2:'same reply row, browser Element Timing plus native focus/visibility samples',
      G3:'code 30/200/800 lines; table 10/80/300 rows; Mermaid 8/32/80 edges',
      G4:'same editor and attempt, keyboard or CDP preedit/replacement; Shift/no-input negative controls'}},
};
export function planAttempts(sessionConditions=['fresh']) {
  assert(sessionConditions.length && new Set(sessionConditions).size === sessionConditions.length &&
    sessionConditions.every(s=>states.includes(s)));
  const rows=[];
  for(const engine of engines) for(const condition of sessionConditions) for(const intended of outcomes)
    rows.push({attempt:rows.length+1,engine,sessionCondition:condition,intended,execution:'not-started',
      baselineKey:engine+'/'+intended,reportId:null,traceId:null,turnSpanId:null,observationKey:null,file:null,
      rawSha256:null,otelSha256:null,rendererReceiptSha256:null,observedTerminal:null});
  return rows;
}
async function build(sessionConditions) {
  const entries={},evidence=[],issues=[];
  async function inspect(key,file,expected=null) {
    try {
      const bytes=await readFile(file);
      const hash=sha(bytes);
      if(expected && hash!==expected) issues.push({key,reason:'prior-sha-mismatch'});
      return {key,sha256:hash,bytes:bytes.length,priorSha256:expected,status:expected && hash!==expected?'mismatch':'available'};
    } catch(error) {
      issues.push({key,reason:error.code==='ENOENT'?'missing':'read-error'});
      return {key,sha256:null,bytes:null,priorSha256:expected,status:'unavailable'};
    }
  }
  entries[bench+'s1-s2-manifest.mjs']=await inspect(bench+'s1-s2-manifest.mjs',fileURLToPath(import.meta.url));
  for(const paths of Object.values(probes)) for(const p of paths) {
    const key=path.posix.normalize(bench+p);
    if(!entries[key]) entries[key]=await inspect(key,path.join(repo,key));
  }
  const metrics={};
  for(const [metric,paths] of Object.entries(probes))
    metrics[metric]={scenario:metric.startsWith('A')?'S1':'S2',entries:paths.map(p=>path.posix.normalize(bench+p)),evidence:[]};
  async function add(ids,key,scope,expected=null,file=path.join(raw,key)) {
    const record=await inspect(key,file,expected);
    assert(!evidence.some(e=>e.key===key),'duplicate evidence key');
    evidence.push({...record,scope});
    for(const id of ids) metrics[id].evidence.push(key);
  }
  async function catalog(file) {
    try {return JSON.parse(await readFile(path.join(raw,file),'utf8'));}
    catch {issues.push({key:file,reason:'catalog-unavailable'});return null;}
  }
  for(const state of states) for(let i=1;i<=3;i++)
    await add(['A1'],`full-desktop-${state}-p1p4-f${i}-20261123/report.json`,'historical-desktop-hidden-mock');
  for(const key of ['a1-vite-entry-smoke-06.json','a1-bound-native-smoke-02.json','a1-existing-package-identity-01.json'])
    await add(['A1'],key,'diagnostic');
  const pluginDir='abg-a2-formal-20261123/';
  const plugin=await catalog(pluginDir+'privacy-verification.json');
  for(const run of ['warmup','run1','run2','run3'])
    await add(['A2'],pluginDir+run+'.json',run==='warmup'?'historical-fixture-warmup':'historical-plugin-fixture',plugin?.rawSha256?.[run]);
  await add(['A2'],pluginDir+'privacy-verification.json','prior-checksum-catalog');
  await add(['A3'],'a3-init-receipts-01.json','prior-checksum-catalog');
  const mcp=await catalog('a3-init-receipts-01.json');
  for(let i=0;i<4;i++) for(const [dir,alias,rel] of [
    ['cde-stdio-formal-20261123','stdio',`run-${i}/sample.json`],
    ['p6-mcp-30ms-4calls-formal-20261123','http',`${i?'run-'+i:'warmup'}/report.json`]]) {
    await add(['A3'],dir+'/'+rel,i?'historical-transport-fixture':'historical-fixture-warmup',mcp?.inputHashes?.[alias+'/'+rel]);
  }
  await add(['A3'],'a3-pi-http-phases-smoke-01.json','diagnostic');
  for(const engine of engines) await add(['A4'],`a4-provider-source-v1/smoke-03.${engine}.json`,'normalized-engine-parameter-fixture');
  await add(['B1','B3','B4'],'b4-direct-stages-history-02.json','historical-reconciliation');
  const b4=await catalog('b4-direct-stages-history-02.json');
  await add(['B2','G2'],'abg-commit-cadence-20261123.json','prior-checksum-catalog');
  const stream=await catalog('abg-commit-cadence-20261123.json');
  async function sourceIndex(name) {
    try{return JSON.parse(await readFile(path.join(otel,name),'utf8'));}
    catch {issues.push({key:name,reason:'archived-index-unavailable'});return null;}
  }
  const terminals=await sourceIndex('p2-terminal-dom-live-r3-20261123.json');
  const pairs=await sourceIndex('reply-stream-three-pairs-final-20261123.json');
  async function archived(ids,id,file,expected) {
    if(!/^CN-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(id) || !file || !expected ||
       path.basename(file)!=='report.json' || path.basename(path.dirname(file))!==id) {
      issues.push({key:id,reason:'missing-archive-binding'});return;
    }
    await add(ids,'archived/'+id+'/report.json','historical-codex',expected,file);
  }
  for(const [i,r] of (b4?.rows ?? []).entries()) {
    const f=terminals?.scenarios.find(s=>s.stop?.reportId===r.reportId)?.trace?.reportFile ??
      (process.env.CINDY_ARCHIVED_REPORTS ? path.join(process.env.CINDY_ARCHIVED_REPORTS,r.reportId,'report.json') : null);
    await archived(['B1','B3','B4'],r.reportId,f,b4.reportSha256[i]);
  }
  for(const r of stream?.rows ?? []) {
    const round=pairs?.pairs.flatMap(p=>p.rounds).find(s=>s.start?.reportId===r.reportId);
    await archived(['B2','G2'],r.reportId,round?.rawReport,r.sourceSha256);
  }
  await add(['B1','B2','G2'],'b1-b3-g2-b2-cadence-smoke-01.json','normalized-renderer-fixture');
  await add(['B1','G2'],'s2-native-foreground-smoke-01.json','native-foreground-normalized-renderer');
  await add(['B3'],'s2-terminal-row-smoke-01.json','rejected-final-row-diagnostic');
  await add(['B3'],'s2-terminal-row-smoke-02.json','native-final-row-positive-and-negative-controls');
  await add(['G2'],'b1-b3-g2-native-hidden-smoke-02.json','native-hidden-negative-control');
  await add(['G2'],'g2-element-smoke-02.json','headless-element-timing');
  await add(['G4','A1'],'a1-g4-document-input-smoke-05.json','diagnostic');
  for(let i=1;i<=3;i++) {
    await add(['G1'],`abg-g1-3000-r2-20261123/companion-scroll-${i}/report.json`,'historical-offscreen-scroll');
    for(const dir of ['composer-input-g4-formal-20261123','abg-g4-composition-r5-20261123'])
      await add(['G4'],`${dir}/sample${i}/report.json`,'historical-headless-input');
    for(const [kind,sizes] of [['code',[30,200,800]],['table',[10,80,300]],['mermaid',[8,32,80]]])
      for(const size of sizes) await add(['G3'],`markdown-render-g3-20261123-1421-shell/${kind}-${size}-${i}/report.json`,'historical-headless-markdown');
  }
  const attempts=planAttempts(sessionConditions);
  // Exercise the actual consumer with one submitted-but-unreported control per engine.
  // Unstarted plan rows are never fed to the observed denominator.
  const checks=engines.map((engine,i)=>({attempt:i+1,engine,reportId:null,traceId:null,turnSpanId:null}));
  const nullControl=summarize(checks,checks.map(()=>null));
  assert(nullControl.rows.every(r=>r.terminal==='unknown' && r.turnToTerminalMs===null && r.streamCadence===null));
  return {schemaVersion:1,mode:'dry-run',measurementUnit:'ms unless named otherwise',metrics,conditions,workflow,
    S1Profiles:states.map(profile=>({profile,pairedBaseline:'same-isolated-profile',started:false,processId:null,
      targetId:null,pluginTriggered:null,mcpTriggered:null,providerTriggered:null,rawSha256:null})),
    S2Attempts:attempts,denominators:{planned:attempts.length,started:0,success:0,failed:0,cancelled:0,unknown:0},
    externalConditions:{fullDesktopLazy:'verified isolated Desktop build/profile; explicitly trigger installed synthetic plugin, MCP and provider paths',
      liveModel:'authorized isolated signed-in session and configured engine/provider; verified foreground and native focus for presentation',
      packaged:'identified build provenance + hashes of actual executable and ASAR',unavailable:'record not-started while preconditions are missing; after dispatch missing reports are unknown'},
    diagnostics:{missingReportControls:nullControl.counts},entryFiles:Object.values(entries),evidence,issues,
    integrity:{algorithm:'SHA-256 of bytes',scope:'current entry files and preserved evidence, not a reconstructed historical checkout',
      checkedAgainstPrior:evidence.filter(item=>item.priorSha256 && item.status==='available').length},
    status:issues.length?'partial':'ready-for-coordinator-review'};
}
if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const [mode,out,conditionArg='fresh',...extra]=process.argv.slice(2);
  assert(['--dry-run','--verify'].includes(mode) && out && !extra.length,'usage: --dry-run NEW.json [fresh|fresh,existing] or --verify EXISTING.json');
  const prior=mode==='--verify'?JSON.parse(await readFile(out,'utf8')):null;
  const sessionConditions=prior?[...new Set(prior.S2Attempts.map(row=>row.sessionCondition))]:conditionArg.split(',');
  const manifest=await build(sessionConditions);
  if(prior) {
    assert.equal(sha(JSON.stringify(manifest)),sha(JSON.stringify(prior)),'Manifest or its evidence/entry files changed');
    assert.equal(manifest.issues.length,0,'Manifest contains unresolved local evidence');
    console.log('S1_S2_MANIFEST_VERIFIED');
  } else {
  await writeFile(out,JSON.stringify(manifest,null,2),{flag:'wx'});
  console.log(JSON.stringify({status:manifest.status,metrics:Object.keys(manifest.metrics).length,
    evidence:manifest.evidence.length,planned:manifest.S2Attempts.length,issues:manifest.issues}));
  if(manifest.issues.length) process.exitCode=1;
  }
}
