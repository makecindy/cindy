import assert from 'node:assert/strict';
import test from 'node:test';
import { parseToolOutputOptions } from './tool-output-memory.mjs';
import { parseH5DiagnosticOptions } from './tool-output-memory-diagnostic.mjs';
import { H5_SCOPE, summarizeToolOutputRun, summarizeToolOutputRuns } from './tool-output-memory-metrics.mjs';
import { summarizeH5DiagnosticRun, summarizeH5DiagnosticRuns } from './tool-output-memory-diagnostic-metrics.mjs';

// Test value: H5 must reject incomplete phase coverage or process replacement
// before reporting an apparent memory peak/recovery. Smallest failure: one
// renderer PID change in a full synthetic timeline. Tier: unit, no Electron.
const sample = (atEpochMs, rendererPid = 2) => ({
  atEpochMs,
  processes: [
    { role: 'main', pid: 1, workingSetKB: 1024 + (atEpochMs >= 1100 ? 1024 : 0) },
    { role: 'renderer', pid: rendererPid, workingSetKB: 2048 + (atEpochMs >= 1100 ? 2048 : 0) },
    { role: 'tool-host', pid: 3, workingSetKB: 1024 + (atEpochMs >= 1100 ? 4096 : 0) },
  ],
});
const report = () => ({
  scope: H5_SCOPE, bytes: 65_536, outcome: 'completed', hidden: true, offscreen: true,
  childAlive: true, pageErrors: 0, externalRequests: 0,
  renderedBytes: 65_536, clearedBytes: 0,
  phases: { baselineEndAt: 1000, clearAt: 3000, endedAt: 8200 },
  samples: Array.from({ length: 83 }, (_, index) => sample(index * 100)),
});

test('fixed H5 phase summary reports peak and recovery separately for three stable processes', () => {
  const run = summarizeToolOutputRun(report());
  assert.equal(run.eligible, true);
  assert.equal(run.processes.renderer.peakAboveBaselineMiB, 2);
  assert.equal(run.processes['tool-host'].residualAboveBaselineMiB, 4);
  const summary = summarizeToolOutputRuns([report(), report(), report()]);
  assert.equal(summary.status, 'passed');
  assert.equal(summary.sizes[65_536].renderer.count, 3);
});

test('H5 refuses PID replacement, zero working set, missing recovery, failed delivery and unknown sizes', () => {
  const replaced = report();
  replaced.samples[20] = sample(2000, 99);
  assert.equal(summarizeToolOutputRun(replaced).eligible, false);
  const zero = report();
  zero.samples[70] = { ...zero.samples[70], processes: zero.samples[70].processes.map((process) =>
    process.role === 'renderer' ? { ...process, workingSetKB: 0 } : process) };
  assert.ok(summarizeToolOutputRun(zero).reasons.includes('renderer-identity-or-counter-invalid'));
  const incomplete = report();
  incomplete.samples = incomplete.samples.filter((row) => row.atEpochMs < 5900);
  assert.ok(summarizeToolOutputRun(incomplete).reasons.includes('renderer-phase-coverage-invalid'));
  assert.equal(summarizeToolOutputRun({ ...report(), renderedBytes: 0 }).eligible, false);
  assert.throws(() => summarizeToolOutputRuns([replaced]));
  assert.throws(() => parseToolOutputOptions([
    '--out', 'new', '--hardware-id', 'anonymous', '--sizes', '999',
  ]));
});

test('H5 option parser requires bounded fixed byte sizes and an anonymous output', () => {
  const parsed = parseToolOutputOptions([
    '--out', 'new', '--hardware-id', 'anonymous', '--sizes', '65536,1048576', '--runs', '2',
  ]);
  assert.deepEqual(parsed.sizes, [65_536, 1_048_576]);
  assert.equal(parsed.runs, 2);
  assert.throws(() => parseToolOutputOptions([
    '--out', 'new', '--hardware-id', 'person@example.com',
  ]));
});

test('4 MiB GC diagnostic requires real heap and phase windows for each card mode', () => {
  const diagnostic = (cardMode) => ({
    ...report(), bytes: 4_194_304, renderedBytes: 4_194_304,
    cardMode, recoveryMs: 30_000,
    phases: { baselineEndAt: 1000, clearAt: 3000, gcAt: 8000, endedAt: 33_000 },
    samples: Array.from({ length: 331 }, (_, index) => sample(index * 100)),
    heap: {
      baselineRenderer: { usedSize: 10_000_000 },
      loadedRenderer: { usedSize: 20_000_000 },
      beforeRendererGc: { usedSize: 18_000_000 },
      afterRendererGc: { usedSize: 12_000_000 },
      endRenderer: { usedSize: 12_000_000 },
      beforeToolGc: { heapUsedBytes: 5_000_000 },
      afterToolGc: { heapUsedBytes: 3_000_000 },
      endTool: { heapUsedBytes: 3_000_000 },
    },
  });
  const expanded = diagnostic('expanded');
  const collapsed = diagnostic('collapsed');
  const discarded = { ...diagnostic('discarded'), renderedBytes: null, acknowledgedBytes: 4_194_304, retainedBytes: 0 };
  assert.equal(summarizeH5DiagnosticRun(expanded).eligible, true);
  assert.equal(summarizeH5DiagnosticRun(discarded).eligible, true);
  assert.ok(summarizeH5DiagnosticRun({ ...discarded, retainedBytes: 4_194_304 }).reasons
    .includes('render-delivery-invalid'));
  assert.equal(summarizeH5DiagnosticRuns([expanded, collapsed, discarded]).status, 'passed');
  assert.throws(() => summarizeH5DiagnosticRuns([expanded, collapsed]), /Missing H5 mode: discarded/);
  assert.ok(summarizeH5DiagnosticRun({ ...expanded, heap: null }).reasons
    .includes('renderer-heap-beforeRendererGc-invalid'));
  assert.throws(() => parseH5DiagnosticOptions([
    '--out', 'new', '--hardware-id', 'anonymous', '--runs', '4',
  ]));
});
