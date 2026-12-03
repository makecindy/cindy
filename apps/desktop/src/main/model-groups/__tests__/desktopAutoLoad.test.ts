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
import type { ModelGroupRoute } from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { pluginEngineSource } from '../../menubar/collect.js';
import type { LocalSubscriptionAccountSource } from '../../subscription-accounts/runtime.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { desktopModelGroupRuntime, resolver } from '../desktopResolver.js';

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
  accounts: [] as LocalSubscriptionAccountSource[],
  coolingAccounts: new Set<string>(),
  poolScheduling: vi.fn<(...args: unknown[]) => Promise<{ accounts: number; full: boolean } | null>>()
    .mockResolvedValue(null),
  engines: [] as PluginEngineView[],
  pluginPoolSources: new Map<string, { id: string; label: string; paused: boolean; usable: boolean; running: number; supportedModelIds?: ReadonlySet<string> }[] | null>(),
  pluginProbeOverride: null as ((providerId: string, model?: string, accountId?: string, options?: { mode?: 'cached' | 'budget' | 'wait' }) => Promise<{ available: boolean; pending: boolean }>) | null,
  pluginPoolReads: 0,
  quotaSources: [] as ReturnType<typeof pluginEngineSource>[],
  providerGroups: new Set<string>(),
  providerGroupChangedListeners: new Set<(providerId: string) => void>(),
  providerGroupPick: vi.fn<() => Promise<{ kind: 'none' } | { kind: 'unavailable'; full?: boolean } | { kind: 'picked'; facts?: { urgency?: number; headroom?: number } }>>()
    .mockResolvedValue({ kind: 'none' }),
}));

vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: () => ({ getSessionActivitySnapshots: host.activities }),
}));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'load-test-owner' }));
vi.mock('../../device-link/index.js', () => ({}));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  onProviderShareReceivedChanged: () => () => {},
  onReceivedShareCatalogChanged: () => () => {},
}));
vi.mock('../../device-link/remoteModelAccess.js', () => ({}));
vi.mock('../../goal-host/index.js', () => ({}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({
    listProviders: async () => [...sources, 'openai'].map(id => ({
      id, name: id, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt-6', name: 'GPT-6' }] },
    }) as unknown as ProviderView),
  }),
}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({ listPluginEngineViews: () => host.engines, onPluginEnginesChanged: () => {} }));
vi.mock('../../maker-ipc/workerAgentLocations.js', () => ({
  readWorkerAgentLocations: async () => ({ locations: [] }),
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({}));
vi.mock('../../provider-group/runtime.js', () => ({
  getProviderGroupRouter: () => ({ pick: () => host.providerGroupPick() }),
}));
vi.mock('../../provider-group/store.js', () => ({
  readProviderGroup: (id: string) => (host.providerGroups.has(id) ? { providerId: id, members: [] } : null),
  onProviderGroupChanged: (listener: (providerId: string) => void) => {
    host.providerGroupChangedListeners.add(listener);
    return () => host.providerGroupChangedListeners.delete(listener);
  },
}));
vi.mock('../../quota-overview/service.js', () => ({
  getQuotaOverviewService: () => ({
    lease: () => {},
    latest: () => null,
    fresh: async () => ({ input: { sources: host.quotaSources } }),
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
  listSubscriptionPoolSources: (providerId: string) => (providerId === 'openai' ? host.accounts : []),
  onSubscriptionAccountsChanged: () => {},
  readSubscriptionPoolScheduling: (...args: unknown[]) => host.poolScheduling(...args),
}));
vi.mock('../../usage/modelPricing.js', () => ({}));
vi.mock('../../usage/referenceModelPricing.js', () => ({}));
vi.mock('../../remote-agent/controller/deviceCatalog.js', () => ({}));
vi.mock('../../usage/ledgerCurrency.js', () => ({}));
vi.mock('../autoUsageProfile.js', async importOriginal => ({
  ...await importOriginal<typeof import('../autoUsageProfile.js')>(),
  readLocalAutoUsageSamples: async () => [],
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
  getPluginModelPickerAgents: () => ['codex'],
  isPluginRouteHarnessInstalled: async () => true,
}));

afterEach(() => {
  clearSessionProvider('busy-task');
  host.route = null;
  host.accounts = [];
  host.coolingAccounts.clear();
  host.poolScheduling.mockReset().mockResolvedValue(null);
  host.engines = [];
  host.pluginPoolSources.clear();
  host.pluginPoolReads = 0;
  host.quotaSources = [];
  host.providerGroups.clear();
  host.providerGroupPick.mockReset().mockResolvedValue({ kind: 'none' });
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

  // 3. 账号恢复可用(usable: true)：重新优先选中本机 pooledEngine。
  host.pluginPoolSources.set(pooledEngine.providerId, [
    { id: 'default', label: 'hh@example.test', paused: false, usable: true, running: 0 },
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
  host.providerGroupPick.mockResolvedValueOnce({ kind: 'unavailable', full: false });
  const whileUnavailable = await resolver.resolve({ selection, dryRun: true });
  expect(whileUnavailable).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] } });
  expect(whileUnavailable.trace[0]).toMatchObject({ providerId: sources[0], state: 'skipped', why: 'limited' });

  host.providerGroupPick.mockResolvedValueOnce({ kind: 'picked', facts: { urgency: 1, headroom: 80 } });
  const afterRecovery = await resolver.resolve({ selection, dryRun: true });
  expect(afterRecovery).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(2);

  // 2) Healthy probe is cached until onProviderGroupChanged invalidates that providerId.
  const cachedHealthy = await resolver.resolve({ selection, dryRun: true });
  expect(cachedHealthy).toMatchObject({ outcome: 'routed', route: { providerId: sources[0] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(2);

  for (const listener of host.providerGroupChangedListeners) listener(sources[0]);
  host.providerGroupPick.mockResolvedValueOnce({ kind: 'unavailable', full: false });
  const afterGroupChange = await resolver.resolve({ selection, dryRun: true });
  expect(afterGroupChange).toMatchObject({ outcome: 'routed', route: { providerId: sources[1] } });
  expect(host.providerGroupPick).toHaveBeenCalledTimes(3);
});
