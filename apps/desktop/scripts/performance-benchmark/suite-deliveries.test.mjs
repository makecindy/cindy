import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { execute, plan, main } from './suite.mjs';
import { withDelivery, readDeliveries } from './suite-deliveries.mjs';
import { writeDeliveryReport } from './suite-run-facts.mjs';

test('real-ui public entry renders a failed call when the build manifest is missing, before app launch', async (t) => {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'cindy-real-ui-delivery-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  await assert.rejects(main(['real-ui', 'open', raw, path.join(raw, 'missing-build.json')]), {
    code: 'ENOENT',
  });
  const { readdir } = await import('node:fs/promises');
  const [snapshot] = await readdir(path.join(raw, 'delivery-reports'));
  const pack = JSON.parse(
    await readFile(path.join(raw, 'delivery-reports', snapshot, 'run-facts.json')),
  );
  const call = pack.scenarios[0].deliveries[0];
  assert.equal(call.kind, 'real-ui/open');
  assert.equal(call.status, 'failed');
  assert.equal(call.artifacts.length, 1);
  const artifact=call.artifacts[0];assert.equal(artifact.status,'registered');assert.match(artifact.name,/-failure-[a-f0-9-]+\.json$/);
  const bytes=await readFile(path.resolve(raw,'delivery-reports',snapshot,artifact.file));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),artifact.sha256);
  const failure=JSON.parse(bytes);assert.equal(failure.schema,'cindy-desktop-driver-failure-v1');
  assert.equal(failure.phase,'candidate-start');assert.equal(failure.code,'ENOENT');assert.equal(failure.rawTextRetained,false);
});

// Integration: the real subprocess must retain deliveries even when its fixture
// is on another Windows drive; path.join incorrectly prefixed that absolute path.
test('unrecognized CLI writes CSV and binary to the default --out; a failing process retains partial output', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'cindy-new-script-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const script = path.join(temp, 'new-script.mjs'),
    out = path.join(temp, 'run');
  await writeFile(
    script,
    [
      "import {writeFile} from 'node:fs/promises';import path from 'node:path';",
      "const dir=process.argv[process.argv.indexOf('--out')+1];",
      "if(dir!==process.env.CINDY_SUITE_DELIVERY_DIR)throw Error('wrong directory');",
      "await writeFile(path.join(dir,'readings.csv'),'n,value\\n1,7\\n');",
      "if(process.argv.includes('fail'))process.exit(7);",
      "await writeFile(path.join(dir,'opaque.future'),Buffer.from([0,255,1]));",
    ].join('\n'),
  );
  const scenes = ['unseen-success', 'unseen-failure'].map((id, i) => ({
    id,
    metrics: ['B1'],
    scope: 'synthetic generator test',
    family: 'test',
    dependencies: [],
    script,
    args: i ? ['fail'] : [],
  }));
  await execute(plan({ scenes: scenes.map((s) => s.id).join(',') }, scenes), { out });
  const p = JSON.parse(await readFile(path.join(out, 'run-facts.json')));
  const html = await readFile(path.join(out, 'index.html'), 'utf8');
  for (const s of scenes) {
    const calls = p.scenarios.find((v) => v.id === s.id).deliveries;
    const process = calls.find((c) => c.kind === 'process'),
      parent = calls.find((c) => c.kind === 'scene');
    assert.equal(process.parentId, parent.callId);
    assert.equal(process.runId, p.runId);
    assert.equal(process.registration, 'closed');
    assert.equal(process.status, s.id.endsWith('failure') ? 'failed' : 'completed');
    assert.deepEqual(
      process.artifacts.map((a) => a.name).sort(),
      s.id.endsWith('failure') ? ['collection-request.json','readings.csv'] : ['collection-request.json','opaque.future', 'readings.csv'],
    );
    for (const a of process.artifacts) {
      assert.equal(a.status, 'registered');
      assert.equal((await readFile(path.resolve(out, a.file))).length, a.bytes);
      assert.ok(html.includes(a.name));
    }
    const request=process.artifacts.find(a=>a.name==='collection-request.json');
    assert.equal(JSON.parse(await readFile(path.resolve(out,request.file),'utf8')).required,false);
  }
  assert.equal(p.deliveryRegistry.files.registered, 5);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(out, 'evidence-check.json'))).differences,
    [],
  );
});

test('unclosed call is found-only; timeout finalizes files; private folders stay outside the report', async (t) => {
  const raw = await mkdtemp(path.join(os.tmpdir(), 'cindy-delivery-'));
  t.after(() => rm(raw, { recursive: true, force: true }));
  const runId = 'fixture',
    out = path.join(raw, 'report');
  await assert.rejects(
    withDelivery({ root: raw, runId, sceneId: 'ui' }, async (c) => {
      await writeFile(path.join(c.dir, 'partial.csv'), 'abc');
      await mkdir(path.join(c.dir, 'profile'));
      await writeFile(path.join(c.dir, 'profile', 'account-data.csv'), 'private');
      const pending = await readDeliveries(raw, runId, out);
      assert.equal(pending.calls[0].registration, 'unfinished');
      assert.equal(pending.calls[0].artifacts[0].status, 'found-only');
      throw Error('timed out');
    }),
    /timed out/,
  );
  const pack = await writeDeliveryReport(raw, runId, out);
  const c = pack.scenarios[0].deliveries[0];
  assert.equal(c.status, 'timed-out');
  assert.equal(c.registration, 'incomplete');
  assert.deepEqual(
    c.artifacts.map((a) => a.name),
    ['partial.csv'],
  );
  assert.ok(!JSON.stringify(pack).includes('account-data'));
});

test('concurrent report readers preserve order, mismatches and unreadable receipts',async t=>{
  const raw=await mkdtemp(path.join(os.tmpdir(),'cindy-frozen-audit-'));
  t.after(()=>rm(raw,{recursive:true,force:true}));
  const runId='reader-parity',dirs=[];
  for(let i=0;i<5;i++){
    await withDelivery({root:raw,runId,sceneId:'case-'+i},async call=>{
      dirs.push(call.dir);
      await writeFile(path.join(call.dir,'sample.csv'),String(i));
    });
  }
  await writeFile(path.join(dirs[1],'sample.csv'),'changed');
  await writeFile(path.join(dirs[2],'..','call.json'),'{');
  const expected=await readDeliveries(raw,runId,raw);
  assert.equal(expected.issues.length,1);
  assert.equal(expected.calls.filter(c=>c.artifacts.some(a=>a.status==='hash-mismatch')).length,1);
  for(const workers of [2,4])assert.deepEqual(await readDeliveries(raw,runId,raw,{workers}),expected);
});
