import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, open } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { compareSummaries, comparisonMarkdown } from './comparison.mjs';
import { main } from './compare.mjs';

// Pure comparison contract: independent recordings, strict conditions, missing evidence stays missing.
// CLI integration adds exclusive output preservation; no browser, model or network dependencies.
const run = (id, value = 100, revision = 'base') => ({ schemaVersion: 1, kind: 'cindy-performance-summary',
  manifest: { scenario: 'scroll', workloadId: 'fixed-v1', scope: 'fixture', cacheState: 'warm', platform: 'win32',
    arch: 'x64', runtimeVersion: '1', hardwareId: 'anonymous-a', viewport: { width: 800, height: 600 }, revision },
  source: { sha256: id.toString(16).padStart(64, '0'), mode: 'performance' }, quality: { eligible: true, reasons: [] },
  metrics: { latency: { unit: 'ms', count: 20, median: value, p95: value, max: value } } });
const group = (start, value, revision) => [0, 1, 2].map(i => run(start + i, value, revision));

test('detects descriptive regression from three independent per-run medians', () => {
  const result = compareSummaries(group(1, 100, 'base'), group(4, 125, 'next'));
  assert.equal(result.metrics[0].status, 'descriptive-regression');
  assert.equal(result.metrics[0].relativeChange, 0.25);
  assert.match(comparisonMarkdown(result), /不代表统计显著性/);
});
test('uses median of run medians, never event-count weighted pools', () => {
  const a = group(1, 100, 'base'); a[0].metrics.latency = { unit: 'ms', count: 10000, median: 10000, p95: 10000, max: 10000 };
  assert.equal(compareSummaries(a, group(4, 125, 'next')).metrics[0].baseline, 100);
});
test('exports only fixed conditions and build fields and escapes Markdown formatting', () => {
  const a = group(1, 100, 'base|<tag>\nline'), b = group(4, 125, 'next');
  a.forEach(run => { run.manifest.extraSecret = 'private-marker'; run.source.path = '/private/location'; });
  b.forEach(run => run.manifest.dirtyFingerprint = 'dirty`|tag');
  const result = compareSummaries(a, b);
  assert.equal(result.conditions.scenario, 'scroll'); assert.equal(result.conditions.viewport.width, 800);
  assert.equal(result.builds.baseline.revision, 'base|<tag>\nline');
  assert.equal(result.builds.candidate.dirtyFingerprint, 'dirty`|tag');
  assert.doesNotMatch(JSON.stringify(result), /extraSecret|private-marker|private\/location/);
  const markdown = comparisonMarkdown(result);
  assert.doesNotMatch(markdown, /<tag>|base\||dirty`|base.*\nline/);
  assert.match(markdown, /工作量：fixed-v1/); assert.match(markdown, /候选构建：next/);
});
test('all fixed conditions and recording mode reject comparison', () => {
  for (const key of ['scenario', 'workloadId', 'scope', 'cacheState', 'platform', 'arch', 'runtimeVersion', 'hardwareId']) {
    const b = group(4, 125, 'next'); b[0].manifest[key] = 'different';
    assert.equal(compareSummaries(group(1, 100, 'base'), b).status, 'incomparable', key);
  }
  const b = group(4, 125, 'next'); b[0].manifest.viewport.width++;
  assert.equal(compareSummaries(group(1), b).status, 'incomparable');
  b[0] = run(4, 125, 'next'); b[0].source.mode = 'task-chain';
  assert.equal(compareSummaries(group(1), b).status, 'incomparable');
});
test('missing manifest, schema, source and empty groups cannot produce conclusions', () => {
  const a = run(1); delete a.manifest.hardwareId;
  assert.equal(compareSummaries([a], [run(2)]).status, 'incomparable');
  assert.equal(compareSummaries([], [run(2)]).status, 'incomparable');
  assert.equal(compareSummaries([{ ...run(1), schemaVersion: 2 }], [run(2)]).status, 'incomparable');
  assert.equal(compareSummaries([{ ...run(1), source: {} }], [run(2)]).status, 'incomparable');
});
test('equal unknown environment labels never prove equivalent conditions', () => {
  for (const value of ['unknown', 'unrecorded', '', 'N/A', 'unspecified']) {
    const a = run(1), b = run(2); a.manifest.hardwareId = b.manifest.hardwareId = value;
    assert.equal(compareSummaries([a], [b]).status, 'incomparable');
  }
});
test('same build has no optimization conclusion; dirty fingerprint differences identify different builds', () => {
  const a = group(1, 100, 'base'), b = group(4, 200, 'base');
  assert.equal(compareSummaries(a, b).status, 'same-build');
  assert.equal(compareSummaries(a, b).metrics[0].status, 'descriptive-difference');
  b.forEach(r => r.manifest.dirtyFingerprint = 'changed');
  assert.equal(compareSummaries(a, b).metrics[0].status, 'descriptive-regression');
  b[0].manifest.revision = 'another';
  assert.equal(compareSummaries(a, b).status, 'incomparable');
});
test('duplicate hashes and cross-group reused sources do not create independence', () => {
  const a = run(1), b = group(4, 200, 'next');
  const result = compareSummaries([a, a, a], b);
  assert.equal(result.samples.baseline, 1); assert.equal(result.samples.excluded.baseline.duplicate, 2);
  assert.equal(result.metrics[0].reason, 'insufficient-samples');
  const overlap = group(1, 100, 'base'); b[0].source.sha256 = overlap[0].source.sha256;
  assert.equal(compareSummaries(overlap, b).metrics[0].reason, 'source-overlap');
});
test('partial and hidden quality samples are excluded, not zero-filled', () => {
  const b = group(4, 200, 'next');
  b[0].quality = { eligible: false, reasons: ['partial'] }; b[1].quality.reasons = ['hidden'];
  const result = compareSummaries(group(1, 100, 'base'), b);
  assert.equal(result.samples.candidate, 1); assert.equal(result.metrics[0].candidate, 200);
  assert.equal(result.metrics[0].reason, 'insufficient-samples');
});
test('zero and negative baselines keep relative changes unknown', () => {
  for (const value of [0, -10]) {
    const result = compareSummaries(group(1, value, 'base'), group(4, 20, 'next'));
    assert.equal(result.metrics[0].relativeChange, null);
    assert.equal(result.metrics[0].status, 'descriptive-difference');
    assert.doesNotMatch(JSON.stringify(result), /Infinity|NaN/);
  }
});
test('requires both relative and unit-specific absolute thresholds', () => {
  assert.equal(compareSummaries(group(1, 1, 'base'), group(4, 2, 'next')).metrics[0].status, 'descriptive-difference');
  for (const [unit, before, after] of [['MiB', 10, 20], ['percent', 5, 10], ['count', 1, 2]]) {
    const a = group(1, before, 'base'), b = group(4, after, 'next');
    [...a, ...b].forEach(r => r.metrics.latency.unit = unit);
    assert.equal(compareSummaries(a, b).metrics[0].status, 'descriptive-regression');
  }
});
test('metrics with missing samples, nonfinite values or mismatched units remain unavailable', () => {
  for (const metric of [{ unavailable: 'disabled' }, { unit: 'ms', count: 1, median: NaN, p95: 2, max: 2 }]) {
    const b = group(4, 125, 'next'); b.forEach(r => r.metrics.latency = metric);
    assert.equal(compareSummaries(group(1), b).metrics[0].status, 'unavailable');
  }
  const b = group(4, 125, 'next'); b.forEach(r => r.metrics.latency.unit = 'MiB');
  assert.equal(compareSummaries(group(1), b).metrics[0].reason, 'unit-mismatch');
});
test('CLI repeats groups, writes JSON and Markdown, and refuses overwrite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-comparison-test-'));
  try {
    const args = [];
    for (const [label, runs] of [['baseline', group(1, 100, 'base')], ['candidate', group(4, 125, 'next')]]) {
      for (let i = 0; i < runs.length; i++) { const file = join(root, `${label}-${i}.json`); await writeFile(file, JSON.stringify(runs[i])); args.push(`--${label}`, file); }
    }
    const out = join(root, 'result'); args.push('--out', out);
    assert.equal((await main(args)).metrics[0].status, 'descriptive-regression');
    const saved = await readFile(join(out, 'comparison.json'), 'utf8');
    assert.match(await readFile(join(out, 'comparison.md'), 'utf8'), /latency/);
    await assert.rejects(main(args), { code: 'EEXIST' });
    assert.equal(await readFile(join(out, 'comparison.json'), 'utf8'), saved);
    await assert.rejects(main(['--baseline']), /Expected/);
  } finally {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('cindy-comparison-test-'));
    await rm(root, { recursive: true, force: true });
  }
});
test('CLI bounds input and errors never print source text or private paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-comparison-test-'));
  try {
    const bad = join(root, 'private-source-name.json');
    await writeFile(bad, '{private-document-secret invalid-json');
    const cli = fileURLToPath(new URL('./compare.mjs', import.meta.url));
    for (const input of [bad, join(root, 'private-missing.json')]) {
      const child = spawnSync(process.execPath, [cli, '--baseline', input, '--candidate', input, '--out', join(root, 'output')], { encoding: 'utf8' });
      assert.equal(child.status, 1);
      assert.equal(child.stdout, '');
      assert.match(child.stderr, /^Comparison failed: invalid or unavailable input/);
      assert.doesNotMatch(child.stderr, /private|document-secret|SyntaxError/);
      assert.ok(!child.stderr.includes(root));
    }
    const oversized = join(root, 'oversized.json'); const handle = await open(oversized, 'wx');
    try { await handle.truncate(16 * 1024 * 1024 + 1); } finally { await handle.close(); }
    await assert.rejects(main(['--baseline', oversized, '--candidate', bad, '--out', join(root, 'output')]), /bounded regular file/);
  } finally {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('cindy-comparison-test-'));
    await rm(root, { recursive: true, force: true });
  }
});
