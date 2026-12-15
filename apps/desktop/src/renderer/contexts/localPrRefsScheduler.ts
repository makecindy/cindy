import type { SessionPrRef } from '@/lib/gitContext.types';
import { PR_STATUS_REFRESH_INTERVAL_MS } from '@/lib/prStatus';

export const MAX_LOCAL_REF_READS = 8;
export const LOCAL_LIST_ALL_RETRY_BASE_MS = 2_000;
export const LOCAL_LIST_ALL_RETRY_MAX_MS = 60_000;
export const LOCAL_OVERLOAD_BACKOFF_BASE_MS = 2_000;
export const LOCAL_OVERLOAD_BACKOFF_MAX_MS = 60_000;
export const LOCAL_SESSION_PERIODIC_BACKOFF_MAX_MS = 15 * 60_000;
const MAX_LOCAL_SESSION_BACKOFF_ENTRIES = 256;
const MAX_LOCAL_EMPTY_REF_ENTRIES = 4_096;
const LOCAL_EMPTY_REF_PROBE_INTERVAL_MS = 10 * 60_000;

export function computeExponentialBackoffMs(
  failures: number,
  baseMs: number,
  maxMs: number,
  maxShift = 5,
): number {
  const shift = Math.max(0, Math.min(failures - 1, maxShift));
  return Math.min(maxMs, baseMs * 2 ** shift);
}

export function isDbWorkerQueueOverloadedError(error: unknown): boolean {
  const text = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  if (text.includes('transport is closed') || text.includes('transport closed')) return false;
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'DB_TRANSPORT_NOT_SENT'
  ) {
    return true;
  }
  return (
    text.includes('db worker rpc queue overloaded') ||
    text.includes('db_transport_not_sent') ||
    text.includes('rpc queue overloaded') ||
    text.includes('queue overloaded')
  );
}

interface PendingLocalRefTask {
  periodic: boolean;
  force: boolean;
  fromPush: boolean;
}

export interface LocalPrRefsSchedulerPorts {
  maxConcurrency?: number;
  now?: () => number;
  getOwnerGen: () => number;
  isActive: () => boolean;
  isWindowHidden: () => boolean;
  isWindowFocused: () => boolean;
  isScoped: (sessionId: string) => boolean;
  hasLocalConsumer: (sessionId: string) => boolean;
  hasCachedRefs: (sessionId: string) => boolean;
  hasRefreshError: (sessionId: string) => boolean;
  listPrRefs: (sessionId: string) => Promise<SessionPrRef[]>;
  onSuccess: (sessionId: string, refs: SessionPrRef[], periodic: boolean) => void;
  onError: (sessionId: string, error: unknown, fromPush: boolean) => void;
}

export interface LocalPrRefsScheduler {
  enqueueSession(sessionId: string, periodic?: boolean): void;
  enqueuePush(sessionId: string): void;
  drain(): void;
  getOverloadEpoch(): number;
  recordBulkOverload(): void;
  markSessionCoveredByBulk(sessionId: string): void;
  onBulkRecovered(dispatchedEpoch: number): void;
  releaseConsumer(sessionId: string): void;
  onWindowHidden(): void;
  onWindowShown(): void;
  resetForOwnerChange(): void;
  resetForReconnect(): void;
  dispose(): void;
}

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function createLocalPrRefsScheduler(ports: LocalPrRefsSchedulerPorts): LocalPrRefsScheduler {
  const maxConcurrency = ports.maxConcurrency ?? MAX_LOCAL_REF_READS;
  const nowFn = ports.now ?? Date.now;
  const inFlight = new Map<string, { sessionId: string; gen: number; task: PendingLocalRefTask }>();
  const pending = new Map<string, PendingLocalRefTask>();
  const confirmedEmpty = new Map<string, true>();
  let nextEmptyRefProbeAt = 0;
  const sessionPeriodicBackoff = new Map<string, { failures: number; retryAt: number }>();
  let overload = { failures: 0, retryAt: 0, epoch: 0 };
  let overloadTimer: ReturnType<typeof setTimeout> | null = null;

  const clearOverloadTimer = () => {
    if (overloadTimer !== null) {
      clearTimeout(overloadTimer);
      overloadTimer = null;
    }
  };

  const resetOverloadBackoff = () => {
    overload = { failures: 0, retryAt: 0, epoch: overload.epoch + 1 };
    clearOverloadTimer();
  };

  const recordOverloadFailure = () => {
    const now = nowFn();
    if (now < overload.retryAt) return;
    const failures = overload.failures + 1;
    const delayMs = computeExponentialBackoffMs(
      failures,
      LOCAL_OVERLOAD_BACKOFF_BASE_MS,
      LOCAL_OVERLOAD_BACKOFF_MAX_MS,
    );
    overload = { failures, retryAt: now + delayMs, epoch: overload.epoch + 1 };
  };

  const scheduleOverloadDrain = (delayMs: number) => {
    if (!ports.isActive() || ports.isWindowHidden()) {
      clearOverloadTimer();
      return;
    }
    if (overloadTimer !== null) return;
    overloadTimer = setTimeout(() => {
      overloadTimer = null;
      drain();
    }, Math.max(1, delayMs));
  };

  const mergePending = (sessionId: string, incoming: PendingLocalRefTask) => {
    const existing = pending.get(sessionId);
    if (!existing) {
      pending.set(sessionId, incoming);
      return;
    }
    pending.set(sessionId, {
      periodic: existing.periodic && incoming.periodic,
      force: existing.force || incoming.force,
      fromPush: existing.fromPush || incoming.fromPush,
    });
  };

  const dispatch = (sessionId: string, task: PendingLocalRefTask): void => {
    if (!ports.isActive()) return;
    if (ports.isScoped(sessionId)) return;
    const refsFailed = ports.hasRefreshError(sessionId);
    if (!task.force && !refsFailed && ports.hasCachedRefs(sessionId)) return;
    const isEmptyRefProbe = !task.force && !refsFailed && confirmedEmpty.has(sessionId);
    const now = nowFn();
    if (isEmptyRefProbe && (now < nextEmptyRefProbeAt || ports.isWindowHidden())) return;
    const gen = ports.getOwnerGen();
    const key = `${gen}\0${sessionId}`;
    if (inFlight.has(key)) {
      if (task.force) {
        mergePending(sessionId, { periodic: false, force: true, fromPush: task.fromPush });
      }
      return;
    }
    if (task.periodic && !task.force && refsFailed) {
      const backoff = sessionPeriodicBackoff.get(sessionId);
      if (backoff !== undefined && now < backoff.retryAt) return;
    }
    if (ports.isWindowHidden()) {
      mergePending(sessionId, task);
      clearOverloadTimer();
      return;
    }
    if (task.periodic && !task.force && !ports.isWindowFocused()) {
      return;
    }
    if (overload.retryAt > now) {
      mergePending(sessionId, task);
      scheduleOverloadDrain(overload.retryAt - now);
      return;
    }
    const isOverloadProbe = overload.failures > 0;
    const dispatchedOverloadEpoch = overload.epoch;
    const effectiveLimit = isOverloadProbe ? 1 : maxConcurrency;
    if (inFlight.size >= effectiveLimit) {
      mergePending(sessionId, task);
      return;
    }

    if (isEmptyRefProbe) {
      nextEmptyRefProbeAt = now + LOCAL_EMPTY_REF_PROBE_INTERVAL_MS;
    }
    inFlight.set(key, { sessionId, gen, task });
    void (async () => {
      try {
        const refs = await ports.listPrRefs(sessionId);
        if (gen !== ports.getOwnerGen() || !ports.isActive() || ports.isScoped(sessionId)) return;
        if (isOverloadProbe && overload.epoch === dispatchedOverloadEpoch) {
          resetOverloadBackoff();
        }
        sessionPeriodicBackoff.delete(sessionId);
        if (refs.length === 0) {
          setBoundedEntry(confirmedEmpty, sessionId, true, MAX_LOCAL_EMPTY_REF_ENTRIES);
          nextEmptyRefProbeAt ||= nowFn() + LOCAL_EMPTY_REF_PROBE_INTERVAL_MS;
        } else {
          confirmedEmpty.delete(sessionId);
        }
        ports.onSuccess(sessionId, refs, task.periodic);
      } catch (err) {
        if (gen === ports.getOwnerGen() && ports.isActive() && !ports.isScoped(sessionId)) {
          ports.onError(sessionId, err, task.fromPush);
          if (isDbWorkerQueueOverloadedError(err)) {
            recordOverloadFailure();
            if (task.fromPush || ports.hasLocalConsumer(sessionId)) {
              mergePending(sessionId, task);
            }
          } else if (!task.fromPush) {
            const prev = sessionPeriodicBackoff.get(sessionId);
            const failures = (prev?.failures ?? 0) + 1;
            const delayMs = Math.min(
              LOCAL_SESSION_PERIODIC_BACKOFF_MAX_MS,
              PR_STATUS_REFRESH_INTERVAL_MS * 2 ** Math.min(failures, 4),
            );
            setBoundedEntry(
              sessionPeriodicBackoff,
              sessionId,
              { failures, retryAt: nowFn() + delayMs },
              MAX_LOCAL_SESSION_BACKOFF_ENTRIES,
            );
          }
        }
      }
    })().finally(() => {
      inFlight.delete(key);
      drain();
    });
  };

  const drain = (): void => {
    if (!ports.isActive()) {
      pending.clear();
      clearOverloadTimer();
      return;
    }
    if (ports.isWindowHidden()) {
      clearOverloadTimer();
      return;
    }
    for (const [nextId, task] of [...pending.entries()]) {
      if (ports.isScoped(nextId)) {
        pending.delete(nextId);
        continue;
      }
      if (!task.fromPush && !ports.hasLocalConsumer(nextId)) {
        pending.delete(nextId);
        continue;
      }
      if (task.periodic && !task.force && !ports.isWindowFocused()) {
        continue;
      }
      const now = nowFn();
      if (overload.retryAt > now) {
        scheduleOverloadDrain(overload.retryAt - now);
        return;
      }
      const effectiveLimit = overload.failures > 0 ? 1 : maxConcurrency;
      if (inFlight.size >= effectiveLimit) {
        return;
      }
      const gen = ports.getOwnerGen();
      if (inFlight.has(`${gen}\0${nextId}`)) {
        continue;
      }
      pending.delete(nextId);
      dispatch(nextId, task);
    }
    if (pending.size === 0) {
      clearOverloadTimer();
    }
  };

  return {
    enqueueSession(sessionId, periodic = false) {
      dispatch(sessionId, { periodic, force: false, fromPush: false });
    },
    enqueuePush(sessionId) {
      sessionPeriodicBackoff.delete(sessionId);
      dispatch(sessionId, { periodic: false, force: true, fromPush: true });
    },
    drain,
    getOverloadEpoch() {
      return overload.epoch;
    },
    recordBulkOverload() {
      recordOverloadFailure();
    },
    markSessionCoveredByBulk(sessionId) {
      confirmedEmpty.delete(sessionId);
      sessionPeriodicBackoff.delete(sessionId);
      const queued = pending.get(sessionId);
      if (queued && !queued.fromPush) {
        pending.delete(sessionId);
      }
    },
    onBulkRecovered(dispatchedEpoch) {
      if (overload.failures > 0 && overload.epoch === dispatchedEpoch) {
        resetOverloadBackoff();
      }
    },
    releaseConsumer(sessionId) {
      sessionPeriodicBackoff.delete(sessionId);
      const queued = pending.get(sessionId);
      if (queued && !queued.fromPush) {
        pending.delete(sessionId);
      }
      if (pending.size === 0) {
        clearOverloadTimer();
      }
    },
    onWindowHidden() {
      clearOverloadTimer();
    },
    onWindowShown() {
      drain();
    },
    resetForOwnerChange() {
      pending.clear();
      confirmedEmpty.clear();
      nextEmptyRefProbeAt = 0;
      sessionPeriodicBackoff.clear();
      resetOverloadBackoff();
    },
    resetForReconnect() {
      const gen = ports.getOwnerGen();
      for (const [sessionId, task] of pending) {
        if (!task.fromPush) {
          pending.delete(sessionId);
        }
      }
      for (const read of inFlight.values()) {
        if (read.gen === gen && read.task.fromPush) {
          mergePending(read.sessionId, read.task);
        }
      }
      sessionPeriodicBackoff.clear();
      if (pending.size === 0) {
        clearOverloadTimer();
      }
    },
    dispose() {
      pending.clear();
      clearOverloadTimer();
    },
  };
}
