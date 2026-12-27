import { mobileDebugLog } from './mobileDebugLog';

const LONG_TASK_BUFFER_SIZE = 200;

export function createLongTaskReader() {
  let observer: PerformanceObserver | undefined;
  let failed = false;

  function takeBufferedTasks(Observer: typeof PerformanceObserver) {
    observer ??= new Observer(() => {});
    try {
      observer.observe({ type: 'longtask', buffered: true });
      return observer.takeRecords();
    } finally {
      observer.disconnect();
    }
  }

  return (from: number, to: number): number | undefined => {
    if (failed) return undefined;
    try {
      const Observer = globalThis.PerformanceObserver;
      if (!Observer?.supportedEntryTypes?.includes('longtask')) return undefined;
      const tasks = takeBufferedTasks(Observer);
      if (tasks.length > LONG_TASK_BUFFER_SIZE) return undefined;
      if (tasks.length === LONG_TASK_BUFFER_SIZE && tasks[0]!.startTime > from) return undefined;
      let coveredMs = 0;
      let coveredUntil = from;
      for (const { startTime, duration } of tasks) {
        const end = Math.min(to, startTime + duration);
        coveredMs += Math.max(0, end - Math.max(coveredUntil, startTime));
        coveredUntil = Math.max(coveredUntil, end);
      }
      return coveredMs;
    } catch {
      failed = true;
      mobileDebugLog('warn', 'performance', 'long task sampling stopped', { reason: 'read_failed' });
      return undefined;
    }
  };
}
