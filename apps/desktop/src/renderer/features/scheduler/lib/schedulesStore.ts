import { useSyncExternalStore } from 'react';
import type { Schedule, SchedulerEvent } from '@cindy/maker-scheduler';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';

interface QueuedRefresh {
  promise: Promise<Schedule[]>;
  resolve: (list: Schedule[]) => void;
  reject: (error: unknown) => void;
  epoch: number;
}

let cache: Schedule[] | null = null;
type SkippedEvent = Extract<SchedulerEvent, { type: 'skipped' }>;
let inflight: { promise: Promise<Schedule[]>; skips: Map<string, SkippedEvent> } | null = null;
let queuedRefresh: QueuedRefresh | null = null;
let lastError: string | null = null;
let wasReset = false;
let epoch = 0;

const subs = new Set<() => void>();

function notify(): void {
  subs.forEach((fn) => fn());
}

function applySkippedTiming(schedule: Schedule, event: SkippedEvent): Schedule {
  return {
    ...schedule,
    ...(event.lastFiredAt !== undefined ? { lastFiredAt: event.lastFiredAt } : {}),
    ...(event.lastFinishedAt !== undefined ? { lastFinishedAt: event.lastFinishedAt } : {}),
    ...(event.lastFinishedAt !== undefined || event.nextFireAt !== undefined
      ? { nextFireAt: event.nextFireAt }
      : {}),
  };
}

function startFetch(): Promise<Schedule[]> {
  const myEpoch = epoch;
  const skips = new Map<string, SkippedEvent>();
  const entry = { promise: null as unknown as Promise<Schedule[]>, skips };
  inflight = entry;
  const promise = (async (): Promise<Schedule[]> => {
    try {
      const listFn = window.electronAPI?.maker?.schedule?.list;
      if (typeof listFn !== 'function') throw new Error('schedule list API unavailable');
      const raw = await listFn();
      if (!Array.isArray(raw)) throw new Error('Invalid schedule list response');
      const list = raw as Schedule[];
      if (myEpoch !== epoch) {
        throw new Error('schedules refresh superseded by account change');
      }
      const next = skips.size === 0 ? list : list.map((schedule) => {
        const skip = skips.get(schedule.id);
        return skip && (skip.lastFinishedAt ?? -Infinity) > (schedule.lastFinishedAt ?? -Infinity)
          ? applySkippedTiming(schedule, skip)
          : schedule;
      });
      cache = next;
      lastError = null;
      notify();
      return next;
    } catch (e) {
      if (myEpoch === epoch) {
        lastError = e instanceof Error ? e.message : String(e);
        notify();
      }
      throw e;
    } finally {
      if (inflight === entry) {
        inflight = null;
        const nextRefresh = queuedRefresh;
        if (nextRefresh && nextRefresh.epoch === myEpoch) {
          queuedRefresh = null;
          startFetch().then(nextRefresh.resolve, nextRefresh.reject);
        }
      }
    }
  })();
  if (inflight === entry) entry.promise = promise;
  return promise;
}

async function ensure(): Promise<Schedule[]> {
  if (cache) return cache;
  if (queuedRefresh && queuedRefresh.epoch === epoch) return queuedRefresh.promise;
  if (inflight) return inflight.promise;
  return startFetch();
}

async function forceRefresh(): Promise<Schedule[]> {
  if (!inflight) return startFetch();
  if (queuedRefresh && queuedRefresh.epoch === epoch) return queuedRefresh.promise;
  const myEpoch = epoch;
  let resolve!: (list: Schedule[]) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Schedule[]>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  queuedRefresh = { promise, resolve, reject, epoch: myEpoch };
  return promise;
}

export function handleSchedulerEvent(raw: unknown): void {
  const ev = raw as SchedulerEvent;
  if (ev.type === 'ready') {
    if (wasReset || lastError) {
      wasReset = false;
      void forceRefresh().catch(() => {
      });
    }
    return;
  }
  if (ev.type === 'changed') {
    void forceRefresh().catch(() => {
    });
    return;
  }
  if (ev.type === 'skipped') {
    const hasTimingPatch =
      ev.lastFiredAt !== undefined ||
      ev.lastFinishedAt !== undefined ||
      ev.nextFireAt !== undefined;
    if (hasTimingPatch) {
      if (ev.lastFinishedAt !== undefined) inflight?.skips.set(ev.scheduleId, ev);
      if (cache?.some((item) => item.id === ev.scheduleId)) {
        cache = cache.map((item) => item.id === ev.scheduleId ? applySkippedTiming(item, ev) : item);
        notify();
      }
    }
    return;
  }
}

interface MinimalAuthState {
  isAuthenticated: boolean;
}

export function handleAuthStateChange(authState: MinimalAuthState): void {
  if (!authState.isAuthenticated) {
    epoch += 1;
    cache = null;
    inflight = null;
    const pending = queuedRefresh;
    queuedRefresh = null;
    lastError = null;
    wasReset = true;
    pending?.reject(new Error('schedules refresh superseded by account change'));
    notify();
  }
}

if (typeof window !== 'undefined' && window.electronAPI?.maker?.schedule?.onEvent) {
  window.electronAPI.maker.schedule.onEvent((event, ownerStamp) => {
    if (!isDataOwnerPushCurrent(ownerStamp)) return;
    handleSchedulerEvent(event);
  });
}
if (typeof window !== 'undefined' && window.electronAPI?.onAuthStateChange) {
  window.electronAPI.onAuthStateChange(handleAuthStateChange);
}

export function __resetStoreForTest(): void {
  cache = null;
  inflight = null;
  queuedRefresh = null;
  lastError = null;
  wasReset = false;
  epoch = 0;
  subs.clear();
}

export const schedulesStore = {
  subscribe(fn: () => void): () => void {
    subs.add(fn);
    return () => {
      subs.delete(fn);
    };
  },

  getSnapshot(): Schedule[] | null {
    return cache;
  },

  getError(): string | null {
    return lastError;
  },

  ensure,
  forceRefresh,

  pendingRefresh(): Promise<Schedule[]> | null {
    return queuedRefresh?.promise ?? inflight?.promise ?? null;
  },
};

export function useSchedulesSnapshot(): Schedule[] | null {
  return useSyncExternalStore(
    schedulesStore.subscribe,
    schedulesStore.getSnapshot,
    () => null,
  );
}

export function useScheduleExists(scheduleId: string | null | undefined): boolean {
  return useSyncExternalStore(
    schedulesStore.subscribe,
    () => {
      if (!scheduleId) return false;
      return cache === null || cache.some((s) => s.id === scheduleId);
    },
    () => false,
  );
}

export function useSchedulesError(): string | null {
  return useSyncExternalStore(
    schedulesStore.subscribe,
    schedulesStore.getError,
    () => null,
  );
}
