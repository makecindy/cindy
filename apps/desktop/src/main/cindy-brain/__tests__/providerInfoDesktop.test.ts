import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelGroupsConfig, ModelGroupCandidate } from '../../../shared/modelGroups.js';
import { menubarRouteInputs } from '../../menubar/routing.js';
import { readDesktopProviderInfo } from '../providerInfoDesktop.js';
import { projectProviderInfo } from '../providerInfoSlot.js';

const deps = vi.hoisted(() => ({
  session: vi.fn(), owner: vi.fn(), dbOwner: vi.fn(), boundary: vi.fn(), list: vi.fn(),
  latest: vi.fn(), shared: vi.fn(), share: vi.fn(), bound: vi.fn(), poolUsage: vi.fn(), codex: vi.fn(),
  claude: vi.fn(), metered: vi.fn(), engines: vi.fn(), enginePool: vi.fn(), engineTask: vi.fn(), modelGroups: vi.fn(),
  poolRef: vi.fn(), poolSources: vi.fn(), poolConfig: vi.fn(), engineSources: vi.fn(),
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
  listPluginEnginePoolSources: deps.engineSources,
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

const acpKey = 'dsh-plugin:dsh';
const acpProviderId = `acp-plugin:${acpKey}`;

function acpAccount(id: string, plan: string, remainingPercent?: number) {
  const usage = remainingPercent === undefined ? undefined : { plugin: {
    updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent, windowMinutes: 10080 }],
  } };
  return { id, status: 'ready', paused: false, plan, usage };
}

function configureEngine(providerId: string, accounts: ReturnType<typeof acpAccount>[]) {
  deps.engines.mockReturnValue([{ key: acpKey, providerId, name: 'Example ACP', reportsUsage: true,
    availability: { state: 'available' }, accounts: { methods: [{ id: 'login' }] },
    ...(providerId === acpProviderId ? {} : { accountProviderOf: acpKey }) }]);
  deps.enginePool.mockReturnValue({ providerId, configured: true, accounts });
}

function quotaSnapshot(providerId: string, accountId: string | undefined, plan: string, usedPercent: number, deviceId?: string) {
  const id = accountId && accountId !== 'default' ? `${providerId}:account:${accountId}` : providerId;
  return { kind: 'subscription', id: deviceId ? `remote:${deviceId}:${id}` : id, providerId, family: 'codex',
    pooled: accountId !== undefined, plan, updatedAtMs: Date.now(),
    windows: [{ kind: 'week', usedPercent, windowMinutes: 10080, resetsAtMs: Date.now() + 3_600_000 }],
    ...(deviceId ? { device: { id: deviceId, name: 'Peer' } } : {}),
  };
}

async function inspect(query: Parameters<typeof readDesktopProviderInfo>[0]) {
  const reading = await readDesktopProviderInfo(query);
  return projectProviderInfo(query, reading!, new Date().toISOString());
}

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
      credits: { hasCredits: false, unlimited: false, balance: '0' },
      buckets: { codex: { updatedAt: now, primary: { usedPercent: 27, windowMinutes: 300, resetsAt: now / 1000 + 3600 } } },
    } } : undefined);

    await expect(inspect({ providerId })).resolves.toMatchObject({ connected: true, billingMode: 'subscription',
      quota: { status: 'available', updatedAt: now, windows: [{ usedPercent: 27, updatedAt: now }],
        balances: [{ currency: 'credits', remaining: 0 }] } });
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

  it.each([acpProviderId, `${acpProviderId}~separate`])('projects the uniquely serving ACP account for %s', async providerId => {
    configureEngine(providerId, [acpAccount('serving', 'Pro', 73), { ...acpAccount('paused', 'Plus', 99), paused: true }]);
    deps.engineSources.mockReturnValue([{ id: 'paused', usable: false }, { id: 'serving', usable: true }]);

    await expect(inspect({ providerId, modelId: 'model' })).resolves.toMatchObject({
      connected: true, accessKind: 'subscription', plan: { label: 'Pro' },
      quota: { status: 'available', windows: [{ remainingPercent: 73 }] },
    });
    expect(deps.engineSources).toHaveBeenCalledWith(providerId, 'model');
  });

  it('uses an existing ACP task binding in a pool with different plans', async () => {
    configureEngine(acpProviderId, [acpAccount('default', 'Plus', 97), acpAccount('bound', 'Pro', 73)]);
    deps.session.mockResolvedValue({ providerId: acpProviderId, sdkSessionId: 'native' });
    deps.engineTask.mockReturnValue({ accountId: 'bound' });
    await expect(inspect({ providerId: acpProviderId, sessionId: 'owned-task' })).resolves.toMatchObject({
      plan: { label: 'Pro' }, quota: { windows: [{ remainingPercent: 73 }] },
    });
    expect(deps.engineTask).toHaveBeenCalledWith(acpKey, 'owned-task', 'native');
    expect(deps.engineSources).not.toHaveBeenCalled();
  });

  it('previews a separate ACP route without borrowing the old route binding', async () => {
    const providerId = `${acpProviderId}~separate`;
    configureEngine(providerId, [acpAccount('serving', 'Pro', 73)]);
    deps.session.mockResolvedValue({ providerId: acpProviderId, sdkSessionId: 'old-native' });
    deps.engineTask.mockReturnValue({ accountId: 'default' });
    deps.engineSources.mockReturnValue([{ id: 'serving', usable: true }]);
    await expect(inspect({ providerId, sessionId: 'owned-task' })).resolves.toMatchObject({
      plan: { label: 'Pro' }, quota: { windows: [{ remainingPercent: 73 }] },
    });
    expect(deps.engineTask).toHaveBeenCalledWith(acpKey, 'owned-task', undefined);
  });

  it('leaves an unbound ACP pool with multiple available accounts unresolved', async () => {
    configureEngine(acpProviderId, [acpAccount('default', 'Plus', 97), acpAccount('other', 'Pro', 73)]);
    deps.engineSources.mockReturnValue([{ id: 'default', usable: true }, { id: 'other', usable: true }]);
    await expect(inspect({ providerId: acpProviderId })).resolves.toMatchObject({
      connected: true, plan: null, quota: { status: 'unavailable', windows: [] },
    });
  });

  it('keeps the selected ACP plan when its usage cache is empty', async () => {
    configureEngine(acpProviderId, [acpAccount('serving', 'Pro')]);
    deps.engineSources.mockReturnValue([{ id: 'serving', usable: true }]);
    await expect(inspect({ providerId: acpProviderId })).resolves.toMatchObject({
      connected: true, accessKind: 'subscription', plan: { label: 'Pro' }, quota: { status: 'unavailable', windows: [] },
    });
  });

  it('preserves quota for an ACP engine without an account pool', async () => {
    deps.engines.mockReturnValue([{ key: acpKey, providerId: acpProviderId, name: 'Example ACP',
      reportsUsage: true, availability: { state: 'available' } }]);
    deps.enginePool.mockReturnValue({ providerId: acpProviderId, configured: false, accounts: [] });
    deps.latest.mockReturnValue({ input: { sources: [{ ...quotaSnapshot(acpProviderId, undefined, 'Pro', 27), family: 'plugin' }] } });
    await expect(inspect({ providerId: acpProviderId })).resolves.toMatchObject({
      connected: true, plan: { label: 'Pro' }, quota: { windows: [{ remainingPercent: 73 }] },
    });
    expect(deps.engineSources).not.toHaveBeenCalled();
  });

  it.each([['unique', true, false], ['ambiguous', true, true], ['unauthorized', false, false]] as const)(
    'uses the correct cached peer quota for a %s route', async (scenario, authorized, multiple) => {
      const other = quotaSnapshot('openai', 'other', 'Pro', 27, 'peer');
      const fallback = quotaSnapshot('openai', 'default', 'Plus', 3, 'peer');
      deps.latest.mockReturnValue({ input: { sources: [] }, devices: [
        { deviceId: 'peer', controlEnabled: true, remoteControlEnabled: authorized },
      ], routing: {
        subscriptions: multiple ? [fallback, other] : [other],
        pools: [{ deviceId: 'peer', providerId: 'openai', accounts: [
          { id: 'other', status: 'ready', paused: false },
          { id: 'default', status: 'ready', paused: !multiple },
        ] }],
      } });
      const snapshot = await inspect({ providerId: 'device:peer:openai' });
      expect(snapshot).toMatchObject(scenario === 'unique'
        ? { topology: 'device', connected: true, plan: { label: 'Pro' }, quota: { windows: [{ remainingPercent: 73 }] } }
        : { topology: 'device', connected: authorized, plan: null, quota: null });
      expect(deps.list).not.toHaveBeenCalled();
    },
  );

  it('still reads a peer provider with an unpooled cache', async () => {
    deps.latest.mockReturnValue({ input: { sources: [quotaSnapshot('openai', undefined, 'Pro', 27, 'peer')] },
      devices: [{ deviceId: 'peer', controlEnabled: true, remoteControlEnabled: true }] });
    await expect(inspect({ providerId: 'device:peer:openai' })).resolves.toMatchObject({
      topology: 'device', connected: true, plan: { label: 'Pro' }, quota: { windows: [{ remainingPercent: 73 }] },
    });
  });

  it('uses the peer account specified by a model-group route even with multiple members', async () => {
    deps.latest.mockReturnValue({ input: { sources: [] }, devices: [
      { deviceId: 'peer', controlEnabled: true, remoteControlEnabled: true },
    ], routing: {
      subscriptions: [quotaSnapshot('openai', 'default', 'Plus', 3, 'peer'), quotaSnapshot('openai', 'selected', 'Pro', 27, 'peer')],
      pools: [{ deviceId: 'peer', providerId: 'openai', accounts: [
        { id: 'default', status: 'ready', paused: false }, { id: 'selected', status: 'ready', paused: false },
      ] }],
    } });
    deps.modelGroups.mockReturnValue({ routes: [{ id: 'src:peer', parent: { id: 'auto:group', model: 'model' }, candidates: [
      { providerId: 'openai', agentKind: 'codex', agentDeviceId: 'peer', accountId: 'selected', model: 'model' },
    ] }] });
    await expect(inspect({ providerId: 'src:peer', agentKind: 'codex' })).resolves.toMatchObject({
      topology: 'group', connected: true, plan: { label: 'Pro' }, quota: { windows: [{ remainingPercent: 73 }] },
    });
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

  it('projects only shared ACP windows with an explicit duration', async () => {
    deps.share.mockReturnValue({ status: 'active', providerId: acpProviderId });
    deps.shared.mockReturnValue({
      capabilities: { quota: true }, status: { quota: 'ready' },
      quota: { partial: false, group: false, accounts: [{
        state: 'ready', updatedAt: Date.now(), windows: [
          { kind: 'session', label: 'unknown cycle', remainingPercent: 90, resetsAt: null, windowMinutes: null },
          { kind: 'scoped', label: 'monthly', remainingPercent: 80, resetsAt: null, windowMinutes: null },
          { kind: 'session', label: 'known cycle', remainingPercent: 70, resetsAt: null, windowMinutes: 60 },
          { kind: 'scoped', label: 'known scope', remainingPercent: 60, resetsAt: null, windowMinutes: 120 },
        ],
      }] },
    });
    const result = await inspect({ providerId: 'share:grant' });
    expect(result).toMatchObject({ topology: 'shared', accessKind: 'subscription', quota: { status: 'available' } });
    expect(result.quota?.windows.map(window => [window.windowMinutes, Boolean(window.scoped), window.remainingPercent]))
      .toEqual([[60, false, 70], [120, true, 60]]);
  });

  it.each([
    { name: 'uses the only physical model without a hint', candidates: ['spark'], modelId: undefined, remaining: 25 },
    { name: 'keeps two models on the same account ambiguous', candidates: ['spark', 'sol'], modelId: undefined, remaining: null },
    { name: 'resolves a source alias to its physical model', candidates: ['spark', 'sol'], modelId: 'choice-a', remaining: 25 },
  ] as const)('$name in a custom route', async ({ candidates, modelId, remaining }) => {
    const now = Date.now();
    const models = {
      spark: { alias: 'choice-a', id: 'chatgpt/codex-spark' },
      sol: { alias: 'choice-b', id: 'gpt-6.2-sol' },
    };
    deps.latest.mockReturnValue({ input: { sources: [], routes: [{
      id: 'custom-group', kind: 'custom', sources: candidates.map(candidate => ({
        model: { id: models[candidate].alias }, members: [{ providerId: 'openai',
          models: [{ id: models[candidate].id }] }],
      })),
    }] } });
    deps.codex.mockResolvedValue({ appServerBuckets: {
      codex: { updatedAt: now, primary: { usedPercent: 10, windowMinutes: 10080, resetsAt: now / 1000 + 3600 } },
      spark: { limitName: 'Spark', updatedAt: now,
        primary: { usedPercent: 75, windowMinutes: 300, resetsAt: now / 1000 + 3600 } },
    } });

    const snapshot = await inspect({ providerId: 'custom-group', ...(modelId ? { modelId } : {}) });
    expect(snapshot).toMatchObject({ topology: 'group', connected: true,
      quota: remaining === null ? null : { windows: [{ remainingPercent: remaining, windowMinutes: 300 }] } });
  });

  it.each(['direct', 'merged'] as const)('selects the requested engine for %s custom candidates', async (kind) => {
    const codex: ModelGroupCandidate = { providerId: 'openai', agentKind: 'codex', model: 'code-model' };
    const claude: ModelGroupCandidate = { providerId: 'anthropic', agentKind: 'cc', model: 'claude-model' };
    const config: ModelGroupsConfig = {
      sourceRoutes: [{ id: 'team', name: 'Team', strategy: 'order', sources: [codex, claude] }],
      routes: [{
        id: 'custom-group', name: 'Custom group', strategy: 'order',
        candidates: kind === 'direct' ? [codex, claude] : [{ ...codex, merged: { id: 'team', model: 'model' } }],
      }, {
        id: 'src:engine-choice', name: 'Expanded', strategy: 'order',
        parent: { id: 'team', name: 'Team', model: 'model' }, candidates: [codex, claude],
      }],
    };
    const routes = menubarRouteInputs(config, { providers: [], pluginEngines: [], modelName: () => null });
    deps.latest.mockReturnValue({ input: { routes, sources: [
      { ...quotaSnapshot('openai', undefined, 'Pro', 27), routingAgent: 'codex' },
      { ...quotaSnapshot('anthropic', undefined, 'Plus', 42), routingAgent: 'claude-code' },
    ] } });
    await expect(inspect({ providerId: 'custom-group', agentKind: 'codex' })).resolves.toMatchObject({
      topology: 'group', plan: { label: 'Pro' }, quota: { windows: [{ remainingPercent: 73 }] },
    });
    await expect(inspect({ providerId: 'custom-group', agentKind: 'claude-code' })).resolves.toMatchObject({
      topology: 'group', plan: { label: 'Plus' }, quota: { windows: [{ remainingPercent: 58 }] },
    });
    await expect(inspect({ providerId: 'custom-group' })).resolves.toMatchObject({
      topology: 'group', connected: true, plan: null, quota: null,
    });
    await expect(inspect({ providerId: 'custom-group', agentKind: 'pi' })).resolves.toMatchObject({
      topology: 'group', connected: false, quota: null,
    });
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
