import { beforeEach, expect, it, vi } from 'vitest';
import { setStructuredDiagnosticSink } from '@/debug/structuredDiagnosticEvents';

const platformState = vi.hoisted(() => ({ os: 'ios' }));
vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return platformState.os;
    },
  },
}));

import {
  ANDROID_CRITICAL_HEAP_MIB,
  ANDROID_HIGH_HEAP_MIB,
  createHistoryPressureMonitor,
  historyPressureThresholds,
  IOS_CRITICAL_HEAP_MIB,
  IOS_HIGH_HEAP_MIB,
} from './historyMemoryPressure';

beforeEach(() => {
  platformState.os = 'ios';
});

it('releases on sustained pressure or a very high sample on iOS, even with upload off, and limits churn', () => {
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

it('uses lower foreground JS heap thresholds on Android while preserving iOS thresholds and cooldown', () => {
  expect(historyPressureThresholds('android')).toEqual({
    highMiB: ANDROID_HIGH_HEAP_MIB,
    criticalMiB: ANDROID_CRITICAL_HEAP_MIB,
  });
  expect(historyPressureThresholds('ios')).toEqual({
    highMiB: IOS_HIGH_HEAP_MIB,
    criticalMiB: IOS_CRITICAL_HEAP_MIB,
  });

  let now = 0;
  let used = ANDROID_CRITICAL_HEAP_MIB;
  const iosRelease = vi.fn(() => ({ messageCacheMiBTotal: 4, evictedCount: 1 }));
  const iosMonitor = createHistoryPressureMonitor(iosRelease, () => used, () => now);
  iosMonitor.resume();
  now += 30_000;
  iosMonitor.sample();
  expect(iosRelease).not.toHaveBeenCalled();

  platformState.os = 'android';
  now = 0;
  used = ANDROID_HIGH_HEAP_MIB - 1;
  const androidRelease = vi.fn(() => ({ messageCacheMiBTotal: 6, evictedCount: 3 }));
  const androidMonitor = createHistoryPressureMonitor(androidRelease, () => used, () => now);
  androidMonitor.resume();
  now += 30_000;
  androidMonitor.sample();
  expect(androidRelease).not.toHaveBeenCalled();

  used = ANDROID_HIGH_HEAP_MIB;
  now += 30_000;
  androidMonitor.sample();
  expect(androidRelease).not.toHaveBeenCalled();
  now += 30_000;
  androidMonitor.sample();
  expect(androidRelease).toHaveBeenCalledTimes(1);

  used = ANDROID_CRITICAL_HEAP_MIB;
  now += 30_000;
  androidMonitor.sample();
  expect(androidRelease).toHaveBeenCalledTimes(1);

  now += 270_000;
  androidMonitor.resume();
  expect(androidRelease).toHaveBeenCalledTimes(2);
});

it('shares the release cooldown across Android trims and heap samples without requiring a heap reading', () => {
  platformState.os = 'android';
  let now = 0;
  const read = vi.fn(() => 512);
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
