import { readJsHeapSnapshot } from '@/debug/runtimeHealth';
import { recordMobileHealth } from '@/debug/structuredDiagnosticEvents';

const HEAP_FLOOR_WINDOW_MS = 300_000;
const PROVISIONAL_HEAP_GROWTH_MIB = 400;
const PROVISIONAL_HEAP_FLOOR_MIB = 700;
const appRun = { growthReported: false };

export function createHistoryPressureMonitor(
  release: () => { messageCacheMiBTotal: number; evictedCount: number },
  counts: () => { residentCount: number; detachedCount: number },
  read = () => readJsHeapSnapshot()?.usedMb,
  now = () => performance.now(),
  run = appRun,
) {
  let lastCheck = -Infinity;
  let lastRelease = -Infinity;
  let previousHigh = false;
  let foregroundAt = now();
  let lowest = Infinity;
  let windowFloor = Infinity;
  let windowAt = foregroundAt;
  const openedTasks = new Set<string>();
  function releaseIfDue(at: number) {
    if (at - lastRelease < 300_000) return;
    lastRelease = at;
    return release();
  }
  function trackFloor(used: number, at: number) {
    if (!Number.isFinite(used) || used <= 0) return;
    if (lowest === Infinity) {
      lowest = used;
      windowAt = at;
      return;
    }
    windowFloor = Math.min(windowFloor, used);
    if (at - windowAt < HEAP_FLOOR_WINDOW_MS) return;
    const growth = windowFloor - lowest;
    if (!run.growthReported && growth >= PROVISIONAL_HEAP_GROWTH_MIB && windowFloor >= PROVISIONAL_HEAP_FLOOR_MIB) {
      run.growthReported = recordMobileHealth({
        code: 'MOBILE_HEAP_GROWTH', heapGrowthMiBTotal: growth, heapMiBTotal: windowFloor,
        foregroundElapsedMs: at - foregroundAt, openedTaskCount: openedTasks.size, ...counts(),
      });
    }
    lowest = Math.min(lowest, windowFloor);
    windowFloor = Infinity;
    windowAt = at;
  }
  function sample() {
    const at = now();
    if (at - lastCheck < 30_000) return;
    lastCheck = at;
    const used = read() ?? 0;
    trackFloor(used, at);
    const high = Number.isFinite(used) && used >= 1024;
    const pressure = high && (previousHigh || used >= 1536);
    previousHigh = high;
    if (!pressure) return;
    const { residentCount, detachedCount } = counts();
    const stats = releaseIfDue(at);
    if (!stats) return;
    recordMobileHealth({
      code: 'MOBILE_HEAP_HIGH', heapMiBTotal: Math.round(used), foregroundElapsedMs: at - foregroundAt,
      messageCacheMiBTotal: stats.messageCacheMiBTotal, evictedCount: stats.evictedCount, residentCount, detachedCount,
    });
  }
  return {
    sample,
    trim() { releaseIfDue(now()); },
    taskOpened(key: string) { openedTasks.add(key); },
    resume() {
      foregroundAt = now();
      previousHigh = false;
      lowest = Infinity;
      windowFloor = Infinity;
      openedTasks.clear();
      sample();
    },
  };
}
