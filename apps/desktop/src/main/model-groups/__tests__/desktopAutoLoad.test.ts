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
import type { ProviderView } from '@cindy/model-providers';
import { modelGroupCandidateKey, type ModelGroupRoute } from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../shared/providerGroup.js';
import type { SubscriptionAccountUsage } from '../../../shared/subscriptionAccounts.js';
import { pluginEngineSource } from '../../menubar/collect.js';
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
  pluginAccounts: new Map<string, LocalPluginEngineAccountSource[]>(),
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
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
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
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({ listPluginEngineViews: () => host.engines, onPluginEnginesChanged: () => {} }));
vi.mock('../../maker-ipc/workerAgentLocations.js', () => ({
  readWorkerAgentLocations: async () => ({ locations: host.locations }),
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({}));
vi.mock('../../provider-group/localOpenAiAccounts.js', () => ({
  isOpenAiGroupAccountUnavailable: () => false,
}));
vi.mock('../../provider-group/runtime.js', () => ({ getProviderGroupRouter: () => ({ pick: host.providerGroupPick }) }));
vi.mock('../../provider-group/store.js', () => ({
  readProviderGroup: (providerId: string) => providerId === 'openai' ? host.openAiGroup : null,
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
  listPluginEnginePoolSources: (providerId: string) => host.pluginAccounts.get(providerId) ?? null,
  onPluginEngineAccountsChanged: () => {},
  readPluginEnginePoolView: async () => null,
  readSessionBoundPluginEngineAccount: () => null,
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
  host.pluginAccounts.clear();
  host.poolScheduling.mockReset().mockResolvedValue(null);
  host.providerGroupPick.mockReset();
  host.openAiGroup = null;
  host.engines = [];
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
  host.activities.mockReset().mockReturnValue([]);
  desktopModelGroupRuntime.dispose();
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

  // Remote PAYG-only pool (subscription exhausted, merged API key ready) is kept in paygReserve under expiring (Auto) mode.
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
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2', agentDeviceId: 'mac-mini' },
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
  host.pluginAccounts.set(engine.providerId, [{
    id: 'a1', label: 'A1', paused: false, usable: false, admissible: true, running: 0,
    usage: { updatedAt: now, windows: [{ label: 'Weekly', remainingPercent: 0, resetsAt: resetsAtMs, models: ['claude'] }] },
  }]);
  const pluginLimited = await resolver.resolve({ selection: { type: 'route', id: 'single-plugin-pool' }, dryRun: true });
  expect(pluginLimited).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(pluginLimited.trace[0]).toMatchObject({ providerId: engine.providerId, state: 'skipped', why: 'limited', limitedUntilMs: resetsAtMs });

  host.pluginAccounts.set(engine.providerId, [{ id: 'a1', label: 'A1', paused: false, usable: false, admissible: false, running: 0 }]);
  const pluginUnavailable = await resolver.resolve({ selection: { type: 'route', id: 'single-plugin-pool' }, dryRun: true });
  expect(pluginUnavailable).toMatchObject({ outcome: 'routed', route: { providerId: 'second-source' } });
  expect(pluginUnavailable.trace[0]).toMatchObject({ providerId: engine.providerId, state: 'skipped', why: 'unavailable' });
});
