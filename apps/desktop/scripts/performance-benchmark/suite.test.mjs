import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { portFromProfile, readCandidateBuild } from './suite-package.mjs';
import path from 'node:path';
import test from 'node:test';
import {readPreparedProfile} from './package-startup-prepared.mjs';
import { execute, main, plan, driverIdentity, suiteAcceptance } from './suite.mjs';
import { catalog } from './report-catalog.mjs';

test('required acceptance distinguishes deferred, absent-at-samples and source-qualified fields', () => {
  const accept = (id, slot) => suiteAcceptance({acceptancePolicy:'suite-required-v2',requested:[id],metrics:[{id}],
    scenarios:[{id:'owner',metrics:[id],status:'collected',...slot}]});
  const io = accept('H6',{observed:['H6.logical'],eligibleObserved:['H6.logical']});
  assert.equal(io.passed,true);
  assert.deepEqual(io.requiredMetricResults[0],{id:'H6',status:'partial',exemptions:[{id:'H6.physical',status:'deferred'}]});
  const cpus = catalog.find(g=>g.id==='H2').metrics.map(m=>m.id).filter(id=>id!=='H2.other');
  assert.equal(accept('H2',{observed:cpus,eligibleObserved:cpus}).passed,false);
  assert.equal(accept('H2',{observed:cpus,eligibleObserved:cpus,conditionAbsent:['H2.other']}).passed,true);
  const b3 = catalog.find(g=>g.id==='B3').metrics.map(m=>m.id);
  const hash='f'.repeat(64), source='renderer-final-layout';
  const slot = {observed:b3,eligibleObserved:b3.filter(id=>id!=='B3.layout'),
    registeredFields:[{id:'B3.layout',sceneId:source,sha256:hash}],
    artifacts:[{sha256:hash,specialist:{id:source}}]};
  assert.equal(accept('B3',slot).passed,true);
  assert.equal(accept('B3',{...slot,artifacts:[]}).passed,false);
  assert.equal(accept('B3',{...slot,registeredFields:[{...slot.registeredFields[0],sceneId:'unknown'}]}).passed,false);
});

test('default account plan runs local endpoints once under their physical owner',async()=>{
  const all=await main(['list','--account-profile','fresh']);
  const nested=all.scenes.flatMap(s=>(s.supplements??[]).map(p=>[s.id,p.id]));
  assert.equal(nested.length,new Set(nested.map(row=>row[1])).size);
  assert(nested.some(([owner,id])=>owner==='pi-growth' && id==='sdk-preparation'));
  assert(nested.some(([owner,id])=>owner==='package-reply' && id==='renderer-final-layout'));
  assert(nested.some(([owner,id])=>owner==='native-compaction' && id==='sdk-summary-http'));
  for (const excluded of ['native-reconstruction','ssh-recovery']) assert(!nested.some(([,id])=>id===excluded));
  const one=await main(['list','--account-profile','fresh','--physical-scene','pi-growth']);
  assert.deepEqual(one.scenes[0],all.scenes.find(s=>s.id==='pi-growth'));
  assert(one.scenes[0].dependencies.includes('sdk'));
});

// A validated contract has zero quantitative rows. It can finish its own task,
// but only a separate measured scene can provide the shared group's data.
test('required group is complete only with verified contract and independent quantitative evidence', () => {
  const group = catalog.find(g => g.id === 'D1');
  const fields = [...group.metrics.map(m => m.id), ...group.references];
  const measured = {id:'tool-result-restore', metrics:['D1'], status:'collected', observed:fields, eligibleObserved:fields};
  const contract = {id:'tool-identity-contracts', metrics:['D1'], status:'validated-contract', executed:true,
    acceptance:{kind:'functional-contract', checks:7},
    artifacts:[{file:'tool-identity-contracts/report.json', sha256:'a'.repeat(64),adapter:'functional-contract',applicableRows:0}]};
  const check = slots => suiteAcceptance({acceptancePolicy:'suite-required-v2', requested:['D1'],
    metrics:[{id:'D1'}], scenarios:slots}).status;
  assert.equal(check([measured,contract]), 'passed');
  for (const invalid of [{executed:false},{id:'unknown'},{acceptance:{kind:'functional-contract',checks:0}},
    {artifacts:[]}, {artifacts:[{...contract.artifacts[0],sha256:'bad'}]}]) {
    assert.equal(check([measured,{...contract,...invalid}]), 'incomplete');
  }
  assert.equal(check([{...contract,observed:fields,eligibleObserved:fields}]), 'incomplete');
});

// A physical owner can serve multiple logical scenes, including shared aliases.
// A standalone run must use the same owner contract as its default full run.
test('physical-scene selects exactly one expanded task without dropping shared account observations', async () => {
  const options = ['--account-profile', 'fresh'];
  const full = await main(['list', ...options]);
  assert.ok(full.scenes.find(s => s.id === 'package-reply').experienceIds.includes('renderer-final-layout'));
  for (const scene of full.scenes) {
    const isolated = await main(['list', ...options, '--physical-scene', scene.id]);
    assert.deepEqual(isolated.scenes, [scene]);
    assert.deepEqual(new Set(isolated.requested), new Set(scene.metrics));
  }
  await assert.rejects(main(['list', ...options, '--physical-scene', 'renderer-final-layout']), /Unknown physical scene/);
  await assert.rejects(main(['list', ...options, '--cancel-challenge','sdk-input-accepted-active-v1', '--physical-scene', 'long-scroll']), /requires.*Claude cancel/);
});

test('owned cancellation challenge requires the explicit account Claude cancel scene', async()=>{
  // Public CLI unit: a separate pre-reply condition must remain explicitly
  // selected and cannot leak into other engines or anonymous runs.
  for (const kind of ['owned-tool-wait-v1','sdk-input-accepted-active-v1']) {
  const base=['list','--account-profile','fresh','--cancel-challenge',kind];
  const selected=await main([...base,'--scenes','terminal-claude-code-cancel,claude-fork']);
  assert.deepEqual(selected.scenes.map(s=>s.id),['terminal-claude-code-cancel','claude-fork']);
  await assert.rejects(main([...base,'--scenes','terminal-codex-cancel']),/requires.*Claude cancel/);
  await assert.rejects(main([...base,'--scenes','claude-fork']),/requires.*Claude cancel/);
  await assert.rejects(main(['list','--cancel-challenge',kind,'--scenes','terminal-claude-code-cancel']),/requires.*account-profile/);
  }
  await assert.rejects(main(['list','--account-profile','fresh','--cancel-challenge','unbounded','--scenes','terminal-claude-code-cancel']),/Expected.*owned-tool-wait-v1/);
});

test('driver identity tracks SDK, fixture sources, inherited stubs and the UI harness', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cindy-driver-identity-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const scripts = 'apps/desktop/scripts';
  for (const dir of [scripts + '/performance-benchmark/real-usage/journeys', 'packages/maker-core/scripts/performance']) {
    await mkdir(path.join(tmp, dir), { recursive: true });
  }
  const tracked = ['packages/maker-core/scripts/performance/cde-review-batch.py',
    'apps/desktop/src/main/maker-host/__tests__/a4ProviderReadiness.test.ts',
    'packages/maker-shared/src/performance/generated/sdk.mjs', ...[
    'ui-page/build.mjs', 'ui-page/run.mjs', 'ui-page/electron.cjs', 'ui-page/harness/index.tsx',
    'ui-page/harness/scenario-locale-host.ts', 'fixtures/companion-composer/companion-composer-fixture.tsx',
    'fixtures/companion-performance/host-contract.ts', 'fixtures/markdown-render-benchmark/host.ts',
    'fixtures/performance-benchmark/host.ts', 'fixtures/tool-output-memory/fixture.tsx',
    'fixtures/companion-message-actions/ui-page.mjs', 'fixtures/transcript-scroll/ui-page.mjs',
  ].map(file => scripts + '/' + file)];
  for (const relative of tracked) {
    const file = path.join(tmp, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'version 1');
  }
  let previous = await driverIdentity(tmp);
  for (const relative of tracked) {
    await writeFile(path.join(tmp, relative), 'version 2');
    const current = await driverIdentity(tmp);
    assert.notEqual(current.sha256, previous.sha256, relative);
    assert.notEqual(current.files[relative], previous.files[relative], relative);
    previous = current;
  }
  await writeFile(path.join(tmp, 'run.json'), '{}');
  await writeFile(path.join(tmp, scripts, 'fixtures/transcript-scroll/fixture.tsx'), 'unrelated page component');
  assert.deepEqual(await driverIdentity(tmp), previous);
});

test('startup retries a sharing violation and rejects an old browser receipt before connecting', async () => {
  const child={exitCode:null,signalCode:null};
  const stale='1234\n/devtools/browser/a', current='2345\n/devtools/browser/b';
  let reads=0;
  const result=await portFromProfile(child,'fixture-profile',stale,async()=>{
    if(++reads===1) throw Object.assign(new Error('temporary sharing violation'),{code:'EBUSY'});
    return reads===2?stale:current;
  });
  assert.equal(reads,3);
  assert.deepEqual(result,{port:2345,ws:'/devtools/browser/b'});
});

test('public planning validates before dispatch and retains shared/cold/long scene identities', async () => {
  const all = await main(['dry-run']);
  assert.equal(all.requested.length, 38);
  assert(!all.scenes.some(s=>['native-reconstruction','ssh-recovery'].includes(s.id)));
  assert.equal(all.scenes.length, new Set(all.scenes.map((s) => s.id)).size);
  assert.equal(all.scenes.find((s) => s.id === 'soak-30m').activeSeconds, 1800);
  const sqlitePlan = await main([
    'dry-run',
    '--metrics',
    'F1,F2,F4',
    '--scenes',
    'sqlite-page,sqlite-write',
  ]);
  assert.deepEqual(Object.keys(sqlitePlan.dependencies).sort(), ['sqlite', 'tsx']);
  assert.equal(sqlitePlan.scenes.length, 2);
  assert.deepEqual(plan({ category: 'F' }).requested, ['F1', 'F2', 'F3', 'F4']);
  const sub = plan({ metrics: 'F1,F4,F1', scenes: 'sqlite-write' });
  assert.equal(sub.scenes.length, 1);
  assert.deepEqual(sub.requested, ['F1', 'F4']);
  const cold = plan({ metrics: 'A1' }).scenes.map((s) => s.id);
  assert.ok(cold.includes('dev-startup') && cold.includes('package-startup'));
  const reconstruction = await main(['dry-run','--scenes','native-reconstruction','--account-profile','unprovided-test-only']);
  assert.equal(reconstruction.scenes[0].id,'native-compaction');
  assert(reconstruction.scenes[0].experienceIds.includes('native-reconstruction'));
  assert.equal(reconstruction.dependencies['native-pi-reconstruction'].available,false);
  assert.match(reconstruction.dependencies['native-pi-reconstruction'].reason,/verified dedicated observation Pi/);
  assert(reconstruction.scenes[0].blockedReason);
  const merged=await main(['dry-run','--scenes','native-reconstruction,native-compaction','--account-profile','unprovided-test-only']);
  assert.equal(merged.scenes[0].required,true);
  assert.equal(merged.scenes[0].optionalPrerequisites[0].available,false);
  assert(!merged.scenes[0].blockedReason.includes('verified dedicated observation Pi'));
  for (const args of [
    ['--metrics', 'A0'],
    ['--category', 'AF'],
    ['--scenes', 'unknown'],
    ['--metrics', 'B1', '--scenes', 'sqlite-page'],
    ['--metrics', 'F1,'],
  ])
    await assert.rejects(main(['run', ...args]));
});

// Report-policy regression: optional prerequisites may be absent, but an
// attempted failure remains visible and required/evidence gates remain strict.
test('optional reconstruction and SSH preserve outcomes without blocking required acceptance', async (t) => {
  const tmp=await mkdtemp(path.join(os.tmpdir(),'cindy-optional-policy-'));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const explicit=plan({scenes:'native-reconstruction,ssh-recovery'});
  assert.equal(explicit.acceptancePolicy,'suite-required-v2');
  assert(explicit.scenes.every(s=>s.required===false));
  const result=await execute(explicit,{out:path.join(tmp,'blocked')},async()=>{throw Error('must not dispatch blocked prerequisites');});
  const state=JSON.parse(await readFile(path.join(result.out,'run.json')));
  assert.equal(state.status,'incomplete',state.reportError);
  assert.equal(state.acceptance.status,'not-applicable');
  assert.equal(state.executionExitCode,2);
  assert.equal(result.exitCode,0);
  assert.deepEqual(state.scenarios.map(s=>s.status),['blocked','blocked']);
  const attempted=plan({scenes:'ssh-recovery'});
  attempted.scenes=attempted.scenes.map(s=>({...s,dependencies:[]}));
  const failed=await execute(attempted,{out:path.join(tmp,'failed')},async()=>{throw Error('controlled optional failure');});
  const raw=JSON.parse(await readFile(path.join(failed.out,'run.json')));
  assert.equal(raw.scenarios[0].status,'failed');
  assert.equal(raw.status,'completed-with-failures');
  assert.equal(raw.executionExitCode,1);
  assert.equal(raw.acceptance.optionalFailures[0],'ssh-recovery');
  assert.equal(failed.exitCode,1);
});

test('required acceptance keeps safety failures and legacy scope strict',()=>{
  const state={acceptancePolicy:'suite-required-v2',requested:['F1','I3'],
    scenarios:[{id:'sqlite-write',required:true,metrics:['F1'],status:'collected',observed:['F1.append','F1.encode'],eligibleObserved:['F1.append','F1.encode']},
      {id:'ssh-recovery',required:false,metrics:['I3'],status:'blocked'}],
    metrics:[{id:'F1',status:'measured'},{id:'I3',status:'blocked'}]};
  assert.equal(suiteAcceptance(state).status,'passed');
  assert.equal(suiteAcceptance({...state,acceptancePolicy:undefined}).status,'incomplete');
  assert.equal(suiteAcceptance({...state,scenarios:[{...state.scenarios[0],eligibleObserved:['F1.append']},state.scenarios[1]],metrics:[{id:'F1',status:'partial'}]}).status,'incomplete');
  // Optional account aliases can carry shared B1/B3 measurements. Missing that
  // optional source must not invalidate an otherwise complete required source.
  const shared={...state,metrics:[{id:'F1',status:'partial'},{id:'I3',status:'blocked'}],
    scenarios:[state.scenarios[0],{...state.scenarios[1],metrics:['F1','I3']}]};
  assert.equal(suiteAcceptance(shared).status,'passed');
  const onlyOptionalEvidence={...shared,scenarios:[{...state.scenarios[0],eligibleObserved:[],observed:[]},
    {...shared.scenarios[1],status:'collected',observed:['F1.append','F1.encode'],eligibleObserved:['F1.append','F1.encode']}]};
  assert.equal(suiteAcceptance(onlyOptionalEvidence).status,'incomplete');
  for(const failure of [{cleanupIssue:'owned cleanup failed'},{driverUnchanged:false},
    {evidenceCheck:{differences:1}},{evidenceCheck:{blockingIssues:1}},{reportError:'bad digest'}])
    assert.equal(suiteAcceptance({...state,...failure}).status,'failed');
  assert.equal(suiteAcceptance({...state,scenarios:[{...state.scenarios[0],status:'failed'},state.scenarios[1]]}).status,'failed');
});

test('package identity is read once for three selected chains and never authorizes a launch', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cindy-package-preflight-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const args = [
    '--metrics',
    'A1,B1,F2',
    '--scenes',
    'package-startup,package-reply,package-history',
  ];
  const absent = await main(['dry-run', ...args]);
  assert.equal(absent.dependencies['package-identity'].available, false);
  await mkdir(path.join(tmp, 'resources'));
  await writeFile(path.join(tmp, 'Cindy.exe'), 'identity-only');
  await writeFile(path.join(tmp, 'resources/app.asar'), 'test-only');
  const target = path.join(tmp, 'output');
  // Exercise the production preflight/execute boundary with an isolated output.
  // No real launch is allowed here; do not reserve the machine's live-run lock.
  const options={metrics:'A1,B1,F2',scenes:'package-startup,package-reply,package-history',out:target,package:tmp};
  const result = await execute(plan(options), options, ()=>assert.fail('identity alone must not launch'));
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.executed, []);
  const ledger = JSON.parse(await readFile(path.join(target, 'run.json')));
  assert.equal(ledger.packageIdentity.sourceRevision, null);
  assert.match(ledger.packageIdentity.files.asar.sha256, /^[a-f0-9]{64}$/);
  assert.equal(ledger.counts.blocked, 3);
  assert.equal(ledger.counts.unselected, 37);
  const input = JSON.parse(await readFile(path.join(target, 'inputs.json')));
  assert.deepEqual(input.sources, []);
});

test('a successful shared collector with only SQLite growth cannot complete F4', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cindy-suite-partial-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, 'run');
  const result = await execute(
    plan({ metrics: 'F4', scenes: 'sqlite-write' }),
    { out },
    async (s, ctx, slot) => {
      slot.executed = true;
      const dir = path.join(ctx.out, s.id);
      await mkdir(dir);
      const file = path.join(dir, 'report.json');
      await writeFile(
        file,
        JSON.stringify({ appendMs: [1], snapshots: [{ committedEntries: 1, databaseBytes: 128 }] }),
      );
      return { files: [{ file }] };
    },
  );
  assert.equal(result.counts.partial, 1);
  assert.equal(result.exitCode, 2);
  assert.equal(result.status, 'incomplete');
});

test('unknown Desktop provenance remains null in the index without breaking projection', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cindy-suite-revision-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, 'run');
  const selection = plan({ metrics: 'A1', scenes: 'dev-startup' });
  selection.scenes[0] = { ...selection.scenes[0], dependencies: [] };
  await execute(selection, { out }, async (s, ctx, slot) => {
    slot.executed = true;
    const dir = path.join(ctx.out, s.id);
    await mkdir(dir);
    const file = path.join(dir, 'report.json');
    await writeFile(file, JSON.stringify({ version: 1, events: [], samples: [] }));
    return { files: [{ file }] };
  });
  const ledger = JSON.parse(await readFile(path.join(out, 'run.json')));
  assert.equal(ledger.scenarios[0].status, 'no-observations');
  assert.equal(ledger.scenarios[0].reason, null);
  // Public suite output must expose the finite writer-cost receipt, whose hashes
  // bind the actual JSON/HTML. Empty observations do not imply measured zero cost.
  const cost = JSON.parse(await readFile(path.join(out, ledger.collection.costReceipt)));
  assert.equal(cost.wholeChainComplete, false);
  assert.equal(cost.observerExclusiveCpu, null);
  assert.equal(ledger.collection.metricPolicy.version,'metric-policy-v2-20261201');
  assert.equal(ledger.collection.metricPolicy.receipt.sha256,createHash('sha256').update(await readFile(path.join(out,ledger.collection.costReceipt))).digest('hex'));
  assert(ledger.collection.policyValidationCost.bytesRead>0);
  assert.equal(ledger.collection.policyValidationCost.wholeChainComplete,false);
  for (const artifact of cost.files) {
    const bytes = await readFile(path.join(out, artifact.file));
    assert.equal(bytes.length, artifact.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
  }
});

test('package provenance binds the selected artifact and dirty snapshot to the Forge receipt', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cindy-candidate-link-'));
  t.after(() => rm(tmp, { force: true, recursive: true }));
  await mkdir(path.join(tmp, 'resources'));
  const sha = (v) => createHash('sha256').update(v).digest('hex');
  const commit = '1'.repeat(40),
    src = '[]',
    official = JSON.stringify({
      versionless: true,
      platform: 'win32',
      arch: 'x64',
      commitSha: commit,
    }),
    resource = JSON.stringify({ sourceCommit: commit });
  for (const [name, data] of [
    ['source-files.json', src],
    ['forge.json', official],
    ['resources/cindy-source.json', resource],
  ])
    await writeFile(path.join(tmp, name), data);
  const identity = { files: { executable: { sha256: sha('exe') }, asar: { sha256: sha('asar') } } };
  const b = {
    schema: 'cindy-candidate-build-v1',
    sourceRevision: commit,
    sourceFiles: 'source-files.json',
    buildSourceDigest: sha(src),
    officialBuildInfo: 'forge.json',
    officialBuildInfoSha256: sha(official),
    sourceResourceSha256: sha(resource),
    packageDir: tmp,
    exeSha256: sha('exe'),
    asarSha256: sha('asar'),
  };
  const file = path.join(tmp, 'build.json');
  await writeFile(file, JSON.stringify(b));
  assert.equal((await readCandidateBuild(tmp, file, identity)).sourceRevision, commit);
  // Unit regression through the public planner: the 2026-12-01 default batch
  // passed preflight then lost all 19 account tasks to a stale candidate receipt.
  // Existing provenance tests covered the package, but not its account binding.
  await writeFile(path.join(tmp,'Cindy.exe'),'exe');
  await writeFile(path.join(tmp,'resources/app.asar'),'asar');
  const accountId='11111111-1111-4111-8111-111111111111';
  const account=path.join(tmp,'account',accountId+'-launch.json');
  const accountHome=path.join(tmp,'work',accountId);
  await mkdir(path.dirname(account));await mkdir(path.join(accountHome,'profile'),{recursive:true});
  const launch={id:accountId,mode:'open',accountHome,exeSha256:sha('old-exe'),asarSha256:b.asarSha256};
  await writeFile(account,JSON.stringify(launch));
  const accountArgs=['--scenes','package-reply','--package-build',file,'--account-profile',account];
  const stale=await main(['dry-run',...accountArgs]);
  assert.equal(stale.dependencies['account-profile']?.available,false);
  assert.match(stale.scenes[0].blockedReason,/Account candidate differs/);
  const noRun=path.join(tmp,'must-not-start');
  await assert.rejects(main(['run',...accountArgs,'--out',noRun]),/Account preflight failed/);
  await assert.rejects(readFile(path.join(noRun,'run.json')),{code:'ENOENT'});
  launch.exeSha256=b.exeSha256;await writeFile(account,JSON.stringify(launch));
  assert.equal((await main(['dry-run',...accountArgs])).dependencies['account-profile'].available,true);
  launch.mode='open-local';await writeFile(account,JSON.stringify(launch));
  assert.equal((await main(['dry-run',...accountArgs])).dependencies['account-profile'].available,false);
  const preview=await main(['dry-run','--scenes','native-reconstruction','--account-profile','unprovided-test-only']);
  const savedPlan=JSON.stringify({...preview,runId:'fixture-e3-design'});
  await writeFile(path.join(tmp,'preflight.json'),savedPlan);
  await writeFile(path.join(tmp,'run-lock.json'),JSON.stringify({runId:'fixture-e3-design',planSha256:sha(savedPlan)}));
  const restored=await main(['dry-run','--design',tmp,'--account-profile','unprovided-test-only']);
  assert.deepEqual(restored.scenes[0].experienceIds,['native-reconstruction']);
  assert.equal(restored.dependencies['native-pi-reconstruction'].available,false);
  // The optional observer is a different sampling build. A declaration alone must
  // not authorize E3: its exact executable, manifest and build receipt must agree.
  const binary = 'fixture-observed-pi', manifest = 'fixture-manifest';
  const observedPi = {upstream:'b4afdddf44e059c67ccf5097e5317d913521b470',
    binarySha256:sha(binary),manifestSha256:sha(manifest),patchSha256:sha('patch'),
    buildReceipt:'pi-observation-build.json'};
  const runtime = JSON.stringify({schema:'pi-observation-build-v1',...observedPi});
  observedPi.buildReceiptSha256=sha(runtime);
  await writeFile(file,JSON.stringify({...b,observedPi}));
  await assert.rejects(readCandidateBuild(tmp,file,identity));
  await mkdir(path.join(tmp,'resources','perf-pi'));
  await writeFile(path.join(tmp,'resources','perf-pi','pi.exe'),binary);
  await writeFile(path.join(tmp,'resources','perf-pi','.manifest'),manifest);
  await writeFile(path.join(tmp,observedPi.buildReceipt),runtime);
  const observed=await readCandidateBuild(tmp,file,identity);
  assert.notEqual(observed.samplingBuildDigest,b.buildSourceDigest);
  await writeFile(path.join(tmp,'resources','perf-pi','pi.exe'),'changed');
  await assert.rejects(readCandidateBuild(tmp,file,identity),/SHA|match|equal/i);
  await writeFile(file,JSON.stringify(b));
  await writeFile(path.join(tmp, 'source-files.json'), '[1]');
  await assert.rejects(readCandidateBuild(tmp, file, identity), /digest|SHA-256/);
});

// Local orchestration tier. One failed collector, one blocked SDK family, one shared
// local receipt. Verify the public report and journal against an independent run directory.
test('failure, missing prerequisites and foreign evidence do not pollute subsequent report sources', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cindy-suite-test-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, 'suite'),
    foreign = path.join(tmp, 'prior.json');
  await writeFile(foreign, '{}');
  const p = plan({ scenes: 'sqlite-write,sqlite-page,logical-io,sdk-next-turn' });
  const called = [];
  const result = await execute(p, { out }, async (s, ctx, slot) => {
    called.push(s.id);
    slot.executed = true;
    await mkdir(path.join(out, s.id));
    if (s.id === 'sqlite-page') throw Error('isolated collector failure');
    if (s.id === 'logical-io') return { files: [{ file: foreign }] };
    const file = path.join(out, s.id, 'report.json');
    await writeFile(
      file,
      JSON.stringify({
        appendMs: [4],
        encodeMs: [1],
        snapshots: [{ committedEntries: 1, databaseBytes: 60, walBytes: 2, shmBytes: 0 }],
      }),
    );
    return { files: [{ file }] };
  });
  const read = async (f) => JSON.parse(await readFile(path.join(out, f)));
  const ledger = await read('run.json'),
    manifest = await read('inputs.json'),
    report = await read('report/comparison.json');
  assert.ok(result.failed);
  assert.ok(!called.includes('sdk-next-turn'));
  assert.equal(ledger.scenarios.find((s) => s.id === 'sqlite-page').status, 'failed');
  if (process.platform === 'win32')
    assert.match(ledger.scenarios.find((s) => s.id === 'logical-io').reason, /escaped/);
  assert.equal(manifest.sources.length, 1);
  assert.equal(manifest.sources[0].sceneId, 'sqlite-write');
  for (const field of ['buildType', 'dirtyFingerprint', 'revision'])
    assert.equal(manifest.sources[0].manifest[field], null);
  assert.equal(ledger.status, 'completed-with-failures');
  assert.equal(manifest.sources[0].runId, report.selection.runId);
  assert.deepEqual(report.selection.requested, p.requested);
  assert.equal(report.unselected.length, 40 - p.requested.length);
  await assert.rejects(execute(p, { out }), { code: 'EEXIST' });
});

test('a locked design selects original groups and resolves collectors only from the registry', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-design-'));
  try {
    const original = plan({scenes:'package-reply'}).scenes[0];
    const design = {runId:'baseline', scenes:[{...original, metrics:['B1'], script:'foreign.js'}]};
    const bytes = JSON.stringify(design);
    await writeFile(path.join(dir,'preflight.json'),bytes);
    await writeFile(path.join(dir,'run-lock.json'),JSON.stringify({
      runId:design.runId,planSha256:createHash('sha256').update(bytes).digest('hex'),
    }));
    const result = await main(['list','--design',dir]);
    assert.deepEqual(result.requested,['B1']);
    assert.equal(result.acceptancePolicy,'legacy-all-selected-v1');
    assert.equal(result.scenes[0].script,original.script);
    assert.equal(result.design.sceneCount,1);
    assert.ok(result.design.additionalRegisteredScenes.includes('sqlite-page'));
    await assert.rejects(main(['list','--design',dir,'--scenes','sqlite-page']),/Unknown scene/);
    await writeFile(path.join(dir,'preflight.json'),bytes+' ');
    await assert.rejects(main(['list','--design',dir]),/digest mismatch/);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

// Isolated IO regression: a verified local startup is sufficient preparation;
// reply focus/OTel evidence must not become a prerequisite for cold restart.
test('prepared cold startup accepts owned local startup without dispatching a reply', async (t) => {
  const tmp=await mkdtemp(path.join(os.tmpdir(),'cindy-prepared-startup-'));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,'package-startup'),file=path.join(root,'launch.json');
  await mkdir(path.join(root,'profile'),{recursive:true});await mkdir(path.join(root,'ui'));
  const prior={schema:'cindy-packaged-launch-v1',sceneId:'package-startup',runId:'fixture-run',marker:'suite-fixture-run',
    profileDir:path.join(root,'profile'),mainPid:123,mainCreatedUtc:'2026-12-01T00:00:00Z',exeSha256:'exe',asarSha256:'asar'};
  const owner={runId:prior.runId,mainCreatedUtc:prior.mainCreatedUtc,exeSha256:'exe',asarSha256:'asar',
    auth:{allowed:true,after:{mode:'local',authenticated:false,canEnter:true}}};
  const index={runId:prior.runId,sceneId:prior.sceneId,documentReceipt:{reason:null,mainPid:prior.mainPid},editor:{editable:true,documentVisible:true}};
  const receipt={schema:'cindy-packaged-ui-v1',runId:prior.runId,sceneId:prior.sceneId,marker:prior.marker,mainPid:prior.mainPid,profileDir:prior.profileDir,passed:true,sources:[]};
  async function save(){
    receipt.sources=[];
    for(const [name,data] of [['ownership.json',owner],['index.json',index]]){
      const bytes=JSON.stringify(data);await writeFile(path.join(root,'ui',name),bytes);
      receipt.sources.push({file:name,sha256:createHash('sha256').update(bytes).digest('hex')});
    }
    await writeFile(file,JSON.stringify(prior));
    await writeFile(path.join(root,'ui/receipt.json'),JSON.stringify(receipt));
    await writeFile(path.join(root,'cleanup.json'),JSON.stringify({mainPid:prior.mainPid,mainExited:true,observedCreation:prior.mainCreatedUtc}));
  }
  await save();assert.equal((await readPreparedProfile(file,prior.runId)).prior.sceneId,'package-startup');
  await assert.rejects(readPreparedProfile(file,'different-run'),/run/i);
  owner.auth.after.authenticated=true;await save();await assert.rejects(readPreparedProfile(file,prior.runId),/local/i);
  owner.auth.after.authenticated=false;receipt.passed=false;await save();await assert.rejects(readPreparedProfile(file,prior.runId));
  receipt.passed=true;await save();await writeFile(path.join(root,'ui/index.json'),'{}');
  await assert.rejects(readPreparedProfile(file,prior.runId),/digest/i);
});
