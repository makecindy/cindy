import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { modelGroupCandidateKey, type ModelGroupRoute } from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../shared/providerGroup.js';
import type { ProviderShareInsights, ProviderShareQuotaAccount } from '../../../shared/providerShareInsights.js';
import type { SubscriptionAccountUsage } from '../../../shared/subscriptionAccounts.js';
import { pluginEngineSource, subscriptionPoolRoutingAccounts } from '../../menubar/collect.js';
import { SharedQuotaReader, sharedSubscription } from '../../menubar/sharedSubscriptions.js';
import type { MenubarSubscriptionInput, QuotaRoutingSnapshot } from '../../menubar/snapshot.js';
import type { LocalPluginEngineAccountSource } from '../../plugin-engine-accounts/runtime.js';
import type { ProviderGroupRouter } from '../../provider-group/router.js';
import type { LocalSubscriptionAccountSource } from '../../subscription-accounts/runtime.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { desktopModelGroupRuntime, readDesktopModelGroupTaskAccount, readModelGroupRecoveryOffer, resolver, toModelGroupWindows } from '../desktopResolver.js';
import type { AutoUsageSample } from '../autoUsageProfile.js';
import type { ModelGroupSessionBinding } from '../sessionBindings.js';
import { createModelGroupSessionStart } from '../sessionStart.js';
import { clearRouteSourceFailure, recordRouteSourceFailure, routeSourceCooldownUntil } from '../sourceCooldown.js';
import type { ModelGroupSwitchOfferSessionRow } from '../switchOffer.js';

const sources = ['first-source', 'second-source'] as const;
const route: ModelGroupRoute = {
  id: 'load-test',
  name: 'Auto',
  strategy: 'expiring',
  candidates: sources.map(providerId => ({ agentKind: 'codex', providerId, model: 'gpt-6' })),
};

const host = vi.hoisted(() => ({
  activities: vi.fn<() => { sessionId: string; phase: string }[]>().mockReturnValue([]),
  route: null as ModelGroupRoute | null,
  usageSamples: [] as AutoUsageSample[],
  extraLocalProviders: [] as ProviderView[],
  accounts: [] as LocalSubscriptionAccountSource[],
  coolingAccounts: new Set<string>(),
  creditAccounts: new Set<string>(),
  coolingAccountScopes: new Map<string, Record<string, number>>(),
  cachedPoolUsage: new Map<string, SubscriptionAccountUsage>(),
  poolScheduling: vi.fn<(...args: unknown[]) => Promise<{ accounts: number; full: boolean } | null>>()
    .mockResolvedValue(null),
  providerGroupPick: vi.fn<ProviderGroupRouter['pick']>(),
  openAiGroup: null as ProviderGroupConfig | null,
  engines: [] as PluginEngineView[],
  refreshModels: vi.fn<(id: string) => Promise<void> | undefined>(),
  quotaSources: [] as MenubarSubscriptionInput[],
  quotaRouting: null as QuotaRoutingSnapshot | null,
  quotaLatest: null as { builtAtMs: number; stale: boolean; input: { sources: MenubarSubscriptionInput[] }; routing?: QuotaRoutingSnapshot } | null,
  quotaColdNull: false,
  remoteStale: false,
  quotaFreshSpy: vi.fn(),
  locations: [] as { agentDeviceId: string }[],
  remoteViews: new Map<string, ProviderView[]>(),
  remotePluginEngines: new Map<string, PluginEngineView[]>(),
  binding: null as ModelGroupSessionBinding | null,
  sessionRow: null as ModelGroupSwitchOfferSessionRow | null,
  pluginPoolSources: new Map<string, LocalPluginEngineAccountSource[] | null>(),
  pluginProbeOverride: null as ((providerId: string, model?: string, accountId?: string, options?: { mode?: 'cached' | 'budget' | 'wait' }) => Promise<{ available: boolean; pending: boolean }>) | null,
  pluginPoolReads: 0,
  warmPlugin: vi.fn<(providerId: string, options?: { statusOnly?: boolean }) => Promise<void>>().mockResolvedValue(undefined),
  publish: vi.fn<(catalog: { pluginEngines: PluginEngineView[] }) => void>(),
  pluginTaskAccount: vi.fn<(sessionId: string, providerId: string, nativeSessionId?: string | null) => string | undefined>(),
  subscriptionTaskAccount: vi.fn<(sessionId: string, providerId: string) => string | undefined>(),
  providerGroups: new Set<string>(),
  providerGroupChangedListeners: new Set<(providerId: string) => void>(),
}));

vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: () => ({ getSessionActivitySnapshots: host.activities }),
}));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'load-test-owner' }));
vi.mock('../../device-link/index.js', () => ({
  getSelfDeviceId: () => null,
  remoteBackgroundInvoke: vi.fn().mockResolvedValue({ ok: true, result: { binaryReady: true } }),
}));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  onProviderShareReceivedChanged: () => () => {},
  onReceivedShareCatalogChanged: () => () => {},
}));
vi.mock('../../device-link/remoteModelAccess.js', () => ({}));
vi.mock('../../device-link/sharedTaskDispatch.js', () => ({
  isSessionSharedTaskActive: () => false,
}));
vi.mock('../../goal-host/index.js', () => ({
  getGoalController: () => null,
}));
vi.mock('../../i18n.desktop.js', async () => {
  const { createMainI18n } = await import('../../i18n.js');
  return { t: createMainI18n(() => ['en']).t };
});
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({
  getSessionRowSnapshot: async () => host.sessionRow,
}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({
    listProviders: async () => [
      ...[...sources, 'openai'].map(id => ({
        id, name: id, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
        ...(id === 'openai' ? { subscriptionAccountPool: 'openai' } : {}),
        models: { codex: [{ id: 'gpt-6', name: 'GPT-6' }] },
      }) as unknown as ProviderView),
      ...host.extraLocalProviders,
    ],
  }),
}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({
  listPluginEngineViews: () => host.engines.map(({ reportedModelDetails: _details, ...rest }) => rest),
  listPluginEngineViewsWithDetails: () => host.engines,
  refreshPluginEngineModelsForAdmission: host.refreshModels,
  onPluginEnginesChanged: () => {},
}));
vi.mock('../../maker-ipc/workerAgentLocations.js', () => ({
  readWorkerAgentLocations: async () => ({ locations: host.locations }),
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({}));
vi.mock('../../provider-group/localOpenAiAccounts.js', () => ({
  isOpenAiGroupAccountUnavailable: () => false,
}));
vi.mock('../../provider-group/bindings.desktop.js', () => ({
  readProviderGroupBinding: () => null,
}));
vi.mock('../../provider-group/runtime.js', () => ({
  getProviderGroupRouter: () => ({ pick: host.providerGroupPick }),
  getProviderGroupRemoteGroups: () => ({ readGroup: async () => null }),
}));
vi.mock('../../provider-group/store.js', () => ({
  readProviderGroup: (providerId: string) => providerId === 'openai'
    ? host.openAiGroup
    : host.providerGroups.has(providerId) ? { providerId, members: [] } : null,
  onProviderGroupChanged: (listener: (providerId: string) => void) => {
    host.providerGroupChangedListeners.add(listener);
    return () => host.providerGroupChangedListeners.delete(listener);
  },
}));
vi.mock('../../quota-overview/service.js', () => ({
  getQuotaOverviewService: () => ({
    lease: () => {},
    latest: () => host.quotaLatest,
    isRemoteStale: () => host.remoteStale,
    fresh: async (timeoutMs: number, options?: { maxRemoteAgeMs?: number }) => {
      host.quotaFreshSpy(timeoutMs, options);
      if (host.quotaColdNull) return null;
      return {
        builtAtMs: Date.now(),
        stale: false,
        input: { sources: host.quotaSources },
        ...(host.quotaRouting ? { routing: host.quotaRouting } : {}),
      };
    },
  }),
}));
vi.mock('../../scheduler-host/billingHolds.js', () => ({}));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  probeLocalPluginEngineCandidateAvailable: async (
    providerId: string,
    model?: string,
    accountId?: string,
    options?: { mode?: 'cached' | 'budget' | 'wait' },
  ) => {
    if (host.pluginProbeOverride) {
      return host.pluginProbeOverride(providerId, model, accountId, options);
    }
    host.pluginPoolReads += 1;
    const list = host.pluginPoolSources.has(providerId) ? (host.pluginPoolSources.get(providerId) ?? null) : null;
    if (!list) return { available: !accountId, pending: false };
    const available = accountId !== undefined
      ? list.some((item) => item.id === accountId && item.usable)
      : list.some((item) => item.usable);
    return { available, pending: false };
  },
  listPluginEnginePoolSources: (providerId: string) =>
    host.pluginPoolSources.has(providerId) ? (host.pluginPoolSources.get(providerId) ?? null) : null,
  onPluginEngineAccountsChanged: () => () => {},
  readSessionBoundPluginEngineAccount: host.pluginTaskAccount,
  warmPluginEnginePoolAccounts: host.warmPlugin,
}));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  isSubscriptionPoolAccountCooling: (providerId: string, accountId: string) =>
    host.coolingAccounts.has(`${providerId}:${accountId}`),
  readSubscriptionPoolAccountCoolingScopes: (providerId: string, accountId: string) =>
    host.coolingAccountScopes.get(`${providerId}:${accountId}`),
  listSubscriptionPoolSources: (providerId: string) => (providerId === 'openai' ? host.accounts : null),
  readCachedSubscriptionPoolUsage: (providerId: string, accountId: string) =>
    host.cachedPoolUsage.get(`${providerId}:${accountId}`) ?? null,
  readSessionBoundSubscriptionAccount: host.subscriptionTaskAccount,
  readSubscriptionAccountCreditsAvailable: (providerId: string, accountId: string) =>
    host.creditAccounts.has(`${providerId}:${accountId}`),
  onSubscriptionAccountsChanged: () => {},
  readSubscriptionPool: async () => null,
  readSubscriptionPoolScheduling: (...args: unknown[]) => host.poolScheduling(...args),
}));
vi.mock('../../usage/modelPricing.js', () => ({}));
vi.mock('../../usage/referenceModelPricing.js', () => ({}));
vi.mock('../../remote-agent/controller/deviceCatalog.js', () => ({
  readDeviceProviderCatalog: async (_invoke: unknown, deviceId: string) => ({
    views: host.remoteViews.get(deviceId) ?? [],
    stale: false,
  }),
}));
vi.mock('../../remote-agent/controller/deviceCatalog.desktop.js', () => ({
  readRemotePluginEngines: vi.fn(async (deviceId: string) => host.remotePluginEngines.get(deviceId) ?? []),
}));
vi.mock('../../usage/ledgerCurrency.js', () => ({}));
vi.mock('../autoUsageProfile.js', async importOriginal => ({
  ...await importOriginal<typeof import('../autoUsageProfile.js')>(),
  readLocalAutoUsageSamples: async () => host.usageSamples,
}));
vi.mock('../sessionBindings.js', () => ({
  readModelGroupSessionBinding: () => host.binding,
  readModelGroupBindingForDispatch: () => host.binding,
}));
vi.mock('../decisionLog.js', () => ({
  recordModelGroupDecision: () => {},
}));
vi.mock('../store.js', () => ({
  readModelGroupsConfigForSelected: () => ({ routes: [host.route ?? route] }),
  setModelGroupSourceCatalog: host.publish,
}));

vi.mock('../../cindy-brain/ghostModelPicker.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../cindy-brain/ghostModelPicker.js')>(),
  getPluginModelPickerAgents: () => ['codex', 'claude-code'],
  isPluginRouteHarnessInstalled: async () => true,
}));

afterEach(() => {
  clearSessionProvider('busy-task');
  host.route = null;
  host.usageSamples = [];
  host.extraLocalProviders = [];
  host.accounts = [];
  host.coolingAccounts.clear();
  host.creditAccounts.clear();
  host.coolingAccountScopes.clear();
  host.cachedPoolUsage.clear();
  host.poolScheduling.mockReset().mockResolvedValue(null);
  host.providerGroupPick.mockReset().mockResolvedValue({ kind: 'none' });
  host.openAiGroup = null;
  host.engines = [];
  host.pluginPoolSources.clear();
  host.warmPlugin.mockReset().mockResolvedValue(undefined);
  host.publish.mockClear();
  host.pluginPoolReads = 0;
  host.refreshModels.mockReset();
  host.quotaSources = [];
  host.quotaRouting = null;
  host.quotaLatest = null;
  host.quotaColdNull = false;
  host.remoteStale = false;
  host.quotaFreshSpy.mockReset();
  host.locations = [];
  host.remoteViews.clear();
  host.remotePluginEngines.clear();
  host.binding = null;
  host.sessionRow = null;
  host.providerGroups.clear();
  host.activities.mockReset().mockReturnValue([]);
  host.pluginTaskAccount.mockReset();
  host.subscriptionTaskAccount.mockReset();
  desktopModelGroupRuntime.dispose();
});

it.each([1, 2])('refreshes expired plugin model reports via statusOnly warm before publishing routes for %i accounts', async (count) => {
  const providerId = 'acp-plugin:fixture:engine';
  const engine: PluginEngineView = {
    key: 'fixture:engine', providerId, ghostId: 'fixture', harnessId: 'engine', name: 'Fixture',
    availability: { state: 'available' }, models: [{ id: 'base', displayName: 'Base' }],
    accounts: { methods: [{ id: 'oauth', label: 'OAuth', kind: 'browser' }] },
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  host.engines = [engine];
  host.pluginPoolSources.set(providerId, Array.from({ length: count }, (_, index) => ({
    id: String(index), label: 'Known', accountKey: String(index), paused: false, usable: true, running: 0,
    declaredModelIds: new Set(['base']), needsModelRefresh: true,
  })));
  host.warmPlugin.mockImplementationOnce(async () => {
    host.engines = [{ ...engine, models: [...engine.models, { id: 'neon', displayName: 'Neon' }] }];
  });
  await desktopModelGroupRuntime.refreshAutoModelGroupRoutes();
  expect(host.warmPlugin).toHaveBeenCalledWith(providerId, { statusOnly: true });
  expect(host.publish.mock.calls[0]?.[0].pluginEngines).toEqual(host.engines);

  vi.useFakeTimers();
  try {
    desktopModelGroupRuntime.invalidateLocalCatalog();
    host.engines = [engine];
    host.warmPlugin.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 1_600));
      host.engines = [{ ...engine, models: [...engine.models, { id: 'neon', displayName: 'Neon' }] }];
    });
    const refresh = desktopModelGroupRuntime.refreshAutoModelGroupRoutes();
    await vi.advanceTimersByTimeAsync(1_500);
    await refresh;
    expect(host.publish.mock.calls.at(-1)?.[0].pluginEngines).toEqual([engine]);
    await vi.advanceTimersByTimeAsync(100);
    expect(host.publish.mock.calls.at(-1)?.[0].pluginEngines[0]?.models.at(-1)?.id).toBe('neon');
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { agentKind: 'acp', providerId: 'acp-plugin:fixture:engine', source: 'pluginTaskAccount' },
  { agentKind: 'codex', providerId: 'openai', source: 'subscriptionTaskAccount' },
] as const)('projects the actual $agentKind account from the store used before sending', async ({ agentKind, providerId, source }) => {
  const { projectModelGroupSessionBinding } = await vi.importActual<typeof import('../sessionBindings.js')>('../sessionBindings.js');
  const sessionId = 'account-projection';
  const target = { agentKind, providerId, model: 'gpt-6' };
  const autoRoute = { ...route, parent: { id: 'auto:fixture', name: 'Fixture' }, candidates: [
    { ...target, accountId: 'recorded' }, { ...target, accountId: 'active', off: true },
  ] };
  const params = {
    binding: { selection: { type: 'route' as const, id: autoRoute.id },
      pickedKey: modelGroupCandidateKey({ ...target, accountId: 'recorded' }), at: 1 },
    config: { routes: [autoRoute] },
    current: target,
    readTaskAccount: (id: string) => readDesktopModelGroupTaskAccount(sessionId, id),
  };
  const reader = host[source];
  reader.mockReturnValueOnce('active');
  expect(projectModelGroupSessionBinding(params)?.currentAccountId).toBe('active');
  expect(reader).toHaveBeenCalledExactlyOnceWith(sessionId, providerId);
  expect(projectModelGroupSessionBinding(params)?.currentAccountId).toBe('recorded');
});

it('goes on with credits that the local Codex usage shows once every source is out of quota', async () => {
  const now = Date.now();
  host.route = { ...route, strategy: 'order' };
  const spent = (providerId: string, resetInMs: number, credits: number | null): MenubarSubscriptionInput => ({
    kind: 'subscription', id: providerId, providerId,
    family: 'codex', brand: 'Codex', logoSvg: '', account: null, plan: null,
    windows: [{ kind: 'period', label: null, usedPercent: 100, resetsAtMs: now + resetInMs, windowMinutes: 10_080 }],
    credits, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
  });
  const setQuota = (inputs: MenubarSubscriptionInput[]) => {
    host.quotaSources = inputs;
  };
  const request = { selection: { type: 'route', id: route.id }, dryRun: true } as const;

  setQuota([spent(sources[0], 3_600_000, 32_884.07), spent(sources[1], 86_400_000, 0)]);
  expect(await resolver.resolve(request)).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] }, why: 'soonest' });

  host.route = { ...host.route, candidates: host.route.candidates.map(candidate =>
    candidate.providerId === sources[0] ? { ...candidate, allowCredits: true } : candidate) };
  expect(await resolver.resolve(request)).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] }, why: 'creditsFallback' });

  setQuota([spent(sources[0], 86_400_000, 0), spent(sources[1], 3_600_000, 0)]);
  expect(await resolver.resolve(request)).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] }, why: 'soonest' });
});

it.each([
  { balance: '250', allowCredits: true as const, localUsed: 100, remote: true },
  { balance: '250', allowCredits: undefined, localUsed: 100, remote: false },
  { balance: '0', allowCredits: true as const, localUsed: 100, remote: false },
  { balance: null, allowCredits: true as const, localUsed: 100, remote: false },
  { balance: '250', allowCredits: true as const, localUsed: 30, remote: false },
])('routes an exhausted own remote pool according to its balance and opt-in ($balance, $allowCredits, local used $localUsed%)', async ({ balance, allowCredits, localUsed, remote }) => {
  const now = Date.now();
  const agentDeviceId = 'mac-mini';
  const provider = {
    id: 'openai', name: 'Remote OpenAI', source: 'builtin', connected: true,
    auth: { method: 'oauth', native: 'codex' }, subscriptionAccountPool: 'openai',
    agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt-6', name: 'GPT-6' }] },
  } as unknown as ProviderView;
  host.locations = [{ agentDeviceId }];
  host.remoteViews.set(agentDeviceId, [provider]);
  host.route = { ...route, strategy: 'order', candidates: [
    { agentKind: 'codex', providerId: provider.id, model: 'gpt-6', agentDeviceId, allowCredits },
    route.candidates[0]!,
  ] };
  const accounts = subscriptionPoolRoutingAccounts(provider, {
    providerId: provider.id, kind: 'openai', configured: true, strategy: 'order', accounts: [{
      id: 'remote', directory: '', status: 'limited', running: 0, paused: false, weight: 1, limit: 4,
      usage: { codex: { buckets: { codex: {
        limitId: 'codex', limitName: null, updatedAt: now, primary: {
          usedPercent: 100, windowMinutes: 300, resetsAt: Math.floor((now + 3_600_000) / 1_000),
        }, secondary: null,
      } }, credits: balance === null ? null : { hasCredits: true, unlimited: false, balance } } },
    }],
  }, now);
  host.quotaRouting = { subscriptions: [{
    kind: 'subscription', id: sources[0], providerId: sources[0], family: 'codex',
    brand: 'Local OpenAI', logoSvg: '', account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null,
    windows: [{ kind: 'session', label: null, usedPercent: localUsed, resetsAtMs: now + 7_200_000, windowMinutes: 300 }],
    updatedAtMs: now,
  }], pools: [{ providerId: provider.id, deviceId: agentDeviceId, accounts }] };
  const result = await resolver.resolve({ selection: { type: 'route', id: route.id } });
  expect(result).toMatchObject(remote
    ? { outcome: 'routed', why: 'creditsFallback', route: { providerId: provider.id, agentDeviceId } }
    : { outcome: 'routed', route: { providerId: sources[0] }, trace: [expect.objectContaining({ state: 'skipped', why: 'limited' }), expect.anything()] });
});

it.each([
  ['bailian-personal', 'routing'], ['bailian-personal', 'display'],
  ['qianfan-personal', 'routing'], ['qianfan-personal', 'display'],
] as const)('does not route on %s display quota (%s)', async (family, snapshot) => {
  const now = Date.now();
  host.route = { ...route, strategy: 'order' };
  const source: MenubarSubscriptionInput = {
    kind: 'subscription', id: sources[0], providerId: sources[0],
    family, brand: family, logoSvg: '', account: null, plan: null,
    windows: [{ kind: 'period', label: null, usedPercent: 100, resetsAtMs: now + 86_400_000, windowMinutes: 43_200 }],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
  };
  const setQuota = (input: MenubarSubscriptionInput) => {
    host.quotaSources = [input];
    host.quotaRouting = snapshot === 'routing' ? { subscriptions: [input], pools: [] } : null;
  };
  const request = { selection: { type: 'route', id: route.id }, dryRun: true } as const;
  setQuota(source);
  expect(await resolver.resolve(request)).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });

  setQuota({ ...source, family: 'claude' });
  const result = await resolver.resolve(request);
  expect(result).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] } });
  expect(result.trace[0]).toMatchObject({ providerId: sources[0], state: 'skipped', why: 'limited' });
});

it('previews an idle source over an equally eligible source running a task', async () => {
  setSessionProvider('busy-task', sources[0]);
  host.activities.mockReturnValue([{ sessionId: 'busy-task', phase: 'running' }]);
  const request = { selection: { type: 'route', id: route.id }, dryRun: true } as const;

  expect(await resolver.resolve(request)).toMatchObject({
    outcome: 'routed', route: { providerId: sources[1] }, why: 'lessBusy',
  });
  expect(host.activities).toHaveBeenCalledTimes(1);

  host.activities.mockReturnValue([{ sessionId: 'busy-task', phase: 'completed' }]);
  expect(await resolver.resolve(request)).toMatchObject({
    outcome: 'routed', route: { providerId: sources[0] }, why: 'order',
  });
});

it('keeps flattened accounts independent and keeps a merged API key in reserve', async () => {
  host.accounts = [
    { id: 'paid', label: 'API Key', paused: false, usable: true, running: 0, apiConnectionId: 'test-api' },
    { id: 'default', label: 'First subscription', paused: false, usable: true, running: 1 },
    { id: 'second', label: 'Second subscription', paused: false, usable: true, running: 0 },
  ];
  host.route = {
    ...route,
    id: 'flat-load-test',
    parent: { id: 'source-route', name: 'OpenAI' },
    candidates: host.accounts.map(({ id: accountId }) => ({
      agentKind: 'codex', providerId: 'openai', accountId, model: 'gpt-6',
      ...(accountId === 'paid' ? { tier: 'fallback' as const } : {}),
    })),
  };
  const selection = { type: 'route', id: host.route.id } as const;

  const preview = await resolver.resolve({ selection, dryRun: true });
  expect(preview).toMatchObject({
    outcome: 'routed', route: { providerId: 'openai', accountId: 'second' }, why: 'lessBusy',
  });
  expect(preview.trace[0]).toMatchObject({ accountId: 'paid', state: 'standby', why: 'paygReserve' });
  expect(await resolver.resolve({ selection })).toMatchObject({ route: { accountId: 'second' } });

  host.accounts[1].running = 0;
  expect(await resolver.resolve({ selection, dryRun: true })).toMatchObject({ route: { accountId: 'default' } });
});

it('marks only local subscription accounts that still have credits, never a merged API key', async () => {
  host.accounts = [
    { id: 'paid', label: 'API Key', paused: false, usable: true, running: 0, apiConnectionId: 'test-api' },
    { id: 'default', label: 'First subscription', paused: false, usable: true, running: 0 },
    { id: 'second', label: 'Second subscription', paused: false, usable: true, running: 0 },
  ];
  host.creditAccounts = new Set(['openai:paid', 'openai:default']);
  host.route = {
    ...route,
    id: 'flat-credits-test',
    parent: { id: 'source-route', name: 'OpenAI' },
    candidates: host.accounts.map(({ id: accountId }) => ({
      agentKind: 'codex', providerId: 'openai', accountId, model: 'gpt-6', allowCredits: true,
    })),
  };
  const facts = await resolver.candidateFacts(host.route);
  expect(facts.map((fact) => fact.credits ?? false)).toEqual([false, true, false]);

  const whole: ModelGroupRoute = { ...route, id: 'whole-provider-credits',
    candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }] };
  expect((await resolver.candidateFacts(whole))[0].credits).toBeUndefined();
  whole.candidates[0].allowCredits = true;
  expect((await resolver.candidateFacts(whole))[0].credits).toBeUndefined();
  host.accounts = [host.accounts[1]];
  expect((await resolver.candidateFacts(whole))[0].credits).toBe(true);
});

it('skips cooling flat local accounts and treats credits-only custom-route pools as limited', async () => {
  host.accounts = [
    { id: 'default', label: 'First subscription', paused: false, usable: true, running: 0 },
    { id: 'second', label: 'Second subscription', paused: false, usable: true, running: 0 },
  ];
  host.coolingAccounts.add('openai:default');
  host.coolingAccountScopes.set('openai:default', { 'model:gpt-6': Date.now() + 3 * 3_600_000 });
  host.route = {
    ...route,
    id: 'flat-cooling-test',
    strategy: 'order',
    parent: { id: 'source-route', name: 'OpenAI' },
    candidates: [
      { agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6' },
      { agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6' },
    ],
  };
  const flatResolved = await resolver.resolve({ selection: { type: 'route', id: 'flat-cooling-test' }, dryRun: true });
  expect(flatResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'openai', accountId: 'second' } });
  expect(flatResolved.trace[0]).toMatchObject({ accountId: 'default', state: 'skipped', why: 'limited' });
  expect(flatResolved.trace[0]).toHaveProperty('limitedUntilMs');

  host.coolingAccountScopes.set('openai:default', { '': Date.now() + 2 * 60_000 });
  const failureResolved = await resolver.resolve({ selection: { type: 'route', id: 'flat-cooling-test' }, dryRun: true });
  expect(failureResolved.trace[0]).toMatchObject({ accountId: 'default', state: 'skipped', why: 'unavailable' });

  host.coolingAccountScopes.delete('openai:default');
  host.coolingAccounts.clear();
  host.poolScheduling.mockImplementation(async (_providerId: unknown, _model: unknown, opts?: unknown) => {
    const excludeCredits = Boolean(opts && typeof opts === 'object' && (opts as { excludeCreditsFallback?: boolean }).excludeCreditsFallback);
    return excludeCredits ? { accounts: 0, full: false } : { accounts: 2, full: false };
  });
  host.route = {
    ...route,
    id: 'custom-pool-plan-only',
    strategy: 'order',
    candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6' },
      { agentKind: 'codex', providerId: 'second-source', model: 'gpt-6' },
    ],
  };
  const customResolved = await resolver.resolve({ selection: { type: 'route', id: 'custom-pool-plan-only' }, dryRun: true });
  expect(customResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(host.poolScheduling).toHaveBeenCalledWith('openai', 'gpt-6', expect.objectContaining({ agent: 'codex', excludeCreditsFallback: true }));
});

it('routes by the plugin window model IDs and applies shared windows to every model', async () => {
  const models = ['claude', 'gpt', 'gemini'];
  const engine: PluginEngineView = {
    key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: models.map(id => ({ id, displayName: 'Custom name' })),
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  host.engines = [engine];
  host.route = {
    ...route, strategy: 'headroom',
    candidates: [
      ...models.map(model => ({ agentKind: 'acp' as const, providerId: engine.providerId, model })),
      route.candidates[0],
    ],
  };
  const now = Date.now();
  const resetsAt = now + 86_400_000;
  const windows = [
    { label: '5h', remainingPercent: 98, resetsAt, models: ['gemini'] },
    { label: 'Weekly', remainingPercent: 90, resetsAt, models: ['gemini'] },
    { label: 'Weekly', remainingPercent: 0, resetsAt, models: ['claude', 'gpt'] },
    { label: 'Unused', remainingPercent: 0, resetsAt, models: [] },
  ];
  host.quotaSources = [pluginEngineSource(engine, { updatedAt: now, windows }, now)];
  const selection = { type: 'route', id: route.id } as const;
  const first = await resolver.resolve({ selection });
  expect(first).toMatchObject({ outcome: 'routed', route: { providerId: engine.providerId, model: 'gemini' } });
  expect(first.trace.slice(0, 3)).toMatchObject([
    { model: 'claude', why: 'limited' }, { model: 'gpt', why: 'limited' },
    { model: 'gemini', state: 'picked', quota: { usedPercent: 10 } },
  ]);

  host.quotaSources = [pluginEngineSource(engine, {
    updatedAt: now, windows: [...windows, { label: 'Shared', remainingPercent: 0, resetsAt }],
  }, now)];
  const shared = await resolver.resolve({ selection });
  expect(shared).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(shared.trace.slice(0, 3).map(row => row.why)).toEqual(['limited', 'limited', 'limited']);
});

it('keeps resolved empty scopes excluded after the only nonempty model window expires', async () => {
  const engine: PluginEngineView = {
    key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: [{ id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  host.engines = [engine];
  host.route = {
    ...route, strategy: 'order',
    candidates: [{ agentKind: 'acp', providerId: engine.providerId, model: 'claude-opus-4-7' }, route.candidates[0]!],
  };
  const now = Date.now();
  const windows = [
    { label: 'Gemini models · 5h', remainingPercent: 80, resetsAt: now - 1, windowMinutes: 300, models: ['gemini-4-neon'] },
    { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 86_400_000, windowMinutes: 10_080, models: [] },
  ];
  host.quotaSources = [pluginEngineSource(engine, { updatedAt: now, windows }, now)];
  const resolved = await resolver.resolve({ selection: { type: 'route', id: route.id } });
  expect(resolved).toMatchObject({ outcome: 'routed', route: { providerId: engine.providerId, model: 'claude-opus-4-7' } });
  expect(resolved.trace[0]).toMatchObject({ state: 'picked' });
});

it('falls back to group labels when every ACP plugin window has an empty models array', async () => {
  const models = ['claude-opus-4-7', 'gemini-4-neon'];
  const engine: PluginEngineView = {
    key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: models.map(id => ({ id, displayName: id })),
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  host.engines = [engine];
  host.route = {
    ...route, strategy: 'headroom',
    candidates: [
      ...models.map(model => ({ agentKind: 'acp' as const, providerId: engine.providerId, model })),
      route.candidates[0],
    ],
  };
  const now = Date.now();
  const resetsAt = now + 86_400_000;
  const windows = [
    { label: 'Gemini models · 5h', remainingPercent: 95, resetsAt, windowMinutes: 300, models: [] },
    { label: 'Gemini models · weekly', remainingPercent: 80, resetsAt, windowMinutes: 10_080, models: [] },
    { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080, models: [] },
    { label: 'Unused', remainingPercent: 0, resetsAt, windowMinutes: 300, models: [] },
  ];
  host.quotaSources = [pluginEngineSource(engine, { updatedAt: now, windows }, now)];
  const resolved = await resolver.resolve({ selection: { type: 'route', id: route.id } });
  expect(resolved).toMatchObject({ outcome: 'routed', route: { providerId: engine.providerId, model: 'gemini-4-neon' } });
  expect(resolved.trace.slice(0, 2)).toMatchObject([
    { model: 'claude-opus-4-7', why: 'limited' },
    { model: 'gemini-4-neon', state: 'picked', quota: { usedPercent: 20 } },
  ]);
});

it('skips exhausted, cooling, paused, or signed-out remote pools in recovery switchOffer and refreshes stale remote quota', async () => {
  const now = Date.now();
  const resetsAtMs = now + 86_400_000;
  const anthropicView = {
    id: 'anthropic', name: 'Anthropic', source: 'user', connected: true,
    agents: ['claude-code'], routing: { 'claude-code': { enabled: true } },
    models: { 'claude-code': [{ id: 'claude-fable-5-2', name: 'Fable 5.2', defaultEnabled: true }] },
  } as unknown as ProviderView;
  host.extraLocalProviders = [anthropicView];
  host.locations = [{ agentDeviceId: 'mac-mini' }];
  host.remoteViews.set('mac-mini', [anthropicView]);
  host.route = {
    id: 'auto-anthropic',
    name: 'Auto',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2', agentDeviceId: 'mac-mini' },
    ],
  };
  host.binding = {
    selection: { type: 'route', id: 'auto-anthropic' },
    pickedKey: modelGroupCandidateKey({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2' }),
    at: now,
  };
  host.sessionRow = {
    source: 'desktop',
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-fable-5-2',
  };

  host.quotaLatest = { builtAtMs: now - 10_000, stale: false, input: { sources: [] } };
  host.remoteStale = true;
  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: 'anthropic',
      accounts: [
        { id: 'a1', paused: false, status: 'ready', windows: [{ kind: 'week', label: null, usedPercent: 100, resetsAtMs, windowMinutes: 10_080 }] },
        { id: 'a2', paused: false, status: 'ready', windows: [{ kind: 'week', label: null, usedPercent: 10, resetsAtMs, windowMinutes: 10_080 }] },
      ],
    }],
  };
  const positive = await readModelGroupRecoveryOffer('s1');
  expect(positive).toMatchObject({ agentDeviceId: 'mac-mini', providerId: 'anthropic', model: 'claude-fable-5-2' });
  expect(host.quotaFreshSpy).toHaveBeenCalledWith(2_000, { maxRemoteAgeMs: 60_000, maxBuildAgeMs: 5_000 });

  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: 'anthropic',
      accounts: [
        { id: 'a1', paused: true, status: 'ready', windows: [] },
        { id: 'a2', paused: false, status: 'signed-out', windows: [] },
      ],
    }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toBeNull();

  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: 'anthropic',
      accounts: [
        { id: 'a1', paused: false, status: 'ready', windows: [{ kind: 'week', label: null, usedPercent: 100, resetsAtMs, windowMinutes: 10_080 }] },
        { id: 'a2', paused: true, status: 'ready', windows: [] },
      ],
    }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toBeNull();

  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: 'anthropic',
      accounts: [
        { id: 'a1', paused: false, status: 'ready', windows: [], coolingScopes: { '': now + 3_600_000 } },
      ],
    }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toBeNull();

  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: 'anthropic',
      accounts: [
        { id: 'a1', paused: false, status: 'limited', windows: [] },
      ],
    }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toBeNull();

  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini', providerId: 'anthropic',
      accounts: [{
        id: 'a1', paused: false, status: 'limited',
        windows: [{ kind: 'week', label: null, usedPercent: 100, resetsAtMs: now - 1_000, windowMinutes: 10_080 }],
      }],
    }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toMatchObject({ agentDeviceId: 'mac-mini', providerId: 'anthropic' });

  host.quotaSources = [];
  host.quotaRouting = {
    subscriptions: [{
      kind: 'subscription',
      id: 'remote:mac-mini:anthropic',
      providerId: 'anthropic',
      family: 'claude',
      brand: 'Claude',
      logoSvg: '',
      account: 'same@example.com',
      plan: 'Max',
      windows: [{ kind: 'week', label: null, usedPercent: 100, resetsAtMs, windowMinutes: 10_080 }],
      credits: null,
      creditsUnlimited: false,
      prepaidUsd: null,
      updatedAtMs: now,
      device: { id: 'mac-mini', name: 'Mac mini' },
    }],
    pools: [],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toBeNull();

  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: 'anthropic',
      accounts: [
        { id: 'sub', paused: false, status: 'ready', windows: [{ kind: 'week', label: null, usedPercent: 100, resetsAtMs, windowMinutes: 10_080 }] },
        { id: 'api', paused: false, status: 'ready', windows: [], payAsYouGo: true },
      ],
    }],
  };
  host.route = {
    id: 'auto-payg-remote',
    name: 'Auto',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2', agentDeviceId: 'mac-mini', tier: 'fallback' },
      { agentKind: 'codex', providerId: 'first-source', model: 'gpt-6' },
    ],
  };
  const paygResolved = await resolver.resolve({ selection: { type: 'route', id: 'auto-payg-remote' }, dryRun: true });
  expect(paygResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'first-source' } });
  expect(paygResolved.trace[0]).toMatchObject({ agentDeviceId: 'mac-mini', state: 'standby', why: 'paygReserve' });

  const remoteAgy: PluginEngineView = {
    key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, remoteUse: { supported: true, enabled: true },
    models: [{ id: 'claude', displayName: 'Claude' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  host.remotePluginEngines.set('mac-mini', [remoteAgy]);
  host.route = {
    id: 'auto-acp-remote',
    name: 'Auto',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2' },
      { agentKind: 'acp', providerId: remoteAgy.providerId, model: 'claude', agentDeviceId: 'mac-mini' },
    ],
  };
  host.binding = {
    selection: { type: 'route', id: 'auto-acp-remote' },
    pickedKey: modelGroupCandidateKey({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2' }),
    at: now,
  };
  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: remoteAgy.providerId,
      accounts: [{
        id: 'p1', paused: false, status: 'ready',
        windows: [{ kind: 'week', label: 'Weekly', models: ['claude'], usedPercent: 20, resetsAtMs, windowMinutes: 10_080 }],
      }],
    }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toMatchObject({
    agentDeviceId: 'mac-mini', providerId: remoteAgy.providerId, model: 'claude',
  });
  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: remoteAgy.providerId,
      accounts: [{
        id: 'p1', paused: false, status: 'ready',
        windows: [{ kind: 'week', label: 'Weekly', models: ['claude'], usedPercent: 100, resetsAtMs, windowMinutes: 10_080 }],
      }],
    }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toBeNull();
  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId: 'mac-mini',
      providerId: remoteAgy.providerId,
      accounts: [{
        id: 'p1', paused: false, status: 'limited', windows: [], coolingScopes: { '': now - 1_000, 'model:claude': now + 3_600_000 },
      }],
    }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toBeNull();
  const [remotePool] = host.quotaRouting.pools;
  host.quotaRouting = {
    subscriptions: [],
    pools: [{ ...remotePool, accounts: [{ ...remotePool.accounts[0], coolingScopes: { '': now - 1_000 } }] }],
  };
  expect(await readModelGroupRecoveryOffer('s1')).toMatchObject({ agentDeviceId: 'mac-mini', providerId: remoteAgy.providerId });
});

it.each([
  { name: 'legacy Antigravity pools', antigravity: true, windows: [
    { label: 'Gemini Models · weekly', remainingPercent: 80, windowMinutes: 10_080 },
    { label: 'Claude and GPT models · weekly', remainingPercent: 0, windowMinutes: 10_080 },
  ], status: 'limited', expected: ['picked', 'skipped'] },
  { name: 'ordinary plugin account-wide caps', antigravity: false, windows: [
    { label: 'Requests · weekly', remainingPercent: 0, windowMinutes: 10_080 },
    { label: 'Tokens · 5h', remainingPercent: 80, windowMinutes: 300 },
  ], status: 'limited', expected: ['skipped', 'skipped'] },
  { name: 'Antigravity with a true account-wide cap', antigravity: true, windows: [
    { label: 'Requests · weekly', remainingPercent: 0, windowMinutes: 10_080 },
    { label: 'Gemini Models · weekly', remainingPercent: 80, windowMinutes: 10_080 },
  ], status: 'limited', expected: ['skipped', 'skipped'] },
  { name: 'explicit scopes and unexplained account-wide limit', antigravity: true, windows: [
    { label: 'Weekly', remainingPercent: 80, windowMinutes: 10_080, models: ['gemini'] },
    { label: 'Weekly', remainingPercent: 0, windowMinutes: 10_080, models: ['claude'] },
  ], status: 'limited', expected: ['skipped', 'skipped'] },
  { name: 'explicit scopes with ready account', antigravity: true, windows: [
    { label: 'Weekly', remainingPercent: 80, windowMinutes: 10_080, models: ['gemini'] },
    { label: 'Weekly', remainingPercent: 0, windowMinutes: 10_080, models: ['claude'] },
  ], status: 'ready', expected: ['picked', 'skipped'] },
] as const)('honors per-model remote quota and account health: $name', async ({ antigravity, windows, status, expected }) => {
  const engine: PluginEngineView = {
    key: 'test-plugin:engine', providerId: 'acp-plugin:test-plugin:engine', ghostId: 'test-plugin', harnessId: 'engine',
    name: antigravity ? 'Antigravity' : 'Test engine',
    availability: { state: 'available' }, remoteUse: { supported: true, enabled: true },
    models: [{ id: 'gemini', displayName: 'Gemini' }, { id: 'claude', displayName: 'Claude' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  const deviceId = 'mac-mini';
  const now = Date.now();
  const projected = pluginEngineSource(engine, {
    updatedAt: now,
    windows: windows.map(window => ({
      label: window.label,
      remainingPercent: window.remainingPercent,
      windowMinutes: window.windowMinutes,
      resetsAt: now + 86_400_000,
      ...('models' in window ? { models: [...window.models] } : {}),
    })),
  }, now, deviceId);
  host.locations = [{ agentDeviceId: deviceId }];
  host.remotePluginEngines.set(deviceId, [engine]);
  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      deviceId, providerId: engine.providerId,
      accounts: [{ id: 'p1', paused: false, status, windows: projected.windows }],
    }],
  };
  for (const [index, model] of ['gemini', 'claude'].entries()) {
    host.route = {
      ...route, strategy: 'order',
      candidates: [{ agentKind: 'acp', providerId: engine.providerId, model, agentDeviceId: deviceId }, route.candidates[0]],
    };
    const resolved = await resolver.resolve({ selection: { type: 'route', id: route.id }, dryRun: true });
    expect(resolved.trace[0]).toMatchObject(expected[index] === 'skipped'
      ? { state: 'skipped', why: 'limited' }
      : { state: 'picked' });
  }
});

it('routes to a provider computer group with a healthy remote member even when the local subscription is paused', async () => {
  host.accounts = [{ id: 'default', label: 'Primary', paused: true, usable: false, running: 0 }];
  const member: ProviderGroupMember = {
    kind: 'device', key: 'device:mac-mini:openai', agentDeviceId: 'mac-mini', providerId: 'openai',
    limit: 1, weight: 1, paused: false,
  };
  host.openAiGroup = { strategy: 'order', autoSwitch: true, members: [member] };
  host.providerGroupPick.mockResolvedValue({
    kind: 'member', label: 'Mac mini', resolved: [], member,
    facts: { key: member.key, usable: true, paused: false, running: 0, limit: 1, weight: 1 },
  });
  host.route = {
    ...route, id: 'computer-group', strategy: 'order',
    candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }, route.candidates[0]],
  };
  expect(await resolver.resolve({ selection: { type: 'route', id: host.route.id }, dryRun: true }))
    .toMatchObject({ outcome: 'routed', route: { providerId: 'openai' } });
});

it('prepares a new child on the backup after the source cooldown expires while the matching account is limited', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const scope = 'load-test-owner';
  const primary = { agentKind: 'codex', providerId: 'openai', model: 'gpt-6' } as const;
  const backup = { ...primary, providerId: 'second-source' };
  const reserve = { ...primary, providerId: 'first-source' };
  const primaryAccount = { ...primary, accountId: 'default' };
  host.route = { ...route, id: 'child-account-cooling', strategy: 'order', candidates: [primary, backup, reserve] };
  host.accounts = [{ id: 'default', label: 'Primary', paused: false, usable: true, running: 0 }];
  const start = createModelGroupSessionStart({
    resolve: resolver.resolve, commit: resolver.commit, bind: vi.fn(), writeNote: vi.fn(),
    t: key => key, locale: () => 'en', locationName: id => id, now: Date.now, createToken: () => 'child',
  });
  const prepare = () => start.prepare('child-account-cooling', { keptModelName: 'gpt-6', throwOnResolveError: true });

  try {
    expect((await prepare())?.route).toMatchObject(primary);
    recordRouteSourceFailure(scope, primaryAccount, 'connection', { now });
    host.coolingAccounts.add('openai:default');
    host.coolingAccountScopes.set('openai:default', { 'model:gpt-6': now + 60 * 60_000 });
    clock.mockReturnValue(now + 120_000);
    expect(routeSourceCooldownUntil(scope, primaryAccount, Date.now())).toBeNull();
    expect((await prepare())?.route).toMatchObject(backup);
  } finally {
    clock.mockRestore();
    clearRouteSourceFailure(scope, primaryAccount);
  }
});

it('skips single-account local pools when cooling, live-cached exhausted, empty, or plugin pool limited/unavailable', async () => {
  const now = Date.now();
  const resetsAtSec = Math.floor((now + 86_400_000) / 1000);
  const resetsAtMs = now + 86_400_000;
  host.accounts = [{ id: 'default', label: 'Primary', paused: false, usable: true, running: 0 }];
  host.route = {
    id: 'single-local-pool',
    name: 'Auto',
    strategy: 'order',
    candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6' },
      { agentKind: 'codex', providerId: 'second-source', model: 'gpt-6' },
    ],
  };

  host.coolingAccounts.add('openai:default');
  host.coolingAccountScopes.set('openai:default', { '': now + 3_600_000 });
  const coolingResolved = await resolver.resolve({ selection: { type: 'route', id: 'single-local-pool' }, dryRun: true });
  expect(coolingResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(coolingResolved.trace[0]).toMatchObject({ providerId: 'openai', state: 'skipped', why: 'limited', limitedUntilMs: now + 3_600_000 });

  host.coolingAccounts.clear();
  host.coolingAccountScopes.clear();
  host.quotaRouting = {
    subscriptions: [],
    pools: [{
      providerId: 'openai',
      accounts: [{ id: 'default', paused: false, status: 'ready', windows: [{ kind: 'session', label: null, usedPercent: 20, resetsAtMs, windowMinutes: 300 }] }],
    }],
  };
  host.cachedPoolUsage.set('openai:default', {
    codex: {
      buckets: {
        codex: {
          limitId: 'codex',
          limitName: null,
          updatedAt: now,
          primary: { usedPercent: 100, windowMinutes: 300, resetsAt: resetsAtSec },
          secondary: null,
        },
      },
      credits: null,
    },
  });
  const liveOverrideResolved = await resolver.resolve({ selection: { type: 'route', id: 'single-local-pool' }, dryRun: true });
  expect(liveOverrideResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(liveOverrideResolved.trace[0]).toMatchObject({ providerId: 'openai', state: 'skipped', why: 'limited' });

  host.quotaColdNull = true;
  const coldResolved = await resolver.resolve({ selection: { type: 'route', id: 'single-local-pool' }, dryRun: true });
  expect(coldResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(coldResolved.trace[0]).toMatchObject({ providerId: 'openai', state: 'skipped', why: 'limited' });

  host.quotaColdNull = false;
  host.cachedPoolUsage.clear();
  host.accounts = [];
  const emptyPoolResolved = await resolver.resolve({ selection: { type: 'route', id: 'single-local-pool' }, dryRun: true });
  expect(emptyPoolResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(emptyPoolResolved.trace[0]).toMatchObject({ providerId: 'openai', state: 'skipped', why: 'unavailable' });

  const engine: PluginEngineView = {
    key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: [{ id: 'claude', displayName: 'Claude' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  host.engines = [engine];
  host.route = {
    id: 'single-plugin-pool',
    name: 'Auto',
    strategy: 'order',
    candidates: [
      { agentKind: 'acp', providerId: engine.providerId, model: 'claude' },
      { agentKind: 'codex', providerId: 'second-source', model: 'gpt-6' },
    ],
  };
  host.pluginPoolSources.set(engine.providerId, [{
    id: 'a1', label: 'A1', paused: false, usable: false, admissible: true, running: 0,
    usage: { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 0, resetsAt: resetsAtMs, models: ['claude'] }] },
  }]);
  const pluginLimited = await resolver.resolve({ selection: { type: 'route', id: 'single-plugin-pool' }, dryRun: true });
  expect(pluginLimited).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(pluginLimited.trace[0]).toMatchObject({ providerId: engine.providerId, state: 'skipped', why: 'limited', limitedUntilMs: resetsAtMs });

  host.pluginPoolSources.set(engine.providerId, [{ id: 'a1', label: 'A1', paused: false, usable: false, admissible: false, running: 0 }]);
  const pluginUnavailable = await resolver.resolve({ selection: { type: 'route', id: 'single-plugin-pool' }, dryRun: true });
  expect(pluginUnavailable).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(pluginUnavailable.trace[0]).toMatchObject({ providerId: engine.providerId, state: 'skipped', why: 'unavailable' });
});

it.each([
  { source: 'account pool', windowsTruncated: undefined, expected: 'second-source' },
  { source: 'account pool', windowsTruncated: true as const, expected: 'acp-plugin:agy:agy' },
  { source: 'single account', windowsTruncated: undefined, expected: 'second-source' },
  { source: 'single account', windowsTruncated: true as const, expected: 'acp-plugin:agy:agy' },
])('routes on $source usage only when the report is complete (shortened $windowsTruncated)', async ({ source, windowsTruncated, expected }) => {
  const now = Date.now();
  const resetsAt = now + 3_600_000;
  const providerId = 'acp-plugin:agy:agy';
  host.engines = [{
    key: 'agy:agy', providerId, ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  }];
  host.route = {
    id: 'shortened-usage', name: 'Auto', strategy: 'order',
    candidates: [
      { agentKind: 'acp', providerId, model: 'gemini-4-neon' },
      { agentKind: 'codex', providerId: 'second-source', model: 'gpt-6' },
    ],
  };
  if (source === 'account pool') {
    host.pluginPoolSources.set(providerId, [{
      id: 'a1', label: 'A1', paused: false, usable: true, admissible: true, running: 0,
      usage: { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 0, resetsAt }], windowsTruncated },
    }]);
  } else {
    host.quotaSources = [{
      kind: 'subscription', id: providerId, providerId, family: 'plugin', logoSvg: '', brand: 'Antigravity',
      account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now, windowsTruncated,
      windows: [{ kind: 'week', label: 'Weekly', usedPercent: 100, resetsAtMs: resetsAt, windowMinutes: 10_080 }],
    }];
  }
  const resolved = await resolver.resolve({ selection: { type: 'route', id: host.route.id }, dryRun: true });
  expect(resolved).toMatchObject({ outcome: 'routed', route: { providerId: expected } });
});

it('skips unflattened local plugin engines whose account pool has no usable account while keeping non-pooled engines', async () => {
  const pooledEngine: PluginEngineView = {
    key: 'agy:agy',
    providerId: 'acp-plugin:agy:agy',
    ghostId: 'agy',
    harnessId: 'agy',
    name: 'Antigravity-HH',
    availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    accounts: { methods: [{ id: 'oauth', label: 'Google', kind: 'browser' }] },
    permissionModes: [],
    defaultPermissionMode: 'ask',
  };
  const legacyEngine: PluginEngineView = {
    key: 'legacy:acp',
    providerId: 'acp-plugin:legacy:acp',
    ghostId: 'legacy',
    harnessId: 'acp',
    name: 'Legacy ACP',
    availability: { state: 'available' },
    models: [{ id: 'legacy-1', displayName: 'Legacy 1' }],
    permissionModes: [],
    defaultPermissionMode: 'ask',
  };
  host.engines = [pooledEngine, legacyEngine];
  host.route = {
    ...route,
    id: 'unflattened-plugin-pool',
    strategy: 'order',
    candidates: [
      { agentKind: 'acp', providerId: pooledEngine.providerId, model: 'gemini-4-neon' },
      { agentKind: 'acp', providerId: pooledEngine.providerId, model: 'gemini-4-neon', effort: 'medium' },
      { agentKind: 'acp', providerId: legacyEngine.providerId, model: 'legacy-1' },
      { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
    ],
  };
  const selection = { type: 'route', id: 'unflattened-plugin-pool' } as const;

  host.pluginPoolSources.set(pooledEngine.providerId, [
    { id: 'default', label: 'hh@example.test', paused: true, usable: false, running: 0 },
  ]);
  host.pluginPoolSources.set(legacyEngine.providerId, null);
  host.pluginPoolReads = 0;
  const skippedPaused = await resolver.resolve({ selection, dryRun: true });
  expect(skippedPaused).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'acp', providerId: legacyEngine.providerId, model: 'legacy-1' },
  });
  expect(skippedPaused.trace.slice(0, 2)).toMatchObject([
    { providerId: pooledEngine.providerId, state: 'skipped', why: 'unavailable' },
    { providerId: pooledEngine.providerId, state: 'skipped', why: 'unavailable' },
  ]);
  expect(host.pluginPoolReads).toBe(2);

  host.pluginPoolSources.set(pooledEngine.providerId, []);
  const skippedEmpty = await resolver.resolve({ selection, dryRun: true });
  expect(skippedEmpty).toMatchObject({
    outcome: 'routed',
    route: { providerId: legacyEngine.providerId },
  });

  host.pluginPoolSources.set(pooledEngine.providerId, [
    { id: 'default', label: '', paused: false, usable: true, running: 0 },
  ]);
  const recovered = await resolver.resolve({ selection, dryRun: true });
  expect(recovered).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'acp', providerId: pooledEngine.providerId, model: 'gemini-4-neon' },
  });
});

it('rechecks a partial ACP catalog before evaluating model group candidates and ignores a slow fallback', async () => {
  const providerId = 'acp-plugin:dynamic:acp';
  const engine: PluginEngineView = {
    key: 'dynamic:acp', providerId, ghostId: 'dynamic', harnessId: 'acp', name: 'Dynamic',
    availability: { state: 'available' }, models: [{ id: 'other', displayName: 'Other' }],
    accounts: { methods: [{ id: 'oauth', label: 'OAuth', kind: 'browser' }] },
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  const target = { agentKind: 'acp', providerId, model: 'extra' } as const;
  const fallback = route.candidates[0];
  const selection = { type: 'route', id: route.id } as const;
  const extra = { id: 'extra', displayName: 'Extra' };
  host.engines = [engine];
  host.route = { ...route, strategy: 'order', candidates: [target, fallback] };
  host.refreshModels.mockImplementationOnce(async () => {
    host.engines = [{ ...engine, models: [...engine.models, extra] }];
  });
  expect(await resolver.resolve({ selection })).toMatchObject({ outcome: 'routed', route: target });
  host.refreshModels.mockImplementationOnce(async () => {
    host.engines = [{ ...engine, defaultModelAllowed: false, disabledModels: [extra] }];
  });
  expect((await resolver.candidateFacts(host.route))[0].available).toBe(false);
  host.route = { ...host.route, candidates: [fallback, target] };
  host.refreshModels.mockReturnValueOnce(new Promise<void>(() => {}));
  vi.useFakeTimers();
  try {
    expect(await resolver.resolve({ selection })).toMatchObject({ outcome: 'routed', route: fallback });
  } finally {
    vi.useRealTimers();
  }
  const { readRemotePluginEngines } = await import('../../remote-agent/controller/deviceCatalog.desktop.js');
  const agentDeviceId = 'remote-engine';
  host.locations = [{ agentDeviceId }];
  host.remotePluginEngines.set(agentDeviceId, [{ ...engine, models: [extra], remoteUse: { supported: true, enabled: true } }]);
  host.route = { ...host.route, candidates: [{ ...target, agentDeviceId }] };
  expect(await resolver.resolve({ selection })).toMatchObject({ outcome: 'routed', route: { ...target, agentDeviceId } });
  expect(readRemotePluginEngines).toHaveBeenCalledWith(agentDeviceId, { catalog: true, forAdmission: true });
});

it('does not let a slow tail cold ACP candidate block a ready primary, while still waiting when only slow cold ACP candidates can serve the route', async () => {
  const slowEngine: PluginEngineView = {
    key: 'slow:acp',
    providerId: 'acp-plugin:slow:acp',
    ghostId: 'slow',
    harnessId: 'acp',
    name: 'Slow ACP',
    availability: { state: 'available' },
    models: [{ id: 'slow-model', displayName: 'Slow Model' }],
    accounts: { methods: [{ id: 'oauth', label: 'OAuth', kind: 'browser' }] },
    permissionModes: [],
    defaultPermissionMode: 'ask',
  };
  host.engines = [slowEngine];
  const probeCalls: Array<{ mode?: string; accountId?: string }> = [];
  let finishSlowWait!: (res: { available: boolean; pending: boolean }) => void;
  host.pluginProbeOverride = async (_providerId, _model, accountId, options) => {
    probeCalls.push({ mode: options?.mode, accountId });
    if (accountId === 'cooling-slot') return { available: false, pending: false };
    if (options?.mode === 'cached') return { available: false, pending: true };
    if (options?.mode === 'budget') return { available: false, pending: true };
    return new Promise((resolve) => { finishSlowWait = resolve; });
  };
  try {
    host.route = {
      ...route,
      id: 'fast-first-slow-tail',
      strategy: 'order',
      candidates: [
        { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
        { agentKind: 'acp', providerId: slowEngine.providerId, model: 'slow-model' },
      ],
    };
    const fastPicked = await resolver.resolve({ selection: { type: 'route', id: 'fast-first-slow-tail' } });
    expect(fastPicked).toMatchObject({
      outcome: 'routed',
      route: { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
    });
    expect(probeCalls).toEqual([{ mode: 'cached', accountId: undefined }]);

    probeCalls.length = 0;
    host.route = {
      ...route,
      id: 'pinned-cooling-fallback',
      strategy: 'order',
      candidates: [
        { agentKind: 'acp', providerId: slowEngine.providerId, model: 'slow-model', accountId: 'cooling-slot' },
        { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
      ],
    };
    const coolingFallback = await resolver.resolve({ selection: { type: 'route', id: 'pinned-cooling-fallback' } });
    expect(coolingFallback).toMatchObject({
      outcome: 'routed',
      route: { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
    });

    probeCalls.length = 0;
    host.pluginProbeOverride = async (_providerId, _model, accountId, options) => {
      probeCalls.push({ mode: options?.mode, accountId });
      if (options?.mode === 'cached') return { available: false, pending: true };
      if (options?.mode === 'budget') {
        return {
          available: false,
          pending: true,
          wait: () => new Promise<boolean>((resolve) => {
            finishSlowWait = (res) => resolve(res.available);
          }),
        };
      }
      return { available: false, pending: false };
    };
    host.route = {
      ...route,
      id: 'only-slow-acp',
      strategy: 'order',
      candidates: [
        { agentKind: 'acp', providerId: slowEngine.providerId, model: 'slow-model' },
      ],
    };
    const pendingResolve = resolver.resolve({ selection: { type: 'route', id: 'only-slow-acp' } });
    await vi.waitFor(() => expect(typeof finishSlowWait).toBe('function'));
    finishSlowWait({ available: true, pending: false });
    await expect(pendingResolve).resolves.toMatchObject({
      outcome: 'routed',
      route: { agentKind: 'acp', providerId: slowEngine.providerId, model: 'slow-model' },
    });
    expect(probeCalls.map((c) => c.mode)).toEqual(['cached', 'budget']);

    let bWarm = false;
    probeCalls.length = 0;
    host.pluginProbeOverride = async (_providerId, _model, accountId, options) => {
      probeCalls.push({ mode: options?.mode, accountId });
      if (bWarm) return { available: true, pending: false };
      if (options?.mode === 'cached') return { available: false, pending: true };
      bWarm = true;
      return { available: true, pending: false };
    };
    host.route = {
      ...route,
      id: 'weighted-cold-acp-not-starved',
      strategy: 'weighted',
      candidates: [
        { agentKind: 'codex', providerId: sources[0], model: 'gpt-6', weight: 3 },
        { agentKind: 'acp', providerId: slowEngine.providerId, model: 'slow-model', weight: 1 },
      ],
    };
    const pickedProviders: string[] = [];
    for (let turn = 0; turn < 4; turn += 1) {
      const res = await resolver.resolve({
        selection: { type: 'route', id: 'weighted-cold-acp-not-starved' },
      });
      expect(res.outcome).toBe('routed');
      if (res.outcome === 'routed') {
        pickedProviders.push(res.route.providerId);
        if (res.decisionId) resolver.commit(res.decisionId);
      }
    }
    expect(pickedProviders.filter((id) => id === sources[0])).toHaveLength(3);
    expect(pickedProviders.filter((id) => id === slowEngine.providerId)).toHaveLength(1);

    let waitCalled = false;
    host.pluginProbeOverride = async (_providerId, _model, _accountId, options) => {
      if (options?.mode === 'cached') return { available: false, pending: true };
      if (options?.mode === 'budget') {
        return {
          available: false,
          pending: true,
          wait: async () => {
            waitCalled = true;
            return true;
          },
        };
      }
      waitCalled = true;
      return { available: true, pending: false };
    };
    const factsResult = await resolver.candidateFacts({
      ...route,
      id: 'candidate-facts-bounded',
      strategy: 'order',
      candidates: [
        { agentKind: 'acp', providerId: slowEngine.providerId, model: 'slow-model' },
        { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
      ],
    });
    expect(waitCalled).toBe(false);
    expect(factsResult.map((f) => f.available)).toEqual([false, true]);

    host.route = {
      ...route, id: 'primary-probe', strategy: 'expiring',
      candidates: [
        { agentKind: 'acp', providerId: slowEngine.providerId, model: 'slow-model' },
        { agentKind: 'codex', providerId: sources[0], model: 'gpt-6', tier: 'secondary' },
      ],
    };
    const selection = { type: 'route', id: host.route.id } as const;
    expect(await resolver.resolve({ selection, dryRun: true })).toMatchObject({ route: { providerId: sources[0] } });
    expect(waitCalled).toBe(false);
    expect(await resolver.resolve({ selection })).toMatchObject({ route: { providerId: slowEngine.providerId } });
    expect(waitCalled).toBe(true);
  } finally {
    host.pluginProbeOverride = null;
  }
});

it('does not pin unavailable inner provider-group probes and invalidates cache on provider-group changes', async () => {
  host.providerGroups.add(sources[0]);
  const member: ProviderGroupMember = {
    kind: 'device', key: 'device:mac-mini:first-source', agentDeviceId: 'mac-mini', providerId: sources[0],
    limit: 1, weight: 1, paused: false,
  };
  host.route = {
    ...route,
    id: 'inner-group-cache-recovery',
    strategy: 'order',
    candidates: [
      { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
      { agentKind: 'codex', providerId: sources[1], model: 'gpt-6' },
    ],
  };
  const selection = { type: 'route', id: 'inner-group-cache-recovery' } as const;

  host.providerGroupPick.mockResolvedValueOnce({ kind: 'unavailable', resolved: [] });
  const whileUnavailable = await resolver.resolve({ selection, dryRun: true });
  expect(whileUnavailable).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] } });
  expect(whileUnavailable.trace[0]).toMatchObject({ providerId: sources[0], state: 'skipped', why: 'limited' });

  host.providerGroupPick.mockResolvedValueOnce({ kind: 'member', member, label: 'Mac mini', resolved: [] });
  const afterRecovery = await resolver.resolve({ selection, dryRun: true });
  expect(afterRecovery).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(2);

  const cachedHealthy = await resolver.resolve({ selection, dryRun: true });
  expect(cachedHealthy).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(2);

  for (const listener of host.providerGroupChangedListeners) listener(sources[0]);
  host.providerGroupPick.mockResolvedValueOnce({ kind: 'unavailable', resolved: [] });
  const afterGroupChange = await resolver.resolve({ selection, dryRun: true });
  expect(afterGroupChange).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(3);
});

it.each([
  { native: 'thread-a', paused: true, autoSwitch: true, expected: 'switch' },
  { native: 'thread-a', paused: false, autoSwitch: true, expected: 'switch' },
  { native: 'thread-a', paused: true, autoSwitch: false, expected: 'keep' },
  { native: 'thread-b', paused: true, autoSwitch: true, expected: 'keep' },
  { native: null, paused: true, autoSwitch: true, expected: 'keep' },
])('checks the persisted ACP thread on bot wake ($native, paused $paused, automatic switching $autoSwitch)', async ({ native, paused, autoSwitch, expected }) => {
  const providerId = 'acp-plugin:agy:agy';
  const current = { agentKind: 'acp' as const, providerId, model: 'gemini-4-neon' };
  host.engines = [{
    key: 'agy:agy', providerId, ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: [{ id: current.model, displayName: 'Gemini 4 Neon' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  }];
  const selected = { ...current, accountId: 'b' };
  host.route = {
    id: 'bot-accounts', name: 'Accounts', strategy: 'order', ...(autoSwitch ? {} : { autoSwitch: false }),
    candidates: [{ ...current, accountId: 'a' }, selected],
  };
  host.binding = {
    selection: { type: 'route', id: host.route.id }, pickedKey: modelGroupCandidateKey(selected), at: 1,
  };
  host.pluginPoolSources.set(providerId, [
    { id: 'a', label: 'A', paused, usable: !paused, running: 0 },
    { id: 'b', label: 'B', paused: false, usable: true, running: 0 },
  ]);
  host.pluginTaskAccount.mockImplementation((_sessionId, _providerId, thread) => thread === 'thread-a' ? 'a' : 'b');
  const decision = await desktopModelGroupRuntime.evaluateTurnRouting('bot-task', {
    ...current, source: 'bot', sdkSessionId: native, lastTurnEndedAt: Date.now() - 1_000,
  }, { autoResume: true });
  if (expected === 'switch') {
    expect(decision).toMatchObject({
      action: 'switch', cause: 'preflight-unavailable', crossAccount: true, crossEngine: false, target: selected,
    });
  } else {
    expect(decision).toMatchObject({ action: 'keep', reason: autoSwitch ? 'cache-warm' : 'auto-switch-off' });
  }
});

it.each([
  { strategy: 'weighted' as const, parentId: undefined, paused: false, autoSwitch: true, expected: 'switch' as const },
  { strategy: 'rotate' as const, parentId: undefined, paused: false, autoSwitch: true, expected: 'switch' as const },
  { strategy: 'weighted' as const, parentId: 'auto:agy', paused: false, autoSwitch: true, expected: 'switch' as const },
  { strategy: 'weighted' as const, parentId: 'auto:agy', paused: true, autoSwitch: true, expected: 'switch' as const },
  { strategy: 'weighted' as const, parentId: undefined, paused: false, autoSwitch: false, expected: 'keep' as const },
  { strategy: 'weighted' as const, parentId: 'auto:agy', paused: false, autoSwitch: false, expected: 'keep' as const },
  { strategy: 'weighted' as const, parentId: 'auto:agy', paused: true, autoSwitch: false, expected: 'keep' as const },
])('preserves ACP account mismatch handling when the mismatched account is turned off on $strategy ($parentId, paused $paused, autoSwitch $autoSwitch)', async ({ strategy, parentId, paused, autoSwitch, expected }) => {
  const providerId = 'acp-plugin:agy:agy';
  const current = { agentKind: 'acp' as const, providerId, model: 'gemini-4-neon' };
  host.engines = [{
    key: 'agy:agy', providerId, ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' },
    models: [
      { id: current.model, displayName: 'Gemini 4 Neon' },
      { id: 'gemini-4-pro', displayName: 'Gemini 4 Pro' },
    ],
    permissionModes: [], defaultPermissionMode: 'ask',
  }];
  const retiring = { ...current, accountId: 'a', off: true, weight: 1 };
  const otherModelOnMismatchedAccount = { ...current, model: 'gemini-4-pro', accountId: 'a', weight: 10 };
  const selected = { ...current, accountId: 'b', weight: 1 };
  const otherEngine = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6', weight: 4 };
  const routeId = parentId ? 'src:agy-retiring' : 'custom-retiring';
  const alignment = { id: 'a'.repeat(64), routeId, targetKey: modelGroupCandidateKey(retiring) };
  host.route = {
    id: routeId,
    name: 'Accounts',
    strategy,
    ...(parentId ? { parent: { id: parentId, name: 'Auto Agy' } } : {}),
    ...(autoSwitch ? {} : { autoSwitch: false }),
    candidates: [retiring, otherModelOnMismatchedAccount, selected, otherEngine],
  };
  host.binding = {
    selection: { type: 'route', id: routeId },
    pickedKey: modelGroupCandidateKey(selected),
    at: 1,
    alignment,
  };
  host.pluginPoolSources.set(providerId, [
    { id: 'a', label: 'A', paused, usable: !paused, running: 0 },
    { id: 'b', label: 'B', paused: false, usable: true, running: 0 },
  ]);
  host.pluginTaskAccount.mockImplementation((_sessionId, _providerId, thread) => thread === 'thread-a' ? 'a' : 'b');
  const decision = await desktopModelGroupRuntime.evaluateTurnRouting('bot-task', {
    ...current, source: 'bot', sdkSessionId: 'thread-a', lastTurnEndedAt: Date.now() - 1_000,
  }, { autoResume: false });
  if (expected === 'switch') {
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      crossAccount: true,
      crossEngine: false,
      target: { agentKind: 'acp', providerId, model: current.model, accountId: 'b' },
    });
  } else {
    expect(decision).toMatchObject({ action: 'keep', reason: 'auto-switch-off' });
  }
  expect(host.binding?.alignment).toEqual(alignment);
});

it('handles legacy default ACP thread mismatch when the default account is turned off on a weighted route', async () => {
  const providerId = 'acp-plugin:agy:agy';
  const current = { agentKind: 'acp' as const, providerId, model: 'gemini-4-neon' };
  host.engines = [{
    key: 'agy:agy', providerId, ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: [{ id: current.model, displayName: 'Gemini 4 Neon' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  }];
  const legacyDefault = { ...current, accountId: 'default', off: true, weight: 1 };
  const selected = { ...current, accountId: 'b', weight: 1 };
  host.route = {
    id: 'legacy-default-weighted',
    name: 'Legacy Default',
    strategy: 'weighted',
    candidates: [legacyDefault, selected],
  };
  host.binding = {
    selection: { type: 'route', id: host.route.id },
    pickedKey: modelGroupCandidateKey(selected),
    at: 1,
  };
  host.pluginPoolSources.set(providerId, [
    { id: 'default', label: 'Default', paused: false, usable: true, running: 0 },
    { id: 'b', label: 'B', paused: false, usable: true, running: 0 },
  ]);
  host.pluginTaskAccount.mockImplementation((_sessionId, _providerId, thread) => thread === 'legacy-thread' ? 'default' : 'b');
  const decision = await desktopModelGroupRuntime.evaluateTurnRouting('bot-task', {
    ...current, source: 'bot', sdkSessionId: 'legacy-thread', lastTurnEndedAt: Date.now() - 1_000,
  }, { autoResume: true });
  expect(decision).toMatchObject({
    action: 'switch',
    cause: 'preflight-unavailable',
    crossAccount: true,
    crossEngine: false,
    target: { agentKind: 'acp', providerId, model: current.model, accountId: 'b' },
  });
});

it('reads live ACP reportedModelDetails via listPluginEngineViewsWithDetails in desktopResolver', async () => {
  const providerId = 'acp-plugin:custom-acp:custom';
  host.engines = [
    {
      key: 'custom-acp:custom',
      providerId,
      ghostId: 'custom-acp',
      harnessId: 'custom',
      name: 'Custom ACP',
      availability: { state: 'available' },
      models: [{ id: 'custom-acp-model', displayName: 'Custom Model', efforts: ['high'] }],
      reportedModelDetails: [{ modelId: 'custom-acp-model', imageInput: true }],
      permissionModes: [{ id: 'default' }],
      defaultPermissionMode: 'default',
    } as never,
  ];
  host.pluginPoolSources.set(providerId, [{ id: 'default', label: 'Default', usable: true, paused: false, running: 0 }]);
  const factsResult = await resolver.candidateFacts({
    ...route,
    id: 'acp-reported-details',
    strategy: 'order',
    candidates: [{ agentKind: 'acp', providerId, model: 'custom-acp-model' }],
  });
  expect(factsResult[0]?.acceptsImage).toBe(true);
});

it('does not skip shared Antigravity Gemini in auto routing when only Claude & GPT quota is exhausted', async () => {
  const now = Date.now();
  const hour = 3_600_000;
  const day = 86_400_000;
  const shareId = 'agy-share-1';
  const shareDeviceId = `share:${shareId}`;
  const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const sharedEngine: PluginEngineView = {
    key: '_root__cindy-antigravity-acp:agy',
    providerId,
    ghostId: '_root__cindy-antigravity-acp',
    harnessId: 'agy',
    name: 'Google Gemini',
    availability: { state: 'available' },
    remoteUse: { supported: true, enabled: true },
    models: [
      { id: 'gemini-3.1-pro', displayName: 'Gemini 3.1 Pro' },
      { id: 'MODEL_PLACEHOLDER_M37', displayName: 'Gemini 3.1 Pro (High)' },
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' },
    ],
    permissionModes: [],
    defaultPermissionMode: 'ask',
  };
  const receivedShare: ProviderShareReceived = {
    shareId,
    memberId: 'member-1',
    providerId,
    providerLabel: 'Google Gemini',
    deviceName: 'Host Mac',
    hostDeviceId: 'not-disclosed',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active',
    hostOnline: true,
    hostCapable: true,
  };
  host.locations = [{ agentDeviceId: shareDeviceId }];
  host.remotePluginEngines.set(shareDeviceId, [sharedEngine]);

  const geminiRoute: ModelGroupRoute = {
    id: 'auto-shared-agy-gemini',
    name: 'Auto Gemini',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'acp', providerId, model: 'gemini-3.1-pro', agentDeviceId: shareDeviceId },
      { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
    ],
  };
  const selection = { type: 'route', id: geminiRoute.id } as const;

  const legacyInsights: ProviderShareInsights = {
    version: 1,
    capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' },
    usage: null,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: now - 30_000,
        balance: null,
        windows: [
          { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 98, resetsAt: now + 4 * hour, windowMinutes: 300 },
          { kind: 'week', label: 'Gemini Models · weekly', remainingPercent: 95, resetsAt: now + 5 * day, windowMinutes: 10_080 },
          { kind: 'session', label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 3 * hour, windowMinutes: 300 },
          { kind: 'week', label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 2 * day, windowMinutes: 10_080 },
        ],
      }],
    },
  };
  const legacySub = sharedSubscription(receivedShare, legacyInsights, now);
  expect(legacySub).not.toBeNull();
  host.route = geminiRoute;
  host.quotaSources = [legacySub!];
  const routedGemini = await resolver.resolve({ selection });
  expect(routedGemini).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'acp', providerId, model: 'gemini-3.1-pro', agentDeviceId: shareDeviceId },
  });
  expect(routedGemini.trace[0]).toMatchObject({
    providerId,
    model: 'gemini-3.1-pro',
    state: 'picked',
    quota: { usedPercent: 5 },
  });

  const claudeRoute: ModelGroupRoute = {
    id: 'auto-shared-agy-claude',
    name: 'Auto Claude',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'acp', providerId, model: 'claude-sonnet-4-6', agentDeviceId: shareDeviceId },
      { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
    ],
  };
  host.route = claudeRoute;
  const routedClaude = await resolver.resolve({ selection: { type: 'route', id: claudeRoute.id } });
  expect(routedClaude).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(routedClaude.trace[0]).toMatchObject({
    providerId,
    model: 'claude-sonnet-4-6',
    state: 'skipped',
    why: 'limited',
  });

  const zhInsights: ProviderShareInsights = {
    ...legacyInsights,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: now - 30_000,
        balance: null,
        windows: [
          { kind: 'week', label: 'Gemini Models · 周限', remainingPercent: 80, resetsAt: now + 4 * day, windowMinutes: 10_080 },
          { kind: 'session', label: 'Claude and GPT models · 5 小时', remainingPercent: 0, resetsAt: now + 2 * hour, windowMinutes: 300 },
        ],
      }],
    },
  };
  const zhSub = sharedSubscription(receivedShare, zhInsights, now);
  expect(zhSub).not.toBeNull();
  host.quotaSources = [zhSub!];
  host.route = {
    ...geminiRoute,
    candidates: [
      { agentKind: 'acp', providerId, model: 'MODEL_PLACEHOLDER_M37', agentDeviceId: shareDeviceId },
      { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
    ],
  };
  const routedZh = await resolver.resolve({ selection });
  expect(routedZh).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'acp', providerId, model: 'MODEL_PLACEHOLDER_M37', agentDeviceId: shareDeviceId },
  });
  expect(routedZh.trace[0]).toMatchObject({ state: 'picked', quota: { usedPercent: 20 } });

  const claudeOnlyInsights: ProviderShareInsights = {
    ...legacyInsights,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: now - 30_000,
        balance: null,
        windows: [
          { kind: 'week', label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 2 * day, windowMinutes: 10_080 },
        ],
      }],
    },
  };
  const claudeOnlySub = sharedSubscription(receivedShare, claudeOnlyInsights, now);
  expect(claudeOnlySub).not.toBeNull();
  host.quotaSources = [claudeOnlySub!];
  host.route = geminiRoute;
  const routedUnknownGemini = await resolver.resolve({ selection });
  expect(routedUnknownGemini.trace[0]).not.toMatchObject({ why: 'limited' });
  expect(routedUnknownGemini).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'acp', providerId, model: 'gemini-3.1-pro', agentDeviceId: shareDeviceId },
  });

  const explicitModelsInsights: ProviderShareInsights = {
    ...legacyInsights,
    quota: {
      group: false,
      partial: false,
      accounts: [{
        state: 'ready',
        updatedAt: now - 30_000,
        balance: null,
        windows: [
          { kind: 'week', label: 'Weekly', remainingPercent: 88, resetsAt: now + 5 * day, windowMinutes: 10_080, models: ['MODEL_PLACEHOLDER_M37', 'gemini-3.1-pro'] },
          { kind: 'week', label: 'Weekly', remainingPercent: 0, resetsAt: now + 2 * day, windowMinutes: 10_080, models: ['claude-sonnet-4-6'] },
        ],
      }],
    },
  };
  const explicitSub = sharedSubscription(receivedShare, explicitModelsInsights, now);
  expect(explicitSub).not.toBeNull();
  host.quotaSources = [explicitSub!];
  host.route = {
    ...geminiRoute,
    candidates: [
      { agentKind: 'acp', providerId, model: 'MODEL_PLACEHOLDER_M37', agentDeviceId: shareDeviceId },
      { agentKind: 'codex', providerId: sources[0], model: 'gpt-6' },
    ],
  };
  const routedExplicitGemini = await resolver.resolve({ selection });
  expect(routedExplicitGemini).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'acp', providerId, model: 'MODEL_PLACEHOLDER_M37', agentDeviceId: shareDeviceId },
  });
  expect(routedExplicitGemini.trace[0]).toMatchObject({ state: 'picked', quota: { usedPercent: 12 } });

  const dailyInsights: ProviderShareInsights = {
    ...explicitModelsInsights,
    quota: {
      ...explicitModelsInsights.quota!,
      accounts: explicitModelsInsights.quota!.accounts.map(account => ({
        ...account,
        windows: [...account.windows, {
          kind: 'scoped', label: 'Daily', remainingPercent: 0, resetsAt: now + day,
          windowMinutes: 1_440, models: ['MODEL_PLACEHOLDER_M37'],
        }],
      })),
    },
  };
  const dailySub = sharedSubscription(receivedShare, dailyInsights, now);
  expect(dailySub).not.toBeNull();
  host.quotaSources = [dailySub!];
  const routedDaily = await resolver.resolve({ selection });
  expect(routedDaily).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(routedDaily.trace[0]).toMatchObject({ state: 'skipped', why: 'limited' });

  host.quotaSources = [explicitSub!];
  host.route = claudeRoute;
  const routedExplicitClaude = await resolver.resolve({ selection: { type: 'route', id: claudeRoute.id } });
  expect(routedExplicitClaude).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(routedExplicitClaude.trace[0]).toMatchObject({ state: 'skipped', why: 'limited' });
});

it.each([false, true])('routes a shared Antigravity pool by the requested model regardless of account order (reversed=%s)', async (reversed) => {
  const now = Date.now();
  const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const gemini = 'gemini-4-neon';
  const opus = 'claude-opus-4-6-thinking';
  const shareId = 'qa-multi-account';
  const deviceId = `share:${shareId}`;
  const share: ProviderShareReceived = {
    shareId, memberId: 'qa-member', providerId, providerLabel: 'Google Gemini', deviceName: 'QA host', hostDeviceId: 'not-disclosed',
    owner: { displayName: 'QA friend', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true,
  };
  const engine: PluginEngineView = {
    key: '_root__cindy-antigravity-acp:agy', providerId, ghostId: '_root__cindy-antigravity-acp', harnessId: 'agy',
    name: 'Google Gemini', availability: { state: 'available' }, remoteUse: { supported: true, enabled: true },
    models: [{ id: gemini, displayName: 'Gemini 4 Neon' }, { id: opus, displayName: 'Claude Opus 4.6' }],
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  const accounts: ProviderShareQuotaAccount[] = (reversed ? [gemini, opus] : [opus, gemini]).map(depleted => ({
    state: 'ready' as const, updatedAt: now, balance: null,
    routing: { models: [gemini, opus], coolingScopes: {} as Record<string, number> },
    windows: [gemini, opus].flatMap(model => [300, 10080].map(windowMinutes => ({
      kind: windowMinutes === 300 ? 'session' as const : 'week' as const,
      label: `${model === gemini ? 'Gemini Models' : 'Claude and GPT models'} · ${windowMinutes === 300 ? '5h' : 'weekly'}`,
      remainingPercent: model === depleted ? 0 : windowMinutes === 300 ? 98 : 90,
      resetsAt: now + (windowMinutes === 300 ? 4 * 3_600_000 : 4 * 86_400_000), windowMinutes, models: [model],
    }))),
  }));
  const insights: ProviderShareInsights = { version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: true, partial: false, accounts } };
  host.locations = [{ agentDeviceId: deviceId }];
  host.remotePluginEngines.set(deviceId, [engine]);
  const reader = new SharedQuotaReader({ scope: () => 'qa', shares: () => [share], accessEpoch: () => 0, read: async () => insights,
    subscribe: () => () => {}, publish: (subscriptions, pools) => { host.quotaRouting = { subscriptions, pools }; }, pollMs: () => 60_000 });
  try {
    reader.setOpen(true);
    await reader.settled();
    expect(host.quotaRouting?.subscriptions[0]?.windows.find(w => w.models?.includes(gemini))?.usedPercent).toBe(2);
    const select = async (model: string, available: boolean, usedPercent: number | null = available ? 10 : 100) => {
      const candidate = { agentKind: 'acp' as const, providerId, model, agentDeviceId: deviceId };
      host.route = { id: 'qa-shared-pool', name: 'Ordered share route', strategy: 'order', candidates: [candidate, route.candidates[0]!] };
      const selection = { type: 'route', id: host.route.id } as const;
      const expected = available ? candidate : route.candidates[0]!;
      const resolved = await resolver.resolve({ selection, dryRun: true });
      expect(resolved).toMatchObject({ outcome: 'routed', route: expected });
      expect(resolved.trace[0]).toMatchObject({
        ...(available ? { state: 'picked' } : { state: 'skipped', why: 'limited' }),
        quota: usedPercent === null ? null : { usedPercent },
      });
      const start = createModelGroupSessionStart({ resolve: resolver.resolve, commit: resolver.commit, bind: vi.fn(), writeNote: vi.fn(), t: key => key,
        locale: () => 'en', locationName: id => id, now: () => now, createToken: () => 'qa' });
      const prepared = await start.prepare(selection.id, { keptModelName: 'fallback', throwOnResolveError: true });
      expect(prepared?.route).toMatchObject(expected);
      start.attach('qa-task', prepared!.token);
      start.dispatched('qa-task', 'qa-request');
    };
    await select(gemini, true);
    await select(opus, true);
    const primary = accounts[reversed ? 1 : 0]!;
    const other = accounts[reversed ? 0 : 1]!;
    const originalRouting = other.routing;
    other.routing = { models: [gemini, opus], coolingScopes: { '': now + 60_000 } };
    reader.refresh();
    await reader.settled();
    await select(gemini, true);
    await select(opus, false, 10);
    other.routing = { models: [gemini, opus], coolingScopes: { 'claude:opus': now + 60_000 } };
    reader.refresh();
    await reader.settled();
    await select(opus, false, 10);
    other.routing = originalRouting;
    primary.routing = { models: [gemini, opus], coolingScopes: { [`model:${gemini}`]: now + 60_000 } };
    reader.refresh();
    await reader.settled();
    await select(gemini, false, 10);
    await select(opus, true);
    primary.routing = originalRouting;
    const originalWindows = accounts.map(account => account.windows);
    other.windows = other.windows.map(window => ({ ...window, models: undefined }));
    reader.refresh();
    await reader.settled();
    expect(host.quotaRouting?.pools).toHaveLength(0);
    await select(opus, false);
    for (const account of accounts) {
      account.windows = account.windows.map(window => ({ ...window, models: undefined }));
    }
    reader.refresh();
    await reader.settled();
    expect(host.quotaRouting?.pools).toHaveLength(0);
    await select(gemini, true);
    await select(opus, false);
    for (const [index, account] of accounts.entries()) {
      account.windows = originalWindows[index]!.map(window => ({ ...window, models: [] }));
      account.routing = { models: [], coolingScopes: {} };
    }
    reader.refresh();
    await reader.settled();
    expect(host.quotaRouting?.pools).toHaveLength(0);
    await select(gemini, true);
    await select(opus, false);
    for (const [index, account] of accounts.entries()) {
      account.windows = originalWindows[index]!;
      account.routing = originalRouting;
    }
    other.windows = originalWindows[reversed ? 0 : 1]!.map(window => ({ ...window, models: [] }));
    other.routing = { models: [], coolingScopes: {} };
    reader.refresh();
    await reader.settled();
    expect(host.quotaRouting?.pools).toHaveLength(0);
    await select(gemini, true);
    await select(opus, false);
    for (const [index, account] of accounts.entries()) {
      account.windows = originalWindows[index]!;
      account.routing = originalRouting;
    }
    delete other.routing;
    reader.refresh();
    await reader.settled();
    expect(host.quotaRouting?.pools).toHaveLength(0);
    await select(opus, false);
    other.routing = originalRouting;
    reader.refresh();
    await reader.settled();
    await select(opus, true);
    for (const account of insights.quota!.accounts) {
      for (const window of account.windows) if (window.models?.includes(opus)) window.remainingPercent = 0;
    }
    reader.refresh();
    await reader.settled();
    await select(gemini, true);
    await select(opus, false);

    const allWindows = primary.windows;
    for (const depleted of [opus, gemini]) {
      const healthy = depleted === opus ? gemini : opus;
      primary.windows = allWindows.map(window => ({
        ...window,
        remainingPercent: window.models?.includes(depleted) ? 0 : window.kind === 'session' ? 98 : 90,
      }));
      other.windows = allWindows.filter(window => window.models?.includes(healthy))
        .map(window => ({ ...window, remainingPercent: 50 }));
      other.routing = { models: [healthy], coolingScopes: {} };
      reader.refresh();
      await reader.settled();
      await select(healthy, true);
      await select(depleted, false);
    }

    primary.windows = primary.windows.filter(window => window.models?.includes(opus));
    reader.refresh();
    await reader.settled();
    await select(gemini, true, null);
  } finally { reader.setOpen(false); }
});

it.each([
  { agentKind: 'cc', agent: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-6', count: 10 },
  { agentKind: 'codex', agent: 'codex', providerId: 'openai', model: 'gpt-6', count: 5 },
] as const)('routes a shared $providerId pool by its $count accounts instead of a single representative', async ({ agentKind, agent, providerId, model, count }) => {
  const now = Date.now();
  const hour = 3_600_000;
  const day = 24 * hour;
  const agentDeviceId = 'share:seats';
  const share: ProviderShareReceived = {
    shareId: 'seats', memberId: 'member', providerId, providerLabel: 'Shared seats', deviceName: 'Host', hostDeviceId: 'not-disclosed',
    owner: { displayName: 'Friend', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true,
  };
  const accounts: ProviderShareQuotaAccount[] = Array.from({ length: count }, (_, index) => ({
    state: 'ready', updatedAt: now, balance: null, windows: [
      { kind: 'week', label: null, remainingPercent: index === 0 ? 94 : 96, resetsAt: now + (index === 0 ? 2 : 4) * day, windowMinutes: 10_080 },
      { kind: 'session', label: null, remainingPercent: 100, resetsAt: now + 4 * hour, windowMinutes: 300 },
    ],
  }));
  const insights: ProviderShareInsights = { version: 1, capabilities: { quota: true, usage: false },
    status: { quota: 'ready', usage: 'disabled' }, usage: null, quota: { group: true, partial: false, accounts } };
  const local: MenubarSubscriptionInput = {
    kind: 'subscription', id: sources[0], providerId: sources[0], family: 'codex', brand: 'Local', logoSvg: '', account: null, plan: null,
    windows: [{ kind: 'week', label: null, usedPercent: 50, resetsAtMs: now + 3.5 * day, windowMinutes: 10_080 }],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now,
  };
  host.locations = [{ agentDeviceId }];
  host.remoteViews.set(agentDeviceId, [{
    id: providerId, name: 'Shared seats', source: 'builtin', connected: true, agents: [agent],
    routing: { [agent]: { enabled: true } }, models: { [agent]: [{ id: model, name: model }] },
  } as unknown as ProviderView]);
  const shared = { agentKind, providerId, model, agentDeviceId };
  host.route = { ...route, candidates: [route.candidates[0]!, shared] };
  const taskIds = Array.from({ length: count }, (_, index) => `shared-task-${index}`);
  host.usageSamples = taskIds.map(sessionId => ({ sessionId, providerId, agentDeviceId, model, atMs: now, origin: 'background' }));
  const reader = new SharedQuotaReader({ scope: () => 'seats', shares: () => [share], accessEpoch: () => 0, read: async () => insights,
    subscribe: () => () => {}, publish: (subscriptions, pools) => { host.quotaRouting = { subscriptions: [local, ...subscriptions], pools }; },
    pollMs: () => 60_000 });
  const pick = async (running = 0) => {
    host.activities.mockReturnValue(taskIds.slice(0, running).map(sessionId => ({ sessionId, phase: 'running' })));
    reader.refresh();
    await reader.settled();
    return resolver.resolve({ selection: { type: 'route', id: route.id }, dryRun: true });
  };
  const limit = (account: ProviderShareQuotaAccount) => { account.windows[1]!.remainingPercent = 0; };
  try {
    reader.setOpen(true);
    const idle = await pick();
    expect(idle).toMatchObject({ outcome: 'routed', route: shared });
    expect(idle.trace[1]).toMatchObject({ quota: { usedPercent: 6, resetAtMs: now + 2 * day } });
    expect(await pick(1)).toMatchObject({ outcome: 'routed', route: shared });
    expect(await pick(count - 1)).toMatchObject({ outcome: 'routed', route: shared });
    expect(await pick(count)).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] }, why: 'lessBusy' });

    limit(accounts[0]!);
    const fallback = await pick();
    expect(fallback).toMatchObject({ outcome: 'routed', route: shared });
    expect(fallback.trace[1]).toMatchObject({ quota: { usedPercent: 4, resetAtMs: now + 4 * day } });
    expect(await pick(count - 1)).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] }, why: 'lessBusy' });

    accounts.forEach(limit);
    const exhausted = await pick();
    expect(exhausted).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
    expect(exhausted.trace[1]).toMatchObject({ state: 'skipped', why: 'limited' });
  } finally { reader.setOpen(false); }
});

it('preserves short session classification when windowMinutes is 0 while keeping period windows long in toModelGroupWindows', () => {
  const now = Date.UTC(2026, 11, 25, 10, 0, 0);
  const windows = toModelGroupWindows([
    { kind: 'session', label: 'Gemini Models · 5h', usedPercent: 100, resetsAtMs: now + 3_600_000, windowMinutes: 0 },
    { kind: 'week', label: 'Gemini Models · weekly', usedPercent: 20, resetsAtMs: now + 3 * 86_400_000, windowMinutes: 0 },
    { kind: 'period', label: 'monthly', usedPercent: 100, resetsAtMs: now + 16 * 3_600_000, windowMinutes: 0 },
  ]);
  expect(windows.map((w) => [w.label, w.windowMs])).toEqual([
    ['Gemini Models · 5h', 5 * 3_600_000],
    ['Gemini Models · weekly', 0],
    ['monthly', 0],
  ]);
});

it('reads remote plugin engines for admission unless the read is a background refresh', async () => {
  const { readRemotePluginEngines } = await import('../../remote-agent/controller/deviceCatalog.desktop.js');
  const { desktopModelGroupRuntime } = await import('../desktopResolver.js');
  const agentDeviceId = 'background-peer';
  host.locations = [{ agentDeviceId }];
  const read = vi.mocked(readRemotePluginEngines);
  const optionsFor = () => read.mock.calls.filter(([id]) => id === agentDeviceId).map(([, options]) => options);
  let clock = Date.now() + 10 * 60_000;
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  try {
    desktopModelGroupRuntime.invalidateRemoteCatalogs();
    await desktopModelGroupRuntime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(optionsFor()).toEqual([expect.objectContaining({ catalog: true, forAdmission: true, live: true })]);
    clock += 61_000;
    await desktopModelGroupRuntime.refreshAutoModelGroupRoutes();
    await vi.waitFor(() => expect(optionsFor()).toHaveLength(2));
    expect(optionsFor()[1]).toEqual({ catalog: true });
  } finally {
    now.mockRestore();
  }
});
