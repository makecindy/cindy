import { AsyncLocalStorage } from 'node:async_hooks';

import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();

export interface ScheduleWriteGuard {
  assertOwner(): void;
  assertHold(): void;
  detached?: boolean;
}

const callWriteGuard = new AsyncLocalStorage<ScheduleWriteGuard>();

export function runWithScheduleSignal<T>(signal: AbortSignal | undefined, run: () => T): T {
  return callSignal.run(signal, run);
}

export function currentScheduleSignal(): AbortSignal | undefined {
  return callSignal.getStore();
}

export function runOutsideScheduleCallContext<T>(work: () => T): T {
  return callSignal.exit(() => callWriteGuard.exit(work));
}

export function createScheduleBackgroundInterval(callback: () => void, delayMs: number): ReturnType<typeof setInterval> {
  return runOutsideScheduleCallContext(() => setInterval(callback, delayMs));
}

export function runWithScheduleWriteGuard<T>(guard: ScheduleWriteGuard, run: () => T): T {
  return callWriteGuard.run(guard, run);
}

export function assertScheduleWriteAdmitted(): void {
  const guard = callWriteGuard.getStore();
  if (!guard || guard.detached) return;
  guard.assertOwner();
  throwIfScheduleCallAborted();
  guard.assertHold();
}

export function assertScheduleFileCleanupAdmitted(): void {
  const guard = callWriteGuard.getStore();
  if (!guard) return;
  guard.assertOwner();
  throwIfScheduleCallAborted();
  guard.assertHold();
}

export function noteScheduledRunPersisted(): void {
  const guard = callWriteGuard.getStore();
  if (guard) guard.detached = true;
}

export function noteScheduleMutationAccepted(): void {
  const guard = callWriteGuard.getStore();
  if (guard) guard.detached = true;
}

export function throwIfScheduleCallAborted(): void {
  if (callSignal.getStore()?.aborted) throw new Error('Request aborted');
}

export async function waitForSchedulerReady<T>(input: {
  isStopping: () => boolean;
  current: () => T | null;
  waitMs: number;
  assertOwner?: () => void;
}): Promise<T> {
  const deadline = Date.now() + input.waitMs;
  while (input.isStopping() || !input.current()) {
    throwIfScheduleCallAborted();
    if (Date.now() >= deadline) break;
    input.assertOwner?.();
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throwIfScheduleCallAborted();
  const scheduler = input.current();
  if (input.isStopping() || !scheduler) {
    throwIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready');
  }
  return scheduler;
}

class GuardedExecution {
  constructor(private readonly run: () => unknown) {}
  execute(): Promise<unknown> {
    return Promise.resolve().then(() => this.run());
  }
  then(onFulfilled?: unknown, onRejected?: unknown): Promise<unknown> {
    return this.execute().then(
      onFulfilled as ((value: unknown) => unknown) | undefined,
      onRejected as ((reason: unknown) => unknown) | undefined,
    );
  }
  catch(onRejected?: unknown): Promise<unknown> {
    return this.execute().catch(onRejected as ((reason: unknown) => unknown) | undefined);
  }
  finally(onFinally?: unknown): Promise<unknown> {
    return this.execute().finally(onFinally as (() => void) | undefined);
  }
}

const WRITE_METHODS = new Set(['run', 'all', 'get', 'values']);
const WRITE_BUILDERS = new Set(['insert', 'update', 'delete']);

function guardPreparedQuery(prepared: object, assertWrite: () => void): object {
  const target = prepared as Record<string, unknown> & { executeMethod?: string };
  return new Proxy(target, {
    get(t, prop) {
      if (typeof prop === 'string' && WRITE_METHODS.has(prop)) {
        const method = Reflect.get(t, prop, t);
        if (typeof method !== 'function') return method;
        return (...args: unknown[]) => {
          assertWrite();
          return method.apply(t, args);
        };
      }
      if (prop === 'execute') {
        const executeMethod = typeof t.executeMethod === 'string' ? t.executeMethod : 'run';
        return (placeholderValues?: unknown) => new GuardedExecution(() => {
          assertWrite();
          const method = Reflect.get(t, executeMethod, t);
          if (typeof method !== 'function') throw new Error('drizzle prepared query lost its executor');
          return method.call(t, placeholderValues);
        });
      }
      const value = Reflect.get(t, prop, t);
      return typeof value === 'function' ? (value as () => unknown).bind(t) : value;
    },
  });
}

export function guardDrizzleWriteSession<T extends object>(db: T, assertWrite: () => void): T {
  const session = (db as { session?: unknown }).session;
  if (!session || typeof session !== 'object') return db;

  const guardedSession = new Proxy(session as Record<string, unknown>, {
    get(target, prop) {
      if (prop === 'prepareQuery' || prop === 'prepareOneTimeQuery') {
        return (...args: unknown[]) => {
          assertWrite();
          const prepared = (Reflect.get(target, 'prepareQuery', target) as (...params: unknown[]) => object)
            .call(target, ...args);
          return guardPreparedQuery(prepared, assertWrite);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });

  const writeTarget = new Proxy(db, {
    get(target, prop) {
      if (prop === 'session') return guardedSession;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });

  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof prop === 'string' && WRITE_BUILDERS.has(prop) && typeof value === 'function') {
        return (value as (...args: unknown[]) => unknown).bind(writeTarget);
      }
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}
