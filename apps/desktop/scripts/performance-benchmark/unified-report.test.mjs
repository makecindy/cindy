import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { main } from './unified-report.mjs';

// CLI integration for SDK delivery boundaries: real reports stay outside the repo.
// Synthetic input preserves three independent scalar samples, two stream groups
// and three engine curves; incorrect grouping or aggregation must still fail.
test('portable synthetic recordings reproduce stage, batch latency and three file curves', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cindy-synthetic-baseline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = fileURLToPath(
    new URL('../../../../docs/performance/examples/unified-baseline.json', import.meta.url),
  );
  const r = await main(['--baseline', fixture, '--out', join(dir, 'report')]);
  assert.deepEqual(
    r.coverage.filter((c) => c.measured).map((c) => c.id),
    ['B2', 'F2', 'F4', 'G2'],
  );
  const route = r.series.find((s) => s.id === 'F2.routeToFirstDomMs');
  assert.equal(route.baseline.samples, 3);
  assert.equal(route.baseline.value, 120);
  assert.deepEqual(
    r.series
      .filter((s) => s.id === 'G2.oldestAge')
      .map((s) => s.baseline.value)
      .sort(),
    [10, 20],
  );
  assert.deepEqual(
    Object.fromEntries(
      r.series
        .filter((s) => s.id === 'F4.nativeBytes')
        .map((s) => [s.conditions.engine, s.baseline.points.at(-1)]),
    ),
    { codex: [50, 5000], claude: [50, 10000], pi: [50, 1500] },
  );
  assert.ok(
    r.series.every((s) => s.status === 'baseline-only' && s.targetStatus === 'uncalibrated'),
  );
});

// CLI integration: a mixed machine, old schema or duplicate recording must never become a version finding.
test('compares independent recordings, preserves target independence and reimports the offline output', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cindy-unified-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function save(name, value) {
    const p = join(dir, name);
    await writeFile(p, JSON.stringify(value));
    return p;
  }
  async function group(name, values, extra = {}) {
    const sources = [];
    for (const [i, value] of values.entries()) {
      const manifest = {
        scenario: 'long-scroll',
        cacheState: 'warm',
        platform: 'win32',
        hardwareId: 'private-machine',
        revision: name,
        buildType: 'fixture',
        scope: 'fixture-renderer',
        workloadId: 'fixed',
        runtimeVersion: '123',
        arch: 'x64',
        viewport: { width: 800, height: 600 },
        dirtyFingerprint: 'a'.repeat(64),
        ...extra,
      };
      const file = await save(name + i + '.json', {
        kind: 'cindy-performance-summary',
        schemaVersion: 1,
        manifest,
        quality: { eligible: true, reasons: [] },
        source: {
          mode: 'headless-fixture',
          sha256: Buffer.from(name + i)
            .toString('hex')
            .padEnd(64, '0'),
        },
        metrics: {
          'headless.operationMs': {
            count: 20,
            unit: 'ms',
            median: value,
            p95: value + 2,
            max: value + 5,
          },
        },
        prompt: 'PRIVATE-SECRET',
      });
      sources.push({ file });
    }
    return save(name + '.json', { kind: 'cindy-report-inputs', protocolVersion: 1, sources });
  }
  const base = await group('base', [100, 100, 102]),
    next = await group('next', [141, 140, 140]);
  async function run(name, input, cand, ...extra) {
    return main([
      '--baseline',
      input,
      ...(cand ? ['--candidate', cand] : []),
      '--out',
      join(dir, name),
      ...extra,
    ]);
  }
  const first = await run('single', base);
  assert.equal(first.coverage.length, 40);
  assert.equal(first.series[0].status, 'baseline-only');
  const target = await save('policy.json', [
    {
      id: 'G1.operation',
      adapter: 'performance-summary-v1',
      definitionVersion: 1,
      protocol: 1,
      calibrationSha256: 'b'.repeat(64),
      conditions: first.series[0].conditions,
      bound: 'max',
      value: 150,
    },
  ]);
  assert.equal(first.health.side, 'baseline');
  assert.equal(first.health.versionComparison, 'not-evaluated');
  assert.equal(first.health.counts.uncalibrated, 1);
  assert.ok(first.health.missing.includes('H5.recovery'));
  const singleMet = await run('single-met', base, null, '--targets', target);
  const singleMiss = await run(
    'single-miss',
    await group('slow', [200, 200, 201]),
    null,
    '--targets',
    target,
  );
  assert.equal(singleMet.health.counts.met, 1);
  assert.equal(singleMiss.health.counts.missed, 1);
  const ci = await readFile(join(dir, 'single-miss', 'comparison.md'), 'utf8');
  assert.match(ci, /未评估版本退化/);
  assert.match(ci, /超标 G1.operation.*200 ms.*3.*≤ 150 ms.*收据/);
  const exceptions = JSON.parse(await readFile(join(dir, 'single-miss', 'anomalies.json'), 'utf8'))
    .health.exceptions;
  assert.equal(exceptions[0].current.samples, 3);
  assert.equal(exceptions[0].current.value, 200);
  const onlyCandidate = await run(
    'candidate-only-health',
    base,
    await group('differentMachine', [200, 200, 201], { hardwareId: 'second-machine' }),
    '--targets',
    target,
  );
  assert.equal(onlyCandidate.health.side, 'candidate');
  assert.equal(onlyCandidate.health.baselineOnly.length, 1);
  assert.deepEqual(onlyCandidate.health.counts, {
    met: 0,
    missed: 0,
    uncalibrated: 1,
    'insufficient-evidence': 0,
  });
  const oldProtocol = JSON.parse(await readFile(base));
  oldProtocol.sources.forEach((s) => (s.protocolVersion = 0));
  const incompatible = await run(
    'old-base',
    await save('old.json', oldProtocol),
    next,
    '--targets',
    target,
  );
  assert.equal(incompatible.series[0].status, 'incomparable');
  assert.equal(incompatible.health.counts.met, 1);
  const missingCandidate = await run(
    'empty-candidate',
    base,
    await save('empty.json', { kind: 'unsupported' }),
    '--targets',
    target,
  );
  assert.equal(missingCandidate.health.baselineOnly.length, 1);
  assert.ok(missingCandidate.health.missing.includes('G1.operation'));
  assert.ok(Object.values(missingCandidate.health.counts).every((n) => n === 0));
  const tooFew = await run('single-too-few', await group('one', [200]), null, '--targets', target);
  assert.equal(tooFew.health.counts['insufficient-evidence'], 1);
  const result = await run(
    'pair',
    join(dir, 'single', 'comparison.json'),
    next,
    '--targets',
    target,
  );
  assert.equal(result.series[0].status, 'descriptive-regression');
  assert.equal(result.series[0].targetStatus, 'met');
  assert.equal(result.series[0].delta, 40);
  assert.equal(result.series[0].relative, 0.4);
  const same = await run('self', base, base);
  assert.ok(same.series[0].reasons.includes('same-build'));
  const other = await group('other', [999, 999, 999], { hardwareId: 'other' }),
    mixed = await run('different', base, other);
  assert.ok(
    mixed.series.every(
      (s) => s.status === 'incomparable' && s.reasons.includes('mismatch-hardware'),
    ),
  );
  const tiny = await group('tiny', [500]);
  assert.ok((await run('few', base, tiny)).series[0].reasons.includes('insufficient-recordings'));
  const zero = await group('zero', [0, 0, 0]);
  const rise = (await run('zero-case', zero, next)).series[0];
  assert.equal(rise.relative, null);
  assert.equal(rise.status, 'descriptive-difference');
  const spec = JSON.parse(await readFile(next));
  spec.sources.forEach((s) => (s.definitionVersion = 2));
  assert.ok(
    (await run('version', base, await save('v2.json', spec))).series[0].reasons.includes(
      'unsupported-definition-or-protocol',
    ),
  );
  for (const file of ['comparison.json', 'comparison.md', 'comparison.html', 'anomalies.json']) {
    const text = await readFile(join(dir, 'pair', file), 'utf8');
    assert.doesNotMatch(text, /PRIVATE-SECRET|private-machine/);
  }
  await main(['--baseline', base, '--markdown-only', join(dir, 'ci.md')]);
  assert.equal(
    await readFile(join(dir, 'ci.md'), 'utf8'),
    await readFile(join(dir, 'single', 'comparison.md'), 'utf8'),
  );
});
test('an older peak-only snapshot keeps its observation and reports missing recovery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cindy-peak-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'old.json'),
    out = join(dir, 'report');
  await writeFile(
    input,
    JSON.stringify({
      kind: 'cindy-unified-performance',
      schemaVersion: 1,
      protocolVersion: 1,
      inputs: [],
      evidence: [
        {
          side: 'baseline',
          id: 'H5.peak',
          adapter: 'tool-output-memory',
          conditions: { scenario: 'renderer-working-set' },
          run: 'b'.repeat(64),
          eligible: true,
          definitionVersion: 1,
          protocol: 1,
          data: { count: 1, median: 123, p95: 123, max: 123 },
        },
      ],
    }),
  );
  const r = await main(['--baseline', input, '--out', out]);
  assert.deepEqual(r.health.missingRecovery, [0]);
  assert.ok(r.health.missing.includes('H5.recovery'));
  assert.equal(r.health.counts.uncalibrated, 1);
  assert.match(await readFile(join(out, 'comparison.md'), 'utf8'), /同条件回落读数缺失/);
});
test('missing fields, real zero failures, no attempts, cache splits and incomplete curve grids stay distinct', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cindy-unified-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inputs = [
    {
      schema: 'cindy-resource-soak',
      status: 'completed',
      operationDenominator: { attempted: 0, completed: 0, failed: 0, timeout: 0 },
    },
    { kind: 'cindy-performance-summary', schemaVersion: 99 },
    { schema: 'cindy-resource-soak', operationDenominator: { failed: 1 } },
    {
      schema: 'cindy-native-session-growth',
      engine: 'codex',
      passed: true,
      turns: [{ turn: 1, beforeBytes: 0, afterBytes: 12, deltaBytes: 12 }],
    },
    {
      schema: 'cindy-native-session-growth',
      engine: 'codex',
      passed: true,
      turns: [{ turn: 2, beforeBytes: 12, afterBytes: 14, deltaBytes: 2 }],
    },
    {
      kind: 'cindy-synthetic-sqlite-history-benchmark',
      schemaVersion: 1,
      cacheState: 'warm',
      freshConnectionCacheState: 'fresh',
      samples: [{ pageMs: 0 }],
      freshConnectionSamples: [{ page: { pageMs: 2 } }],
    },
  ];
  const args = [];
  for (const [i, x] of inputs.entries()) {
    const file = join(dir, i + '.json');
    await writeFile(file, JSON.stringify(x));
    args.push('--baseline', file);
  }
  const r = await main([...args, '--out', join(dir, 'result')]);
  assert.equal(r.series.find((s) => s.id === 'I2.failed').baseline.value, null);
  assert.equal(r.series.find((s) => s.id === 'F4.nativeBytes').baseline.gridMismatch, true);
  assert.deepEqual(
    r.series
      .filter((s) => s.id === 'F2.pageMs')
      .map((s) => s.baseline.value)
      .sort(),
    [0, 2],
  );
  assert.equal(r.inputs.filter((i) => !i.rows).length, 2);
});
