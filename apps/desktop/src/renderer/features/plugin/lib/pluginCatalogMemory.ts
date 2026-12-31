import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { emptyPluginBrowserCache, mergePluginItems, readReusedMarketIcon, reuseMarketIcon, samePluginValue, PLUGIN_CATALOG_REFRESH_MS, type MarketIconCache } from './pluginBrowserCache';
import { peekMarketDetailCache } from './marketDetailCache';
import { ghostWebviewOwnerKey } from './ghostPluginViewModel';
import { resolveSystemLocale } from '../../../../shared/locale';
import type { PluginGridCache } from '../PluginVirtualGrid';
import type { PluginMarketInstallEntry, PluginMarketItem, PluginMarketSnapshot } from '../../../../shared/pluginMarket';
import type { PluginManagementSnapshot } from '../../../../shared/pluginManagement';
import type { PluginCatalogFilter } from './pluginMarketPresentation';

function emptyCatalogMemory() {
  return {
    query: '', catalogTab: 'installed' as 'installed' | 'market', originFilter: 'all' as PluginCatalogFilter,
    question: null as null | {
      key: string;
      installedId: string | null;
      market?: { pluginId: string; source: PluginMarketInstallEntry };
      reviewId?: string;
    },
    searchScope: 'all' as PluginCatalogFilter,
    installedLimit: 10, marketTotal: null as number | null,
    browser: { current: emptyPluginBrowserCache() },
    marketIcons: new Map() as MarketIconCache,
    installedGrid: { columns: 2, measurements: [] } as PluginGridCache, installedQuery: '',
    scroll: { offset: 0, anchor: null as { id: string; top: number } | null },
    todayPool: [] as PluginMarketItem[], consumedToday: new Set<string>(), todayLoaded: false,
    recommendationOrder: { ids: [] as string[] },
    recommendationBatch: [] as string[],
    snapshot: null as PluginMarketSnapshot | null,
    remoteSnapshot: null as PluginManagementSnapshot | null,
    catalogPaging: false,
    catalogRevision: 0,
    localeReady: false,
    snapshotAt: 0, recommendationsAt: 0,
    snapshotFlight: null as Promise<PluginMarketSnapshot> | null,
    recommendationsFlight: null as Promise<PluginMarketItem[]> | null,
  };
}
type CatalogMemory = ReturnType<typeof emptyCatalogMemory>;
const catalogs = new Map<string, { ownerKey: string; memory: CatalogMemory }>();

export function pluginCatalogOwnerKey(mode: 'signed-out' | 'local' | 'cloud', owner: string | null, generation: number | undefined, locale: string) {
  return pluginCatalogPartitionKey(ghostWebviewOwnerKey(mode, owner), locale, generation);
}
export function pluginCatalogPartitionKey(ownerKey: string, locale: string, generation = 0) {
  return JSON.stringify([ownerKey, generation, resolveSystemLocale(locale)]);
}

export function pluginCatalogMemory(ownerKey: string, target: string): CatalogMemory {
  const entry = catalogs.get(target);
  if (entry?.ownerKey === ownerKey) return entry.memory;
  const memory = emptyCatalogMemory();
  catalogs.set(target, { ownerKey, memory });
  return memory;
}

export function peekPublicMarketShare(ownerKey: string, url: string) {
  const preview = peekMarketDetailCache(ownerKey)?.publicShare(url);
  if (!preview) return;
  const item = peekPublicMarketItem(ownerKey, preview.pluginId);
  if (!item || !('sourceType' in item)) return item ?? preview;
  const { pluginId, name, description, icon } = item;
  return { pluginId, name, description, icon: icon && Date.parse(icon.expiresAt) > Date.now() ? icon.thumbnailUrl ?? icon.url : null };
}

export function peekPublicMarketItem(ownerKey: string, pluginId: string) {
  const matches = (item: PluginMarketItem) => item.pluginId === pluginId && item.scope === 'public' && item.sourceType === 'server';
  const detail = peekMarketDetailCache(ownerKey)?.publicItem(pluginId);
  const local = catalogs.get('local');
  if (local?.ownerKey !== ownerKey) return detail?.item;
  const { snapshot, snapshotAt, todayPool, recommendationsAt, browser, marketIcons } = local.memory;
  let latest = detail?.at ?? Date.now() - PLUGIN_CATALOG_REFRESH_MS;
  let match: PluginMarketItem | undefined;
  function consider(items: PluginMarketItem[] | undefined, at: number) {
    if (at <= latest) return;
    const item = items?.find(matches);
    if (item) { match = item; latest = at; }
  }
  consider(snapshot?.items, snapshotAt);
  consider(todayPool, recommendationsAt);
  for (const list of browser.current.variants?.values() ?? [browser.current]) {
    if (list.refreshedAt <= latest) continue;
    for (const page of list.pages.values()) consider(page, list.refreshedAt);
  }
  return match ? readReusedMarketIcon(marketIcons, match, true) : detail?.item;
}

export function usePluginCatalogMemory(ownerKey: string, target: string, locationKey?: string): CatalogMemory {
  const memory = pluginCatalogMemory(ownerKey, target);
  const visit = useRef<CatalogMemory | null>(null);
  if (visit.current !== memory) {
    visit.current = memory;
    if (memory.question && memory.question.key === locationKey) return memory;
    memory.query = '';
    memory.catalogTab = 'installed';
    memory.originFilter = 'all';
    memory.searchScope = 'all';
    memory.installedLimit = 10;
    memory.scroll = { offset: 0, anchor: null };
    for (const grid of [memory.installedGrid, memory.browser.current.grid,
      ...[...(memory.browser.current.variants?.values() ?? [])].map(cache => cache.grid)]) {
      delete grid.offset;
      delete grid.restore;
    }
  }
  return memory;
}

export function usePluginCatalogState<K extends 'query' | 'catalogTab' | 'originFilter' | 'searchScope' | 'installedLimit' | 'marketTotal' | 'todayPool' | 'consumedToday' | 'todayLoaded' | 'recommendationBatch' | 'snapshot' | 'remoteSnapshot' | 'catalogPaging' | 'catalogRevision'>(
  memory: CatalogMemory, key: K,
): [CatalogMemory[K], Dispatch<SetStateAction<CatalogMemory[K]>>] {
  const [state, setState] = useState({ memory, value: memory[key] });
  const latest = useRef(memory);
  latest.current = memory;
  if (state.memory !== memory || !Object.is(state.value, memory[key])) setState({ memory, value: memory[key] });
  const update: Dispatch<SetStateAction<CatalogMemory[K]>> = useCallback(value => {
    const memory = latest.current;
    const next = typeof value === 'function'
      ? (value as (previous: CatalogMemory[K]) => CatalogMemory[K])(memory[key]) : value;
    memory[key] = next;
    setState(previous => previous.memory === memory && Object.is(previous.value, next) ? previous : { memory, value: next });
  }, [key]);
  return [state.memory === memory ? state.value : memory[key], update];
}

export function pluginInstalledGrid(memory: CatalogMemory, query: string) {
  if (memory.installedQuery !== query) {
    memory.installedQuery = query;
    memory.installedGrid = { columns: 2, measurements: [] };
    memory.installedLimit = 10;
  }
  return memory.installedGrid;
}

export function mergePluginSnapshot(previous: PluginMarketSnapshot | null, next: PluginMarketSnapshot, renewIcons = false) {
  const received = new Set(next.items.map(item => item.pluginId));
  const unavailable = new Set(next.unavailableCustomSourceNames);
  const retained = previous?.items.filter(item => !received.has(item.pluginId) && (item.sourceType === 'server'
    ? next.unavailableReason !== null : unavailable.has(item.sourceMarketName ?? ''))) ?? [];
  const items = mergePluginItems(previous?.items ?? [], [...retained, ...next.items], renewIcons);
  return previous?.items === items && samePluginValue(previous, { ...next, items }) ? previous : { ...next, items };
}

export function readLocalPluginSnapshot(memory: CatalogMemory, force = false, renewIcons = false): Promise<PluginMarketSnapshot> {
  if (memory.snapshotFlight) return memory.snapshotFlight;
  if (!force && memory.snapshot && Date.now() - memory.snapshotAt < PLUGIN_CATALOG_REFRESH_MS) return Promise.resolve(memory.snapshot);
  const flight = window.electronAPI.pluginMarket.snapshot().then(next => {
    memory.snapshot = mergePluginSnapshot(memory.snapshot, next, renewIcons);
    memory.snapshotAt = Date.now();
    return memory.snapshot;
  }).finally(() => { if (memory.snapshotFlight === flight) memory.snapshotFlight = null; });
  memory.snapshotFlight = flight;
  return flight;
}

async function renewRecommendationIcons(memory: CatalogMemory, visible: readonly PluginMarketItem[]): Promise<PluginMarketItem[]> {
  const renewed = new Map(visible.filter(item => item.icon).map(item =>
    [item, readReusedMarketIcon(memory.marketIcons, item, true)] as const));
  const missing = [...renewed].filter(([item, cached]) => item === cached).map(([item]) => item);
  if (missing.length) {
    const result = await window.electronAPI.pluginMarket.recommendations(missing.map(item => item.pluginId));
    const iconsById = new Map(result.map(({ pluginId, releaseId, icon }) => [pluginId, { releaseId, icon }]));
    for (const item of missing) {
      const current = iconsById.get(item.pluginId);
      const icon = current?.releaseId === item.releaseId ? current.icon : null;
      renewed.set(item, reuseMarketIcon(memory.marketIcons, readReusedMarketIcon(memory.marketIcons, { ...item, icon }, true)));
    }
  }
  return memory.todayPool.map(item => renewed.get(item) ?? item);
}

export function readPluginRecommendations(memory: CatalogMemory, renewItems?: readonly PluginMarketItem[]): Promise<PluginMarketItem[]> {
  if (renewItems) return renewRecommendationIcons(memory, renewItems);
  if (memory.recommendationsFlight) return memory.recommendationsFlight;
  if (memory.todayLoaded && Date.now() - memory.recommendationsAt < PLUGIN_CATALOG_REFRESH_MS) return Promise.resolve(memory.todayPool);
  const flight = window.electronAPI.pluginMarket.recommendations().then(next => {
    memory.recommendationsAt = Date.now();
    return mergePluginItems(memory.todayPool, next, false, memory.marketIcons);
  }).finally(() => { if (memory.recommendationsFlight === flight) memory.recommendationsFlight = null; });
  memory.recommendationsFlight = flight;
  return flight;
}

export function resetPluginCatalogMemoryForTest() { catalogs.clear(); }
