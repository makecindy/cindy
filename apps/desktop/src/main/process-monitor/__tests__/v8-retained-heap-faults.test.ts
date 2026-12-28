import { PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../v8-code-space.js', () => ({
  V8_CODE_RANGE_LIMIT_BYTES: 256 * 2 ** 20,
  readV8CodeSpace: () => ({ usedBytes: 0, committedBytes: 0.6 * 256 * 2 ** 20 }),
}));

let collect: () => void;

beforeEach(() => {
  v8.setFlagsFromString('--expose-gc');
  collect = vm.runInNewContext('gc') as () => void;
});

afterEach(() => { vi.restoreAllMocks(); });

const failure = () => { throw new Error('profiler unavailable'); };

it.each([
  { fault: 'start throws', method: 'start', implementation: failure },
  { fault: 'stop throws', method: 'stop', implementation: failure },
  { fault: 'stop returns nothing', method: 'stop', implementation: () => undefined },
] as const)('turns the reading off once and keeps judging machine code pressure when $fault', async ({ method, implementation }) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  // reset-modules: the tracker is a process-lifetime singleton and a failed one must not restart.
  vi.resetModules();
  const tracker = await import('../v8-retained-heap.js');
  const policy = await import('../../remote-agent/host/idleReclaimPolicy.js');
  if (method === 'stop') {
    tracker.startV8RetainedHeapTracking();
    collect();
    expect(tracker.readV8RetainedHeapBytes()).toBeGreaterThan(0);
  }
  vi.spyOn(v8.GCProfiler.prototype, method).mockImplementation(implementation as never);

  const notified = new Promise<void>(resolve => {
    const observer = new PerformanceObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe({ entryTypes: ['gc'] });
  });
  collect();
  await notified;

  expect(tracker.readV8RetainedHeapBytes()).toBeUndefined();
  const snapshot = policy.readProcessV8HeapSnapshot();
  expect(snapshot).not.toHaveProperty('v8HeapRetainedBytes');
  expect(snapshot?.v8HeapUsedBytes).toBeGreaterThan(0);
  expect(policy.evaluateV8HeapPressure(snapshot!, false)).toBe(true);
  expect(warn).toHaveBeenCalledTimes(1);
});
