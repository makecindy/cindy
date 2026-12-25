type TimedWork = { frameHandleMs: number; messageBuildMs: number; cryptoMs: number };
export type StallWork = TimedWork & { longTaskMs?: number };

function emptyWork(): TimedWork {
  return { frameHandleMs: 0, messageBuildMs: 0, cryptoMs: 0 };
}

let active: ReturnType<typeof createWindow> | undefined;

function createWindow(now: () => number) {
  return { now, totals: emptyWork(), parent: undefined as keyof TimedWork | undefined };
}

type LongTask = { startTime: number; duration: number };

let longTasks: LongTask[] = [];
let longTaskObserver: PerformanceObserver | null | undefined;

function createLongTaskObserver(): PerformanceObserver | null {
  const Observer = globalThis.PerformanceObserver;
  if (!Observer?.supportedEntryTypes?.includes('longtask')) return null;
  return new Observer((list) => { longTasks.push(...list.getEntries()); });
}

function observeLongTasks(): PerformanceObserver | null {
  try {
    if (longTaskObserver === undefined) longTaskObserver = createLongTaskObserver();
    longTasks = [];
    longTaskObserver?.observe({ type: 'longtask' });
  } catch {
    longTaskObserver = null;
  }
  return longTaskObserver ?? null;
}

function takeLongTaskMs(observer: PerformanceObserver, from: number, to: number): number {
  const tasks: LongTask[] = [...longTasks, ...observer.takeRecords()];
  longTasks = [];
  return tasks.reduce((total, { startTime, duration }) =>
    total + Math.max(0, Math.min(to, startTime + duration) - Math.max(from, startTime)), 0);
}

export function startStallWork(now: () => number) {
  const window = createWindow(now);
  const observer = observeLongTasks();
  active = window;
  return {
    take(overdueFrom: number, tickAt: number): StallWork {
      const totals = window.totals;
      window.totals = emptyWork();
      return observer ? { ...totals, longTaskMs: takeLongTaskMs(observer, overdueFrom, tickAt) } : totals;
    },
    stop() {
      observer?.disconnect();
      if (active === window) active = undefined;
    },
  };
}

export function timedStallWork<A extends unknown[], T>(key: keyof TimedWork, work: (...args: A) => T) {
  return (...args: A): T => {
    const window = active;
    if (!window) return work(...args);
    const { parent, totals, now } = window;
    const started = now();
    window.parent = key;
    try {
      return work(...args);
    } finally {
      const elapsed = now() - started;
      window.parent = parent;
      totals[key] += elapsed;
      if (parent) totals[parent] -= elapsed;
    }
  };
}
