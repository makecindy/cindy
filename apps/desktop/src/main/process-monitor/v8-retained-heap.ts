import { constants, PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';

let observer: PerformanceObserver | undefined;
let retainedBytes: number | undefined;

export function startV8RetainedHeapTracking(): void {
  if (observer) return;
  observer = new PerformanceObserver((list) => {
    const collected = list.getEntries().some(entry =>
      (entry as { detail?: { kind?: number } }).detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR);
    if (collected) retainedBytes = v8.getHeapStatistics().used_heap_size;
  });
  observer.observe({ entryTypes: ['gc'] });
}

export function readV8RetainedHeapBytes(): number | undefined {
  startV8RetainedHeapTracking();
  return retainedBytes;
}
