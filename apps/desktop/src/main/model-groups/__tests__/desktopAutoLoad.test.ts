/**
 * 测试价值
 * - 生产入口与结果：Desktop 的 resolver.resolve 预览应挑空闲来源，并说明「其他来源正在运行任务」。
 * - 回归依据：PR #13648 移除展示优先级端口时误删并发计数接线。
 * - 现有缺口：picker 与 resolver 单测直接注入负载，覆盖不到桌面装配。
 * - 拆平回归：同供应商下首个订阅账号正在运行、另一个闲置，夹有按量账号。预览与正式解析都选空闲订阅账号。
 * - #14321：插件返回分模型及共享窗口。经实际额度采集转换和 Desktop resolver 检查候选的额度与跳过原因。
 * - 最小输入：两个同分候选，首个来源有一个运行中的任务。tier: unit，替换宿主边界，无数据库或网络。
 */
import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { modelGroupCandidateKey, type ModelGroupRoute } from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../shared/providerGroup.js';
import type { ProviderShareInsights } from '../../../shared/providerShareInsights.js';
import type { SubscriptionAccountUsage } from '../../../shared/subscriptionAccounts.js';
import { pluginEngineSource } from '../../menubar/collect.js';
import { sharedSubscription } from '../../menubar/sharedSubscriptions.js';
import type { MenubarSubscriptionInput, QuotaRoutingSnapshot } from '../../menubar/snapshot.js';
import type { LocalPluginEngineAccountSource } from '../../plugin-engine-accounts/runtime.js';
import type { ProviderGroupRouter } from '../../provider-group/router.js';
import type { LocalSubscriptionAccountSource } from '../../subscription-accounts/runtime.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { desktopModelGroupRuntime, readModelGroupRecoveryOffer, resolver } from '../desktopResolver.js';
import type { ModelGroupSessionBinding } from '../sessionBindings.js';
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
  extraLocalProviders: [] as ProviderView[],
  accounts: [] as LocalSubscriptionAccountSource[],
  coolingAccounts: new Set<string>(),
  coolingAccountScopes: new Map<string, Record<string, number>>(),
  cachedPoolUsage: new Map<string, SubscriptionAccountUsage>(),
  poolScheduling: vi.fn<(...args: unknown[]) => Promise<{ accounts: number; full: boolean } | null>>()
    .mockResolvedValue(null),
  providerGroupPick: vi.fn<ProviderGroupRouter['pick']>(),
  openAiGroup: null as ProviderGroupConfig | null,
  engines: [] as PluginEngineView[],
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
  providerGroups: new Set<string>(),
  providerGroupChangedListeners: new Set<(providerId: string) => void>(),
}));

vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: () => ({ getSessionActivitySnapshots: host.activities }),
}));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'load-test-owner' }));
vi.mock('../../device-link/index.js', () => ({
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
  onPluginEnginesChanged: () => {},
}));
vi.mock('../../maker-ipc/workerAgentLocations.js', () => ({
  readWorkerAgentLocations: async () => ({ locations: host.locations }),
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({}));
vi.mock('../../provider-group/localOpenAiAccounts.js', () => ({
  isOpenAiGroupAccountUnavailable: () => false,
}));
vi.mock('../../provider-group/runtime.js', () => ({ getProviderGroupRouter: () => ({ pick: host.providerGroupPick }) }));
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
  readSessionBoundPluginEngineAccount: () => undefined,
  warmPluginEnginePoolAccounts: async () => undefined,
}));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  isSubscriptionPoolAccountCooling: (providerId: string, accountId: string) =>
    host.coolingAccounts.has(`${providerId}:${accountId}`),
  readSubscriptionPoolAccountCoolingScopes: (providerId: string, accountId: string) =>
    host.coolingAccountScopes.get(`${providerId}:${accountId}`),
  listSubscriptionPoolSources: (providerId: string) => (providerId === 'openai' ? host.accounts : null),
  readCachedSubscriptionPoolUsage: (providerId: string, accountId: string) =>
    host.cachedPoolUsage.get(`${providerId}:${accountId}`) ?? null,
  readSessionBoundSubscriptionAccount: () => null,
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
  readRemotePluginEngines: async (deviceId: string) => host.remotePluginEngines.get(deviceId) ?? [],
}));
vi.mock('../../usage/ledgerCurrency.js', () => ({}));
vi.mock('../autoUsageProfile.js', async importOriginal => ({
  ...await importOriginal<typeof import('../autoUsageProfile.js')>(),
  readLocalAutoUsageSamples: async () => [],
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
  setModelGroupSourceCatalog: () => {},
}));

vi.mock('../../cindy-brain/ghostModelPicker.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../cindy-brain/ghostModelPicker.js')>(),
  getPluginModelPickerAgents: () => ['codex', 'claude-code'],
  isPluginRouteHarnessInstalled: async () => true,
}));

afterEach(() => {
  clearSessionProvider('busy-task');
  host.route = null;
  host.extraLocalProviders = [];
  host.accounts = [];
  host.coolingAccounts.clear();
  host.coolingAccountScopes.clear();
  host.cachedPoolUsage.clear();
  host.poolScheduling.mockReset().mockResolvedValue(null);
  host.providerGroupPick.mockReset().mockResolvedValue({ kind: 'none' });
  host.openAiGroup = null;
  host.engines = [];
  host.pluginPoolSources.clear();
  host.pluginPoolReads = 0;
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
  desktopModelGroupRuntime.dispose();
});

// Production Desktop resolver: a full display-only quota is not evidence that
// the model key is exhausted (#14976), through either overview snapshot path.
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

// 2026-12-01 回归：自动路由展开的本机订阅账号须遵守账号池实时冷却；自定义路由查内层订阅池余量须以
// excludeCreditsFallback: true 调用 readSubscriptionPoolScheduling，避免把只剩 credits 的耗尽池当健康免费额度。
// 生产入口：desktopResolver.resolver.resolve；最小输入：冷却中的拆平账号 + 仅剩 credits 的双号 OpenAI 池；tier: unit。
it('skips cooling flat local accounts and treats credits-only custom-route pools as limited', async () => {
  host.accounts = [
    { id: 'default', label: 'First subscription', paused: false, usable: true, running: 0 },
    { id: 'second', label: 'Second subscription', paused: false, usable: true, running: 0 },
  ];
  host.coolingAccounts.add('openai:default');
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
  expect(flatResolved.trace[0]).toMatchObject({ accountId: 'default', state: 'skipped', why: 'unavailable' });

  // Custom routes without accountId exclude the inner pool's Credits fallback.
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

// 测试价值：
// 1. 生产入口与结果：readModelGroupRecoveryOffer 计算撞限后的「换到 X 继续」提议，不得推荐无余量、冷却中、已暂停或未登录的远端电脑账号池。
// 2. 回归依据：2026-12-03 用户反馈智能路由横幅推荐了已经没量/不可用的跨电脑 Anthropic 订阅（根因：去重丢弃同号远端读数、远端账号池丢弃 paused/signed-out/limited/coolingScopes、多账号覆盖写、远端缓存 10 分钟陈旧）。
// 3. 现有缺口：switchOffer.test.ts 直接注入 candidateFacts，覆盖不到 desktopResolver 与 quota-overview routing 的完整装配。
// 4. 最小输入与分层：本机 + 远端 mac-mini 两个 Anthropic 候选的恢复路由，覆盖健康双号正向基准、全暂停/未登录、耗尽+暂停、coolingScopes、无窗口 limited、去重后仅保留在 routing.subscriptions 的耗尽远端读数；tier: unit。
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

  // Positive baseline: 2-account remote pool where account 1 is exhausted and account 2 is healthy;
  // stale remote cache (>60s) must force a fresh(2000, { maxRemoteAgeMs: 60_000 }) read.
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

  // All paused / signed-out -> unavailable -> no offer.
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

  // One exhausted + one paused -> limited -> no offer.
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

  // Active coolingScopes (even with empty windows) -> limited -> no offer.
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

  // status: 'limited' with empty windows -> limited -> no offer.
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

  // Deduplicated non-pool remote reading: absent from input.sources, present in pre-dedup routing.subscriptions -> limited -> no offer.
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

  // A remote pool explicitly set to fallback reports paygReserve when its API key is the only available account.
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

  // Remote plugin-engine pool: respects model-scoped windows, coolingScopes, and paused/signed-out in recovery offer.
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
  // Positive baseline: model-scoped window on remote ACP pool still has headroom for `claude`.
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
  // Model-scoped window 100% used -> no offer.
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
  // Active coolingScopes on remote ACP pool -> no offer.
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

// Remote pool health is a coarse account snapshot, not a verdict about every model.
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

// 测试价值：
// 1. 生产入口与结果：desktopResolver.resolver.resolve 与 readModelGroupRecoveryOffer 面对本机单账号订阅池冷却、陈旧总览 vs 实时缓存 100%、空池以及单账号插件引擎池限额/不可用时，准确区分 limited 与 unavailable 并绝不推荐无量候选。
// 2. 回归依据：2026-12-03 排查发现单号本机池此前绕过冷却/可用性、陈旧 5 分钟总览会盖过实时内存额度或已删账号，且插件池满额不应被误判成 unavailable 破坏 soonest 等恢复语义。
// 3. 现有缺口：已有单测仅测双号拆平账号或双号 readSubscriptionPoolScheduling，未测单号未拆平本机池、实时缓存覆盖陈旧快照、空池与插件池 limited/unavailable 区分。
// 4. 最小输入与分层：本机单号 openai 订阅池（冷却 / 实时缓存 100% 覆盖陈旧 20% 快照 / 空池）与单号 ACP 插件引擎池（满额 limited vs 不可用 unavailable），外加兜底 second-source；tier: unit。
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

  // Single-account local subscription pool in runtime cooling -> skipped as `limited` (preserving soonest recovery) and excluded by switchOffer.
  host.coolingAccounts.add('openai:default');
  host.coolingAccountScopes.set('openai:default', { '': now + 3_600_000 });
  const coolingResolved = await resolver.resolve({ selection: { type: 'route', id: 'single-local-pool' }, dryRun: true });
  expect(coolingResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(coolingResolved.trace[0]).toMatchObject({ providerId: 'openai', state: 'skipped', why: 'limited', limitedUntilMs: now + 3_600_000 });

  // Live in-memory usage cache (100% used) must override a stale overview snapshot (20% used) AND work on cold start (fresh returns null).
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

  // Removed local account still present in a stale overview build must NOT keep an empty pool available.
  host.quotaColdNull = false;
  host.cachedPoolUsage.clear();
  host.accounts = [];
  const emptyPoolResolved = await resolver.resolve({ selection: { type: 'route', id: 'single-local-pool' }, dryRun: true });
  expect(emptyPoolResolved).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(emptyPoolResolved.trace[0]).toMatchObject({ providerId: 'openai', state: 'skipped', why: 'unavailable' });

  // Single-account local plugin-engine pool: quota-exhausted (`admissible: true, usable: false`) yields `why: 'limited'`;
  // structurally unusable (`admissible: false, usable: false`) yields `why: 'unavailable'`.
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

/*
 * 测试价值
 * - 生产入口与可观察结果：desktopResolver.resolver.resolve 对未拆平的本机插件引擎候选(自定义按模型路由、单账号池、
 *   移出后空根池、无账号池旧插件)按实时账号池可用性跳过不可用来源并落到备用来源，同一次解析内对同一 provider+model 复用快照。
 * - Bug／规则依据：2026-12-02 用户反馈(本机 Antigravity-HH 唯一账号已暂停/不可用时智能路由仍命中它触发 AGENT_NOT_READY)；
 *   subscription-account-pools.md「插件引擎的账号」。
 * - 现有覆盖缺口：此前 resolver 只对拆平的 candidate.accountId 读 localAccount，未覆盖无 accountId 的本机 ACP 候选。
 * - 最小失败输入：自定义路由首候选为本机 ACP 引擎(单账号 paused/usable: false 或空池 [])，次候选为备用源。tier: unit。
 */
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

  // 1. 单账号暂停或冷却(usable: false)：跳过两个同 provider+model 候选，落到无池 legacyEngine，且同一轮只读一次池状态。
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
  // 2 次读取：pooledEngine 缓存复用 1 次 + legacyEngine 1 次。
  expect(host.pluginPoolReads).toBe(2);

  // 2. 移出全部账号后的已知空池([])：同样不可用，不误当无池放行。
  host.pluginPoolSources.set(pooledEngine.providerId, []);
  const skippedEmpty = await resolver.resolve({ selection, dryRun: true });
  expect(skippedEmpty).toMatchObject({
    outcome: 'routed',
    route: { providerId: legacyEngine.providerId },
  });

  // 3. #15533: a usable account can have no label. Resolve the same preview
  // through real main i18n so an interpolation object passed as locale fails.
  // Named accounts above did not exercise that fallback (unit, no live account).
  host.pluginPoolSources.set(pooledEngine.providerId, [
    { id: 'default', label: '', paused: false, usable: true, running: 0 },
  ]);
  const recovered = await resolver.resolve({ selection, dryRun: true });
  expect(recovered).toMatchObject({
    outcome: 'routed',
    route: { agentKind: 'acp', providerId: pooledEngine.providerId, model: 'gemini-4-neon' },
  });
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
    // 1) 快首选 + 慢末尾（order 策略）：首选已可用时直接命中首选，完全不触发末尾慢 ACP 的 budget/wait 等待。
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

    // 2) 指定冷却账号排第一 + 备用源排第二：跳过冷却指定账号落到备用源。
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

    // 3) 全组只有慢冷账号：budget 超时仍 pending 时进入 wait（且复用 budget 阶段的 wait 闭包，不二次发起 probe），慢探测返回后正常命中该账号。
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

    // 4) weighted 3:1 策略：热首选 A(权重 3) + 冷独立插件 B(权重 1) 首轮不能走零 RPC 捷径跳过 B，
    //    连续 4 次 resolve + commit 必须推进 B 的平滑权重并在周期内实际选中 B。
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

    // 5) candidateFacts（发送前轮次选路）：排在前面的慢冷 ACP 仍在 pending、但组内已有健康候选时，
    //    在 2s budget 结束后立即返回而不再进入 26s wait，不拖慢保留当前健康来源的已有任务。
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
  } finally {
    host.pluginProbeOverride = null;
  }
});

// 测试价值：desktopResolver.innerQuota 不应把供应商组的 unavailable/limited 结果缓存 60 秒，
// 且供应商组发生变更(onProviderGroupChanged)时须立即清空缓存，避免恢复后长达 1 分钟仍误判不可用。tier: unit。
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

  // 1) Unavailable probe is evicted once settled so recovery is observed immediately on next resolve.
  host.providerGroupPick.mockResolvedValueOnce({ kind: 'unavailable', resolved: [] });
  const whileUnavailable = await resolver.resolve({ selection, dryRun: true });
  expect(whileUnavailable).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] } });
  expect(whileUnavailable.trace[0]).toMatchObject({ providerId: sources[0], state: 'skipped', why: 'limited' });

  host.providerGroupPick.mockResolvedValueOnce({ kind: 'member', member, label: 'Mac mini', resolved: [] });
  const afterRecovery = await resolver.resolve({ selection, dryRun: true });
  expect(afterRecovery).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(2);

  // 2) Healthy probe is cached until onProviderGroupChanged invalidates that providerId.
  const cachedHealthy = await resolver.resolve({ selection, dryRun: true });
  expect(cachedHealthy).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(2);

  for (const listener of host.providerGroupChangedListeners) listener(sources[0]);
  host.providerGroupPick.mockResolvedValueOnce({ kind: 'unavailable', resolved: [] });
  const afterGroupChange = await resolver.resolve({ selection, dryRun: true });
  expect(afterGroupChange).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(3);
});

// 测试价值：desktopResolver 必须通过 listPluginEngineViewsWithDetails 读取本机 ACP 实报能力，
// 否则运行中会话上报的 promptCapabilities.image 会被 listPluginEngineViews 剥离导致解析器误判视觉能力。tier: unit。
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

// 测试价值：
// 1. 生产入口与结果：经 sharedSubscription → desktopResolver → resolver → pick 完整装配链路，验证智能路由 auto
//    读取远程共享 Antigravity 额度时，Claude & GPT 池耗尽(0%)绝不会误判 Gemini 候选为 limited 并跳过。
// 2. 回归依据：2026-12-07 实测反馈，远程共享 Antigravity 在 Claude 额度用完(0%)后，智能路由 auto 跳过了 Gemini 候选。
//    根因：provider-share:insights:v1 剥离了 models 且窗口 kind 为 week/session，desktopResolver 丢弃 label，
//    resolver 把无 models/无 scopedTo 的 Claude 0% 当成全局窗口挂到 Gemini 候选上。
// 3. 覆盖场景：旧分享方无 models 仅带英/中文分组标签、旧分享方 Gemini 窗口已过期仅剩 Claude 0%、新分享方带 models（含占位 ID）以及 Claude 候选仍准确跳过。
// 4. 最小输入与分层：1 个共享 Antigravity + 1 个兜底来源的 auto 路由；tier: unit，无网络或数据库。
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

  // 1) Legacy share host (no `models` on wire, English group labels): Claude & GPT 0%, Gemini 95%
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

  // 2) Same legacy share snapshot must still skip Claude candidates as limited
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

  // 3) Legacy share host with Chinese labels & placeholder Gemini model ID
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

  // 4) Legacy share host where Gemini windows expired and only exhausted Claude & GPT weekly window remains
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

  // 5) Upgraded share host sending explicit `models` (even with opaque window labels):
  //    exact model ID matching routes Gemini and still skips Claude.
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

  // A duration-classified scoped window still uses the authoritative models list, not its label.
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
