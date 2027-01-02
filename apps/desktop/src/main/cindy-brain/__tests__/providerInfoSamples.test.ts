import { beforeEach, expect, it, vi } from 'vitest';
import { menubarRouteInputs } from '../../menubar/routing.js';
import { organizationQuotaBalance } from '../../usage/organizationAccountUsageCore.js';
import { readDesktopProviderInfo } from '../providerInfoDesktop.js';
import { projectProviderInfo } from '../providerInfoSlot.js';
import { providerInfoSamples, SAMPLE_GROUP, sampleCodexUsage, sampleProviders } from './providerInfoSamplesFixture.js';

const deps = vi.hoisted(() => ({ latest: vi.fn(), pool: vi.fn(), sources: vi.fn(), usage: vi.fn(), saved: vi.fn(), bound: vi.fn(), list: vi.fn() }));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'self' }));
vi.mock('../../appSessionState.js', async load => ({ ...await load<object>(),
  getActiveAppSession: () => ({ dataOwnerId: 'alice' }), isAppSessionBoundaryPending: () => false }));
vi.mock('../../device-link/providerShareGuest.js', () => ({ findReceivedShare: () => null }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientUserId: () => 'alice' }));
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({ getSessionRowSnapshotStrict: async () => ({ providerId: 'openai' }) }));
vi.mock('../../maker-host/provider-account-usage.js', () => ({ peekMeteredProviderAccountUsage: () => null }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ getDesktopProviderService: () => ({ listProviders: deps.list }) }));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({ listPluginEngineViews: () => [] }));
vi.mock('../../model-groups/store.js', () => ({ readModelGroupsConfigForSelected: () => ({ routes: [] }) }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({}));
vi.mock('../../quota-overview/service.js', () => ({
  getQuotaOverviewService: () => ({ latest: deps.latest, cachedSharedQuota: () => null }),
}));
vi.mock('../../subscription-accounts/placement.js', () => ({ pinnedOwnAccount: () => undefined,
  resolveSubscriptionPoolProvider: (id: string) => id === 'openai' ? { kind: id, providerId: id, ownAccount: 'default' } : null }));
vi.mock('../../subscription-accounts/runtime.js', () => ({ readSessionBoundSubscriptionAccount: deps.bound,
  readCachedSubscriptionPoolUsage: deps.usage, listSubscriptionPoolSources: deps.sources }));
vi.mock('../../subscription-accounts/store.js', () => ({ readPool: deps.pool }));
vi.mock('../../usageBroadcaster.js', () => ({ readCodexAccountUsageSnapshot: deps.saved,
  readClaudeSubscriptionUsageSnapshot: async () => null, readXaiSubscriptionUsageSnapshot: async () => null }));

const now = Math.floor(Date.now() / 1000) * 1000;
beforeEach(() => { for (const mock of Object.values(deps)) mock.mockReset(); });

it.each(providerInfoSamples(now))('desktop answers $name', async sample => {
  const { query, accounts, disconnected, savedBeforePools, boundAccount, group, organizationQuota, expected } = sample;
  const balance = organizationQuotaBalance(organizationQuota ?? null);
  const routes = group && menubarRouteInputs({ routes: [{ id: SAMPLE_GROUP, name: 'Sample', strategy: 'order', candidates: [...group] }] },
    { providers: [], pluginEngines: [], modelName: () => null });
  deps.list.mockResolvedValue(sampleProviders(!disconnected));
  const routing = boundAccount === 'key' && { subscriptions: [], pools: [{ providerId: 'openai', accounts: [{ id: 'key', payAsYouGo: true }] }] };
  deps.latest.mockReturnValue(balance || routes || routing
    ? { input: { sources: balance ? [{ kind: 'balance', id: 'cindy', ...balance }] : [], routes }, ...(routing ? { routing } : {}) } : null);
  deps.pool.mockReturnValue(accounts ? { accounts, disconnected } : null);
  deps.sources.mockReturnValue(accounts && !disconnected ? accounts.map(({ id, paused }) => ({ id, usable: !paused })) : null);
  deps.usage.mockImplementation((_provider, id) => {
    const account = disconnected ? undefined : accounts?.find(item => item.id === id);
    return account ? { codex: sampleCodexUsage(account.usedPercent, now) } : null;
  });
  const saved = savedBeforePools === undefined ? null : sampleCodexUsage(savedBeforePools, now);
  deps.saved.mockResolvedValue(saved && { ...saved, appServerBuckets: saved.buckets });
  deps.bound.mockReturnValue(boundAccount);
  const reading = await readDesktopProviderInfo(query);
  if (expected === 'NOT_FOUND') return expect(reading).toBeNull();
  const { at: _at, ok, ...snapshot } = projectProviderInfo(query, reading!, new Date(now).toISOString());
  expect(ok).toBe(true);
  expect(snapshot).toEqual(expected);
});
