import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { pluginMarketCategories, type PluginMarketCategory } from '@cindy/maker-shared/plugin-market-categories';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { extractIpcError } from '@/utils/ipcError';
import { DEFAULT_PLUGIN_MARKET_SORT, type PluginMarketCounts, type PluginMarketItem, type PluginMarketMetric, type PluginMarketPage, type PluginMarketQuery } from '../../../shared/pluginMarket';
import type { InstalledGhost } from '../../../shared/ghost';
import { marketItemMatchesInstalledGhost, simulatorMigrationCounterpart, type PluginCatalogFilter } from './lib/pluginMarketPresentation';
import { CatalogSectionHeader, CatalogSourceTabs } from './PluginManagementLayout';
import { PluginVirtualGrid } from './PluginVirtualGrid';
import { pluginMarketOrganizationAccessErrorKey } from './lib/pluginMarketErrorKey';
import { emptyPluginBrowserCache, mergePluginItems, pluginBrowserKey, pluginCatalogPageLimit, pluginPageSize, visiblePageSize, visiblePageItems, samePluginValue,
  PLUGIN_CACHED_PAGES, PLUGIN_VISIBLE_CACHED_PAGES, PLUGIN_CATALOG_REFRESH_MS, trimPluginPages, type PluginBrowserCache } from './lib/pluginBrowserCache';
export { emptyPluginBrowserCache, PLUGIN_PAGE_SIZE, type PluginBrowserCache } from './lib/pluginBrowserCache';
import { readPluginCatalogAnchor, restorePluginCatalogAnchor, type PluginCatalogAnchor } from './lib/pluginCatalogAnchor';
import { useDelayedPluginLoading } from './lib/useDelayedPluginLoading';
import { mergePluginSnapshot } from './lib/pluginCatalogMemory';
import { readReusedMarketIcon, type MarketIconCache } from './lib/pluginBrowserCache';

function dedupeCachedPages(cache: PluginBrowserCache): boolean {
  const seen = new Set<string>();
  let changed = false;
  for (const [index, items] of [...cache.pages].sort(([a], [b]) => a - b)) {
    const unique = items.filter(item => {
      if (seen.has(item.pluginId)) return false;
      seen.add(item.pluginId); return true;
    });
    if (unique.length === items.length) continue;
    cache.pages.set(index, unique); cache.sizes.set(index, pluginPageSize(unique)); changed = true;
  }
  return changed;
}

function uniquePageItems(pageByPlugin: Map<string, number>, index: number, items: PluginMarketItem[]): PluginMarketItem[] {
  const seen = new Set<string>();
  return items.filter(({ pluginId }) => {
    const ownerPage = pageByPlugin.get(pluginId);
    if (seen.has(pluginId) || (ownerPage !== undefined && ownerPage !== index)) return false;
    seen.add(pluginId);
    pageByPlugin.set(pluginId, index);
    return true;
  });
}

function activeCatalogSort(page: PluginMarketPage | null, online: boolean): string | undefined {
  return online && page && !page.unavailableReason ? page.sort : undefined;
}

function cursorRejected(error: unknown): boolean {
  const code = extractIpcError(error)?.code;
  return code === 'PLUGIN_LIST_CHANGED' || code === 'INVALID_PARAMS';
}

function scheduleCatalogWork(run: () => void, query: string, visible: boolean, prewarm: boolean): () => void {
  if (!visible && prewarm && !query.trim()) {
    if (typeof requestIdleCallback === 'function') {
      const idle = requestIdleCallback(run, { timeout: 500 });
      return () => { cancelIdleCallback(idle); };
    }
    const timer = setTimeout(run, 300);
    return () => { clearTimeout(timer); };
  }
  const timer = setTimeout(run, query.trim() ? 250 : 0);
  return () => { clearTimeout(timer); };
}

const retriedSortedPage = new WeakMap<PluginBrowserCache['cursors'], number>();

export type PluginMarketRowMetric = PluginMarketMetric & { icon?: 'download' };

const CatalogCard = memo(function CatalogCard({ item, installState, renderItem, metric }: {
  item: PluginMarketItem; renderItem(item: PluginMarketItem, metric?: PluginMarketRowMetric | null): ReactNode; renderRevision?: unknown; metric?: PluginMarketRowMetric | null;
  installState: PluginMarketItem['installState'];
}) {
  return <div data-plugin-id={item.pluginId}>
    {renderItem(installState === item.installState ? item : { ...item, installState }, metric)}
  </div>;
}, (previous, next) => previous.item === next.item && previous.installState === next.installState &&
  previous.renderRevision === next.renderRevision && samePluginValue(previous.metric, next.metric));

export function PluginCatalogBrowser({ cacheRef, ownerKey, revision, catalogKey = '', installedItems, installedGhosts, query, scope: filter, onScope, showOrganization, prewarm = false,
  visible, scrollRef, loadPage, renderItem, renderRevision, onCounts, filterHost, iconCache, renderPublicPreview, online = true }: {
  cacheRef: RefObject<PluginBrowserCache>;
  ownerKey: string;
  revision: string;
  catalogKey?: string;
  installedItems?: PluginMarketItem[];
  installedGhosts?: readonly InstalledGhost[];
  query: string;
  scope: PluginCatalogFilter;
  onScope(scope: PluginCatalogFilter): void;
  showOrganization: boolean;
  prewarm?: boolean;
  visible: boolean;
  scrollRef: RefObject<HTMLElement | null>;
  loadPage(input: PluginMarketQuery): Promise<PluginMarketPage>;
  renderItem(item: PluginMarketItem, metric?: PluginMarketRowMetric | null): ReactNode;
  renderPublicPreview?(items: readonly PluginMarketItem[]): ReactNode;
  online?: boolean;
  renderRevision?: unknown;
  onCounts?(counts: PluginMarketCounts | null): void;
  filterHost?: RefObject<HTMLDivElement | null>;
  iconCache?: MarketIconCache;
}) {
  const { t } = useTranslation();
  const [, rerender] = useReducer(n => n + 1, 0);
  const publisher = filter === 'official' || filter === 'community' ? filter : undefined;
  const scope = filter === 'official' || filter === 'community' ? 'public' : filter;
  const [selectedCategory, setCategory] = useState<PluginMarketCategory>(() => cacheRef.current.gridCategory ?? 'all');
  const showCategories = scope === 'all' || scope === 'public';
  const category = showCategories ? selectedCategory : 'all';
  const searching = Boolean(query.trim());
  const search = query.trim().slice(0, 100).trimEnd();
  const pageLimit = pluginCatalogPageLimit(scope, search);
  const excludeInstalled = Boolean(search);
  const countsKey = JSON.stringify([ownerKey, catalogKey, search]);
  const partitionKey = JSON.stringify([ownerKey, catalogKey]);
  const previousCache = cacheRef.current;
  const samePartition = previousCache.partitionKey === partitionKey;
  const sortSelection = (samePartition ? previousCache.sortSelection : undefined) ?? { sort: null };
  const userSelectedSort = sortSelection.sort;
  const firstPageSort = searching || scope === 'custom' ? undefined : userSelectedSort ?? DEFAULT_PLUGIN_MARKET_SORT;
  const searchWithServer = searching && scope !== 'custom';
  const keyFor = useCallback((source: string, order = userSelectedSort, term = search) =>
    pluginBrowserKey(ownerKey, catalogKey, term, source, order), [ownerKey, catalogKey, search, userSelectedSort]);
  const key = keyFor(scope);
  const displayed = useRef(previousCache);
  const variants = samePartition
    ? previousCache.variants ?? new Map<string, PluginBrowserCache>() : new Map<string, PluginBrowserCache>();
  const sameCountsKey = previousCache.countsKey === countsKey;
  const cache = previousCache.key === key ? previousCache : variants.get(key) ?? {
    ...emptyPluginBrowserCache(key, countsKey),
    counts: sameCountsKey ? previousCache.counts : null,
    countsAt: sameCountsKey ? previousCache.countsAt : 0,
    countsFlight: sameCountsKey ? previousCache.countsFlight : undefined,
  };
  cache.partitionKey = partitionKey; cache.sortSelection = sortSelection; cache.variants = variants;
  if (cache.gridPublisher !== publisher || (cache.gridCategory ?? 'all') !== category) {
    delete cache.grid.restore;
    delete cache.grid.offset;
    cache.gridPublisher = publisher;
    cache.gridCategory = category;
  }
  if (sameCountsKey && previousCache.countsAt > cache.countsAt) {
    cache.counts = previousCache.counts; cache.countsAt = previousCache.countsAt;
  }
  if (previousCache.key !== key) {
    if (!previousCache.metadata) variants.delete(previousCache.key);
    delete cache.grid.restore;
  }
  variants.delete(key); variants.set(key, cache);
  while (variants.size > 4) {
    const oldest = [...variants.keys()].find(candidate => candidate !== displayed.current.key && candidate !== key)!;
    variants.delete(oldest);
  }
  cacheRef.current = cache;
  const activeCache = useRef({ cache });
  if (activeCache.current.cache !== cache) activeCache.current = { cache };
  const cacheSelection = activeCache.current;
  if (cache.metadata || displayed.current.partitionKey !== partitionKey) displayed.current = cache;
  if (!displayed.current.metadata) {
    displayed.current = [...variants.values()].reverse().find(candidate => candidate.metadata) ?? cache;
  }
  const display = displayed.current;
  const searchFallback = excludeInstalled && display.countsKey !== countsKey;
  for (const variant of variants.values()) {
    if (visible && (variant === cache || variant === display)) continue;
    trimPluginPages(variant.pages, PLUGIN_CACHED_PAGES);
  }
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const showLoading = useDelayedPluginLoading(visible && cache.metadata === null && cache.error === null);
  const isInstalled = useRef<(item: PluginMarketItem) => boolean>(() => false);
  const liveMarketItems = useMemo(() => new Map(installedItems?.map(item => [item.pluginId, item])), [installedItems]);
  const { ghostsById, ghostsByMarketId } = useMemo(() => {
    const ghostsById = new Map<string, InstalledGhost[]>();
    const ghostsByMarketId = new Map<string, InstalledGhost>();
    for (const ghost of installedGhosts ?? []) {
      const sameId = ghostsById.get(ghost.manifest.id);
      if (sameId) sameId.push(ghost);
      else ghostsById.set(ghost.manifest.id, [ghost]);
      if (ghost.publishingSource?.kind === 'public-market') ghostsByMarketId.set(ghost.publishingSource.pluginId, ghost);
    }
    return { ghostsById, ghostsByMarketId };
  }, [installedGhosts]);
  const installStateFor = (item: PluginMarketItem): PluginMarketItem['installState'] => {
    const live = liveMarketItems.get(item.pluginId)?.installState;
    const ghost = ghostsByMarketId.get(item.pluginId);
    if (ghost && marketItemMatchesInstalledGhost(item, ghost) && live !== 'conflict') {
      return live === 'update-available' ? live : 'installed';
    }
    const state = live ?? item.installState;
    if (excludeInstalled || !installedGhosts || state === 'not-installed') return state;

    if (ghostsById.get(item.ghostId)?.some(candidate =>
      candidate.namespace === undefined || marketItemMatchesInstalledGhost(item, candidate))) return state;
    const counterpart = simulatorMigrationCounterpart(item);
    if (counterpart && ghostsById.has(counterpart)) return state;
    return 'not-installed';
  };
  isInstalled.current = item => {
    if (!excludeInstalled) return false;
    const state = installStateFor(item);
    return state === 'installed' || state === 'update-available';
  };
  const anchor = useRef<PluginCatalogAnchor | null>(null);
  const restartCursors = useRef(new WeakSet<PluginBrowserCache>());
  const visiblePages = useRef({ first: 0, last: 0 });
  const prefetchedRange = useRef({ cache, offset: 0 });
  useLayoutEffect(() => {
    if (scrollRef.current && anchor.current) restorePluginCatalogAnchor(scrollRef.current, anchor.current);
    anchor.current = null;
  });
  useLayoutEffect(() => {
    if (!excludeInstalled) return;
    const saved = scrollRef.current ? readPluginCatalogAnchor(scrollRef.current) : null;
    let changed = false;
    for (const resident of display === cache || searchFallback ? [cache] : [cache, display]) {
      let removed = false;
      for (const [index, items] of resident.pages) {
        const next = items.filter(item => !isInstalled.current(item));
        if (next.length === items.length) continue;
        resident.pages.set(index, next);
        resident.sizes.set(index, pluginPageSize(next));
        removed = true;
      }
      if (removed) {
        if (saved) resident.grid.restore = { anchor: saved };
        changed = true;
      }
    }
    if (changed) {
      anchor.current = saved;
      rerender();
    }
  }, [cache, display, excludeInstalled, searchFallback, installedItems, installedGhosts, scrollRef]);
  const inFlight = useRef(new Map<string, { selection: typeof cacheSelection; promise: Promise<void>; cursors: PluginBrowserCache['cursors'] }>());
  const readQueue = useRef<Promise<void>>(Promise.resolve());
  const alive = useRef(true);
  const loader = useRef(loadPage);
  loader.current = loadPage;
  const latestRevision = useRef(revision);
  latestRevision.current = revision;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const refreshFlight = useRef<{ cache: PluginBrowserCache; revision: string; promise: Promise<void>; renewIcons: boolean } | null>(null);
  const countListener = useRef(onCounts);
  countListener.current = onCounts;
  const settleSort = useCallback((entry: PluginBrowserCache, page: PluginMarketPage) => {
    if (!firstPageSort || userSelectedSort === null || !onlineRef.current || page.unavailableReason || !page.sort ||
        page.sort === userSelectedSort || page.sorts?.some(option => option.key === userSelectedSort)) return;
    const effective = page.sort;
    if (variants.get(entry.key) === entry) variants.delete(entry.key);
    entry.key = keyFor(scope, effective);
    variants.set(entry.key, entry);
    sortSelection.sort = effective;
    rerender();
  }, [firstPageSort, keyFor, scope, sortSelection, userSelectedSort, variants]);
  const queryPage = useCallback((cursor: string | null | undefined, cursorSort = cache.cursorSort) => {
    const order = firstPageSort && (cursor ? cursorSort : firstPageSort);
    return loader.current({ query: search, scope, cursor, limit: pageLimit, excludeInstalled,
      counts: false, ...(order ? { sort: order } : {}) });
  }, [cache, search, scope, pageLimit, firstPageSort, excludeInstalled]);
  const read = useCallback((index: number): Promise<void> => {
    const current = cache;
    if (activeCache.current !== cacheSelection || cacheRef.current !== current) return Promise.resolve();
    const cursors = current.cursors;
    const currentRead = () => alive.current && activeCache.current === cacheSelection && cacheRef.current === current &&
      sortSelection.sort === userSelectedSort && cursors === current.cursors && (current.restartAt === undefined || current.error === null);
    const flightKey = `${current.key}:${index}`;
    const existing = inFlight.current.get(flightKey);
    if (existing?.selection === cacheSelection && existing.cursors === cursors) return existing.promise;
    if (!cursors.has(index)) return Promise.resolve();
    const previous = readQueue.current;
    let requestedRevision: string | undefined;
    const request: Promise<void> = (async () => {
      try {
        await previous;
        if (!currentRead()) return;
        requestedRevision = latestRevision.current;
        if (index > current.last && (current.restartAt !== undefined || (onlineRef.current && current.refreshedRevision !== requestedRevision &&
            (searchWithServer || (firstPageSort && activeCatalogSort(current.metadata, true)))))) return;
        const cursor = cursors.get(index);
        const response = await (index === 0 && current.firstPageFlight ? current.firstPageFlight
          : queryPage(cursor));
        if (index === 0) current.firstPageFlight = undefined;
        if (!currentRead() || requestedRevision !== latestRevision.current) return;
        if (cursor && searchWithServer && response.unavailableReason) {
          current.restartAt = index;
          current.error = index;
          return;
        }
        const initial = current.metadata === null;
        const changedSort = firstPageSort && index === 0 && !initial && !response.unavailableReason && onlineRef.current
          && response.sort !== current.metadata?.sort;
        if (changedSort) {
          current.pages.clear(); current.sizes.clear(); current.cursors = new Map([[0, null]]);
          current.pageByPlugin = undefined;
          current.last = 0; current.hasNext = false;
        }
        const prior = current.pages.get(index);
        const page = { ...response, items: mergePluginSnapshot(prior && current.metadata ? { ...current.metadata, items: prior } : null,
          response, Boolean(iconCache)).items.filter(item => !isInstalled.current(item)) };
        const sortedPage = onlineRef.current && !page.unavailableReason &&
          (searchWithServer || (firstPageSort && activeCatalogSort(page, true)));
        const advanceCursor = !sortedPage || !current.sizes.has(index) || current.error === index;
        if (sortedPage) {
          const owners = current.pageByPlugin ??= new Map([...current.pages].flatMap(([page, items]) =>
            items.map(item => [item.pluginId, page] as const)));
          if (current.sizes.has(index)) {
            const retained = new Set(page.items.map(item => item.pluginId));
            for (const [id, owner] of owners) {
              if (owner === index && !retained.has(id)) owners.delete(id);
            }
          }
          page.items = uniquePageItems(owners, index, page.items);
        }
        const previousItems = current.pages.get(index) ?? (index === 0 && displayed.current.partitionKey === partitionKey
          ? [...displayed.current.pages.values()].flat() : []);
        current.pages.delete(index);
        current.pages.set(index, mergePluginItems(previousItems, page.items, false, iconCache));
        if (scope === 'custom') {
          let previous = current.lastSource.get(index - 1) ?? null;
          let start = 0;
          for (let page = 0; page < index; page++) start += current.sizes.get(page)?.all ?? 0;
          page.items.forEach((item, offset) => {
            if (item.sourceMarketName && item.sourceMarketName !== previous) current.groups.set(start + offset, item.sourceMarketName);
            previous = item.sourceMarketName;
          });
          current.lastSource.set(index, previous);
        }
        if (visibleRef.current) trimPluginPages(current.pages, PLUGIN_VISIBLE_CACHED_PAGES, visiblePages.current);
        else trimPluginPages(current.pages, PLUGIN_CACHED_PAGES);
        current.sizes.set(index, pluginPageSize(page.items));
        if (advanceCursor) {
          if (index >= current.last) { current.last = index; current.hasNext = page.nextCursor !== null; }
          if (page.nextCursor) current.cursors.set(index + 1, page.nextCursor);
          else if (sortedPage) current.cursors.delete(index + 1);
        }
        if (page.counts) { current.counts = page.counts; countListener.current?.(page.counts); }
        if (index === 0) current.cursorSort = firstPageSort && (page.sort ?? firstPageSort);
        const sortMetadata = index > 0 && !page.sort && !page.unavailableReason && current.metadata?.sort &&
          scope === 'all' && page.items.every(item => item.sourceType !== 'server') ? {
            sort: current.metadata.sort, sorts: current.metadata.sorts,
          } : {};
        current.metadata = { ...page, ...sortMetadata, items: [], unavailableCustomSourceNames: index > 0
          ? [...new Set([...(current.metadata?.unavailableCustomSourceNames ?? []), ...page.unavailableCustomSourceNames])]
          : page.unavailableCustomSourceNames };
        current.error = page.unavailableReason && page.items.length === 0 ? index : null;
        if (!page.unavailableReason && retriedSortedPage.get(cursors) === index) {
          retriedSortedPage.delete(cursors);
        }
        if (!sortedPage) dedupeCachedPages(current);
        if (initial || changedSort) { current.refreshedRevision = requestedRevision; current.refreshedAt = Date.now(); }
        if (index === 0) settleSort(current, page);
      } catch (error) {
        if (index === 0) current.firstPageFlight = undefined;
        if (!currentRead() || requestedRevision !== latestRevision.current) return;
        const canRestartSorted = onlineRef.current && (searchWithServer || Boolean(firstPageSort));
        if (index > 0 && (canRestartSorted ? cursorRejected(error) : extractIpcError(error)?.code === 'PLUGIN_LIST_CHANGED')) {
          current.refreshedRevision = undefined;
          if (canRestartSorted) {
            current.restartAt = index;
            if (retriedSortedPage.get(cursors) === index) {
              current.error = index;
              return;
            }
          } else restartCursors.current.add(current);
          void current.refresh?.({ force: true });
        } else current.error = index;
      }
    })().finally(() => {
      if (inFlight.current.get(flightKey)?.promise === request) inFlight.current.delete(flightKey);
      if (alive.current) rerender();
      if (currentRead() && requestedRevision !== undefined && requestedRevision !== latestRevision.current) {
        void current.refresh?.({ force: true });
      }
    });
    readQueue.current = request;
    inFlight.current.set(flightKey, { selection: cacheSelection, promise: request, cursors });
    return request;
  }, [cache, cacheRef, cacheSelection, scope, partitionKey, queryPage, settleSort, firstPageSort, searchWithServer, sortSelection, userSelectedSort, iconCache]);
  useEffect(() => {
    alive.current = true;
    if (!visible && !prewarm) return () => { alive.current = false; };
    countListener.current?.(cacheRef.current.counts);
    return () => { alive.current = false; };
  }, [key, cacheRef, visible, prewarm]);
  const countQueue = useRef(Promise.resolve());
  const count = useCallback(async () => {
    const previous = countQueue.current;
    const flight = (async () => {
      await previous;
      if (!alive.current || cacheRef.current !== cache) return;
      if (!cache.countsFlight && cache.countsKey === countsKey && Date.now() - cache.countsAt < PLUGIN_CATALOG_REFRESH_MS) return;
      const requestedRevision = latestRevision.current;
      cache.countsAt = Date.now();
      try {
        const page = await (cache.countsFlight ??= loader.current({ query: search, scope: 'all', limit: 1,
          excludeInstalled, counts: true }));
        if (!alive.current || cacheRef.current !== cache || requestedRevision !== latestRevision.current) return;
        cache.countsKey = countsKey; cache.countsAt = Date.now(); cache.countsFlight = undefined;
        if (page.counts && !samePluginValue(cache.counts, page.counts)) {
          cache.counts = page.counts; countListener.current?.(page.counts); rerender();
        }
      } catch { cache.countsFlight = undefined; }
    })();
    countQueue.current = flight;
    await flight;
  }, [cache, cacheRef, countsKey, search, excludeInstalled]);
  useEffect(() => {
    if (!visible && !prewarm) return;
    let active = true;
    const current = () => active && alive.current && activeCache.current === cacheSelection && cacheRef.current === cache &&
      sortSelection.sort === userSelectedSort;
    const refresh = async (options?: Parameters<NonNullable<PluginBrowserCache['refresh']>>[0]) => {
      if (!current()) return;
      const pending = refreshFlight.current;
      if (pending?.cache === cache) {
        if (options?.renewIcons) pending.renewIcons = true;
        await pending.promise;
        if (current() && pending.revision !== latestRevision.current && cache.refreshedRevision !== latestRevision.current) {
          await refresh({ ...options, force: true });
        }
        return;
      }
      let restartSorted = false;
      const flight = (async () => {
        await readQueue.current;
        if (!current()) return;
        if (!options?.force && cache.refreshedRevision === latestRevision.current && Date.now() - cache.refreshedAt < PLUGIN_CATALOG_REFRESH_MS) return;
        const requestedRevision = latestRevision.current;
        if (refreshFlight.current?.cache === cache) refreshFlight.current.revision = requestedRevision;
        if (!cache.metadata) { if (cache.error === null || options?.force) await read(0); return; }
        const coversRevision = () => current() && requestedRevision === latestRevision.current;
        const retainLimit = visible ? PLUGIN_VISIBLE_CACHED_PAGES : PLUGIN_CACHED_PAGES;
        if (cache.restartAt !== undefined && !onlineRef.current) return;
        if (onlineRef.current && (searchWithServer || (firstPageSort && activeCatalogSort(cache.metadata, true)) || cache.restartAt !== undefined)) {
          if (cache.restartAt !== undefined && cache.error !== null && !options?.retry) return;
          const rebuilding = cache.restartAt !== undefined || cache.refreshedRevision !== requestedRevision;
          const revisionChanged = cache.refreshedRevision !== undefined && cache.refreshedRevision !== requestedRevision;
          const rebuildPageCount = () => Math.min(Math.max(cache.last, cache.restartAt ?? 0) + 1, revisionChanged
            ? Math.max(PLUGIN_CACHED_PAGES, Math.min(cache.last, visiblePages.current.last) + 1)
            : PLUGIN_CACHED_PAGES);
          const refreshWindow = new Map(cache.pages);
          trimPluginPages(refreshWindow, PLUGIN_CACHED_PAGES, visiblePages.current);
          const refreshIndices = [...refreshWindow.keys()].filter(index => cache.cursors.has(index)).sort((a, b) => a - b);
          let pageCount = rebuilding ? rebuildPageCount() : refreshIndices.length;
          const pages: PluginBrowserCache['pages'] = new Map();
          const sizes: PluginBrowserCache['sizes'] = new Map();
          const cursors: PluginBrowserCache['cursors'] = rebuilding ? new Map([[0, null]]) : new Map(cache.cursors);
          const pageByPlugin = new Map<string, number>();
          const root = visible ? scrollRef.current : null;
          const unavailableSources = new Set<string>();
          let metadata = cache.metadata;
          let cursorSort = cache.cursorSort;
          let headPage: PluginMarketPage | undefined;
          let truncateAfter: number | undefined;
          let previousIndex: number | undefined;
          let index = 0;
          try {
            for (let offset = 0; offset < pageCount; offset++) {
              index = rebuilding ? offset : refreshIndices[offset];
              if (!coversRevision() || !onlineRef.current) return;
              const cursor = cursors.get(index);
              if (cursor === undefined || (truncateAfter !== undefined && index !== truncateAfter + 1)) break;
              const page = await queryPage(cursor, cursorSort);
              if (!coversRevision()) return;
              if (page.unavailableReason) {
                cache.metadata = { ...cache.metadata, sort: undefined, sorts: undefined, unavailableReason: page.unavailableReason };
                if (rebuilding) {
                  cache.restartAt ??= index;
                  cache.error = index;
                }
                rerender();
                return;
              }
              if (!onlineRef.current) return;
              const customTail = index > 0 && !page.sort && scope === 'all'
                && page.items.every(item => item.sourceType !== 'server');
              if (firstPageSort && index > 0 && !customTail && page.sort !== metadata.sort) {
                throw new Error('[PLUGIN_LIST_CHANGED] Plugin sort cursor changed');
              }
              if (index === 0) { headPage = page; cursorSort = firstPageSort && (page.sort ?? firstPageSort); }
              metadata = { ...page, ...(customTail ? { sort: metadata.sort, sorts: metadata.sorts } : {}), items: [] };
              for (const name of page.unavailableCustomSourceNames) unavailableSources.add(name);
              const previous = cache.pages.get(index) ?? [];
              const renewIcons = refreshFlight.current?.cache === cache && refreshFlight.current.renewIcons;
              const merged = mergePluginSnapshot({ ...cache.metadata, items: previous }, page, renewIcons || Boolean(iconCache));
              const items = mergePluginItems(previous, merged.items.filter(item => !isInstalled.current(item)), renewIcons, iconCache);
              if (rebuilding) {
                const unique = uniquePageItems(pageByPlugin, index, items);
                pages.set(index, unique.length === items.length ? items : unique);
                sizes.set(index, pluginPageSize(unique));
                trimPluginPages(pages, retainLimit, visiblePages.current);
              } else pages.set(index, items);
              previousIndex = index;
              const changedSort = index === 0 && cursorSort !== cache.cursorSort;
              truncateAfter = !page.nextCursor || changedSort || page.nextCursor !== cache.cursors.get(index + 1) ? index : undefined;
              if (page.nextCursor) cursors.set(index + 1, page.nextCursor);
              else cursors.delete(index + 1);
              if (!page.nextCursor || (changedSort && !rebuilding)) break;
              if (revisionChanged && offset + 1 === pageCount) pageCount = Math.max(pageCount, rebuildPageCount());
            }
          } catch (error) {
            if (coversRevision() && (rebuilding || cursorRejected(error))) {
              cache.restartAt ??= index;
              if (rebuilding) {
                cache.error = index;
                rerender();
              } else {
                restartSorted = true;
              }
            }
            return;
          }
          if (previousIndex === undefined) return;
          const last = rebuilding ? previousIndex : truncateAfter ?? cache.last;
          const hasNext = rebuilding || truncateAfter !== undefined ? cursors.has(last + 1) : cache.hasNext;
          if (!rebuilding) {
            for (const [id, owner] of cache.pageByPlugin ?? []) {
              if (owner <= last && !pages.has(owner)) pageByPlugin.set(id, owner);
            }
            for (const [page, size] of cache.sizes) {
              if (page <= last && !pages.has(page)) sizes.set(page, size);
            }
            for (const [page, items] of pages) {
              const unique = uniquePageItems(pageByPlugin, page, items);
              pages.set(page, unique.length === items.length ? items : unique);
              sizes.set(page, pluginPageSize(unique));
            }
          }
          const publishedPages = rebuilding ? pages : new Map(cache.pages);
          if (!rebuilding) {
            for (const page of publishedPages.keys()) if (page > last) publishedPages.delete(page);
            for (const [page, items] of pages) publishedPages.set(page, items);
          }
          for (const page of cursors.keys()) if (page > last + 1) cursors.delete(page);
          trimPluginPages(publishedPages, retainLimit, visiblePages.current);
          const saved = root ? readPluginCatalogAnchor(root) : cache.grid.restore?.anchor;
          const anchorId = saved && [saved.id, ...(saved.following ?? [])].find(id => pageByPlugin.has(id));
          const anchorPage = anchorId ? pageByPlugin.get(anchorId) : undefined;
          let restore: PluginBrowserCache['grid']['restore'];
          if (saved && anchorPage !== undefined) {
            const publisher = cache.gridPublisher;
            const anchorItems = publishedPages.get(anchorPage);
            const visibleItems = visiblePageItems(anchorItems, publisher, cache.gridCategory);
            let offset = 0;
            for (let page = 0; page < anchorPage; page++) offset += visiblePageSize(sizes.get(page), publisher, cache.gridCategory);
            const withinPage = visibleItems?.findIndex(item => item.pluginId === anchorId) ?? 0;
            restore = { anchor: saved, index: offset + Math.max(0, withinPage) };
          }
          const retryIndex = cache.restartAt ?? retriedSortedPage.get(cache.cursors);
          cache.pages = publishedPages; cache.sizes = sizes; cache.cursors = cursors; cache.cursorSort = cursorSort;
          cache.pageByPlugin = pageByPlugin;
          cache.last = last; cache.hasNext = hasNext;
          cache.metadata = { ...metadata, unavailableCustomSourceNames: [...unavailableSources] };
          cache.grid = { ...cache.grid, restore };
          if (retryIndex !== undefined && retryIndex > last && hasNext) retriedSortedPage.set(cursors, retryIndex);
          delete cache.restartAt;
          cache.error = null;
          cache.refreshedRevision = requestedRevision;
          cache.refreshedAt = Date.now();
          if (headPage) settleSort(cache, headPage);
          rerender();
          return;
        }
        const pages = new Map<number, PluginMarketPage>();
        const rebuiltSizes: PluginBrowserCache['sizes'] = new Map();
        const rebuiltCursors = new Map<number, string | null>([[0, null]]);
        const previousPages = new Map(cache.pages);
        const previousOffsets = [0];
        for (let index = 0; index <= cache.last; index++) previousOffsets.push(previousOffsets[index] + (cache.sizes.get(index)?.all ?? 0));
        let rebuilt = false;
        let rebuiltHasNext = false;
        let headPage: PluginMarketPage | undefined;
        try {
          if (restartCursors.current.has(cache)) throw new Error('[PLUGIN_LIST_CHANGED] Plugin cursor changed');
          const refreshWindow = new Map(previousPages);
          trimPluginPages(refreshWindow, PLUGIN_CACHED_PAGES, visiblePages.current);
          for (const index of [...refreshWindow.keys()].sort((a, b) => a - b)) {
            if (!coversRevision()) return;
            const page = await queryPage(cache.cursors.get(index));
            if (!coversRevision()) return;
            if (index === 0) headPage = page;
            if (firstPageSort && activeCatalogSort(page, onlineRef.current))
              throw new Error('[PLUGIN_LIST_CHANGED] Catalog now supports sorting');
            pages.set(index, page);
          }
        } catch (error) {
          if (!coversRevision() || (firstPageSort ? !cursorRejected(error) : extractIpcError(error)?.code !== 'PLUGIN_LIST_CHANGED')) return;
          pages.clear(); rebuilt = true;
          anchor.current = scrollRef.current ? readPluginCatalogAnchor(scrollRef.current) : null;
          const viewport = visiblePages.current;
          let anchorPage: number | undefined;
          const firstVisiblePage = () => visiblePages.current === viewport ? anchorPage ?? viewport.first : visiblePages.current.first;
          const retainVisiblePages = () => {
            const first = firstVisiblePage();
            const last = first + visiblePages.current.last - visiblePages.current.first;
            trimPluginPages(pages, retainLimit, { first, last });
          };
          let cursor: string | null = null;
          let order = firstPageSort;
          for (let index = 0; index <= cache.last + 1; index++) {
            if (index >= PLUGIN_CACHED_PAGES && activeCatalogSort(headPage ?? null, onlineRef.current)) break;
            if (!coversRevision()) return;
            const page: PluginMarketPage = index === 0 && headPage?.sort && onlineRef.current && !headPage.unavailableReason
              ? headPage : await queryPage(cursor, order);
            if (!coversRevision()) return;
            if (index === 0) { headPage = page; order = page.sort ?? order; }
            pages.set(index, page); cursor = page.nextCursor;
            rebuiltHasNext = cursor !== null;
            if (page.items.some(item => item.pluginId === anchor.current?.id)) anchorPage = index;
            rebuiltSizes.set(index, pluginPageSize(page.items.filter(item => !isInstalled.current(item))));
            if (cursor) rebuiltCursors.set(index + 1, cursor);
            retainVisiblePages();
            if (!cursor) break;
          }
          const first = firstVisiblePage();
          const last = Math.min(first + visiblePages.current.last - visiblePages.current.first, rebuiltSizes.size - 1);
          for (let index = first; index <= last; index++) {
            if (!coversRevision()) return;
            if (pages.has(index) || !rebuiltCursors.has(index)) continue;
            pages.set(index, await queryPage(rebuiltCursors.get(index), order));
            if (!coversRevision()) return;
            retainVisiblePages();
          }
          if (visiblePages.current !== viewport) anchor.current = scrollRef.current ? readPluginCatalogAnchor(scrollRef.current) : null;
        }
        if (!coversRevision()) return;
        let changed = cache.error !== null;
        if (rebuilt) {
          anchor.current ??= scrollRef.current ? readPluginCatalogAnchor(scrollRef.current) : null;
          cache.cursors = rebuiltCursors; cache.sizes = rebuiltSizes;
          cache.pageByPlugin = undefined;
          cache.last = rebuiltSizes.size - 1;
          cache.hasNext = rebuiltHasNext;
          cache.pages.clear();
          restartCursors.current.delete(cache);
          changed = true;
        }
        const renewIcons = refreshFlight.current?.cache === cache && refreshFlight.current.renewIcons;
        for (const [index, page] of pages) {
          const previous = previousPages.get(index) ?? [];
          const next = mergePluginSnapshot(cache.metadata ? { ...cache.metadata, items: previous } : null,
            page, renewIcons || Boolean(iconCache)).items.filter(item => !isInstalled.current(item));
          const merged = mergePluginItems(previous, next, renewIcons, iconCache);
          if (rebuilt || merged !== previous) { cache.pages.set(index, merged); cache.sizes.set(index, pluginPageSize(merged)); changed = true; }
          if (page.nextCursor) cache.cursors.set(index + 1, page.nextCursor);
          if (index === cache.last && cache.hasNext !== (page.nextCursor !== null)) { cache.hasNext = page.nextCursor !== null; changed = true; }
        }
        trimPluginPages(cache.pages, retainLimit, visible ? visiblePages.current : undefined);
        if (dedupeCachedPages(cache)) changed = true;
        const fresh = headPage ?? pages.values().next().value;
        if (fresh && cache.metadata) {
          const metadata = { ...cache.metadata, customSourceNames: fresh.customSourceNames,
            customSourceCounts: fresh.customSourceCounts, organizationAccessError: fresh.organizationAccessError,
            unavailableReason: fresh.unavailableReason, sort: fresh.sort, sorts: fresh.sorts,
            unavailableCustomSourceNames: [...new Set([...pages.values()].flatMap(page => page.unavailableCustomSourceNames))] };
          if (!samePluginValue(cache.metadata, metadata)) { cache.metadata = metadata; changed = true; }
        }
        if (scope === 'custom') {
          const offsets = [0];
          for (let index = 0; index <= cache.last; index++) offsets.push(offsets[index] + (cache.sizes.get(index)?.all ?? 0));
          const groups = new Map<number, string>();
          for (const [index, name] of cache.groups) {
            let low = 0, high = previousOffsets.length - 2;
            while (low < high) { const middle = Math.ceil((low + high) / 2); if (previousOffsets[middle] <= index) low = middle; else high = middle - 1; }
            if (low <= cache.last && !cache.pages.has(low)) groups.set(offsets[low] + index - previousOffsets[low], name);
          }
          for (const [index, items] of [...cache.pages].sort(([a], [b]) => a - b)) {
            let previous = cache.lastSource.get(index - 1) ?? null;
            items.forEach((item, offset) => {
              if (item.sourceMarketName && item.sourceMarketName !== previous) groups.set(offsets[index] + offset, item.sourceMarketName);
              previous = item.sourceMarketName;
            });
            cache.lastSource.set(index, previous);
          }
          cache.groups = groups;
        }
        cache.error = null;
        cache.refreshedRevision = requestedRevision;
        cache.refreshedAt = Date.now();
        if (headPage) {
          if (rebuilt || !headPage.unavailableReason) cache.cursorSort = firstPageSort && (headPage.sort ?? firstPageSort);
          settleSort(cache, headPage);
        }
        if (changed) {
          anchor.current ??= scrollRef.current ? readPluginCatalogAnchor(scrollRef.current) : null;
          if (anchor.current) {
            let offset = 0;
            for (let page = 0; page <= cache.last; page++) {
              const items = cache.pages.get(page);
              const visibleItems = visiblePageItems(items, cache.gridPublisher, cache.gridCategory);
              const index = visibleItems?.findIndex(item => item.pluginId === anchor.current!.id) ?? -1;
              if (index >= 0) { cache.grid.restore = { anchor: anchor.current, index: offset + index }; break; }
              offset += visiblePageSize(cache.sizes.get(page), cache.gridPublisher, cache.gridCategory);
            }
          }
          rerender();
        }
      })().catch(() => undefined).finally(() => { if (refreshFlight.current?.promise === flight) refreshFlight.current = null; });
      refreshFlight.current = { cache, revision: latestRevision.current, promise: flight, renewIcons: options?.renewIcons === true };
      await flight;
      if (restartSorted && current()) await refresh({ ...options, force: true });
    };
    if (cache.metadata && cache.refreshedRevision !== latestRevision.current) { cache.countsAt = 0; cache.countsFlight = undefined; }
    cache.refresh = async options => {
      const refreshCounts = !options?.renewIcons && Date.now() - cache.countsAt >= PLUGIN_CATALOG_REFRESH_MS;
      await Promise.all([refresh(options), refreshCounts ? count() : Promise.resolve()]);
    };
    const cancelScheduled = scheduleCatalogWork(() => {
      if (!cache.metadata) { void read(0); rerender(); }
      if (cache.countsFlight || cache.countsKey !== countsKey || Date.now() - cache.countsAt >= PLUGIN_CATALOG_REFRESH_MS) void count();
      void refresh();
    }, query, visible, prewarm);
    return () => {
      active = false;
      cancelScheduled(); cache.refresh = undefined;
      if (refreshFlight.current?.cache === cache) refreshFlight.current = null;
    };
  }, [cache, cacheRef, cacheSelection, countsKey, query, scope, firstPageSort, searchWithServer, sortSelection, userSelectedSort, visible, prewarm, count, scrollRef, read, queryPage, settleSort, iconCache]);
  const previousRevision = useRef({ cache, revision });
  useEffect(() => {
    const previous = previousRevision.current;
    previousRevision.current = { cache, revision };
    if (previous.cache !== cache || previous.revision === revision) return;
    cache.countsAt = 0; cache.countsFlight = undefined;
    if (visible) void cache.refresh?.({ force: true });
    else if (prewarm && cache.metadata) {
      return scheduleCatalogWork(() => { void cache.refresh?.({ force: true }); }, query, visible, prewarm);
    }
  }, [revision, cache, visible, prewarm, query]);
  const sentinel = useRef<HTMLDivElement>(null);
  const publicTotal = cache.counts?.public;
  const hasPublisherCounts = cache.counts?.official !== undefined && cache.counts?.community !== undefined;
  const restartingSort = cache.restartAt !== undefined;
  useEffect(() => {
    if (!visible || !cache.hasNext || cache.error !== null || restartingSort || !sentinel.current || !scrollRef.current) return;
    const nextPage = cache.last + 1;
    if (!hasPublisherCounts && scope === 'public' && !query.trim() && publicTotal !== undefined && publicTotal > 0 &&
        publicTotal <= pageLimit && nextPage < PLUGIN_CACHED_PAGES && !cache.metadata?.unavailableReason) {
      const timer = setTimeout(() => { if (cacheRef.current === cache) void read(nextPage); }, 0);
      return () => clearTimeout(timer);
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { void read(cache.last + 1); rerender(); }
    }, { root: scrollRef.current, rootMargin: `${scrollRef.current.clientHeight}px 0px` });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [visible, scope, query, publicTotal, hasPublisherCounts, pageLimit, cache, cacheRef, cache.cursors, cache.hasNext, cache.last, cache.error, restartingSort, cache.metadata?.unavailableReason, scrollRef, read]);
  const offsets = [0];
  const filteredPreview = searchFallback ? new Map<number, PluginMarketItem[]>() : undefined;
  for (let page = 0; page <= display.last; page++) {
    if (filteredPreview) {
      const rows = visiblePageItems(display.pages.get(page), publisher, category)?.filter(item => !isInstalled.current(item)) ?? [];
      filteredPreview.set(page, rows);
      offsets.push(offsets[page] + rows.length);
    } else {
      offsets.push(offsets[page] + visiblePageSize(display.sizes.get(page), publisher, category));
    }
  }
  const itemCount = offsets[display.last + 1];
  const filteredPages = new Map<number, PluginMarketItem[]>();
  const pageAt = (index: number) => {
    let low = 0, high = display.last;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (offsets[middle] <= index) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const filters: PluginCatalogFilter[] = ['all', 'official', 'community'];
  if (showOrganization || filter === 'organization') filters.push('organization');
  if (filter === 'custom' || (cache.metadata ?? display.metadata)?.customSourceNames.length) filters.push('custom');
  const complete = ['public', 'all'].map(source => variants.get(keyFor(source)))
    .find(entry => entry?.metadata && !entry.hasNext && entry.error === null && !entry.metadata.unavailableReason && entry.refreshedRevision === revision);
  function filterCount(value: PluginCatalogFilter) {
    const count = cache.counts?.[value];
    if (value === 'organization' && count !== undefined) return count + (cache.counts?.organizationAdopted ?? 0);
    if (count !== undefined || (value !== 'official' && value !== 'community')) return count;
    if (!complete) return cache.counts?.public === 0 ? 0 : undefined;
    return Array.from(complete.sizes.values()).reduce((total, size) => total + size[value], 0);
  }
  const filterLabel = (value: PluginCatalogFilter) => value === 'all'
    ? t('settings.ghosts.page.filterAll') : value === 'official' || value === 'community'
      ? t(`settings.ghosts.market.publisherKind.${value}`) : t(`settings.ghosts.page.origin.${value}`);
  const activeSort = firstPageSort && !cache.metadata?.unavailableReason ? activeCatalogSort(display.metadata, online) : undefined;
  const sortOptions = activeSort ? display.metadata?.sorts : undefined;
  const selectedMetric = activeSort ? sortOptions?.find(option => option.key === activeSort)?.metric ?? null : undefined;
  const rowMetric: PluginMarketRowMetric | null | undefined = activeSort === 'downloads' && selectedMetric?.kind === 'count'
    ? { ...selectedMetric, icon: 'download' }
    : selectedMetric;
  const filterMenuClass = 'w-max min-w-[var(--radix-select-trigger-width)] max-w-[var(--radix-select-content-available-width)] [&_[role=option]]:justify-between';
  const sourceTabs = (
    <CatalogSourceTabs label={t('settings.ghosts.page.filtersAria')} value={filter} compact={searching}
      options={filters.map(value => ({ value, label: filterLabel(value), count: filterCount(value) }))}
      onValueChange={onScope} />
  );
  const filtersView = <>
    {searching ? sourceTabs : null}
    {activeSort && sortOptions ? (
      <Select
        label={t('settings.ghosts.page.marketSort.label')}
        size="compact"
        className="plugin-catalog-borderless-control"
        value={activeSort}
        contentClassName={filterMenuClass}
        options={sortOptions.map(({ key, label }) => ({ value: key, label }))}
        onValueChange={value => {
          if (value === userSelectedSort) return;
          variants.delete(keyFor(scope, value));
          if (scrollRef.current) scrollRef.current.scrollTop = 0;
          sortSelection.sort = value;
          rerender();
        }}
      />
    ) : null}
  </>;
  const catalogView = <section hidden={!visible} className="mt-6 min-w-0">
    <CatalogSectionHeader region="market"
      title={t(searching ? 'settings.ghosts.page.marketSection' : 'settings.ghosts.page.allPlugins')}
      titleControl={searching ? undefined : sourceTabs}
      controls={!searching && filterHost?.current ? visible ? createPortal(filtersView, filterHost.current) : null : filtersView} />
    {showCategories ? <SegmentedControl
      aria-label={t('settings.ghosts.page.categories.label')}
      className="plugin-market-categories mb-3"
      optionClassName="px-2.5 text-13 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      value={category}
      onValueChange={setCategory}
      options={pluginMarketCategories.map(value => ({ value, label: t(`settings.ghosts.page.categories.${value}`) }))}
    /> : null}
    {cache.metadata?.unavailableReason ? <p className="mb-4 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.market.unavailable')}</p> : null}
    {cache.metadata?.organizationAccessError ? <p className="mb-4 text-13 text-[var(--text-secondary)]">{t(pluginMarketOrganizationAccessErrorKey(cache.metadata.organizationAccessError)!)}</p> : null}
    {cache.metadata?.unavailableCustomSourceNames.length ? <p className="mb-4 text-13 text-[var(--text-secondary)]">
      {t('settings.ghosts.market.customSourcesUnavailable', { names: cache.metadata.unavailableCustomSourceNames.join(', ') })}</p> : null}
    {showLoading && display === cache ? <div aria-hidden="true" className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,340px),1fr))] gap-4">
      {Array.from({ length: 6 }, (_, index) => <div key={index} className="h-36 rounded-xl bg-[var(--surface-elevated)]" />)}
    </div> : null}
    <PluginVirtualGrid count={itemCount} scrollRef={scrollRef} cache={searchFallback ? cache.grid : display.grid} active={visible}
      groupAt={!searchFallback && display.groups.size > 0 && (display.metadata?.customSourceNames.length ?? 0) > 1 ? index => display.groups.has(index) : undefined}
      renderGroup={index => <header className="flex items-baseline gap-2 px-3.5">
        <h3 className="text-14 font-medium text-[var(--text-primary)]">{display.groups.get(index)}</h3>
        <span className="text-12 tabular-nums text-[var(--text-tertiary)]">{display.metadata?.customSourceCounts?.find(item => item.name === display.groups.get(index))?.count}</span>
      </header>}
      onRange={(first, last) => {
        if (display !== cache) return;
        visiblePages.current = { first: pageAt(first), last: pageAt(last) };
        for (let page = pageAt(first); page <= pageAt(last); page++) {
          if (!cache.pages.has(page) && cache.error !== page) void read(page);
        }
        if (prefetchedRange.current.cache !== cache) prefetchedRange.current = { cache, offset: 0 };
        const offset = scrollRef.current?.scrollTop ?? 0;
        if (first > 0 && offset > prefetchedRange.current.offset && cache.hasNext && cache.error === null && !restartingSort &&
            last + (last - first + 1) >= itemCount) {
          prefetchedRange.current.offset = offset;
          void read(cache.last + 1);
        }
      }} renderItem={index => {
        const page = pageAt(index);
        const items = display.pages.get(page);
        let rows = filteredPreview?.get(page) ?? items;
        if (!filteredPreview && (publisher || category !== 'all') && items) {
          if (!filteredPages.has(page)) filteredPages.set(page, visiblePageItems(items, publisher, category)!);
          rows = filteredPages.get(page);
        }
        const item = rows?.[index - offsets[page]];
        return item ? <CatalogCard item={iconCache ? readReusedMarketIcon(iconCache, item) : item} installState={installStateFor(item)}
          renderItem={renderItem} renderRevision={renderRevision} metric={rowMetric} />
          : <div className="h-36 rounded-xl bg-[var(--surface-elevated)]" aria-hidden="true" />;
      }} />
    <div ref={sentinel} className="flex min-h-12 items-center justify-center gap-3 text-12 text-[var(--text-tertiary)]" aria-live="polite">
      {cache.error !== null ? <><span>{t('settings.ghosts.market.unavailable')}</span>
        <Button size="sm" onClick={() => {
          if (restartingSort) void cache.refresh?.({ force: true, retry: true });
          else { void read(cache.error!); rerender(); }
        }}>{t('commonUi.retry')}</Button></>
        : !cache.metadata ? showLoading ? <><Spinner /><span>{t(query.trim() ? 'settings.ghosts.page.searching' : 'ccAgent.common.loading')}</span></> : null
          : itemCount === 0 ? ((publisher || category !== 'all') && cache.hasNext) || cache.metadata?.organizationAccessError || cache.metadata?.unavailableCustomSourceNames.length ? null : <span>{t('settings.ghosts.page.emptyFiltered')}</span>
            : !cache.hasNext ? <span>{t('settings.ghosts.page.allLoaded', { count: itemCount })}</span> : null}
    </div>
  </section>;
  return <>
    {renderPublicPreview?.(variants.get(keyFor('public', userSelectedSort, ''))?.pages.get(0) ?? [])}
    {catalogView}
  </>;
}
