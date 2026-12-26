import { useSyncExternalStore } from 'react';
import type { Schedule, SchedulerEvent } from '@cindy/maker-scheduler';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';

let cache: Schedule[] | null = null;
type SkippedEvent = Extract<SchedulerEvent, { type: 'skipped' }>;
type FireTiming = { firedAt: number; lastFiredAt?: number };
interface ScheduleReadState {
  skips: Map<string, SkippedEvent>;
  fires: Map<string, FireTiming>;
  refreshAfterRead: boolean;
}
let inflight: { promise: Promise<Schedule[]>; state: ScheduleReadState } | null = null;
let lastError: string | null = null;
let wasReset = false;
let epoch = 0;

const subs = new Set<() => void>();

function notify(): void {
  subs.forEach((fn) => fn());
}

function readFireTiming(event: Extract<SchedulerEvent, { type: 'fired' | 'deferred' }>): FireTiming | undefined {
  if (event.type === 'fired') {
    const firedAt = event.lastFiredAt;
    if (firedAt === undefined || !Number.isFinite(firedAt)) return;
    return { firedAt, lastFiredAt: firedAt };
  }
  const timing = event.revertedFire;
  if (!timing || !Number.isFinite(timing.firedAt)) return;
  if (timing.lastFiredAt !== undefined && !Number.isFinite(timing.lastFiredAt)) return;
  return timing;
}

function applyFireTiming(schedule: Schedule, timing: FireTiming): Schedule {
  if (schedule.lastFiredAt === timing.lastFiredAt || (schedule.lastFiredAt ?? -Infinity) > timing.firedAt) {
    return schedule;
  }
  return { ...schedule, lastFiredAt: timing.lastFiredAt };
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

async function fetchAndStore(): Promise<Schedule[]> {
  if (inflight) return inflight.promise;
  const myEpoch = epoch;
  const owner = getDataOwnerGeneration();
  const state: ScheduleReadState = { skips: new Map(), fires: new Map(), refreshAfterRead: false };
  const { skips, fires } = state;
  const promise = (async (): Promise<Schedule[]> => {
    try {
      const listApi = window.electronAPI?.maker?.schedule?.list;
      const list = listApi ? ((await listApi()) as Schedule[]) : [];
      if (myEpoch === epoch) {
        const next = skips.size === 0 && fires.size === 0 ? list : list.map((schedule) => {
          const skip = skips.get(schedule.id);
          const row = skip && (skip.lastFinishedAt ?? -Infinity) > (schedule.lastFinishedAt ?? -Infinity)
            ? applySkippedTiming(schedule, skip)
            : schedule;
          const timing = fires.get(schedule.id);
          return timing ? applyFireTiming(row, timing) : row;
        });
        cache = next;
        lastError = null;
        notify();
        return next;
      }
      return list;
    } catch (e) {
      if (myEpoch === epoch) {
        lastError = e instanceof Error ? e.message : String(e);
        notify();
      }
      throw e;
    } finally {
      if (myEpoch === epoch) {
        inflight = null;
        if (state.refreshAfterRead && isDataOwnerGenerationCurrent(owner)) {
          void fetchAndStore().catch(() => {
          });
        }
      }
    }
  })();
  inflight = { promise, state };
  return promise;
}

async function ensure(): Promise<Schedule[]> {
  if (cache) return cache;
  return fetchAndStore();
}

async function forceRefresh(): Promise<Schedule[]> {
  return fetchAndStore();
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
    if (inflight) {
      inflight.state.refreshAfterRead = true;
      return;
    }
    void forceRefresh().catch(() => {
    });
    return;
  }
  if (ev.type === 'fired' || ev.type === 'deferred') {
    const patch = readFireTiming(ev);
    if (!patch) return;
    if (inflight) {
      const { fires } = inflight.state;
      const pending = fires.get(ev.scheduleId);
      if (!pending || pending.firedAt <= patch.firedAt) {
        fires.set(ev.scheduleId, patch);
      } else if (ev.type === 'deferred' && pending.lastFiredAt === patch.firedAt) {
        fires.set(ev.scheduleId, { firedAt: pending.firedAt, lastFiredAt: patch.lastFiredAt });
      }
    }
    const index = cache?.findIndex((item) => item.id === ev.scheduleId) ?? -1;
    if (cache && index >= 0) {
      const row = applyFireTiming(cache[index], patch);
      if (row !== cache[index]) {
        cache = cache.with(index, row);
        notify();
      }
    }
    return;
  }
  if (ev.type === 'skipped') {
    const hasTimingPatch =
      ev.lastFiredAt !== undefined ||
      ev.lastFinishedAt !== undefined ||
      ev.nextFireAt !== undefined;
    if (hasTimingPatch) {
      if (ev.lastFinishedAt !== undefined) inflight?.state.skips.set(ev.scheduleId, ev);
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
    lastError = null;
    wasReset = true;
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
    return inflight?.promise ?? null;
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
