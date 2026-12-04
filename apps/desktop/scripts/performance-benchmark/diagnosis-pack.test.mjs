import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { extract } from './diagnosis-observations.mjs';
import { generate } from './diagnosis-pack.mjs';

test('stage intervals must reconcile without overlap, and the original duration is the denominator', () => {
  const metrics = {
    processToComposerEditableDomMs: 100,
    processToI18nReadyMs: 5,
    processToMainEntryModuleMs: 32,
    processToPreAppReadyMs: 35,
    processToAppModuleLoadedMs: 65,
    i18nReadyToMainEntryMs: 27,
    preAppReadyToAppLoadedMs: 30,
  };
  const read = () => extract('dev-startup', { eligible: true, metrics });
  assert.ok(Math.abs(read().rows[0].data.combinedSharePct - 57) < 1e-9);
  metrics.preAppReadyToAppLoadedMs = 31;
  assert.equal(read().rows.length, 0);
  metrics.preAppReadyToAppLoadedMs = 34;
  metrics.processToPreAppReadyMs = 31;
  assert.equal(read().gaps.length, 1);
});
test('history excludes warmup, repeated recordings and inconsistent returns; zero denominator remains null', () => {
  const a = {
    name: 'run1',
    status: 'passed',
    rawSha256: 'a'.repeat(64),
    readerSpanId: 's',
    traceId: 't',
    pageItems: 0,
    returned: 0,
    readerAttributes: { 'db.history.scanned_rows': 1, 'db.history.page_items': 0 },
  };
  const r = extract('dev-history', {
    status: 'passed',
    attempts: [
      { ...a, name: 'warmup' },
      a,
      { ...a, name: 'run2' },
      { ...a, name: 'run3', rawSha256: 'b'.repeat(64), returned: 2 },
    ],
  });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].data.rowsPerItem, null);
  assert.equal(r.gaps.length, 2);
});
test('a single failed session owns its own attempts; a missing join or denominator cannot be classified', () => {
  const raw = {
    passed: true,
    sessions: [
      { id: 'one', sendAttempted: true, terminal: 'failed', wireAttempts: 2 },
      { id: 'two', sendAttempted: true, terminal: 'completed', wireAttempts: 1 },
    ],
    requests: [
      ['one', 400, 1],
      ['two', 200, 1],
      ['one', 400, 2],
    ].map(([sessionId, status, attempt]) => ({
      sessionId,
      status,
      attempt,
      responseState: 'finished',
      requestBytes: 10,
    })),
    denominator: { attempted: 2, failed: 1, completed: 1, timeout: 0, cancelled: 0 },
    wireDenominator: { attempts: 3, finished: 3, http200: 1, http400: 2 },
  };
  const read = () => extract('claude-concurrency-failure', raw);
  assert.deepEqual(
    read().rows.map((r) => r.data.httpAttempts),
    [2, 1],
  );
  assert.equal(read().rows[0].data.requestBytes, 20);
  raw.requests[1].sessionId = 'unknown';
  assert.equal(read().rows.length, 0);
});
test('adjudication separates reviewed scope, descriptive regression and absent evidence; SHA mismatch fails before output', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cindy-offline-diag-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = async (name, x) => {
    const p = join(dir, name);
    await writeFile(p, JSON.stringify(x));
    return p;
  };
  const source = {};
  const h = createHash('sha256').update('{}').digest('hex');
  await put('raw.json', source);
  const inputs = await put('inputs.json', {
    kind: 'cindy-report-inputs',
    protocolVersion: 1,
    sources: [{ file: 'raw.json', sha256: h, sceneId: 'dev-startup' }],
  });
  const metric = 'A1.editable',
    target = { bound: 'max', value: 1, calibrationSha256: 'a'.repeat(64) },
    conditions = { platform: 'win32' };
  const r = {
    kind: 'cindy-unified-performance',
    schemaVersion: 1,
    protocolVersion: 1,
    health: { side: 'candidate' },
    series: [
      {
        id: metric,
        adapter: 'test',
        conditions,
        target,
        targetStatus: 'missed',
        status: 'descriptive-regression',
        baseline: { samples: 3, value: 1 },
        candidate: { samples: 3, value: 5 },
        evidence: [0],
      },
    ],
    inputs: [{ side: 'candidate', sha256: h }],
    evidence: [{ side: 'candidate', evidence: { sha256: h, pointer: '' } }],
    catalog: [{ metrics: [{ id: metric, definitionVersion: 1 }] }],
  };
  const comparison = await put('comparison.json', r);
  const run = (name, approvedTargets) =>
    generate({ inputs, comparison, out: join(dir, name), approvedTargets });
  const noApproval = await run('no-approval');
  assert.equal(noApproval.approvedTargetBreaches.length, 0);
  assert.equal(noApproval.comparableRegressions.length, 1);
  const policy = await put('review.json', [
    {
      id: metric,
      adapter: 'test',
      conditions,
      ...target,
      reviewStatus: 'approved',
      protocol: 1,
      definitionVersion: 1,
    },
  ]);
  const ok = await run('approved', policy);
  assert.equal(ok.approvedTargetBreaches.length, 1);
  await put('raw.json', { other: 1 });
  await assert.rejects(run('invalid', policy), /digest mismatch/);
});
