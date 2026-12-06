/**
 * Request-scoped context for Host scheduler operations.
 *
 * The Host IPC binding runs each maker:schedule:* call inside this store, so the
 * bounded scheduler-readiness wait can stop as soon as the client disconnects
 * instead of polling for the full timeout and then writing for a request whose
 * window is gone.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();

/** Request-scoped write admission for the storage layer (owner, abort, profileHold). */
export interface ScheduleWriteGuard {
  assertOwner(): void;
  assertHold(): void;
  /**
   * Set once a run row is durable. From then on the request only waits for a
   * background run, so a client disconnect must not cancel its final writes.
   */
  detached?: boolean;
}

const callWriteGuard = new AsyncLocalStorage<ScheduleWriteGuard>();

export function runWithScheduleSignal<T>(signal: AbortSignal | undefined, run: () => T): T {
  return callSignal.run(signal, run);
}

export function currentScheduleSignal(): AbortSignal | undefined {
  return callSignal.getStore();
}

export function createScheduleBackgroundInterval(callback: () => void, delayMs: number): ReturnType<typeof setInterval> {
  return callSignal.exit(() => callWriteGuard.exit(() => setInterval(callback, delayMs)));
}

/**
 * Install the write admission for one request. DrizzleScheduleStorage calls
 * assertScheduleWriteAdmitted at every persist point, so an account switch,
 * disconnect or profile hold that lands after an earlier await still stops the
 * SQLite write before it commits.
 */
export function runWithScheduleWriteGuard<T>(guard: ScheduleWriteGuard, run: () => T): T {
  return callWriteGuard.run(guard, run);
}

/**
 * Write admission for request-scoped work. Background fires and runs that were
 * already accepted keep main's lifecycle semantics: their writes land even while
 * a desktop holds the profile. Only a request that has not been accepted yet is
 * fenced by owner, disconnect and profile hold.
 */
export function assertScheduleWriteAdmitted(): void {
  const guard = callWriteGuard.getStore();
  if (!guard || guard.detached) return;
  guard.assertOwner();
  throwIfScheduleCallAborted();
  guard.assertHold();
}

/**
 * File-side effects that belong to a request (for example the Feishu grant
 * ledger deleted together with a plan) are not covered by the SQLite guard.
 * Unlike the SQL admission this check also applies after the request detached:
 * a profile hold or disconnect that lands after the delete committed must stop
 * the file write too, leaving the cleanup to the bounded orphan sweep.
 */
export function assertScheduleFileCleanupAdmitted(): void {
  const guard = callWriteGuard.getStore();
  if (!guard) return;
  guard.assertOwner();
  throwIfScheduleCallAborted();
  guard.assertHold();
}

/**
 * The run for this request is now durable, so later writes belong to the running
 * task rather than to the waiting caller: a client disconnect no longer cancels
 * them, and lifecycle writes follow main's semantics.
 */
export function noteScheduledRunPersisted(): void {
  const guard = callWriteGuard.getStore();
  if (guard) guard.detached = true;
}

/**
 * The request's decision is durable: pause/delete already passed the admission
 * check that precedes their in-flight cancellation, so a later disconnect or
 * profile hold must not split the decision from the cancellation it performed.
 */
export function noteScheduleMutationAccepted(): void {
  const guard = callWriteGuard.getStore();
  if (guard) guard.detached = true;
}

/** Plain error so the generic route maps it to ABORTED (499) for an aborted request. */
export function throwIfScheduleCallAborted(): void {
  if (callSignal.getStore()?.aborted) throw new Error('Request aborted');
}

/**
 * Wait until the owner's scheduler is composed, ticking every 50 ms up to the
 * desktop-equivalent bound. Stops as soon as the caller disconnects, and checks
 * the signal once more after the wait so a write cannot slip through afterwards.
 */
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

/** Thenable that checks admission in the same synchronous block as the statement. */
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
          // Same synchronous tick as the native statement call: no await between.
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

/**
 * Wrap a Drizzle database so every INSERT/UPDATE/DELETE checks admission right
 * before `sqlite.prepare(...)` and again right before the statement executes.
 * Reads keep the unguarded session and stay available while the profile is held.
 */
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
        // The builders capture this.session, so run them against the guarded view.
        return (value as (...args: unknown[]) => unknown).bind(writeTarget);
      }
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}
