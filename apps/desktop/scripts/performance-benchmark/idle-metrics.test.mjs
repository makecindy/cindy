import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeIdlePhase, summarizeIdleRuns } from './idle-metrics.mjs';
import { parseIdleOptions } from './idle-run.mjs';

const phase = (mainCpu = 0.01, rendererCpu = 0.02) => ({
  hidden: true,
  offscreen: true,
  documentVisible: true,
  networkBlockedRequests: 0,
  samples: [0, 500, 1000].map((at, index) => ({
    atEpochMs: 1000 + at,
    collectionMs: 1,
    processes: [
      {
        role: 'main',
        pid: 10,
        createdAt: 1,
        cpuSeconds: 1 + (mainCpu * index) / 2,
        workingSetKB: 1024,
      },
      {
        role: 'renderer',
        pid: 11,
        createdAt: 2,
        cpuSeconds: 1 + (rendererCpu * index) / 2,
        workingSetKB: 2048,
      },
    ],
  })),
});

test('summarizes cumulative CPU by stable role and preserves sampler wall overhead', () => {
  const result = summarizeIdlePhase(phase());
  assert.ok(Math.abs(result.processes.main.cpuCorePercent - 1) < 1e-9);
  assert.ok(Math.abs(result.processes.renderer.cpuCorePercent - 2) < 1e-9);
  assert.equal(result.samplerWallMs, 3);
  assert.equal(result.samplerWallPercentUpperBound, 0.3);
  const runs = summarizeIdleRuns([{ blank: phase(0.01, 0.02), companion: phase(0.03, 0.04) }]);
  assert.ok(Math.abs(runs.metrics['companion.renderer.cpuCorePercent'].median - 4) < 1e-9);
});

test('rejects background, missing role, reused PID and non-monotonic CPU', () => {
  assert.throws(() => summarizeIdlePhase({ ...phase(), hidden: false }));
  const missing = phase();
  missing.samples[1].processes.pop();
  assert.throws(() => summarizeIdlePhase(missing));
  const reused = phase();
  reused.samples[1].processes[0].pid = 12;
  assert.throws(() => summarizeIdlePhase(reused));
  const backwards = phase();
  backwards.samples[2].processes[0].cpuSeconds = 0.5;
  assert.throws(() => summarizeIdlePhase(backwards));
});

test('requires a bounded workload and anonymous output label', () => {
  assert.equal(parseIdleOptions(['--out', 'new', '--hardware-id', 'host-a']).runs, 3);
  assert.throws(() => parseIdleOptions(['--out', 'new', '--hardware-id', 'owner@example.com']));
  assert.throws(() => parseIdleOptions(['--out', 'new', '--hardware-id', 'host-a', '--runs', '0']));
  assert.throws(() =>
    parseIdleOptions(['--out', 'new', '--hardware-id', 'host-a', '--runs', '1', '--runs', '2']),
  );
});
