import { useMemo, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { subscribeTurnChangeSetUpdated } from '@/lib/makerTransport';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { turnChangeReadApiFor } from '@/lib/gitReviewTransport';
import type { TurnChangeSetSummary } from '../../../shared/turnChangeSet';

interface ListSnapshot {
  summaries: TurnChangeSetSummary[];
  status: 'loading' | 'ready' | 'failed';
}

const EMPTY: ListSnapshot = { summaries: [], status: 'ready' };
const MAX_CACHED_SESSIONS = 24;

interface Entry {
  snapshot: ListSnapshot;
  listeners: Set<() => void>;
  pending: Promise<void> | null;
  generation: number;
  updates: Map<string, TurnChangeSetSummary>;
  unsubscribe: (() => void) | null;
}

const cache = new Map<string, Entry>();
let cacheOwner = getDataOwnerGeneration();

function entryFor(sessionId: string): Entry {
  if (!isDataOwnerIdCurrent(cacheOwner)) {
    for (const entry of cache.values()) entry.unsubscribe?.();
    cache.clear();
    cacheOwner = getDataOwnerGeneration();
  }
  let entry = cache.get(sessionId);
  if (!entry) {
    entry = {
      snapshot: EMPTY,
      listeners: new Set(),
      pending: null,
      generation: 0,
      updates: new Map(),
      unsubscribe: null,
    };
  }
  cache.delete(sessionId);
  cache.set(sessionId, entry);
  for (const [key, value] of cache) {
    if (cache.size <= MAX_CACHED_SESSIONS) break;
    if (key !== sessionId && value.listeners.size === 0) cache.delete(key);
  }
  return entry;
}

function publish(entry: Entry, status: ListSnapshot['status'], summaries?: TurnChangeSetSummary[]) {
  if (!summaries && entry.snapshot.status === status) return;
  entry.snapshot = {
    status,
    summaries: summaries?.sort((a, b) => a.createdAt - b.createdAt) ?? entry.snapshot.summaries,
  };
  for (const listener of entry.listeners) listener();
}

function useTurnChangeSetStore(
  sessionId: string | undefined,
  remoteHostId: string | null | undefined,
) {
  const deviceId = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => (sessionId ? getStickySessionDeviceId(sessionId) : undefined),
    () => undefined,
  );
  const enabled = Boolean(sessionId && remoteHostId === null);
  const connected = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () =>
      !deviceId ||
      remoteProjectsStore
        .getDeviceList()
        .some((device) => device.deviceId === deviceId && device.connected),
    () => false,
  );
  const owner = getDataOwnerGeneration();
  return useMemo(() => {
    if (!enabled || !sessionId) {
      return { getSnapshot: () => EMPTY, subscribe: () => () => {}, retry: () => {} };
    }
    const cacheKey = JSON.stringify([deviceId ?? null, sessionId]);
    const entry = entryFor(cacheKey);
    const current = () =>
      isDataOwnerIdCurrent(owner) &&
      cache.get(cacheKey) === entry &&
      getStickySessionDeviceId(sessionId) === deviceId;
    const load = () => {
      if (!current() || !entry.listeners.size || entry.pending) return;
      const api = turnChangeReadApiFor(deviceId);
      if (!connected || typeof api?.listTurnChangeSets !== 'function') {
        publish(entry, 'failed');
        return;
      }
      entry.updates.clear();
      const generation = ++entry.generation;
      const valid = () => current() && generation === entry.generation;
      const read = async () => api.listTurnChangeSets(sessionId);
      entry.pending = read()
        .then((summaries) => {
          if (!valid()) return;
          const merged = new Map(summaries.map((item) => [item.id, item]));
          for (const [id, summary] of entry.updates) merged.set(id, summary);
          publish(entry, 'ready', [...merged.values()]);
        })
        .catch(() => {
          if (valid()) publish(entry, 'failed');
        })
        .finally(() => {
          if (generation !== entry.generation) return;
          entry.pending = null;
          entry.updates.clear();
        });
      publish(entry, 'loading');
    };
    return {
      getSnapshot: () => (current() ? entry.snapshot : EMPTY),
      retry: () => {
        if (entry.snapshot.status === 'failed') load();
      },
      subscribe: (listener: () => void) => {
        entry.listeners.add(listener);
        if (!connected && entry.pending) {
          entry.generation += 1;
          entry.pending = null;
          entry.updates.clear();
        }
        if (!entry.unsubscribe) {
          let subscribed = true;
          const off = subscribeTurnChangeSetUpdated(sessionId, ({ summary }) => {
            if (!subscribed || !current()) return;
            if (entry.pending) entry.updates.set(summary.id, summary);
            const { status, summaries } = entry.snapshot;
            publish(entry, status, [...summaries.filter((item) => item.id !== summary.id), summary]);
          });
          entry.unsubscribe = () => {
            subscribed = false;
            off();
          };
        }
        load();
        return () => {
          entry.listeners.delete(listener);
          if (entry.listeners.size === 0) {
            entry.unsubscribe?.();
            entry.unsubscribe = null;
            entry.generation += 1;
            entry.pending = null;
            entry.updates.clear();
          }
        };
      },
    };
  }, [enabled, sessionId, owner, deviceId, connected]);
}

export function useTurnChangeSets(
  sessionId: string | undefined,
  remoteHostId: string | null | undefined,
) {
  const store = useTurnChangeSetStore(sessionId, remoteHostId);
  return useSyncExternalStore(store.subscribe, () => store.getSnapshot().summaries, () => EMPTY.summaries);
}

export function useTurnChangeSetList(
  sessionId: string | undefined,
  remoteHostId: string | null | undefined,
) {
  const store = useTurnChangeSetStore(sessionId, remoteHostId);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, () => EMPTY);
  return { ...snapshot, retry: store.retry };
}
