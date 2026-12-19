import { expect, it, vi } from 'vitest';
import { setStructuredDiagnosticSink } from '@/debug/structuredDiagnosticEvents';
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
