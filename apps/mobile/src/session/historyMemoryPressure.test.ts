import { expect, it, vi } from 'vitest';
import type { JsHeapSnapshot } from '@/debug/jankMetrics';
import { resetMobileHealthThrottle, setStructuredDiagnosticSink } from '@/debug/structuredDiagnosticEvents';
import { createHistoryPressureMonitor } from './historyMemoryPressure';

it('releases on sustained pressure or a very high sample, even with upload off, and limits churn', () => {
  let now = 0;
  let used = 1100;
  const read = vi.fn(() => used);
  const release = vi.fn(() => ({ messageCacheMiBTotal: 13, evictedCount: 2 }));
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
  const sink = vi.fn();
  setStructuredDiagnosticSink(sink);
  try {
    now = 345000;
    monitor.resume();
    expect(release).toHaveBeenCalledTimes(1);
    used = 1650;
    now += 30000;
    monitor.sample();
    expect(release).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: 'MOBILE_HEAP_HIGH', meta: expect.objectContaining({
        heapMiBTotal: 1650, evictedCount: 2, messageCacheMiBTotal: 13, foregroundElapsedMs: 30000,
      }),
    }));
  } finally {
    setStructuredDiagnosticSink(null);
  }
});

it('shares the release cooldown across Android trims and heap samples without requiring a heap reading', () => {
  let now = 0;
  const read = vi.fn(() => 1600);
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

it('attaches Hermes heap details and container counts only when reporting pressure and isolates reader failures', () => {
  let now = 0;
  const snapshot = { usedMb: 1640.4, heapMb: 1792.2, externalMb: 35.6, gcCount: 74 };
  const read = vi.fn(() => snapshot);
  const release = vi.fn(() => ({ messageCacheMiBTotal: 1, evictedCount: 0 }));
  const readDiagnostics = vi.fn((heap: JsHeapSnapshot | null) => ({
    heapSizeMiBTotal: heap ? Math.round(heap.heapMb) : undefined,
    externalMiBTotal: heap?.externalMb !== undefined ? Math.round(heap.externalMb) : undefined,
    gcCount: heap?.gcCount,
    historyMessageCount: 0,
    historyConsumerCount: 3,
    storeSubscriberCount: 19,
  }));
  const sink = vi.fn();
  setStructuredDiagnosticSink(sink);
  try {
    const monitor = createHistoryPressureMonitor(release, read, () => now, readDiagnostics);
    monitor.trim();
    expect(readDiagnostics).not.toHaveBeenCalled();

    now = 300_000;
    monitor.resume();
    expect(read).toHaveBeenCalledTimes(1);
    expect(readDiagnostics).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(sink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: 'MOBILE_HEAP_HIGH',
      meta: {
        appState: 'active',
        foregroundElapsedMs: 0,
        heapMiBTotal: 1640,
        heapSizeMiBTotal: 1792,
        externalMiBTotal: 36,
        gcCount: 74,
        messageCacheMiBTotal: 1,
        evictedCount: 0,
        historyMessageCount: 0,
        historyConsumerCount: 3,
        storeSubscriberCount: 19,
      },
    }));

    sink.mockClear();
    resetMobileHealthThrottle();
    readDiagnostics.mockImplementationOnce(() => { throw new Error('reader failed'); });
    now += 300_000;
    monitor.sample();
    expect(sink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: 'MOBILE_HEAP_HIGH',
      meta: expect.objectContaining({
        heapMiBTotal: 1640,
        messageCacheMiBTotal: 1,
        evictedCount: 0,
      }),
    }));
  } finally {
    setStructuredDiagnosticSink(null);
  }
});
