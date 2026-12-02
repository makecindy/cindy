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
  quotaSources: [] as ReturnType<typeof pluginEngineSource>[],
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
vi.mock('../../provider-group/runtime.js', () => ({}));
vi.mock('../../provider-group/store.js', () => ({ readProviderGroup: () => null }));
vi.mock('../../quota-overview/service.js', () => ({
  getQuotaOverviewService: () => ({
    lease: () => {},
    latest: () => null,
    fresh: async () => ({ input: { sources: host.quotaSources } }),
  }),
}));
vi.mock('../../scheduler-host/billingHolds.js', () => ({}));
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
  host.quotaSources = [];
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
