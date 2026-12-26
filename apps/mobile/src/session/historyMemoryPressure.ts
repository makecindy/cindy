import type { JsHeapSnapshot } from '@/debug/jankMetrics';
import { readJsHeapSnapshot } from '@/debug/runtimeHealth';
import { readHeapContext } from '@/debug/runtimePressure';
import { recordMobileHealth } from '@/debug/structuredDiagnosticEvents';

const RELEASE_INTERVAL_MS = 300_000;
const HEAP_FLOOR_WINDOW_MS = 300_000;
const PROVISIONAL_HEAP_GROWTH_MIB = 400;
const PROVISIONAL_HEAP_FLOOR_MIB = 700;
const appRun = { growthReported: false };

export function createHistoryPressureMonitor(
  release: () => { messageCacheMiBTotal: number; evictedCount: number },
  read: () => JsHeapSnapshot | null = () => readJsHeapSnapshot(),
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
  const releaseDue = (at: number) => at - lastRelease >= RELEASE_INTERVAL_MS;
  function releaseAt(at: number) {
    lastRelease = at;
    return release();
  }
  function trackFloor(heap: JsHeapSnapshot, at: number) {
    const used = heap.usedMb;
    if (used <= 0) return;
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
        foregroundElapsedMs: at - foregroundAt, openedTaskCount: openedTasks.size, ...readHeapContext(heap),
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
    const heap = read();
    if (heap) trackFloor(heap, at);
    const high = heap !== null && heap.usedMb >= 1024;
    const pressure = high && (previousHigh || heap.usedMb >= 1536);
    previousHigh = high;
    if (!pressure || !releaseDue(at)) return;
    const context = readHeapContext(heap);
    const { messageCacheMiBTotal, evictedCount } = releaseAt(at);
    recordMobileHealth({
      code: 'MOBILE_HEAP_HIGH', heapMiBTotal: heap.usedMb, foregroundElapsedMs: at - foregroundAt,
      messageCacheMiBTotal, evictedCount, ...context,
    });
  }
  return {
    sample,
    trim() {
      const at = now();
      if (releaseDue(at)) releaseAt(at);
    },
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
