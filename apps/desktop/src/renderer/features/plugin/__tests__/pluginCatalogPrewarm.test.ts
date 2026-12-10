import { afterEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { pluginCatalogMemory, pluginCatalogOwnerKey, readLocalPluginSnapshot, readPluginRecommendations, resetPluginCatalogMemoryForTest } from '../lib/pluginCatalogMemory';
import { forgetFailedMarketIcon, mergePluginItems, readReusedMarketIcon, samePluginValue } from '../lib/pluginBrowserCache';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
import { schedulePluginCatalogPrewarm } from '../lib/prewarmPluginCatalog';

const { preloadPluginPage, pluginPageImported } = vi.hoisted(() => ({
  preloadPluginPage: vi.fn(),
  pluginPageImported: vi.fn(),
}));
vi.mock('../GhostPluginRoute', () => ({ preloadPluginPage }));
vi.mock('../GhostPluginPage', () => {
  pluginPageImported();
  return { GhostPluginPage: () => null };
});

afterEach(() => {
  preloadPluginPage.mockClear();
  pluginPageImported.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetPluginCatalogMemoryForTest();
});

it('reuses signed icons without replacing recommendation metadata', async () => {
  const memory = pluginCatalogMemory('first-owner', 'local');
  const item = {
    pluginId: 'plugin', ghostId: 'plugin-ghost', scope: 'public', publisherKind: 'official',
    releaseId: 'release-1', version: '1.0.0', sourceType: 'server',
    name: 'Recommended calendar', description: 'Plan your week',
    icon: { mimeType: 'image/png', sizeBytes: 1024, sha256: 'a'.repeat(64),
      url: 'https://icons.invalid/recommended', thumbnailUrl: 'https://icons.invalid/thumb-a',
      expiresAt: '2099-01-01T00:00:00Z' },
  } as PluginMarketItem;
  const searchItem = { ...item, name: 'Calendar', description: 'Original catalog description',
    icon: { ...item.icon!, url: 'https://icons.invalid/search' } };
  const other = { ...item, pluginId: 'other-plugin', ghostId: 'other-ghost' };
  const withoutIcon = { ...item, pluginId: 'no-icon', icon: null };
  const recommendations = vi.fn()
    .mockResolvedValueOnce([item, other, withoutIcon])
    .mockRejectedValueOnce(new Error('temporary outage'))
    .mockResolvedValueOnce([searchItem]);
  const lookup = vi.fn().mockRejectedValue(new Error('would scan custom markets'));
  vi.stubGlobal('window', { electronAPI: { pluginMarket: { recommendations, lookup } } });
  memory.todayPool = await readPluginRecommendations(memory);
  const cachedPage = mergePluginItems([], [searchItem], false, memory.marketIcons);
  expect(cachedPage[0]?.icon).toBe(item.icon);
  expect(mergePluginItems([], [{ ...searchItem, releaseId: 'release-2' }], false, memory.marketIcons)[0]?.icon).toBe(searchItem.icon);
  expect(mergePluginItems([], [searchItem], false, pluginCatalogMemory('second-owner', 'local').marketIcons)[0]?.icon).toBe(searchItem.icon);
  forgetFailedMarketIcon(memory.marketIcons, cachedPage[0]!);
  await expect(readPluginRecommendations(memory, memory.todayPool)).rejects.toThrow('temporary outage');
  expect(memory.todayPool[0]?.icon).toBe(item.icon);
  const renewed = await readPluginRecommendations(memory, memory.todayPool);
  expect(renewed).toEqual([{ ...item, icon: searchItem.icon }, { ...other, icon: null }, withoutIcon]);
  expect(readReusedMarketIcon(memory.marketIcons, cachedPage[0]!).icon).toBe(searchItem.icon);
  expect(recommendations).toHaveBeenCalledTimes(3);
  expect(recommendations).toHaveBeenNthCalledWith(1);
  expect(recommendations).toHaveBeenNthCalledWith(2, ['plugin', 'other-plugin']);
  expect(recommendations).toHaveBeenNthCalledWith(3, ['plugin', 'other-plugin']);

  memory.todayPool = renewed;
  const newRelease = { ...searchItem, releaseId: 'release-2', version: '2.0.0',
    icon: { ...searchItem.icon!, sha256: 'b'.repeat(64), thumbnailUrl: undefined } };
  recommendations.mockResolvedValueOnce([newRelease]);
  const updated = await readPluginRecommendations(memory, memory.todayPool);
  expect(updated).toEqual([{ ...item, icon: null }, ...renewed.slice(1)]);
  expect(readReusedMarketIcon(memory.marketIcons, cachedPage[0]!).icon).toBe(searchItem.icon);
  expect(recommendations).toHaveBeenLastCalledWith(['plugin']);
  const newRecommendation = { ...newRelease, description: 'Plan your week' };
  recommendations.mockResolvedValueOnce([newRecommendation]);
  await expect(readPluginRecommendations(memory)).resolves.toEqual([newRecommendation]);
  expect(lookup).not.toHaveBeenCalled();
});

it('keeps the existing catalog prewarm without loading the plugin page or reading recent usage', async () => {
  setDataOwnerGeneration('warm-owner', 31);
  const requestIdle = vi.fn((_run: IdleRequestCallback, _options?: IdleRequestOptions) => 1);
  vi.stubGlobal('requestIdleCallback', requestIdle);
  const locale = Promise.withResolvers<void>();
  const recentUsage = vi.fn();
  const recentUsageSync = vi.fn(() => ({ ids: [] }));
  const snapshot = vi.fn(async () => ({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] }));
  const recommendations = vi.fn(async () => []);
  const query = vi.fn();
  vi.stubGlobal('window', { electronAPI: {
    ghosts: { recentUsage, recentUsageSync }, pluginMarket: { snapshot, recommendations, query },
    setApplicationMenuLocale: () => locale.promise,
  } });
  const input = { mode: 'cloud' as const, ownerId: 'warm-owner', generation: 31, locale: 'en' };
  schedulePluginCatalogPrewarm(input);
  expect(preloadPluginPage).not.toHaveBeenCalled();
  expect(requestIdle).toHaveBeenCalledWith(expect.any(Function), { timeout: 2_000 });
  requestIdle.mock.calls[0]![0]({ didTimeout: false, timeRemaining: () => 1 });
  await vi.dynamicImportSettled();
  const memory = pluginCatalogMemory(pluginCatalogOwnerKey(input.mode, input.ownerId, input.generation, input.locale), 'local');
  expect(preloadPluginPage).not.toHaveBeenCalled();
  expect(pluginPageImported).not.toHaveBeenCalled();
  expect(recentUsage).not.toHaveBeenCalled();
  expect(recentUsageSync).not.toHaveBeenCalled();
  expect(snapshot).not.toHaveBeenCalled();
  locale.resolve();
  await vi.dynamicImportSettled();
  expect(memory.snapshot?.items).toEqual([]);
  expect(memory.todayLoaded).toBe(true);
  expect(snapshot).toHaveBeenCalledOnce();
  expect(recommendations).toHaveBeenCalledOnce();
  expect(query).not.toHaveBeenCalled();
  expect(preloadPluginPage).not.toHaveBeenCalled();
  expect(pluginPageImported).not.toHaveBeenCalled();
  expect(recentUsage).not.toHaveBeenCalled();
  expect(recentUsageSync).not.toHaveBeenCalled();
  schedulePluginCatalogPrewarm(input);
  expect(requestIdle).toHaveBeenCalledOnce();
  expect(snapshot).toHaveBeenCalledOnce();
});

it('does not fetch or publish data after the owner changes before idle execution', async () => {
  vi.useFakeTimers();
  setDataOwnerGeneration('outgoing-owner', 41);
  const snapshot = vi.fn();
  const recentUsageSync = vi.fn();
  vi.stubGlobal('window', { electronAPI: { ghosts: { recentUsageSync }, pluginMarket: { snapshot } } });
  schedulePluginCatalogPrewarm({ mode: 'cloud', ownerId: 'outgoing-owner', generation: 41, locale: 'en' });
  setDataOwnerGeneration(null, 42);
  await vi.runOnlyPendingTimersAsync();
  expect(preloadPluginPage).not.toHaveBeenCalled();
  expect(recentUsageSync).not.toHaveBeenCalled();
  expect(snapshot).not.toHaveBeenCalled();
});

it('accepts successful custom sources while retaining unavailable source projections', async () => {
  const memory = pluginCatalogMemory('partial-sources', 'local');
  type Item = NonNullable<typeof memory.snapshot>['items'][number];
  const item = (id: string, source: string | null, version = '1.0.0'): Item => ({ pluginId: id, ghostId: id, name: id,
    description: null, author: null, scope: 'public', organizationId: null, defaultInstall: false,
    releaseId: id, version, publishedAt: '2026-11-01T00:00:00Z', icon: null, installState: 'not-installed', enabled: null,
    sourceType: source === null ? 'server' : 'local-market', sourceMarketName: source });
  const official = item('official', null), failed = item('failed', 'unreachable');
  memory.snapshot = { items: [official, item('updated', 'working'), failed, item('removed', 'deleted')],
    unavailableReason: null, customSourceNames: ['working', 'unreachable', 'deleted'], unavailableCustomSourceNames: [] };
  const next = { items: [item('updated', 'working', '2.0.0'), item('added', 'new-source')],
    unavailableReason: 'official offline', customSourceNames: ['working', 'unreachable', 'new-source'],
    unavailableCustomSourceNames: ['unreachable'] };
  const snapshot = vi.fn().mockResolvedValue(next);
  vi.stubGlobal('window', { electronAPI: { pluginMarket: { snapshot } } });
  const result = await readLocalPluginSnapshot(memory, true);
  expect(result.items).toEqual([official, failed, ...next.items]);
  expect(result.items[0]).toBe(official);
  expect(result.items[1]).toBe(failed);
  expect(result.customSourceNames).toEqual(next.customSourceNames);
  expect(result.unavailableReason).toBe('official offline');
  memory.snapshot = result;
  expect(await readLocalPluginSnapshot(memory, true)).toBe(result);
  snapshot.mockResolvedValue({ ...next, items: [item('official', null, '3.0.0')],
    unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
  const recovered = await readLocalPluginSnapshot(memory, true);
  expect(recovered.items.map(item => item.pluginId)).toEqual(['official']);
  expect(recovered.items[0].version).toBe('3.0.0');
});

it('publishes a completed snapshot with its freshness before a warm reader can reuse it', async () => {
  const memory = pluginCatalogMemory('atomic-snapshot', 'local');
  memory.snapshot = { items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] };
  const next = { ...memory.snapshot, customSourceNames: ['changed-off-page'] };
  const snapshot = vi.fn().mockResolvedValue(next);
  vi.stubGlobal('window', { electronAPI: { pluginMarket: { snapshot } } });
  const updated = await readLocalPluginSnapshot(memory, true);
  expect(await readLocalPluginSnapshot(memory)).toBe(updated);
  expect(snapshot).toHaveBeenCalledOnce();
});

it('compares plugin values structurally while ignoring volatile icon signatures and usage timestamps', () => {
  const base = {
    pluginId: 'alpha',
    icon: {
      sha256: 'a'.repeat(64),
      mimeType: 'image/png',
      sizeBytes: 100,
      url: 'https://icons.invalid/a?sig=1',
      thumbnailUrl: 'https://icons.invalid/thumb-a?sig=1',
      expiresAt: '2026-12-10T00:00:00Z',
    },
    usageStatistics: { activeUsers: 10, asOf: '2026-12-10T00:00:00Z' },
  };
  expect(samePluginValue(base, {
    ...base,
    icon: {
      ...base.icon,
      url: 'https://icons.invalid/a?sig=2',
      thumbnailUrl: 'https://icons.invalid/thumb-a?sig=2',
      expiresAt: '2026-12-11T00:00:00Z',
    },
    usageStatistics: { activeUsers: 10, asOf: '2026-12-10T01:00:00Z' },
  })).toBe(true);
  expect(samePluginValue(base, {
    ...base,
    icon: { ...base.icon, thumbnailUrl: undefined },
  })).toBe(false);
  expect(samePluginValue(base, {
    ...base,
    usageStatistics: { activeUsers: 11, asOf: '2026-12-10T00:00:00Z' },
  })).toBe(false);
});
