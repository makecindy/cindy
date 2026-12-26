import { assert, test } from 'vitest';
import { summarizeMemory, checkTiming } from '../lib/electron-memory-report.mjs';

const settled = [80, 100, 70, 90, 60].map((renderer) => ({
  phase: 'idle',
  kind: 'settled',
  renderer,
  gpuPid: 12,
  gpu: 50,
}));

test('keeps sampled peaks, median settled values and forced GC separate', () => {
  const { idle } = summarizeMemory([
    { phase: 'idle', kind: 'sample', renderer: 120, gpu: null },
    ...settled,
    { phase: 'idle', kind: 'afterGC', renderer: 130 },
  ]);
  assert.equal(idle.sampledPeak.renderer, 120);
  assert.equal(idle.settledMedian.renderer, 80);
  assert.equal(idle.afterGC.renderer, 130);
  assert.equal(idle.sampledPeak.gpu, null);
  assert.equal(idle.settledMedian.gpu, 50);
  assert.equal(summarizeMemory(settled).idle.afterGC, null);
});

test('rejects partial intervals and process replacement', () => {
  assert.throws(() => summarizeMemory(settled.slice(1)), /Incomplete/);
  assert.throws(
    () => summarizeMemory([...settled, { phase: 'idle', gpuPid: 37 }]),
    /GPU process restarted/,
  );
});

function simulatedRun() {
  const stamp = (ms) => ({ ms, wallMs: 1790000000000 + ms });
  const phase = (offset, durationMs, intervalMs) => ({
    startedAt: stamp(offset),
    endedAt: stamp(offset + durationMs),
    durationMs,
    intervalMs,
  });
  const active = phase(0, 1000, 1000);
  const paused = phase(1000, 1000, 1000);
  const idle = phase(2000, 8 * 3600 * 1000, 15000);
  const rows = [
    { phase: 'active', kind: 'sample', ...active.startedAt },
    { phase: 'paused', kind: 'sample', ...paused.startedAt },
    ...Array.from({ length: idle.durationMs / idle.intervalMs }, (_, i) => ({
      phase: 'idle',
      kind: 'sample',
      ...stamp(2000 + i * idle.intervalMs),
    })),
  ];
  return { rows, end: { active, paused, idle, suspends: [] } };
}

test('verifies eight hours of idle time independently of activity and paused streams', () => {
  const { rows, end } = simulatedRun();
  const { valid, phases } = checkTiming(rows, end);
  assert.equal(valid, true);
  assert.equal(phases.idle.samples, 1920);
  assert.equal(phases.idle.elapsedMs, 28800000);
  assert.equal(phases.idle.maxGapMs, 15000);
});

test('detects a missing interval at start, middle or end without credit for later GC samples', () => {
  for (const index of [2, 802, -1]) {
    const { rows, end } = simulatedRun();
    if (index === 2) rows.splice(index, 2);
    else rows.at(index).kind = 'settled';
    const timing = checkTiming(rows, end);
    assert.equal(timing.valid, false);
    assert.include(timing.issues, 'idle:missing-samples');
  }
});

test('rejects system suspension, clock changes and prematurely completed phases', () => {
  const { rows, end } = simulatedRun();
  end.suspends.push(end.paused.startedAt);
  end.paused.endedAt.ms--;
  rows[100].wallMs += 60000;
  const timing = checkTiming(rows, end);
  assert.equal(timing.valid, false);
  for (const reason of [
    'suspended',
    'paused:too-short',
    'idle:clock-backwards',
    'idle:clock-drift',
  ])
    assert.include(timing.issues, reason);
});
