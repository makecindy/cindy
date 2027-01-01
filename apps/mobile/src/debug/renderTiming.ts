import { mobileDebugLog } from './mobileDebugLog';
import { markRenderTimed, timedStallWork } from './stallWork';

type Task = (...args: unknown[]) => unknown;
type SchedulerModule = { unstable_scheduleCallback(priority: unknown, task: Task, options?: unknown): unknown };

const runRenderTask = timedStallWork('react_render', (task: Task, args: unknown[]) => task(...args));

function timedTask(task: Task): Task {
  return (...args) => {
    const next = runRenderTask(task, args);
    return typeof next === 'function' ? timedTask(next as Task) : next;
  };
}

function timeRendererEntries(scheduler: SchedulerModule): (() => void) | undefined {
  const queue = globalThis.queueMicrotask;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'queueMicrotask');
  if (typeof queue !== 'function' || !original?.configurable) return undefined;
  const schedule = scheduler.unstable_scheduleCallback;
  scheduler.unstable_scheduleCallback = (priority, task, options) => schedule(priority, timedTask(task), options);
  const timedQueue = (task: () => void) => queue(timedTask(task));
  Object.defineProperty(globalThis, 'queueMicrotask', {
    configurable: true,
    enumerable: original.enumerable,
    get() {
      markRenderTimed();
      return timedQueue;
    },
  });
  return () => { Object.defineProperty(globalThis, 'queueMicrotask', original); };
}

export function loadWithRenderTiming<T>(scheduler: SchedulerModule, loadRenderer: () => T): T {
  let restore: (() => void) | undefined;
  try {
    restore = timeRendererEntries(scheduler);
  } catch {
    mobileDebugLog('warn', 'performance', 'render timing unavailable', { reason: 'install_failed' });
  }
  try {
    return loadRenderer();
  } finally {
    restore?.();
  }
}
