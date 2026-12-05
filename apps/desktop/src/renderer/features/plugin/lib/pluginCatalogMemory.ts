import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { emptyPluginBrowserCache, mergePluginItems, readReusedMarketIcon, reuseMarketIcon, samePluginValue, PLUGIN_CATALOG_REFRESH_MS, type MarketIconCache } from './pluginBrowserCache';
import { ghostWebviewOwnerKey } from './ghostPluginViewModel';
import { resolveSystemLocale } from '../../../../shared/locale';
import type { PluginGridCache } from '../PluginVirtualGrid';
import type { PluginMarketItem, PluginMarketSnapshot } from '../../../../shared/pluginMarket';
import type { PluginManagementSnapshot } from '../../../../shared/pluginManagement';
import type { PluginCatalogFilter } from './pluginMarketPresentation';

function emptyCatalogMemory() {
  return {
    query: '', catalogTab: 'installed' as 'installed' | 'market', originFilter: 'all' as PluginCatalogFilter,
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

/** View state only, for this renderer lifetime. Never restores actions or authority. */
export function pluginCatalogMemory(ownerKey: string, target: string): CatalogMemory {
  const entry = catalogs.get(target);
  if (entry?.ownerKey === ownerKey) return entry.memory;
  const memory = emptyCatalogMemory();
  catalogs.set(target, { ownerKey, memory });
  return memory;
}

/** A new page visit starts at Installed; data stays warm across route changes. */
export function usePluginCatalogMemory(ownerKey: string, target: string): CatalogMemory {
  const memory = pluginCatalogMemory(ownerKey, target);
  const visit = useRef<CatalogMemory | null>(null);
  if (visit.current !== memory) {
    visit.current = memory;
    memory.query = '';
    memory.catalogTab = 'installed';
    memory.originFilter = 'all';
    memory.searchScope = 'all';
    memory.installedLimit = 10;
    memory.scroll = { offset: 0, anchor: null };
    // Keep page contents and measurements, but never scroll a fresh visit to
    // an anchor belonging to the page that was closed.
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
  // Main reports failures per source, alongside successful custom results.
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
    // Publish data and freshness together in the initiating partition. A locale
    // refresh joining immediately after settlement must not reuse the old data.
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
      // The recommendation snapshot owns the card. Use a renewed URL only for its release.
      const icon = current?.releaseId === item.releaseId ? current.icon : null;
      renewed.set(item, reuseMarketIcon(memory.marketIcons, readReusedMarketIcon(memory.marketIcons, { ...item, icon }, true)));
    }
  }
  return memory.todayPool.map(item => renewed.get(item) ?? item);
}

export function readPluginRecommendations(memory: CatalogMemory, renewItems?: readonly PluginMarketItem[]): Promise<PluginMarketItem[]> {
  // Renew the visible identities without drawing a new recommendation pool.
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
