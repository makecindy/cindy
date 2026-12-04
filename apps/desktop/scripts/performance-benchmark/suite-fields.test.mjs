import test from 'node:test';
import assert from 'node:assert/strict';
import { fieldLedger } from './suite-fields.mjs';
import { execute, main, plan } from './suite.mjs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('offline replay preserves the run ID, rejects changed original bytes and leaves the original journal intact', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cindy-replay-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, 'original'),
    replay = path.join(tmp, 'replay');
  const selected = plan({ metrics: 'F1', scenes: 'sqlite-write' });
  await execute(selected, { out }, async (s, ctx, slot) => {
    const dir = path.join(out, s.id),
      file = path.join(dir, 'report.json');
    await mkdir(dir);
    slot.executed = true;
    await writeFile(
      file,
      JSON.stringify({
        appendMs: [12],
        encodeMs: [3],
        snapshots: [{ committedEntries: 1, databaseBytes: 64, walBytes: 2, shmBytes: 0 }],
      }),
    );
    return { files: [{ file }] };
  });
  const bytes = await readFile(path.join(out, 'run.json'));
  const result = await main(['replay', '--from', out, '--out', replay]);
  assert.equal(result.runId, JSON.parse(bytes).runId);
  assert.deepEqual(await readFile(path.join(out, 'run.json')), bytes);
  assert.equal(JSON.parse(await readFile(path.join(replay, 'inputs.json'))).sources.length, 1);
  await writeFile(path.join(out, 'sqlite-write', 'report.json'), '{}');
  await assert.rejects(
    main(['replay', '--from', out, '--out', path.join(tmp, 'mismatch')]),
    /digest mismatch/,
  );
});

test('a missing candidate manifest blocks only packaged scenes in a mixed dry run', async () => {
  const r = await main([
    'dry-run',
    '--scenes',
    'package-history,sqlite-page',
    '--package-build',
    'no-such-suite-candidate.json',
  ]);
  assert.match(r.scenes.find((s) => s.id === 'package-history').blockedReason, /candidate/i);
  assert.equal(r.scenes.find((s) => s.id === 'sqlite-page').blockedReason, null);
});

test('default plan routes all focus fields, reports only this run and preserves deferrals', async () => {
  const selection = plan({metrics:'A,B,C,D,E,F,G,H,I'});
  const scenarios = selection.scenes.map((s) => ({
    id: s.id,
    metrics: s.metrics,
    status: 'blocked',
    reason: 'preflight',
  }));
  const state = { runId: 'new-run', acceptancePolicy:selection.acceptancePolicy, requested: selection.requested, scenarios };
  const evidence = { sha256: 'a'.repeat(64), pointer: '/value' };
  const report = {
    evidence: [
      {
        id: 'A2.ready',
        conditions: { engine: 'shared' },
        data: { count: 1, median: 4 },
        eligible: false,
        evidence,
      },
    ],
    waitBounds: [{ id: 'B3.terminal', outcome: 'success', intervalMs: [9, 12], evidence }],
    observationDetails: [{ id: 'H4.other', state: 'absent-at-samples', evidence }],
  };
  const ledger = await fieldLedger(report, state);
  assert.equal(ledger.fields.length, 103);
  const fields = new Map(ledger.fields.map((f) => [f.id, f]));
  assert.equal(fields.get('A2.ready').status, 'numeric');
  assert.equal(fields.get('B3.terminal').status, 'bounded');
  assert.equal(fields.get('H4.other').status, 'condition-absent');
  assert.equal(fields.get('I3.recover').status, 'blocked');
  assert.equal(fields.get('E3.reconstruct').status, 'blocked');
  assert.equal(fields.get('E3.reconstruct').required, false);
  assert.equal(fields.get('I3.recover').required, false);
  assert.equal(fields.get('A2.ready').required, true);
  const legacy=await fieldLedger(report,{...state,acceptancePolicy:undefined});
  assert.equal(legacy.fields.find(f=>f.id==='E3.reconstruct').required,true);
  assert.equal(fields.get('H6.physical').status, 'deferred');
  const focused = ledger.fields.filter((f) => f.focusScene);
  assert.equal(focused.length, 16);
  assert.ok(focused.every((f) => scenarios.some((s) => s.id === f.focusScene)));
  assert.ok(ledger.fields.every((f) => f.indexedEngineScope));
  const small = await fieldLedger({ evidence: [] }, { ...state, requested: ['F2'] });
  assert.equal(small.fields.find((f) => f.id === 'H6.physical').status, 'unselected');
});
