import { pluginMarketCategory, type PluginMarketCategory } from '@cindy/maker-shared/plugin-market-categories';
import type { PluginMarketCounts, PluginMarketItem, PluginMarketPage } from '../../../../shared/pluginMarket';
import type { PluginGridCache } from '../PluginVirtualGrid';
import { publicPublisherFilter, type PublicPublisherFilter } from './pluginMarketPresentation';

export const PLUGIN_PAGE_SIZE = 10;
export const PLUGIN_CATALOG_REFRESH_MS = 30_000;
export const PLUGIN_CACHED_PAGES = 6;
export const PLUGIN_VISIBLE_CACHED_PAGES = 30;

export function trimPluginPages<T>(pages: Map<number, T>, limit: number, range?: { first: number; last: number }) {
  if (pages.size <= limit) return;
  const keys = [...pages.keys()];
  if (range) {
    const distance = (index: number) => Math.max(range.first - index, index - range.last, 0);
    keys.reverse().sort((a, b) => distance(a) - distance(b));
  } else {
    keys.reverse();
  }
  for (const key of keys.slice(limit)) pages.delete(key);
}
export function pluginCatalogPageLimit(scope: string, query: string) {
  return (scope === 'public' || scope === 'all') && !query.trim() ? 100 : PLUGIN_PAGE_SIZE;
}
export function pluginPageSize(items: readonly PluginMarketItem[]) {
  const categories = new Map<PluginMarketCategory, { all: number; official: number; community: number }>();
  const size = { all: items.length, official: 0, community: 0, categories };
  for (const item of items) {
    const publisher = publicPublisherFilter(item);
    const category = pluginMarketCategory(item);
    const group = categories.get(category) ?? { all: 0, official: 0, community: 0 };
    group.all++;
    if (publisher) { size[publisher]++; group[publisher]++; }
    categories.set(category, group);
  }
  return size;
}
export function visiblePageSize(size: ReturnType<typeof pluginPageSize> | undefined, publisher?: PublicPublisherFilter, category?: PluginMarketCategory) {
  const counts = category && category !== 'all' ? size?.categories.get(category) : size;
  return counts?.[publisher ?? 'all'] ?? 0;
}

export function visiblePageItems(items: PluginMarketItem[] | undefined, publisher?: PublicPublisherFilter, category?: PluginMarketCategory) {
  if (!publisher && (!category || category === 'all')) return items;
  return items?.filter(item => (!publisher || publicPublisherFilter(item) === publisher)
    && (!category || category === 'all' || pluginMarketCategory(item) === category));
}

export interface PluginBrowserCache {
  key: string;
  partitionKey?: string;
  sortSelection?: { sort: string | null };
  variants?: Map<string, PluginBrowserCache>;
  countsKey: string;
  pages: Map<number, PluginMarketItem[]>;
  pageByPlugin?: Map<string, number>;
  cursors: Map<number, string | null>;
  cursorSort?: string;
  sizes: Map<number, ReturnType<typeof pluginPageSize>>;
  last: number;
  hasNext: boolean;
  counts: PluginMarketCounts | null;
  metadata: PluginMarketPage | null;
  error: number | null;
  restartAt?: number;
  grid: PluginGridCache;
  gridCategory?: PluginMarketCategory;
  gridPublisher?: PublicPublisherFilter;
  groups: Map<number, string>;
  lastSource: Map<number, string | null>;
  refreshedAt: number;
  countsAt: number;
  refreshedRevision?: string;
  firstPageFlight?: Promise<PluginMarketPage>;
  countsFlight?: Promise<PluginMarketPage>;
  refresh?: (options?: { force?: boolean; renewIcons?: boolean; retry?: boolean }) => Promise<void>;
}
export function emptyPluginBrowserCache(key = '', countsKey = ''): PluginBrowserCache {
  return { key, countsKey, pages: new Map(), cursors: new Map([[0, null]]), sizes: new Map(), last: 0,
    hasNext: false, counts: null, metadata: null, error: null, grid: { columns: 2, measurements: [] },
    groups: new Map(), lastSource: new Map(), refreshedAt: 0, countsAt: 0 };
}
export function pluginBrowserKey(ownerKey: string, catalogKey: string, query: string, scope: string, userSelectedSort: string | null) {
  const pageLimit = pluginCatalogPageLimit(scope, query);
  const intent = query.trim() || scope === 'custom' || userSelectedSort === null ? 'auto' : `explicit:${userSelectedSort}`;
  return JSON.stringify([pageLimit, ownerKey, catalogKey, query.trim(), scope, intent]);
}

function isPluginIconRecord(value: Record<string, unknown>): boolean {
  return 'sha256' in value && 'mimeType' in value && 'sizeBytes' in value;
}

function samePluginFieldValue(key: string, a: unknown, b: unknown): boolean {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++) {
      if (!samePluginFieldValue('', a[index], b[index])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const iconRecord = isPluginIconRecord(left) && isPluginIconRecord(right);
  if (iconRecord && Boolean(left.thumbnailUrl) !== Boolean(right.thumbnailUrl)) return false;
  const ignoreAsOf = key === 'usageStatistics';
  const ignoreField = (field: string) =>
    (ignoreAsOf && field === 'asOf') ||
    (iconRecord && (field === 'url' || field === 'expiresAt' || field === 'thumbnailUrl'));
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  let leftCount = 0;
  for (const field of leftKeys) {
    if (ignoreField(field)) continue;
    if (left[field] === undefined) continue;
    leftCount++;
    if (!samePluginFieldValue(field, left[field], right[field])) return false;
  }
  let rightCount = 0;
  for (const field of rightKeys) {
    if (ignoreField(field)) continue;
    if (right[field] === undefined) continue;
    rightCount++;
  }
  return leftCount === rightCount;
}

export function samePluginValue(a: unknown, b: unknown): boolean {
  return samePluginFieldValue('', a, b);
}
export type MarketIconCache = Map<string, NonNullable<PluginMarketItem['icon']>>;

function marketIconKey(item: PluginMarketItem, icon: NonNullable<PluginMarketItem['icon']>, hasThumbnail = Boolean(icon.thumbnailUrl)) {
  return JSON.stringify([item.pluginId, item.releaseId, icon.sha256, icon.mimeType, icon.sizeBytes, hasThumbnail]);
}

export function forgetFailedMarketIcon(cache: MarketIconCache, item: PluginMarketItem): void {
  if (item.sourceType !== 'server' || !item.icon) return;
  const key = marketIconKey(item, item.icon);
  if (cache.get(key) === item.icon) cache.delete(key);
}

export function readReusedMarketIcon(cache: MarketIconCache, item: PluginMarketItem, preferThumbnail = false): PluginMarketItem {
  if (item.sourceType !== 'server' || !item.icon) return item;
  const now = Date.now();
  const thumbnail = preferThumbnail && !item.icon.thumbnailUrl ? cache.get(marketIconKey(item, item.icon, true)) : undefined;
  const cached = thumbnail && Date.parse(thumbnail.expiresAt) > now ? thumbnail : cache.get(marketIconKey(item, item.icon));
  return cached && cached !== item.icon && Date.parse(cached.expiresAt) > now ? { ...item, icon: cached } : item;
}

export function reuseMarketIcon(cache: MarketIconCache, item: PluginMarketItem): PluginMarketItem {
  const icon = item.icon;
  if (item.sourceType !== 'server' || !icon) return item;
  const key = marketIconKey(item, icon);
  const saved = cache.get(key);
  const reusable = saved && Date.parse(saved.expiresAt) > Date.now() ? saved : icon;
  cache.delete(key);
  cache.set(key, reusable);
  if (cache.size > 256) cache.delete(cache.keys().next().value!);
  return reusable === icon ? item : { ...item, icon: reusable };
}

export function mergePluginItems(previous: PluginMarketItem[], next: PluginMarketItem[], renewIcons = false, iconCache?: MarketIconCache): PluginMarketItem[] {
  const old = new Map(previous.map(item => [item.pluginId, item]));
  const merged = next.map(incoming => {
    const item = iconCache ? reuseMarketIcon(iconCache, incoming) : incoming;
    const existing = old.get(item.pluginId);
    const previousIcon = existing?.icon;
    const icon = item.icon;
    const reusable = (!iconCache || item.sourceType !== 'server') && !renewIcons && previousIcon && icon &&
      samePluginValue(previousIcon, icon) && Date.parse(previousIcon.expiresAt) > Date.now();
    if (!existing || !samePluginValue(existing, item)) return reusable ? { ...item, icon: previousIcon } : item;
    if (icon && !reusable && icon !== previousIcon) return item;
    if (existing.usageStatistics && item.usageStatistics) Object.assign(existing.usageStatistics, item.usageStatistics);
    return existing;
  });
  return merged.length === previous.length && merged.every((item, index) => item === previous[index]) ? previous : merged;
}
