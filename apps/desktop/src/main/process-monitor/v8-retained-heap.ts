import { PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';

let profiler: v8.GCProfiler | undefined;
let retainedBytes: number | undefined;

function collectFinishedGcs(): void {
  const finished = profiler?.stop()?.statistics ?? [];
  profiler = new v8.GCProfiler();
  profiler.start();
  const major = finished.filter(({ gcType }) => gcType === 'MarkSweepCompact').at(-1);
  if (major) retainedBytes = major.afterGC.heapStatistics.usedHeapSize;
}

export function startV8RetainedHeapTracking(): void {
  if (profiler) return;
  collectFinishedGcs();
  new PerformanceObserver(collectFinishedGcs).observe({ entryTypes: ['gc'] });
}

export function readV8RetainedHeapBytes(): number | undefined {
  startV8RetainedHeapTracking();
  collectFinishedGcs();
  return retainedBytes;
}
