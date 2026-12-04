import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { main } from './unified-report.mjs';
import { generate as diagnose } from './diagnosis-pack.mjs';

// Exercise the public CLI with synthetic B2/G2, F2 and F4 data, including runs with no source.
test('requested groups own their shared observations, denominators, run and execution ledger', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cindy-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = fileURLToPath(
    new URL('../../../../docs/performance/examples/unified-baseline.json', import.meta.url),
  );
  async function bundle(runId, requested, sources = [{ file }], status = 'partial') {
    const selection = {
      runId,
      requested,
      scenarios: [{ id: 'shared-stream', metrics: ['B2', 'G2'], status }],
    };
    const path = join(dir, runId + '.json');
    await writeFile(
      path,
      JSON.stringify({ kind: 'cindy-report-inputs', protocolVersion: 1, selection, sources }),
    );
    return path;
  }
  const base = await bundle('run-01', ['B2']),
    out = join(dir, 'single');
  const r = await main(['--baseline', base, '--out', out]);
  assert.deepEqual(r.selection.requested, ['B2']);
  assert.equal(r.selection.scenarios[0].status, 'partial');
  assert.deepEqual(
    r.coverage.map((g) => g.id),
    ['B2'],
  );
  assert.deepEqual(
    new Set(r.series.map((s) => s.id)),
    new Set(['B2.cadence', 'G2.oldestAge', 'G2.latestAge']),
  );
  assert.ok(r.evidence.every((e) => !e.id.startsWith('F')));
  assert.deepEqual(r.currentCoverage[0].missing, []);
  assert.deepEqual(r.health.missing, []);
  assert.equal(r.unselected.length, 39);
  assert.deepEqual(
    r.referenceDefinitions.map((m) => m.id),
    ['G2.oldestAge', 'G2.latestAge'],
  );
  for (const name of ['comparison.md', 'comparison.html']) {
    const s = await readFile(join(out, name), 'utf8');
    assert.match(s, /run-01/);
    assert.match(s, /shared-stream \[partial\]/);
    assert.match(s, /未选大项（39）/);
    assert.doesNotMatch(s, /F4\.nativeBytes/);
  }
  // Older manifests omit the execution ledger; do not infer a ledger from observed series.
  assert.equal(r.executionSummary, undefined);
  const declared = ['B2', 'A1', 'D1', 'E3', 'I2'];
  const path = await bundle('with-ledger', declared);
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  const groups = [...r.unselected, 'B2'];
  const execution = {
    executed: ['shared-stream'],
    metrics: groups.map((id) => ({
      id,
      status:
        { B2: 'partial', A1: 'measured', D1: 'failed', E3: 'blocked', I2: 'unmeasured' }[id] ??
        'unselected',
    })),
  };
  manifest.selection.execution = execution;
  await writeFile(path, JSON.stringify(manifest));
  const ledgerOut = join(dir, 'ledger');
  const ledger = await main(['--baseline', path, '--out', ledgerOut]);
  assert.deepEqual(ledger.selection.execution, execution);
  assert.deepEqual(ledger.executionSummary, {
    executedScenarios: 1,
    metricGroups: 40,
    counts: { measured: 1, partial: 1, failed: 1, blocked: 1, unmeasured: 1, unselected: 35 },
  });
  for (const name of ['comparison.html', 'comparison.md']) {
    const rendered = await readFile(join(ledgerOut, name), 'utf8');
    assert.match(rendered, /实际执行 1 个场景：shared-stream/);
    assert.match(rendered, /已测 1 · 部分 1 · 失败 1 · 受阻 1 · 执行无读数 1 · 未选 35/);
  }
  const regenerated = await main([
    '--baseline',
    join(ledgerOut, 'comparison.json'),
    '--out',
    join(dir, 'ledger-replay'),
  ]);
  assert.deepEqual(regenerated.executionSummary, ledger.executionSummary);
  for (const invalid of [
    { ...execution, executed: ['unknown'] },
    { ...execution, executed: ['shared-stream', 'shared-stream'] },
    { ...execution, metrics: execution.metrics.slice(1) },
    {
      ...execution,
      metrics: execution.metrics.map((m) =>
        m.id === 'B2' ? { id: 'B2', status: 'unselected' } : m,
      ),
    },
    {
      ...execution,
      metrics: execution.metrics.map((m) => (m.id === 'B2' ? { id: 'B2', status: 'other' } : m)),
    },
    { ...execution, metrics: [...execution.metrics.slice(1), execution.metrics[1]] },
  ]) {
    manifest.selection.execution = invalid;
    await writeFile(path, JSON.stringify(manifest));
    await assert.rejects(
      main(['--baseline', path, '--out', join(dir, 'invalid-ledger')]),
      /Invalid selection/,
    );
  }
  const replay = await main([
    '--baseline',
    join(out, 'comparison.json'),
    '--out',
    join(dir, 'replay'),
  ]);
  assert.deepEqual(replay.selection, r.selection);
  assert.deepEqual(replay.coverage, r.coverage);
  const candidate = await bundle('run-02', ['C2'], [], 'blocked');
  const empty = await main([
    '--baseline',
    file,
    '--candidate',
    candidate,
    '--out',
    join(dir, 'empty'),
  ]);
  assert.equal(empty.selection.runId, 'run-02');
  assert.equal(empty.health.side, 'candidate');
  assert.deepEqual(empty.health.missing.sort(), ['C2.prepare', 'C4.payload'].sort());
  assert.equal(empty.series.length, 0);
  assert.equal(empty.inputs[0].rows, 0);
  const anomaly = JSON.parse(await readFile(join(dir, 'empty', 'anomalies.json'), 'utf8'));
  assert.deepEqual(anomaly.missing, ['C2']);
  assert.equal(anomaly.unidentified.length, 0);
  const shared = await bundle('run-03', ['B2', 'G2']);
  const double = await main(['--baseline', shared, '--out', join(dir, 'shared')]);
  assert.equal(double.evidence.length, r.evidence.length);
  await assert.rejects(
    main(['--baseline', base, '--baseline', shared, '--out', join(dir, 'mixed')]),
    /Mixed run/,
  );
  await assert.rejects(
    main(['--baseline', await bundle('bad', ['Z9']), '--out', join(dir, 'bad')]),
    /Invalid selection/,
  );
});

test('unified and diagnostic reports preserve declared physical scope and reject altered scope', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-report-physical-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = join(root, 'inputs.json');
  for (const scope of [undefined, 'full-suite', 'physical-subset']) {
    const label = scope ?? 'legacy';
    // A manifest writer can serialize these properties in a different order.
    const selection = { scenarios: [], requested: ['A3'], runId: label };
    if (scope !== undefined) selection.physicalScope = scope;
    const bundle = { kind: 'cindy-report-inputs', protocolVersion: 1, selection, sources: [] };
    await writeFile(inputs, JSON.stringify(bundle));
    const out = join(root, label);
    const report = await main(['--baseline', inputs, '--out', out]);
    assert.deepEqual(report.selection, selection);
    const comparison = join(out, 'comparison.json');
    const result = await diagnose({ inputs, comparison, out: join(out, 'diagnosis') });
    assert.equal(result.inputsVerified, 0);
    if (scope === 'physical-subset') {
      selection.physicalScope = 'full-suite';
      await writeFile(inputs, JSON.stringify(bundle));
      await assert.rejects(diagnose({ inputs, comparison, out: join(out, 'altered') }), /Selection mismatch/);
      selection.physicalScope = 'unknown-scope';
      await writeFile(inputs, JSON.stringify(bundle));
      await assert.rejects(main(['--baseline', inputs, '--out', join(root, 'invalid')]), /Invalid physical selection scope/);
    }
  }
});
