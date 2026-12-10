import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { readDesktopProviderInfo } from '../providerInfoDesktop.js';
import { projectProviderInfo } from '../providerInfoSlot.js';

const deps = vi.hoisted(() => ({
  session: vi.fn(), owner: vi.fn(), dbOwner: vi.fn(), boundary: vi.fn(), list: vi.fn(),
  latest: vi.fn(), shared: vi.fn(), share: vi.fn(), bound: vi.fn(), poolUsage: vi.fn(), codex: vi.fn(),
  claude: vi.fn(), metered: vi.fn(), engines: vi.fn(), enginePool: vi.fn(), engineTask: vi.fn(), modelGroups: vi.fn(),
  poolRef: vi.fn(), poolSources: vi.fn(), poolConfig: vi.fn(),
}));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'self' }));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: deps.owner, isAppSessionBoundaryPending: deps.boundary,
}));
vi.mock('../../device-link/providerShareGuest.js', () => ({ findReceivedShare: deps.share }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientUserId: deps.dbOwner }));
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({ getSessionRowSnapshotStrict: deps.session }));
vi.mock('../../maker-host/provider-account-usage.js', () => ({ peekMeteredProviderAccountUsage: deps.metered }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: deps.list }),
}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({ listPluginEngineViews: deps.engines }));
vi.mock('../../model-groups/store.js', () => ({ readModelGroupsConfigForSelected: deps.modelGroups }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  readPluginEnginePoolSnapshot: deps.enginePool, readPluginEngineTaskAccount: deps.engineTask,
}));
vi.mock('../../quota-overview/service.js', () => ({
  getQuotaOverviewService: () => ({ latest: deps.latest, cachedSharedQuota: deps.shared }),
}));
vi.mock('../../subscription-accounts/placement.js', () => ({
  resolveSubscriptionPoolProvider: deps.poolRef, pinnedOwnAccount: () => undefined,
}));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  readSessionBoundSubscriptionAccount: deps.bound, readCachedSubscriptionPoolUsage: deps.poolUsage,
  listSubscriptionPoolSources: deps.poolSources,
}));
vi.mock('../../subscription-accounts/store.js', () => ({ readPool: deps.poolConfig }));
vi.mock('../../usageBroadcaster.js', () => ({
  readCodexAccountUsageSnapshot: deps.codex, readClaudeSubscriptionUsageSnapshot: deps.claude,
  readXaiSubscriptionUsageSnapshot: async () => null,
}));
vi.mock('../../usage/subscriptionCapacityQuota.js', () => ({
  readCodexCapacityEstimates: () => [], readClaudeCapacityEstimates: () => [], readMenubarCapacityEstimates: () => [],
}));

const provider = (id: string, kind: 'api' | 'subscription' | 'managed'): ProviderView => ({
  id, name: 'private name', source: 'builtin', connected: true, agents: [], routing: {}, models: {},
  auth: { method: kind === 'subscription' ? 'oauth' : kind === 'api' ? 'apiKey' : 'managed' },
  access: kind === 'subscription' ? { kind, product: 'official plan' } : { kind },
});

beforeEach(() => {
  for (const mock of Object.values(deps)) mock.mockReset();
  deps.owner.mockReturnValue({ dataOwnerId: 'alice' });
  deps.boundary.mockReturnValue(false);
  deps.dbOwner.mockReturnValue('alice');
  deps.session.mockResolvedValue({ providerId: 'openai' });
  deps.engines.mockReturnValue([]);
  deps.list.mockResolvedValue([provider('openai', 'subscription'), provider('anthropic', 'subscription'),
    provider('byok', 'api'), provider('xd', 'managed')]);
  deps.modelGroups.mockReturnValue({ routes: [] });
  deps.poolRef.mockReturnValue(null);
  deps.poolSources.mockReturnValue(null);
  deps.poolConfig.mockReturnValue(null);
});

describe('provider-info Desktop cache readers', () => {
  it('validates the active owner database before touching any provider reader', async () => {
    deps.dbOwner.mockReturnValue('other');
    await expect(readDesktopProviderInfo({ providerId: 'openai', sessionId: 'owned-task' })).rejects.toThrow('PERMISSION_DENIED');
    expect(deps.session).not.toHaveBeenCalled();
    expect(deps.list).not.toHaveBeenCalled();
    deps.dbOwner.mockReturnValue('alice');
    deps.session.mockResolvedValue(null);
    await expect(readDesktopProviderInfo({ providerId: 'openai', sessionId: 'missing' })).rejects.toThrow('PERMISSION_DENIED');
    expect(deps.list).not.toHaveBeenCalled();
  });

  it('keeps the bound account on its selected route and uses the preview provider default on a switch', async () => {
    deps.bound.mockReturnValue('bound-account');
    deps.poolRef.mockImplementation(kind => ({ kind, providerId: kind, ownAccount: 'default' }));
    await expect(readDesktopProviderInfo({ providerId: 'openai', sessionId: 'owned-task' }))
      .resolves.toMatchObject({ connected: true, billingMode: 'subscription' });
    expect(deps.poolUsage).toHaveBeenCalledWith('openai', 'bound-account');
    expect(deps.codex).not.toHaveBeenCalled();
    await expect(readDesktopProviderInfo({ providerId: 'anthropic', sessionId: 'owned-task' }))
      .resolves.toMatchObject({ connected: true, billingMode: 'subscription', topology: 'local' });
    expect(deps.list).toHaveBeenCalledWith({ allowSideEffects: false, snapshotOnly: true });
    expect(deps.bound).toHaveBeenCalledTimes(1);
    expect(deps.poolSources.mock.calls).toEqual([['anthropic']]);
    expect(deps.poolUsage).toHaveBeenCalledWith('anthropic', 'default');
  });

  it('uses the single serving subscription account of the inspected provider', async () => {
    const providerId = 'openai-sub-12345678';
    const now = Date.now();
    deps.list.mockResolvedValue([provider(providerId, 'subscription')]);
    deps.poolRef.mockReturnValue({ providerId, kind: 'openai', ownAccount: 'account-a', created: true });
    deps.poolSources.mockReturnValue([{ id: 'account-a', usable: true }, { id: 'paused', usable: false }]);
    deps.poolUsage.mockImplementation((_providerId, accountId) => accountId === 'account-a' ? { codex: {
      buckets: { codex: { updatedAt: now, primary: { usedPercent: 27, windowMinutes: 300, resetsAt: now / 1000 + 3600 } } },
    } } : undefined);

    const reading = await readDesktopProviderInfo({ providerId });
    expect(reading).toMatchObject({ connected: true, billingMode: 'subscription',
      source: { windows: [{ usedPercent: 27 }] } });
    expect(deps.poolUsage.mock.calls).toEqual([[providerId, 'account-a']]);
    expect(deps.codex).not.toHaveBeenCalled();
  });

  it.each(['openai', 'openai-sub-12345678'])('keeps an unbound pool ambiguous for %s', async providerId => {
    deps.list.mockResolvedValue([provider(providerId, 'subscription')]);
    deps.poolRef.mockReturnValue({ providerId, kind: 'openai', ownAccount: 'default' });
    deps.poolSources.mockReturnValue([{ id: 'default', usable: true }, { id: 'account-b', usable: true }]);

    const reading = await readDesktopProviderInfo({ providerId });
    expect(reading).toMatchObject({ connected: true, billingMode: 'subscription', source: undefined });
    expect(deps.poolUsage).not.toHaveBeenCalled();
    expect(deps.codex).not.toHaveBeenCalled();
  });

  it('projects metered and managed billing without invoking refresh', async () => {
    deps.latest.mockReturnValue({ input: { sources: [{ kind: 'balance', id: 'cindy', currency: 'USD',
      available: 4, fullAmount: 10, observedAtMs: 1_800_000_000_000 }] } });
    await expect(readDesktopProviderInfo({ providerId: 'byok' })).resolves.toMatchObject({ billingMode: 'metered', accessKind: 'api' });
    await expect(readDesktopProviderInfo({ providerId: 'xd' })).resolves.toMatchObject({ billingMode: 'quota', accessKind: 'managed',
      balances: [{ currency: 'USD', remaining: 4, total: 10, resetsAt: null }] });
    expect(deps.poolUsage).not.toHaveBeenCalled();
    deps.metered.mockReturnValue({ fetchedAt: 1_800_000_000_000, balances: [{ currency: 'USD', totalBalance: '12.34' }] });
    await expect(readDesktopProviderInfo({ providerId: 'byok' })).resolves.toMatchObject({
      billingMode: 'metered', balances: [{ currency: 'USD', remaining: 12.34, total: null, resetsAt: null }],
    });
  });

  it('honors share visibility and rejects revoked or mismatched lookup', async () => {
    deps.share.mockReturnValue({ status: 'active', providerId: 'xd' });
    deps.shared.mockReturnValue({ capabilities: { quota: false }, status: { quota: 'ready' },
      quota: { partial: false, group: false, accounts: [{ state: 'unlimited' }] } });
    await expect(readDesktopProviderInfo({ providerId: 'share:grant' })).resolves.toMatchObject({ topology: 'shared', unlimited: false });
    deps.session.mockResolvedValue({ providerId: 'xd', agentDeviceId: 'share:grant' });
    await expect(readDesktopProviderInfo({ providerId: 'openai', sessionId: 'owned-task' })).resolves.toBeNull();
    deps.share.mockReturnValue(null);
    await expect(readDesktopProviderInfo({ providerId: 'share:grant' })).resolves.toBeNull();
    expect(deps.list).not.toHaveBeenCalled();
  });

  it('does not fall back to local quota for an unavailable peer', async () => {
    deps.session.mockResolvedValue({ providerId: 'openai', agentDeviceId: 'other-device' });
    await expect(readDesktopProviderInfo({ providerId: 'openai', sessionId: 'owned-task' }))
      .resolves.toMatchObject({ connected: false, topology: 'device', accessKind: 'unknown' });
    expect(deps.list).not.toHaveBeenCalled();
  });

  it('uses the selected expanded route and its model-specific quota observation', async () => {
    const now = Date.now();
    const observedAt = now - 240_000;
    deps.latest.mockReturnValue({ input: { sources: [], routes: [{
      id: 'auto:group', kind: 'merged', members: [{ providerId: 'openai' }, { providerId: 'anthropic' }],
    }] } });
    deps.modelGroups.mockReturnValue({ routes: [{
      id: 'src:selected', parent: { id: 'auto:group', model: 'codex-spark' },
      candidates: [
        { providerId: 'openai', agentKind: 'codex', model: 'chatgpt/codex-spark' },
        { providerId: 'anthropic', agentKind: 'cc', model: 'codex-spark', off: true },
      ],
    }] });
    deps.codex.mockResolvedValue({ appServerBuckets: {
      codex: { updatedAt: now, primary: { usedPercent: 1, windowMinutes: 10080, resetsAt: now / 1000 + 3600 } },
      spark: { limitName: 'Spark', updatedAt: observedAt,
        primary: { usedPercent: 75, windowMinutes: 300, resetsAt: now / 1000 + 3600 } },
    } });

    const query = { providerId: 'src:selected', agentKind: 'codex' };
    const reading = await readDesktopProviderInfo(query);
    expect(reading).toMatchObject({ topology: 'group', connected: true, accessKind: 'subscription' });
    expect(projectProviderInfo(query, reading!, new Date(now).toISOString()).quota).toMatchObject({
      status: 'stale', updatedAt: observedAt, windows: [{ usedPercent: 75, windowMinutes: 300, updatedAt: observedAt }],
    });
    await expect(readDesktopProviderInfo({ ...query, modelId: 'other-model' }))
      .resolves.toMatchObject({ topology: 'group', connected: false });
    deps.modelGroups.mockClear();
    deps.session.mockResolvedValue({ providerId: 'openai', remoteHostId: 'ssh-host' });
    await expect(readDesktopProviderInfo({ ...query, sessionId: 'remote-task' }))
      .resolves.toMatchObject({ topology: 'group', connected: false });
    expect(deps.modelGroups).not.toHaveBeenCalled();
  });
});
