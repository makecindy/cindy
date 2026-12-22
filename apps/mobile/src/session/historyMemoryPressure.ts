import { readJsHeapSnapshot } from '@/debug/runtimeHealth';
import { recordMobileHealth } from '@/debug/structuredDiagnosticEvents';

export function createHistoryPressureMonitor(
  release: () => { messageCacheMiBTotal: number; evictedCount: number },
  read = () => readJsHeapSnapshot()?.usedMb,
  now = () => performance.now(),
) {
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
    const high = Number.isFinite(used) && used >= 1024;
    const pressure = high && (previousHigh || used >= 1536);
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
