import { createLogger } from '@/lib/logger';

const log = createLogger('perf/interaction');

const LONG_TASK_LOG_THRESHOLD_MS = 100;
const SLOW_EVENT_LOG_THRESHOLD_MS = 150;
const OBSERVED_EVENT_TYPES = new Set(['pointerdown', 'pointerup', 'click', 'keydown']);
const LOG_WINDOW_MS = 10_000;
const LOG_WINDOW_MAX = 40;

interface PerformanceEventTimingLike extends PerformanceEntry {
  processingStart?: number;
  interactionId?: number;
  target?: Node | null;
}

export function installInteractionJankProbe(): () => void {
  if (typeof PerformanceObserver === 'undefined') return () => {};

  let windowStartedAt = 0;
  let windowCount = 0;
  let windowDropped = 0;

  const admitLog = (now: number): boolean => {
    if (now - windowStartedAt >= LOG_WINDOW_MS) {
      if (windowDropped > 0) {
        log.debug(`probe:log-window dropped=${windowDropped} (rate-limited)`);
      }
      windowStartedAt = now;
      windowCount = 0;
      windowDropped = 0;
    }
    if (windowCount >= LOG_WINDOW_MAX) {
      windowDropped += 1;
      return false;
    }
    windowCount += 1;
    return true;
  };

  const observers: PerformanceObserver[] = [];

  try {
    const longTaskObserver = new PerformanceObserver((list) => {
      const now = performance.now();
      for (const entry of list.getEntries()) {
        if (entry.duration < LONG_TASK_LOG_THRESHOLD_MS) continue;
        if (!admitLog(now)) continue;
        log.debug(
          `longtask dur=${Math.round(entry.duration)}ms start=${Math.round(entry.startTime)}`,
        );
      }
    });
    longTaskObserver.observe({ type: 'longtask', buffered: false });
    observers.push(longTaskObserver);
  } catch {
  }

  try {
    const eventObserver = new PerformanceObserver((list) => {
      const now = performance.now();
      for (const entry of list.getEntries() as PerformanceEventTimingLike[]) {
        if (!OBSERVED_EVENT_TYPES.has(entry.name)) continue;
        if (entry.duration < SLOW_EVENT_LOG_THRESHOLD_MS) continue;
        if (!admitLog(now)) continue;
        const inputDelay =
          entry.processingStart !== undefined
            ? Math.round(entry.processingStart - entry.startTime)
            : -1;
        const targetDesc =
          entry.target instanceof Element
            ? `${entry.target.tagName.toLowerCase()}${entry.target.id ? `#${entry.target.id}` : ''}`
            : 'detached';
        log.debug(
          `slow-event type=${entry.name} dur=${Math.round(entry.duration)}ms inputDelay=${inputDelay}ms start=${Math.round(entry.startTime)} target=${targetDesc}`,
        );
      }
    });
    eventObserver.observe({ type: 'event', buffered: false, durationThreshold: 96 } as PerformanceObserverInit);
    observers.push(eventObserver);
  } catch {
  }

  return () => {
    for (const observer of observers) observer.disconnect();
  };
}
