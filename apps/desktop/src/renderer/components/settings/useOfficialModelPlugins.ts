import { useEffect, useRef, useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration,
  type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { marketDetailAccessRejected } from '@/features/plugin/lib/marketDetailCache';
import { usePluginMarketForegroundRefresh } from '@/features/plugin/lib/usePluginMarketForegroundRefresh';
import { isWindowShown } from '@/hooks/useWindowVisible';
import { extractIpcError } from '@/utils/ipcError';
import type { OfficialModelPlugin } from '../../../shared/pluginMarket';

const CACHE_TTL_MS = 5 * 60_000;
type Snapshot = { items: OfficialModelPlugin[]; next: string | null; failed: boolean; loading: boolean };
const EMPTY: Snapshot = { items: [], next: null, failed: false, loading: false };
type CatalogCache = {
  owner: DataOwnerGeneration;
  locale: string;
  api: Window['electronAPI']['pluginMarket'];
  snapshot: Snapshot;
  updatedAt: number | null;
  ids: Set<string>;
  cursors: Set<string>;
  total: number | null;
  failedCursor: string | null;
  revision: number;
  users: number;
  lastRefreshAt: { current: number };
  lastFirstPageReadAt: number | null;
  listeners: Set<() => void>;
  refreshRequested: boolean;
  pending?: { cursor: string | null; promise: Promise<void> };
  releaseTimer?: ReturnType<typeof setTimeout>;
};

// One bounded renderer-memory catalog. Endpoint realm switches advance the owner generation;
// the client version is fixed for this process, so neither can reuse a previous context's result.
let active: CatalogCache | undefined;

function publish(cache: CatalogCache, snapshot: Snapshot) {
  cache.snapshot = snapshot;
  for (const listener of cache.listeners) listener();
}
function cancel(cache: CatalogCache) {
  cache.revision++;
  if (cache.pending && active === cache) void cache.api.cancelOfficialModelPlugins().catch(() => undefined);
  cache.pending = undefined;
  cache.refreshRequested = false;
  if (cache.releaseTimer) clearTimeout(cache.releaseTimer);
  publish(cache, { ...cache.snapshot, loading: false });
}
function releaseWhenIdle(cache: CatalogCache) {
  if (cache.users || active !== cache) return;
  if (cache.releaseTimer) clearTimeout(cache.releaseTimer);
  cache.releaseTimer = setTimeout(() => {
    if (active === cache && !cache.users) active = undefined;
  }, Math.max(0, (cache.updatedAt ?? Date.now()) + CACHE_TTL_MS - Date.now()));
}
subscribeDataOwnerGeneration(() => {
  if (active) cancel(active);
  active = undefined;
});

function cacheFor(owner: DataOwnerGeneration, locale: string): CatalogCache {
  const api = window.electronAPI?.pluginMarket;
  if (active?.owner !== owner || active.locale !== locale || active.api !== api) {
    // Retire the previous view without notifying React during render. Its effect
    // cleanup releases it; the next Main read supersedes any old discovery work.
    active = { owner, locale, api, snapshot: EMPTY, updatedAt: null, ids: new Set(),
      cursors: new Set(), total: null, failedCursor: null, revision: 0, users: 0, lastRefreshAt: { current: 0 }, lastFirstPageReadAt: null, refreshRequested: false, listeners: new Set() };
  }
  return active;
}
function fresh(cache: CatalogCache) {
  return cache.updatedAt !== null && Date.now() - cache.updatedAt < CACHE_TTL_MS;
}

function read(cache: CatalogCache, mode: 'open' | 'more' | 'retry' | 'refresh'): Promise<void> {
  if (!cache.users || active !== cache || !isDataOwnerGenerationCurrent(cache.owner) || !cache.api?.officialModelPlugins)
    return Promise.resolve();
  if (!isWindowShown()) return Promise.resolve();
  if (cache.pending) {
    if (mode === 'refresh' || (mode === 'open' && cache.pending.cursor && !fresh(cache))) {
      cache.refreshRequested = true;
    }
    return cache.pending.promise;
  }
  if (mode === 'open' && fresh(cache) && !cache.snapshot.failed) return Promise.resolve();
  const cursor = fresh(cache) ? mode === 'more' ? cache.snapshot.next : mode === 'retry' ? cache.failedCursor : null : null;
  cache.refreshRequested = false;
  if (!cursor) {
    cache.lastFirstPageReadAt = Date.now();
    cache.lastRefreshAt.current = cache.lastFirstPageReadAt;
  }
  const revision = ++cache.revision;
  const current = () => active === cache && cache.revision === revision && cache.users > 0 && isDataOwnerGenerationCurrent(cache.owner);
  publish(cache, { ...cache.snapshot, loading: true, failed: false });
  const pending = cache.api.officialModelPlugins(cursor).then(page => {
    if (!current()) return;
    // A refreshed first page replaces the whole batch, including old pagination state.
    const items = new Map((cursor ? cache.snapshot.items : []).map(item => [item.pluginId, item]));
    if (!cursor) {
      cache.ids.clear();
      cache.cursors.clear();
      cache.total = null;
      cache.updatedAt = null;
    }
    for (const item of page.items) items.set(item.pluginId, item);
    for (const id of page.officialIds) cache.ids.add(id);
    cache.total ??= page.totalOfficial;
    if (cursor) cache.cursors.add(cursor);
    const next = page.nextCursor;
    cache.failedCursor = cursor;
    if (!cursor && !page.incomplete) cache.updatedAt = Date.now();
    publish(cache, { items: [...items.values()],
      next: next && !cache.cursors.has(next) && (cache.total === null || cache.ids.size < cache.total) ? next : null,
      failed: page.incomplete === true, loading: false });
  }).catch(error => {
    if (!current()) return;
    cache.failedCursor = cursor;
    const code = extractIpcError(error)?.code;
    const discard = marketDetailAccessRejected(error);
    if (discard) {
      cache.updatedAt = null;
      cache.ids.clear();
      cache.cursors.clear();
      cache.total = null;
    }
    publish(cache, { ...(discard ? EMPTY : cache.snapshot), failed: true, loading: false });
    // A deployment can replace cursor formats. Restart once from the first page.
    if (cursor && code === 'PLUGIN_LIST_CHANGED') {
      cache.pending = undefined;
      return read(cache, 'refresh');
    }
  }).finally(() => {
    if (cache.pending?.promise !== pending) return;
    cache.pending = undefined;
    if (cache.refreshRequested && current()) {
      // Only a successful first page refreshes the cached batch.
      if (cursor || cache.snapshot.failed) return read(cache, 'refresh');
      cache.refreshRequested = false;
    }
  });
  cache.pending = { cursor, promise: pending };
  return pending;
}

// Reconnect also invalidates a snapshot retained while the picker is closed.
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    const cache = active;
    if (!cache) return;
    cache.updatedAt = null;
    cache.refreshRequested = true;
    if (!cache.users) return;
    void read(cache, 'refresh');
  });
}

/** A freshly opened detail can invalidate a stale discovery entry without caching installation facts. */
export function invalidateOfficialModelPlugin(owner: DataOwnerGeneration, pluginId: string, item?: OfficialModelPlugin) {
  const cache = active;
  if (!cache || cache.owner !== owner || !isDataOwnerGenerationCurrent(owner)) return;
  cancel(cache);
  cache.updatedAt = null;
  publish(cache, { ...cache.snapshot,
    items: cache.snapshot.items.flatMap(previous => previous.pluginId === pluginId ? item ? [item] : [] : [previous]),
    next: null });
  releaseWhenIdle(cache);
}

export function useOfficialModelPlugins(enabled: boolean, locale: string) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const idleRefreshAt = useRef(0);
  const cache = enabled ? cacheFor(owner, locale) : undefined;
  const snapshot = useSyncExternalStore(
    listener => {
      if (!cache) return () => undefined;
      cache.listeners.add(listener);
      return () => { cache.listeners.delete(listener); };
    },
    () => cache && isDataOwnerGenerationCurrent(owner) ? cache.snapshot : EMPTY,
  );

  useEffect(() => {
    if (!cache) return;
    cache.users++;
    if (cache.releaseTimer) clearTimeout(cache.releaseTimer);
    void read(cache, 'open');
    const refreshAfterReconnect = () => {
      if (cache.refreshRequested && isWindowShown()) void read(cache, 'refresh');
    };
    const offHidden = window.electronAPI?.onWindowHiddenChange?.(hidden => {
      if (hidden || !isWindowShown()) return;
      if (cache.refreshRequested) refreshAfterReconnect();
      // The shared focus hook can claim its throttle while Main still reports
      // hidden. Gate native restore on real reads so that claim cannot suppress recovery.
      else if (cache.lastFirstPageReadAt === null || Date.now() - cache.lastFirstPageReadAt >= 30_000) void read(cache, 'open');
    });
    // Either the native window or the document can become visible last.
    document.addEventListener('visibilitychange', refreshAfterReconnect);
    return () => {
      document.removeEventListener('visibilitychange', refreshAfterReconnect);
      offHidden?.();
      cache.users--;
      if (cache.users) return;
      cancel(cache);
      // Retain only completed data while the picker is closed; no background reads.
      releaseWhenIdle(cache);
    };
  }, [enabled, cache]);

  usePluginMarketForegroundRefresh(() => cache ? read(cache, 'open') : undefined, cache?.lastRefreshAt ?? idleRefreshAt);

  return {
    items: snapshot.items,
    loading: snapshot.loading,
    failed: snapshot.failed,
    hasMore: !!snapshot.next && !snapshot.failed && !snapshot.loading,
    retry: () => { if (cache) void read(cache, 'retry'); },
    loadMore: () => { if (cache?.snapshot.next) void read(cache, 'more'); },
  };
}
