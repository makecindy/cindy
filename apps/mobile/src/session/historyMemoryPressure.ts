import type { JsHeapSnapshot } from '@/debug/jankMetrics';
import {
  readJsHeapSnapshot,
  readMobileRuntimeDiagnostics,
  type MobileRuntimeDiagnostics,
} from '@/debug/runtimeHealth';
import { recordMobileHealth } from '@/debug/structuredDiagnosticEvents';

export type HeapSampleInput = number | JsHeapSnapshot | null | undefined;

export function createHistoryPressureMonitor(
  release: () => { messageCacheMiBTotal: number; evictedCount: number },
  read: () => HeapSampleInput = () => readJsHeapSnapshot(),
  now = () => performance.now(),
  readDiagnostics: (heap: JsHeapSnapshot | null) => MobileRuntimeDiagnostics = (heap) =>
    readMobileRuntimeDiagnostics({ includeHistoryMessages: true, includeWebViews: false, heap }),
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
    const raw = read();
    const snapshot = raw && typeof raw === 'object' ? raw : null;
    const used = snapshot ? snapshot.usedMb : (typeof raw === 'number' ? raw : 0);
    const high = Number.isFinite(used) && used >= 1024;
    const pressure = high && (previousHigh || used >= 1536);
    previousHigh = high;
    if (!pressure) return;
    const stats = releaseIfDue(at);
    if (!stats) return;
    let diagnostics: MobileRuntimeDiagnostics = {};
    try {
      diagnostics = readDiagnostics(snapshot);
    } catch {
      diagnostics = {};
    }
    recordMobileHealth({
      code: 'MOBILE_HEAP_HIGH',
      heapMiBTotal: Math.round(used),
      heapSizeMiBTotal: diagnostics.heapSizeMiBTotal,
      externalMiBTotal: diagnostics.externalMiBTotal,
      gcCount: diagnostics.gcCount,
      foregroundElapsedMs: at - foregroundAt,
      messageCacheMiBTotal: stats.messageCacheMiBTotal,
      evictedCount: stats.evictedCount,
      historyMessageCount: diagnostics.historyMessageCount,
      historyConsumerCount: diagnostics.historyConsumerCount,
      storeSubscriberCount: diagnostics.storeSubscriberCount,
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
