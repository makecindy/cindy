import { useMemo, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { subscribeTurnChangeSetUpdated } from '@/lib/makerTransport';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { turnChangeReadApiFor } from '@/lib/gitReviewTransport';
import type { TurnChangeSetSummary } from '../../../shared/turnChangeSet';

const EMPTY: TurnChangeSetSummary[] = [];
const MAX_CACHED_SESSIONS = 24;

interface Entry {
  summaries: TurnChangeSetSummary[];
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
      summaries: EMPTY,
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

function publish(entry: Entry, summaries: TurnChangeSetSummary[]) {
  entry.summaries = summaries.sort((a, b) => a.createdAt - b.createdAt);
  for (const listener of entry.listeners) listener();
}

export function useTurnChangeSets(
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
  const store = useMemo(() => {
    if (!enabled || !sessionId) return { getSnapshot: () => EMPTY, subscribe: () => () => {} };
    const cacheKey = JSON.stringify([deviceId ?? null, sessionId]);
    const entry = entryFor(cacheKey);
    const current = () =>
      isDataOwnerIdCurrent(owner) &&
      cache.get(cacheKey) === entry &&
      getStickySessionDeviceId(sessionId) === deviceId;
    return {
      getSnapshot: () => (current() ? entry.summaries : EMPTY),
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
            publish(entry, [...entry.summaries.filter((item) => item.id !== summary.id), summary]);
          });
          entry.unsubscribe = () => {
            subscribed = false;
            off();
          };
        }
        const api = turnChangeReadApiFor(deviceId);
        if (connected && !entry.pending && current() && typeof api.listTurnChangeSets === 'function') {
          entry.updates.clear();
          const generation = ++entry.generation;
          entry.pending = api
            .listTurnChangeSets(sessionId)
            .then((summaries) => {
              if (!current() || generation !== entry.generation) return;
              const merged = new Map(summaries.map((item) => [item.id, item]));
              for (const [id, summary] of entry.updates) merged.set(id, summary);
              publish(entry, [...merged.values()]);
            })
            .catch(() => {
            })
            .finally(() => {
              if (generation !== entry.generation) return;
              entry.pending = null;
              entry.updates.clear();
            });
        }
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
  return useSyncExternalStore(store.subscribe, store.getSnapshot, () => EMPTY);
}
