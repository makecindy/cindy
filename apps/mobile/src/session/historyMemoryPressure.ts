import { Platform } from 'react-native';
import { readJsHeapSnapshot } from '@/debug/runtimeHealth';
import { recordMobileHealth } from '@/debug/structuredDiagnosticEvents';

export const IOS_HIGH_HEAP_MIB = 1024;
export const IOS_CRITICAL_HEAP_MIB = 1536;
export const ANDROID_HIGH_HEAP_MIB = 256;
export const ANDROID_CRITICAL_HEAP_MIB = 384;

export function historyPressureThresholds(platform: string = Platform.OS): {
  highMiB: number;
  criticalMiB: number;
} {
  if (platform === 'android') {
    return {
      highMiB: ANDROID_HIGH_HEAP_MIB,
      criticalMiB: ANDROID_CRITICAL_HEAP_MIB,
    };
  }
  return {
    highMiB: IOS_HIGH_HEAP_MIB,
    criticalMiB: IOS_CRITICAL_HEAP_MIB,
  };
}

export function createHistoryPressureMonitor(
  release: () => { messageCacheMiBTotal: number; evictedCount: number },
  read = () => readJsHeapSnapshot()?.usedMb,
  now = () => performance.now(),
  platform: string = Platform.OS,
) {
  const { highMiB, criticalMiB } = historyPressureThresholds(platform);
  let lastCheck = -Infinity;
  let lastRelease = -Infinity;
  let previousHigh = false;
  let foregroundAt = now();
  function releaseIfDue(at: number) {
    if (at - lastRelease < 300_000) return;
    lastRelease = at;
    return release();
  }
  function sample() {
    const at = now();
    if (at - lastCheck < 30_000) return;
    lastCheck = at;
    const used = read() ?? 0;
    const high = Number.isFinite(used) && used >= highMiB;
    const pressure = high && (previousHigh || used >= criticalMiB);
    previousHigh = high;
    if (!pressure) return;
    const stats = releaseIfDue(at);
    if (!stats) return;
    recordMobileHealth({
      code: 'MOBILE_HEAP_HIGH', heapMiBTotal: Math.round(used), foregroundElapsedMs: at - foregroundAt,
      messageCacheMiBTotal: stats.messageCacheMiBTotal, evictedCount: stats.evictedCount,
    });
  }
  return {
    sample,
    trim() { releaseIfDue(now()); },
    resume() {
      foregroundAt = now();
      previousHigh = false;
      sample();
    },
  };
}
