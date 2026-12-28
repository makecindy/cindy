import { constants, PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';

let profiler: v8.GCProfiler | undefined;
let observer: PerformanceObserver | undefined;
let unavailable = false;
let retainedBytes: number | undefined;
let collectedMajorGcs = 0;
let notifiedMajorGcs = 0;

function disableTracking(error: unknown): void {
  unavailable = true;
  retainedBytes = undefined;
  profiler = undefined;
  observer?.disconnect();
  observer = undefined;
  console.warn('V8 retained heap tracking disabled', { error: error instanceof Error ? error.message : String(error) });
}

function startProfiler(): void {
  profiler = new v8.GCProfiler();
  profiler.start();
}

function collectFinishedGcs(): void {
  if (!profiler) return;
  try {
    const result = profiler.stop();
    if (!result) throw new Error('GC profiler returned no result');
    startProfiler();
    const majors = result.statistics.filter(({ gcType }) => gcType === 'MarkSweepCompact');
    collectedMajorGcs += majors.length;
    const latest = majors.at(-1);
    if (latest) retainedBytes = latest.afterGC.heapStatistics.usedHeapSize;
  } catch (error) {
    disableTracking(error);
  }
}

function onGcNotifications(list: { getEntries(): readonly unknown[] }): void {
  collectFinishedGcs();
  notifiedMajorGcs += list.getEntries().filter(entry =>
    (entry as { detail?: { kind?: number } }).detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR).length;
  if (notifiedMajorGcs <= collectedMajorGcs) return;
  collectedMajorGcs = notifiedMajorGcs;
  retainedBytes = undefined;
}

export function startV8RetainedHeapTracking(): void {
  if (profiler || unavailable) return;
  try {
    observer = new PerformanceObserver(onGcNotifications);
    observer.observe({ entryTypes: ['gc'] });
    startProfiler();
  } catch (error) {
    disableTracking(error);
  }
}

export function readV8RetainedHeapBytes(): number | undefined {
  startV8RetainedHeapTracking();
  collectFinishedGcs();
  return retainedBytes;
}
