import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsHeapSnapshot } from '@/debug/jankMetrics';
import { setStructuredDiagnosticSink } from '@/debug/structuredDiagnosticEvents';
import { createHistoryPressureMonitor } from './historyMemoryPressure';

const held = vi.hoisted(() => ({ detachedCount: 0, reads: 0 }));
vi.mock('@/debug/runtimePressure', () => ({
  readHeapContext: (heap: JsHeapSnapshot) => {
    held.reads += 1;
    return { heapSizeMiBTotal: heap.heapMb, detachedCount: held.detachedCount };
  },
}));
const heapOf = (usedMb: number): JsHeapSnapshot => ({ usedMb, heapMb: usedMb + 100 });

beforeEach(() => { Object.assign(held, { detachedCount: 0, reads: 0 }); });

it('releases on sustained pressure or a very high sample, even with upload off, and limits churn', () => {
  let now = 0;
  let used = 1100;
  const read = vi.fn(() => heapOf(used));
  const release = vi.fn(() => {
    held.detachedCount = 0;
    return { messageCacheMiBTotal: 13, evictedCount: 2 };
  });
  const monitor = createHistoryPressureMonitor(release, read, () => now);
  monitor.resume();
  now = 29000;
  monitor.sample();
  expect(read).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  now = 30000;
  monitor.sample();
  now = 60000;
  monitor.sample();
  expect(release).toHaveBeenCalledTimes(1);
  expect(held.reads).toBe(1);
  const sink = vi.fn();
  setStructuredDiagnosticSink(sink);
  try {
    now = 345000;
    monitor.resume();
    expect(release).toHaveBeenCalledTimes(1);
    used = 1650;
    held.detachedCount = 4;
    now += 30000;
    monitor.sample();
    expect(release).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: 'MOBILE_HEAP_HIGH', meta: expect.objectContaining({
        heapMiBTotal: 1650, evictedCount: 2, messageCacheMiBTotal: 13, foregroundElapsedMs: 30000,
        heapSizeMiBTotal: 1750, detachedCount: 4,
      }),
    }));
  } finally {
    setStructuredDiagnosticSink(null);
  }
});

it('shares the release cooldown across Android trims and heap samples without requiring a heap reading', () => {
  let now = 0;
  const read = vi.fn(() => heapOf(1600));
  const release = vi.fn(() => ({ messageCacheMiBTotal: 1, evictedCount: 1 }));
  const monitor = createHistoryPressureMonitor(release, read, () => now);
  monitor.trim();
  monitor.trim();
  expect(read).not.toHaveBeenCalled();
  now = 30_000;
  monitor.resume();
  now = 299_999;
  monitor.trim();
  expect(release).toHaveBeenCalledTimes(1);
  now = 300_000;
  monitor.trim();
  expect(release).toHaveBeenCalledTimes(2);
});

describe('heap growth', () => {
  const sink = vi.fn();
  let now = 0;
  let used = 0;
  const open = (run = { growthReported: false }) => createHistoryPressureMonitor(
    () => ({ messageCacheMiBTotal: 0, evictedCount: 0 }), () => used ? heapOf(used) : null, () => now, run,
  );
  function hold(monitor: ReturnType<typeof open>, minutes: number, reading: (index: number) => number) {
    for (let index = 0; index < minutes * 2; index += 1) {
      now += 30_000;
      vi.setSystemTime(now);
      used = reading(index);
      monitor.sample();
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    now = 0;
    used = 300;
    sink.mockClear();
    setStructuredDiagnosticSink(sink);
  });

  afterEach(() => {
    setStructuredDiagnosticSink(null);
    vi.useRealTimers();
  });

  it('reports once per app run when even the lowest reading has climbed', () => {
    const run = { growthReported: false };
    const monitor = open(run);
    held.detachedCount = 5;
    monitor.resume();
    for (const task of ['a', 'b', 'a']) monitor.taskOpened(task);
    hold(monitor, 5, () => 520);
    hold(monitor, 4.5, (index) => 740 + index * 20);
    expect(sink).not.toHaveBeenCalled();
    hold(monitor, 0.5, () => 980);
    expect(sink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: 'MOBILE_HEAP_GROWTH',
      meta: {
        appState: 'active', heapGrowthMiBTotal: 440, heapMiBTotal: 740, foregroundElapsedMs: 600_000,
        heapSizeMiBTotal: 1_080, detachedCount: 5, openedTaskCount: 2,
      },
    }));
    hold(monitor, 20, (index) => 1_000 + index);
    const remounted = open(run);
    now += 3_600_000;
    used = 300;
    remounted.resume();
    hold(remounted, 10, () => 900);
    expect(sink.mock.calls.filter(([event]) => event.code === 'MOBILE_HEAP_GROWTH')).toHaveLength(1);
  });

  it.each([
    ['garbage that is collected within the window', (index: number) => index % 10 === 7 ? 320 : 900],
    ['steep growth from a small heap', () => 690],
    ['a missing reading', () => 0],
  ])('ignores %s', (_label, reading) => {
    const monitor = open();
    used = 200;
    monitor.resume();
    hold(monitor, 30, reading);
    expect(sink).not.toHaveBeenCalled();
  });

  it('ignores a heap that was already large when the foreground session began', () => {
    const monitor = open();
    used = 800;
    monitor.resume();
    hold(monitor, 30, () => 990);
    expect(sink).not.toHaveBeenCalled();
  });

  it('measures again after the app returns to the foreground', () => {
    const monitor = open();
    monitor.resume();
    monitor.taskOpened('a');
    hold(monitor, 4.5, () => 900);
    monitor.resume();
    hold(monitor, 30, () => 950);
    expect(sink).not.toHaveBeenCalled();
    used = 400;
    now += 30_000;
    monitor.resume();
    hold(monitor, 5, () => 900);
    expect(sink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      meta: expect.objectContaining({ heapGrowthMiBTotal: 500, foregroundElapsedMs: 300_000, openedTaskCount: 0 }),
    }));
  });

  it('keeps the one report available until diagnostics accept it', () => {
    const monitor = open();
    setStructuredDiagnosticSink(null);
    monitor.resume();
    hold(monitor, 5, () => 900);
    setStructuredDiagnosticSink(sink);
    used = 300;
    now += 30_000;
    monitor.resume();
    hold(monitor, 5, () => 900);
    expect(sink).toHaveBeenCalledOnce();
  });
});
