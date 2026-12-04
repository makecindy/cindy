import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {
  STABILITY_SCOPE,
  summarizeStabilityRun,
  summarizeStabilityRuns,
} from './resource-stability-metrics.mjs';
import { classifyStabilityFailure, parseStabilityOptions } from './resource-stability.mjs';

test('failed run classification reports a fixed code without exception content', () => {
  assert.equal(classifyStabilityFailure(new Error('cycle-timeout'), false), 'cycle-timeout');
  assert.equal(classifyStabilityFailure(new Error('C:\\private\\token.txt'), false), 'host-error');
  assert.equal(classifyStabilityFailure(new Error('secret'), true), 'renderer-crash');
});

const sample = (atEpochMs, mainCpu, rendererCpu, rendererPid = 6) => ({
  atEpochMs,
  collectionMs: 1,
  processes: [
    {
      role: 'main',
      pid: 5,
      createdAt: 1,
      cpuSeconds: mainCpu,
      workingSetKB: 1024 + (atEpochMs - 1000) / 10,
    },
    {
      role: 'renderer',
      pid: rendererPid,
      createdAt: 1,
      cpuSeconds: rendererCpu,
      workingSetKB: 2048 + (atEpochMs - 1000) / 5,
    },
  ],
});
const report = () => ({
  kind: 'cindy-resource-stability-report',
  version: 1,
  scope: STABILITY_SCOPE,
  cyclesPlanned: 6,
  cycleIntervalMs: 1000,
  outcome: 'completed',
  hidden: true,
  offscreen: true,
  documentVisible: true,
  networkBlockedRequests: 0,
  cycles: [10, 12, 14, 18, 20, 22].map((durationMs, index) => ({
    index: index + 1,
    status: 'completed',
    durationMs,
  })),
  samples: [sample(1000, 1, 1), sample(2000, 1.01, 1.02), sample(3000, 1.02, 1.04)],
});

test('long-run summary keeps timeline, early/late actions, CPU and memory separate', () => {
  const run = summarizeStabilityRun(report());
  assert.equal(run.eligible, true);
  assert.equal(run.earlyCycleMs, 11);
  assert.equal(run.lateCycleMs, 21);
  assert.equal(run.processes.renderer.memoryDeltaMiB, 400 / 1024);
  const summary = summarizeStabilityRuns([report(), report(), report()]);
  assert.equal(summary.eligibleRunCount, 3);
  assert.equal(summary.completedCycles, 18);
  assert.equal(summary.metrics['renderer.memoryDeltaMiB'].count, 3);
  assert.equal(summary.quality.descriptiveOnly, false);
  assert.equal(summary.observedRendererCrashes, 0);
});

test('crash, timeout, process replacement and hidden windows are not successful samples', () => {
  const crashed = { ...report(), outcome: 'renderer-crash', cycles: report().cycles.slice(0, 2) };
  const replaced = {
    ...report(),
    samples: [sample(1000, 1, 1), sample(2000, 1.01, 1.02, 7), sample(3000, 1.02, 1.04)],
  };
  const hidden = { ...report(), documentVisible: false };
  assert.equal(summarizeStabilityRun(crashed).eligible, false);
  assert.equal(summarizeStabilityRun(replaced).eligible, false);
  assert.equal(summarizeStabilityRun(hidden).eligible, false);
  const summary = summarizeStabilityRuns([
    report(),
    crashed,
    { ...report(), outcome: 'cycle-timeout' },
  ]);
  assert.equal(summary.eligibleRunCount, 1);
  assert.equal(summary.observedRendererCrashes, 1);
  assert.equal(summary.observedCycleTimeouts, 1);
  assert.equal(summary.quality.descriptiveOnly, true);
  assert.equal(summary.metrics['main.memoryDeltaMiB'].count, 1);
});

test('runner requires bounded workload, anonymous hardware and a new output location', () => {
  const options = parseStabilityOptions(['--hardware-id', 'machine-a', '--out', 'new']);
  assert.equal(options.cycles, 18);
  assert.equal(options.runs, 3);
  assert.ok(path.isAbsolute(options.out));
  assert.throws(() =>
    parseStabilityOptions(['--hardware-id', 'person@example.com', '--out', 'new']),
  );
  assert.throws(() =>
    parseStabilityOptions(['--hardware-id', 'machine-a', '--out', 'new', '--cycles', '5']),
  );
  assert.throws(() =>
    parseStabilityOptions([
      '--hardware-id',
      'machine-a',
      '--out',
      'new',
      '--runs',
      '2',
      '--runs',
      '3',
    ]),
  );
});
