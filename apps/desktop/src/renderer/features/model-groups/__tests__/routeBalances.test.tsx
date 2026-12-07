// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：buildRelationGraph(设置里的关系图、模型选择器左栏、任务右下角用量指示器共用的那一份计算)给一条路由
 *   算出的混合余额、它的悬停卡片，以及「快重置还没用完」的账号；accountResetSoon(判断一个账号有没有这种额度)。
 * - 规则依据：2026-11-30 用户裁决——各处都显示混合的余额，哪个账号快用完由路由去换、不用提醒；用户只需要关心一种情况：
 *   有额度快重置了、照现在的速度还用不完(model-groups.md §3.5、lib/quotaHeadline.ts；阈值用 quota-level 各端共用的那一条)。
 * - 现有覆盖缺口：ModelGroupsOverview.test.tsx 只约束关系图画出来的格子与数字；「快重置」此前只在模型选择器里按周限单独算，
 *   路由这一级没有，也没有测试约束它不把暂停的账号、路由里关掉的来源算进去。
 * - 最小失败输入：一条路由、一个本机供应商、三个账号(一个六小时内重置还剩一半、一个正常、一个暂停且同样快重置)；
 *   再把这个来源在路由里关掉。失效后果：选择器和右下角提醒用户去加快用一个路由根本不会用的账号，或者该提醒时不提醒。
 * - tier：unit(纯计算，jsdom 只为 lucide 图标)。实测耗时：单独运行约 1 秒。
 */
import { renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  providers: [] as Array<Record<string, unknown>>,
  engines: [] as Array<Record<string, unknown>>,
  pools: new Map<string, unknown>(),
}));

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
const i18nMock = { t: (key: string) => key, i18n: { language: 'en' } };
vi.mock('react-i18next', () => ({ useTranslation: () => i18nMock }));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroupCandidateNames: () => (candidate: { model: string; providerId: string }) => ({
    modelName: candidate.model,
    sourceName: candidate.providerId === 'anthropic' ? 'Anthropic' : candidate.providerId === 'acp-plugin:antigravity:agy' ? 'Antigravity' : candidate.providerId,
    sourceLabel: candidate.providerId === 'anthropic' ? 'Anthropic' : candidate.providerId === 'acp-plugin:antigravity:agy' ? 'Antigravity' : candidate.providerId,
    known: true,
    connected: true,
  }),
}));
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({ useLocalProviderGroups: () => ({}) }));
vi.mock('@/hooks/usePluginEngines', () => ({ usePluginEngines: () => mockState.engines }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: mockState.providers }) }));
vi.mock('@/hooks/useLiveQuotaForeground', () => ({ useLiveQuotaForeground: (live: boolean) => live }));
vi.mock('@/features/model-groups/providerAccountPools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providerAccountPools')>();
  return {
    ...actual,
    useProviderAccountPools: (ids: readonly string[]) =>
      new Map(ids.flatMap((id) => (mockState.pools.has(id) ? [[id, mockState.pools.get(id)]] : []))),
    useRemoteProviderAccountPools: () => new Map(),
    useShareQuotaAccounts: () => new Map(),
  };
});

import type { TFunction } from 'i18next';
import { accountRemainingPercent } from '@cindy/maker-shared/mixed-balance';
import { computeWeightedQuotaPool } from '@cindy/maker-shared/quota-pool-math';
import { capacityGroupPoolKey } from '@cindy/maker-shared/subscription-capacity';

import type { ModelGroupRoute, ModelGroupsConfig, ModelGroupSourceRoute } from '../../../../shared/modelGroups';
import type { SubscriptionAccountView, SubscriptionPoolView } from '../../../../shared/subscriptionAccounts';
import { accountResetSoon, shareAccountLeftPercent } from '../providerAccountPools';
import {
  buildRelationGraph,
  relatedGraph,
  routeBalanceKey,
  routeBalanceSignature,
  useRelationGraphData,
  useSelectionBalance,
  type CandidateNames,
  type RelationGraphInput,
} from '../relationGraph';

beforeEach(() => {
  mockState.providers = [];
  mockState.engines = [];
  mockState.pools = new Map();
});

const HOUR = 3_600;
const nowSec = () => Math.floor(Date.now() / 1000);
// #14738 (unit): opening the overview must read a routed default Codex login
// even before the user configures a multi-account pool.
it('loads the single local subscription used by the overview', () => {
  const providerId = 'openai';
  mockState.providers = [{ id: providerId, connected: true }];
  const single = { providerId, accounts: [{ id: 'default', accountKey: 'verified' }] };
  mockState.pools.set(providerId, single);
  const config: ModelGroupsConfig = { routes: [{ id: 'r', name: 'OpenAI', strategy: 'order',
    candidates: [{ agentKind: 'codex', providerId, model: 'sol' }] }] };
  const { result } = renderHook(() => useRelationGraphData(config));
  expect(result.current.pools.get(providerId)).toBe(single);
});
const t = ((key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key)) as unknown as TFunction;

// #14738 + 2026-12-06 flat capacity-weighted aggregation & 5h-exhausted-only rule:
// deduplicates overlapping verified logins across devices; healthy 5h (>0%) always stays on weekly
// capacity (`one` has 7d=90% alongside 5h=80%, so 2 distinct accounts -> 65%, 3 -> 50%, and lone
// active `one` in `disabled source` -> 90%).
it.each([
  { label: 'local newer', remoteNewer: false, remoteKey: 'same', duration: 300, off: false, expected: 65 },
  { label: 'remote newer', remoteNewer: true, remoteKey: 'same', duration: 300, off: false, expected: 65 },
  { label: 'different login', remoteNewer: false, remoteKey: 'distinct', duration: 300, off: false, expected: 50 },
  { label: 'unknown login', remoteNewer: false, remoteKey: undefined, duration: 300, off: false, expected: 50 },
  { label: 'different window', remoteNewer: false, remoteKey: 'same', duration: 10080, off: false, expected: 50 },
  { label: 'disabled source', remoteNewer: false, remoteKey: 'same', duration: 300, off: true, expected: 90 },
])('aggregates OpenAI windows for $label', ({ remoteNewer, remoteKey, duration, off, expected }) => {
  const reset = nowSec() + HOUR;
  const slot = (id: string, accountKey: string | undefined, left: number, updatedAt: number, windowMinutes = 300): SubscriptionAccountView => ({
    ...account(id, 0, HOUR), accountKey,
    usage: { codex: { credits: null, buckets: { codex: {
      limitId: 'codex', limitName: null, updatedAt, primary: { usedPercent: 100 - left, windowMinutes, resetsAt: reset },
      secondary: id === 'one' ? { usedPercent: 10, windowMinutes: 10080, resetsAt: reset + 86400 } : null,
    } } } },
  });
  const pool = (...accounts: SubscriptionAccountView[]): SubscriptionPoolView => ({
    providerId: 'openai', configured: true, strategy: 'expiring', accounts,
  });
  const local = { agentKind: 'codex', providerId: 'openai', model: 'sol' } as const;
  const remote = { ...local, agentDeviceId: 'laptop', off };
  const graph = buildRelationGraph({
    userRoutes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: [local, remote] }], providerRoutes: [], standalone: [],
    pools: new Map([['openai', pool(slot('one', 'same', remoteNewer ? 20 : 80, remoteNewer ? 1 : 2))]]),
    remotePools: new Map([['laptop\u0000openai', pool(slot('two', remoteKey, remoteNewer ? 80 : 20, remoteNewer ? 2 : 1, duration), slot('three', 'other', 40, 2))]]),
    shareQuota: new Map(), providerGroups: {}, providerName: () => 'OpenAI', providerIcon: () => null, payAsYouGo: () => false,
    decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
    namesOf: () => ({ provider: undefined, modelName: 'sol', sourceName: 'OpenAI', sourceLabel: 'OpenAI', known: true, connected: true }), t, locale: 'en',
  });
  expect(graph.groups.flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey('r'))?.left).toBe(expected);
});
/** 一个 Claude 订阅账号：周限用了 weekUsed%，weekResetIn 秒后重置。 */
const account = (id: string, weekUsed: number, weekResetIn: number, extra: Partial<SubscriptionAccountView> = {}): SubscriptionAccountView => ({
  id, identity: `${id}@example.com`, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0,
  usage: { claude: {
    fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
    sevenDay: { utilization: weekUsed, resetsAt: nowSec() + weekResetIn },
  } },
  ...extra,
} as unknown as SubscriptionAccountView);

it.each(['Ultra', 'Max'])('weights the canonical Max 20x tier instead of the %s display name', (planDisplayName) => {
  const providerId = 'anthropic';
  const graph = buildRelationGraph({
    userRoutes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: [{ agentKind: 'cc', providerId, model: 'opus' }] }],
    providerRoutes: [], standalone: [],
    pools: new Map([[providerId, { providerId, configured: true, strategy: 'expiring', accounts: [
      account('max', 100, 48 * HOUR, { planTier: 'max_20x', planDisplayName }),
      account('pro', 0, 48 * HOUR, { plan: 'Pro' }),
    ] }]]),
    remotePools: new Map(), shareQuota: new Map(), providerGroups: {}, providerName: () => 'Anthropic',
    providerIcon: () => null, payAsYouGo: () => false, decisions: [], liveQuota: new Map(), liveNames: new Map(),
    onOpenRoute: () => {}, providerOpener: null,
    namesOf: () => ({ provider: undefined, modelName: 'Opus', sourceName: 'Anthropic', sourceLabel: 'Anthropic', known: true, connected: true }), t, locale: 'en',
  });
  expect(graph.groups.flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey('r'))?.left).toBe(5);
});

it.each([false, true])('counts each independent quota group of a verified plugin login once (reversed: %s)', (reversed) => {
  const providerId = 'acp-plugin:antigravity:agy';
  const now = Date.now();
  const windows = [
    { label: 'Claude · weekly', models: ['claude-opus-5-5', 'claude-sonnet-5'], remainingPercent: 100 },
    { label: 'Gemini · weekly', models: ['gemini-4-neon'], remainingPercent: 0 },
  ];
  const candidates = windows.flatMap((window) => window.models.map((model) => ({ agentKind: 'acp' as const, providerId, model })));
  const subscription = account('agy', 0, 48 * HOUR, {
    accountKey: 'verified-plugin',
    usage: { plugin: { updatedAt: now, windows: windows.map((window) => ({
      ...window, windowMinutes: 10_080, resetsAt: now + 48 * HOUR * 1000,
    })) } },
    capacity: ([['Claude', 100], ['Gemini', 900]] as const).map(([group, usd]) => ({
      poolKey: capacityGroupPoolKey(group), windowMinutes: 10_080, status: 'ready',
      fullUsd: usd, fullTokens: null, remainingUsd: null, remainingTokens: null,
      remainingPercent: null, currentWindowUsd: 0, currentWindowTokens: 0,
      cacheReadRatio: null, sampleCount: 1, observedDeltaPercent: 20, requiredDeltaPercent: 10, updatedAtMs: now,
    })),
  });
  const graph = buildRelationGraph({
    userRoutes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: reversed ? candidates.reverse() : candidates }],
    providerRoutes: [], standalone: [],
    pools: new Map([[providerId, { providerId, configured: true, strategy: 'expiring', accounts: [subscription] }]]),
    remotePools: new Map(), shareQuota: new Map(), providerGroups: {}, providerName: () => 'Antigravity',
    providerIcon: () => null, payAsYouGo: () => false, decisions: [], liveQuota: new Map(), liveNames: new Map(),
    onOpenRoute: () => {}, providerOpener: null,
    namesOf: (candidate) => ({ provider: undefined, modelName: candidate.model, sourceName: 'Antigravity', sourceLabel: 'Antigravity', known: true, connected: true }), t, locale: 'en',
  });
  const route = graph.groups.flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey('r'));
  expect(route?.left).toBe(10);
  expect(route?.poolSummary?.measuredMemberCount).toBe(2);
});

it('flags only quota that is about to reset unused: long windows within a day, never the 5-hour window', () => {
  const now = Date.now();
  // 周限还剩一半、五小时后重置：照这个速度用不完，六小时内为 crit。
  expect(accountResetSoon(account('a', 50, 5 * HOUR), now)).toMatchObject({ level: 'crit', remaining: 50 });
  // 二十小时后重置：一天内为 warn。
  expect(accountResetSoon(account('a', 50, 20 * HOUR), now)).toMatchObject({ level: 'warn', remaining: 50 });
  // 还有三天、或照现在的速度到重置前就用完了(已用 99%)：不提醒。
  expect(accountResetSoon(account('a', 50, 72 * HOUR), now)).toBeNull();
  expect(accountResetSoon(account('a', 99, 5 * HOUR), now)).toBeNull();
  // 「一定量」：照现在的速度到重置时估计只剩不到 10 个百分点的(已用 92%，差不多正好用完)也不提醒。
  expect(accountResetSoon(account('a', 92, 5 * HOUR), now)).toBeNull();
  expect(accountResetSoon(account('a', 85, 5 * HOUR), now)).toMatchObject({ level: 'crit', remaining: 15 });
  // 五小时窗口剩得再多、再快重置也不算(它总在一天内重置)。
  expect(accountResetSoon({ usage: { claude: { fiveHour: { utilization: 5, resetsAt: nowSec() + 600 } } } } as unknown as SubscriptionAccountView, now)).toBeNull();
});

it('gives a route the average of the accounts it uses and lists the ones about to reset unused, skipping paused accounts and switched-off sources', () => {
  const route: ModelGroupRoute = { id: 'main', name: 'Main', strategy: 'order',
    candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'opus' }] };
  const pool = { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [
    account('soon', 50, 5 * HOUR),
    account('fine', 20, 100 * HOUR),
    account('held', 50, 5 * HOUR, { paused: true }),
  ] } as unknown as SubscriptionPoolView;
  const namesOf = (() => ({ modelName: 'Opus', sourceName: 'Anthropic', sourceLabel: 'Anthropic', known: true, connected: true })) as unknown as CandidateNames;
  const input = (routes: ModelGroupRoute[]): RelationGraphInput => ({
    userRoutes: routes, providerRoutes: [], standalone: [], pools: new Map([['anthropic', pool]]), remotePools: new Map(), shareQuota: new Map(),
    providerGroups: {}, providerName: () => 'Anthropic', providerIcon: () => null, payAsYouGo: () => false, decisions: [],
    liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null, namesOf, t, locale: 'en',
  });
  const routeNode = (routes: ModelGroupRoute[]) => buildRelationGraph(input(routes)).groups
    .flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey('main'))!;
  // The status overlay must preserve the quota card's existing note for a paused account.
  const merged = { ...input([]), providerRoutes: [{ route: { id: 'auto:anthropic', name: 'Anthropic', strategy: 'order' as const,
    sources: [{ providerId: 'anthropic' }] }, children: [route] }] };
  const source = buildRelationGraph({ ...merged, availability: { candidate: () => null, source: () => null } })
    .groups.flatMap(group => group.sources).find(node => node.candidate?.providerId === 'anthropic')!;
  const billingCell = (agents: Array<'pi' | 'cc'>) => buildRelationGraph({
    ...merged, pools: new Map(), payAsYouGo: (_id, agent) => agent === 'pi',
    providerRoutes: merged.providerRoutes.map(item => ({
      ...item, children: [{ ...route, candidates: agents.map(agentKind => ({ ...route.candidates[0]!, agentKind })) }],
    })),
  }).groups.flatMap(group => group.sources).find(node => node.candidate?.providerId === 'anthropic');
  expect(billingCell(['pi'])?.payg).toBe(true);
  expect(billingCell(['pi', 'cc'])?.payg).toBe(false);
  expect(billingCell(['cc', 'pi'])?.payg).toBe(false);

  expect(source.left).toBe(65);
  expect(source.usageCard?.details).toContainEqual(expect.stringContaining('modelGroups.overview.balance.off'));

  const node = routeNode([route]);
  // 两个在用的账号各自最紧的窗口：周限剩 50 与 80，平均 65；暂停的不算。
  expect(node.left).toBe(65);
  expect(node.resetSoon).toEqual([expect.objectContaining({ name: 'soon@example.com', level: 'crit', remaining: 50 })]);
  // 悬停卡片里收成一块写：是谁、还剩多少、什么时候重置；不再是一条条标红的提示。
  expect(node.usageCard?.expiring).toEqual(node.resetSoon);
  expect(node.usageCard?.notices ?? []).toEqual([]);
  // 两个以上来源时卡片写「剩余 N%」，不写「平均」。
  expect(node.usageCard?.identity ?? '').not.toContain('average');

  // 审查 2026-12-05：账号格自己的那份配额此前按显示名拼 id，同名账号对不上「尽情用」的占比；
  // 指纹此前只看第一波恢复，成员占比变了卡片不重画。
  const own = buildRelationGraph(input([route])).accounts.filter((cell) => cell.poolMembers?.length === 1);
  expect(own.length).toBeGreaterThan(0);
  for (const cell of own) expect(cell.poolMembers![0]!.id).toBe(cell.id);
  const weighted = computeWeightedQuotaPool(own.map((cell) => cell.poolMembers![0]!), Date.now())!;
  const balance = { name: 'Main', left: node.left ?? null, usageCard: node.usageCard ?? null, resetSoon: node.resetSoon ?? [], pool: weighted };
  const moved = { ...weighted, members: weighted.members.map((member, index) => (index === 0 ? { ...member, sharePercent: member.sharePercent + 1 } : member)) };
  expect(routeBalanceSignature({ ...balance, pool: moved })).not.toBe(routeBalanceSignature(balance));

  // 这个来源在路由里关掉了：路由不用它，不为它的账号提醒，也不拿它算平均。
  const off = routeNode([{ ...route, candidates: [{ ...route.candidates[0]!, off: true }] }]);
  expect(off.resetSoon ?? []).toEqual([]);
  expect(off.usageCard?.expiring ?? []).toEqual([]);
});

it('scopes account remaining, reset-soon, and share left percentages strictly to the selected model windows', () => {
  const now = Date.now();
  const fableAccount = account('a', 20, 72 * HOUR, {
    usage: {
      claude: {
        fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 20, resetsAt: nowSec() + 72 * HOUR },
        scoped: [
          { modelId: null, modelDisplayName: 'Fable', utilization: 100, resetsAt: nowSec() + 48 * HOUR },
        ],
      },
    },
  });
  // 不指定模型时取全账号最紧(Fable 已用完 → 0%)；指定 Fable 5.2 取 Fable 周限(0%)；指定 Opus 4.7 只看 5h 与总 7d(80%)。
  expect(accountRemainingPercent(fableAccount.usage, now)).toBe(0);
  expect(accountRemainingPercent(fableAccount.usage, now, { id: 'claude-fable-5-2', displayName: 'Fable 5.2' })).toBe(0);
  expect(accountRemainingPercent(fableAccount.usage, now, { id: 'claude-opus-4-7', displayName: 'Opus 4.7' })).toBe(80);

  // 总览提醒选最早重置的合格窗口；显式选模型时只纳入对应周限。
  const reset = Math.floor(now / 1000);
  const fableExpiring = account('b', 20, 72 * HOUR, {
    usage: {
      claude: {
        fiveHour: { utilization: 10, resetsAt: reset + HOUR },
        sevenDay: { utilization: 20, resetsAt: reset + 72 * HOUR },
        scoped: [
          { modelId: null, modelDisplayName: 'Haiku', utilization: 20, resetsAt: reset },
          { modelId: null, modelDisplayName: 'Sonnet', utilization: 10, resetsAt: reset + 5 * HOUR },
          { modelId: null, modelDisplayName: 'Fable', utilization: 50, resetsAt: reset + 2 * HOUR },
        ],
      },
    },
  });
  const fableReminder = { level: 'crit', remaining: 50, resetsAt: reset + 2 * HOUR };
  expect(accountResetSoon(fableExpiring, now)).toEqual(fableReminder);
  expect(accountResetSoon(fableExpiring, now, { id: 'claude-fable-5-2', displayName: 'Fable 5.2' })).toEqual(fableReminder);
  expect(accountResetSoon(fableExpiring, now, { id: 'claude-opus-4-7', displayName: 'Opus 4.7' })).toBeNull();
  expect(accountResetSoon(fableExpiring, (reset + 2 * HOUR) * 1000)).toEqual({
    level: 'crit', remaining: 90, resetsAt: reset + 5 * HOUR,
  });

  // Codex：指定 chatgpt/gpt-5.3-codex-spark 时匹配 Spark 独立 bucket(剩 15%)，指定 gpt-5.4 用通用 bucket(剩 70%)。
  const codexUsage = {
    codex: {
      buckets: {
        codex: { primary: { usedPercent: 30, resetsAt: nowSec() + HOUR }, secondary: { usedPercent: 20, resetsAt: nowSec() + 72 * HOUR } },
        spark: { limitName: 'GPT-5.3-Codex-Spark', primary: { usedPercent: 85, resetsAt: nowSec() + HOUR } },
      },
    },
  };
  expect(accountRemainingPercent(codexUsage, now, { id: 'chatgpt/gpt-5.3-codex-spark' })).toBe(15);
  expect(accountRemainingPercent(codexUsage, now, { id: 'gpt-5.4' })).toBe(70);

  // 2026-12-06 规则：5h > 0% 时直接返回周限，仅当 5h === 0% 真正限流且周限 > 0% 时返回 0%。
  const claudeHealthyTight = { claude: {
    fiveHour: { utilization: 95, resetsAt: nowSec() + HOUR },
    sevenDay: { utilization: 2, resetsAt: nowSec() + 6 * 24 * HOUR },
  } };
  const claudeBlocked = { claude: {
    fiveHour: { utilization: 100, resetsAt: nowSec() + HOUR },
    sevenDay: { utilization: 2, resetsAt: nowSec() + 6 * 24 * HOUR },
  } };
  expect(accountRemainingPercent(claudeHealthyTight, now)).toBe(98);
  expect(accountRemainingPercent(claudeBlocked, now)).toBe(0);
  const pluginHealthyAndBlocked = (shortRemaining: number) => ({
    plugin: {
      windows: [
        { label: 'Gemini Models · weekly', models: ['gemini-4-neon'], windowMinutes: 10080, remainingPercent: 98, resetsAt: now + 6 * 24 * 3600_000 },
        { label: '5h', windowMinutes: 300, remainingPercent: shortRemaining, resetsAt: now + 3 * 3600_000 },
      ],
    },
  });
  expect(accountRemainingPercent(pluginHealthyAndBlocked(93), now)).toBe(98);
  expect(accountRemainingPercent(pluginHealthyAndBlocked(0.4), now)).toBe(98);
  expect(accountRemainingPercent(pluginHealthyAndBlocked(0), now)).toBe(0);

  // 分享账号同样遵循 5h>0% 显示周限、仅 5h=0% 限流才降到 0%。
  expect(shareAccountLeftPercent({
    state: 'ready',
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session', label: '5h', remainingPercent: 40, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
      { kind: 'week', label: '7d', remainingPercent: 95, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10080 },
    ],
  }, now)).toBe(95);
  expect(shareAccountLeftPercent({
    state: 'ready',
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session', label: '5h', remainingPercent: 0.4, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
      { kind: 'week', label: '7d', remainingPercent: 95, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10080 },
    ],
  }, now)).toBe(95);
  expect(shareAccountLeftPercent({
    state: 'ready',
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session', label: '5h', remainingPercent: 0, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
      { kind: 'week', label: '7d', remainingPercent: 95, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10080 },
    ],
  }, now)).toBe(0);

  // 分享账号：scoped 窗口只对匹配的模型生效。
  const sharedAccount = {
    state: 'ready' as const,
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session' as const, label: '5h', remainingPercent: 90, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
      { kind: 'week' as const, label: '7d', remainingPercent: 80, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10080 },
      { kind: 'scoped' as const, label: 'Fable', remainingPercent: 0, resetsAt: now + 48 * HOUR * 1000, windowMinutes: 10080 },
    ],
  };
  expect(shareAccountLeftPercent(sharedAccount, now, { id: 'claude-fable-5-2', displayName: 'Fable 5.2' })).toBe(0);
  expect(shareAccountLeftPercent(sharedAccount, now, { id: 'claude-opus-4-7', displayName: 'Opus 4.7' })).toBe(80);
});

it.each([false, true])('keeps short-only shared plugin quota separate from other cycles (reversed: %s)', (reversed) => {
  const now = Date.now();
  const windows = [
    { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10_080 },
    { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 2, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
    { kind: 'session' as const, label: 'Claude Models · 1h', remainingPercent: 10, resetsAt: now + HOUR * 1000, windowMinutes: 60 },
  ];
  const account = { state: 'ready' as const, updatedAt: now, balance: null, windows: reversed ? [...windows].reverse() : windows };
  expect(shareAccountLeftPercent(account, now)).toBe(10);
  expect(shareAccountLeftPercent(account, now, { id: 'gemini-4-neon' })).toBe(80);
});

it('shareAccountLeftPercent matches explicit window.models before label heuristics', () => {
  const now = Date.now();
  const account = {
    state: 'ready' as const,
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'week' as const, label: 'Weekly', remainingPercent: 92, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10_080, models: ['MODEL_PLACEHOLDER_M37'] },
      { kind: 'week' as const, label: 'Weekly', remainingPercent: 0, resetsAt: now + 24 * HOUR * 1000, windowMinutes: 10_080, models: ['claude-sonnet-4-6'] },
    ],
  };
  expect(shareAccountLeftPercent(account, now, { id: 'MODEL_PLACEHOLDER_M37', displayName: 'Gemini 3.1 Pro' })).toBe(92);
  expect(shareAccountLeftPercent(account, now, { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' })).toBe(0);
});

it('useSelectionBalance scopes expanded merged routes strictly to that model and its serving members', () => {
  const anthropicA = account('acc-a', 20, 72 * HOUR, {
    identity: 'a@anthropic.test',
    usage: {
      claude: {
        fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 20, resetsAt: nowSec() + 72 * HOUR },
        scoped: [{ modelId: null, modelDisplayName: 'Fable', utilization: 100, resetsAt: nowSec() + 48 * HOUR }],
      },
    },
  });
  const anthropicB = account('acc-b', 30, 72 * HOUR, {
    identity: 'b@anthropic.test',
    usage: {
      claude: {
        fiveHour: { utilization: 15, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 30, resetsAt: nowSec() + 72 * HOUR },
        scoped: [{ modelId: null, modelDisplayName: 'Fable', utilization: 80, resetsAt: nowSec() + 48 * HOUR }],
      },
    },
  });
  const agyAccount = {
    id: 'agy-1', identity: 'agy@example.com', paused: false, limit: 4, weight: 1, directory: 'agy', status: 'ready', running: 0,
    usage: {
      plugin: {
        windows: [
          { label: 'Claude', remainingPercent: 42, resetsAt: Date.now() + 4 * HOUR * 1000, models: ['claude-opus-4-7-thinking'] },
          { label: 'Gemini', remainingPercent: 10, resetsAt: Date.now() + 4 * HOUR * 1000, models: ['gemini-3-pro'] },
        ],
      },
    },
  } as unknown as SubscriptionAccountView;

  // 一个账号只在本路由关闭，另一个没有进入 Opus 的展开路由；两者都能读到余额。
  const otherAgyAccount = (id: string): SubscriptionAccountView => ({
    ...agyAccount,
    id,
    identity: id + '@example.com',
    usage: { plugin: { updatedAt: Date.now(), windows: [
      { label: 'Claude', remainingPercent: 94, resetsAt: Date.now() + 4 * HOUR * 1000, windowMinutes: 10080, models: ['claude-opus-4-7-thinking'] },
    ] } },
  });

  mockState.providers = [
    { id: 'anthropic', name: 'Anthropic', connected: true, subscriptionAccountPool: 'anthropic' },
  ];
  mockState.engines = [
    { key: 'antigravity', providerId: 'acp-plugin:antigravity:agy', name: 'Antigravity', accounts: true },
  ];
  mockState.pools = new Map<string, SubscriptionPoolView>([
    ['anthropic', { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [anthropicA, anthropicB] } as unknown as SubscriptionPoolView],
    ['acp-plugin:antigravity:agy', { providerId: 'acp-plugin:antigravity:agy', configured: true, strategy: 'expiring', accounts: [agyAccount, otherAgyAccount('agy-off'), otherAgyAccount('agy-not-in-model')] } as unknown as SubscriptionPoolView],
  ]);

  const sourceRoute: ModelGroupSourceRoute = {
    id: 'auto:anthropic',
    name: 'Anthropic',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: 'anthropic', accountId: 'acc-a' },
      { providerId: 'anthropic', accountId: 'acc-b' },
      { providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-1' },
      { providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-off', off: true },
      { providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-not-in-model' },
    ],
  };
  const fableRoute: ModelGroupRoute = {
    id: 'src:fable',
    name: 'Fable 5.2',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-fable-5-2' },
    // Antigravity 不提供 Fable 5.2，只有 Anthropic 的两个账号在展开候选里。
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-fable-5-2' },
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-b', model: 'claude-fable-5-2' },
    ],
  };
  const opusRoute: ModelGroupRoute = {
    id: 'src:opus',
    name: 'Opus 4.7',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-4-7' },
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-opus-4-7' },
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-b', model: 'claude-opus-4-7' },
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-1', model: 'claude-opus-4-7-thinking' },
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-off', model: 'claude-opus-4-7-thinking', off: true },
    ],
  };
  const customWithMerged: ModelGroupRoute = {
    id: 'custom:fable',
    name: '主写代码',
    strategy: 'order',
    candidates: [
      {
        agentKind: 'cc',
        providerId: 'anthropic',
        accountId: 'acc-a',
        model: 'claude-fable-5-2',
        merged: { id: 'auto:anthropic', model: 'claude-fable-5-2' },
      },
    ],
  };
  const config: ModelGroupsConfig = {
    routes: [fableRoute, opusRoute, customWithMerged],
    sourceRoutes: [sourceRoute],
  };

  // 1) Fable 5.2：只算支持 Fable 的两个 Anthropic 账号(0% 与 20%，平均 10%)，彻底排除 Antigravity(42%)。
  const fable = renderHook(() => useSelectionBalance(config, {
    routeId: 'src:fable',
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    modelName: 'Fable 5.2',
  }));
  expect(fable.result.current?.name).toBe('Fable 5.2 · Anthropic');
  expect(fable.result.current?.left).toBe(10);
  expect(fable.result.current?.usageCard?.windows.map((w) => [w.title, Math.round(100 - w.window.utilization)])).toEqual([
    ['a@anthropic.test', 0],
    ['b@anthropic.test', 20],
  ]);

  // 2) Opus 4.7：Anthropic 2 个账号(80%、70%) + Antigravity 1 个账号(Claude 组 42%，不被 Gemini=10% 拉低)，
  // 扁平去重后按 3 个等权账号汇总：(80 + 70 + 42) / 3 = 64%。
  const opus = renderHook(() => useSelectionBalance(config, {
    routeId: 'src:opus',
    providerId: 'anthropic',
    modelId: 'claude-opus-4-7',
    modelName: 'Opus 4.7',
  }));
  expect(opus.result.current?.name).toBe('Opus 4.7 · Anthropic');
  expect(opus.result.current?.left).toBe(64);
  expect(opus.result.current?.usageCard?.windows.map((w) => [w.title, Math.round(100 - w.window.utilization)])).toEqual([
    ['Anthropic', 75],
    ['Antigravity', 42],
  ]);
  expect(opus.result.current?.usageCard?.expiring ?? []).toEqual([]);

  // 3) 自定义路由引用合并供应商的 Fable 5.2：按 Fable 5.2 展开算(10%)，同样不混入 Antigravity。
  const custom = renderHook(() => useSelectionBalance(config, { routeId: 'custom:fable', providerId: 'anthropic' }));
  expect(custom.result.current?.left).toBe(10);
  const customOpus: ModelGroupRoute = {
    ...customWithMerged,
    id: 'custom:opus',
    candidates: [{ ...opusRoute.candidates[0]!, merged: { id: sourceRoute.id, model: 'claude-opus-4-7' } }],
  };
  const customOpusBalance = renderHook(() => useSelectionBalance(
    { ...config, routes: [...config.routes, customOpus] }, { routeId: customOpus.id, providerId: 'anthropic' },
  ));
  expect(customOpusBalance.result.current?.left).toBe(64);
  expect(customOpusBalance.result.current?.usageCard?.expiring ?? []).toEqual([]);

  // 4) 未绑路由的多账号本机供应商：选 Opus 4.7 时按 Opus 窗口算(75%)，选 Fable 5.2 时按 Fable 窗口算(10%)。
  const standaloneOpus = renderHook(() => useSelectionBalance(config, {
    routeId: null,
    providerId: 'anthropic',
    modelId: 'claude-opus-4-7',
    modelName: 'Opus 4.7',
  }));
  expect(standaloneOpus.result.current?.name).toBe('Opus 4.7 · Anthropic');
  expect(standaloneOpus.result.current?.left).toBe(75);

  const standaloneFable = renderHook(() => useSelectionBalance(config, {
    routeId: null,
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    modelName: 'Fable 5.2',
  }));
  expect(standaloneFable.result.current?.name).toBe('Fable 5.2 · Anthropic');
  expect(standaloneFable.result.current?.left).toBe(10);

  // 5) 只有 1 个 Anthropic 账号提供 Fable 5.2(合并路由另一成员是不支持 Fable 的 Antigravity)时，返回 null 退回单账号芯片。
  const singleFableConfig: ModelGroupsConfig = {
    routes: [{
      ...fableRoute,
      candidates: [{ agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-fable-5-2' }],
    }],
    sourceRoutes: [{
      ...sourceRoute,
      sources: [
        { providerId: 'anthropic', accountId: 'acc-a' },
        { providerId: 'acp-plugin:antigravity:agy', sameModelsOnly: true },
      ],
    }],
  };
  const singleFable = renderHook(() => useSelectionBalance(singleFableConfig, {
    routeId: 'src:fable',
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    modelName: 'Fable 5.2',
  }));
  expect(singleFable.result.current).toBeNull();
});

// 2026-12-01 回归：别人分享的插件引擎（agentKind: 'acp' + agentDeviceId: 'share:...'）在关系图里
// 应照常展示不记名多账号格与按模型分组配额，单账号分享也直接回落显示余额；
// 未并入整条合并路由的独立共享插件引擎也应以独立节点显示并支持点击打开分享详情。
it('draws shared plugin engine accounts, scoped quota, and standalone shared plugin engine nodes in buildRelationGraph', () => {
  const now = Date.now();
  const shareMultiBareId = 'friend-agy-multi';
  const shareSingleBareId = 'friend-agy-single';
  const shareMultiId = `share:${shareMultiBareId}`;
  const shareSingleId = `share:${shareSingleBareId}`;
  const pluginProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const sharedMultiQuota = {
    group: false,
    accounts: [
      {
        state: 'ready' as const,
        updatedAt: now,
        balance: null,
        windows: [
          { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 80, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 10_080 },
          { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 10, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 300 },
        ],
      },
      {
        state: 'ready' as const,
        updatedAt: now,
        balance: null,
        windows: [
          { kind: 'scoped' as const, label: 'Claude', remainingPercent: 40, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 300 },
          { kind: 'scoped' as const, label: 'Gemini', remainingPercent: 30, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 300 },
        ],
      },
    ],
  };
  const sharedSingleQuota = {
    group: false,
    accounts: [
      {
        state: 'ready' as const,
        updatedAt: now,
        balance: null,
        windows: [
          { kind: 'scoped' as const, label: 'Claude', remainingPercent: 64, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 300 },
        ],
      },
    ],
  };
  const route: ModelGroupRoute = {
    id: 'custom:shared-acp',
    name: 'Shared Opus',
    strategy: 'order',
    candidates: [
      { agentKind: 'acp', providerId: pluginProviderId, agentDeviceId: shareMultiId, model: 'claude-opus-4-7-thinking' },
    ],
  };
  const opened: Array<{ providerId: string; agentDeviceId?: string }> = [];
  const namesOf = ((candidate: { providerId: string; agentDeviceId?: string; model: string }) => ({
    modelName: candidate.model,
    sourceName: 'Antigravity',
    sourceLabel: 'Antigravity · 来自朋友',
    location: '来自朋友',
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const input: RelationGraphInput = {
    userRoutes: [route],
    providerRoutes: [],
    standalone: [
      {
        providerId: pluginProviderId,
        agentDeviceId: shareMultiId,
        name: 'Antigravity',
        location: '来自朋友（双账号）',
      },
      {
        providerId: pluginProviderId,
        agentDeviceId: shareSingleId,
        name: 'Antigravity',
        location: '来自朋友（单账号）',
      },
    ],
    pools: new Map(),
    remotePools: new Map(),
    shareQuota: new Map([
      [shareMultiBareId, sharedMultiQuota],
      [shareSingleBareId, sharedSingleQuota],
    ]),
    providerGroups: {},
    providerName: () => 'Antigravity',
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: (source) => () => opened.push({ providerId: source.providerId, agentDeviceId: source.agentDeviceId }),
    namesOf,
    t,
    locale: 'en',
  };
  const graph = buildRelationGraph(input);

  // 1) 自定义路由里的共享插件引擎：按 Claude 模型组算两个不记名账号（80% 与 40%，平均 60%，不被 Gemini 拉低）。
  const allRoutes = graph.groups.flatMap((g) => g.routes);
  const routeNode = allRoutes.find((n) => n.id === routeBalanceKey('custom:shared-acp'))!;
  expect(routeNode.left).toBe(60);
  const shareAccountNodes = graph.accounts.filter((a) => a.id.startsWith(`account:${shareMultiId}\u0000${pluginProviderId}\u0000#`));
  expect(shareAccountNodes).toHaveLength(2);
  // 2) 独立共享插件引擎节点：双账号挂两个账号格（整体最紧 10% 与 30%，平均 20%），单账号直接显示 64% 且可点开分享详情。
  const standaloneMulti = allRoutes.find((n) => n.id === `route:standalone\u0000${shareMultiId}\u0000${pluginProviderId}`)!;
  expect(standaloneMulti).toBeTruthy();
  expect(standaloneMulti.left).toBe(20);
  const standaloneSingle = allRoutes.find((n) => n.id === `route:standalone\u0000${shareSingleId}\u0000${pluginProviderId}`)!;
  expect(standaloneSingle).toBeTruthy();
  expect(standaloneSingle.left).toBe(64);
  const scoped = buildRelationGraph({ ...input, userRoutes: [], scopedModel: { id: 'claude-opus-4-7-thinking' } });
  const scopedMulti = scoped.groups.flatMap((group) => group.routes).find((node) => node.id === standaloneMulti.id);
  expect(scopedMulti?.left).toBe(60);
  const sharedWindow = { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 80, resetsAt: now + 2 * HOUR * 1000, windowMinutes: 10_080 };
  const local = account('local', 20, 48 * HOUR, { usage: { plugin: { updatedAt: now, windows: [
    { label: sharedWindow.label, remainingPercent: 80, windowMinutes: 10_080, resetsAt: now + 48 * HOUR * 1000 },
    { label: 'Claude and GPT models · 5h', remainingPercent: 25, windowMinutes: 300, resetsAt: now + HOUR * 1000 },
  ] } } });
  const mixedRoute = buildRelationGraph({
    ...input, standalone: [], userRoutes: [{ ...route, candidates: [
      { ...route.candidates[0]!, agentDeviceId: shareSingleId },
      { ...route.candidates[0]!, agentDeviceId: undefined },
    ] }],
    pools: new Map([[pluginProviderId, { providerId: pluginProviderId, configured: true, strategy: 'expiring', accounts: [local] }]]),
    shareQuota: new Map([[shareSingleBareId, { ...sharedSingleQuota, accounts: [{ ...sharedSingleQuota.accounts[0]!, windows: [
      sharedWindow,
      { ...sharedWindow, kind: 'session', label: 'Claude and GPT models · 5h', remainingPercent: 25, windowMinutes: 300 },
      { ...sharedWindow, label: 'Gemini Models · weekly', remainingPercent: 0 },
    ] }] }]]),
  }).groups.flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey(route.id));
  expect(mixedRoute?.left).toBe(80);
  expect(mixedRoute?.poolSummary?.recovery.nextWave).toMatchObject({ atMs: sharedWindow.resetsAt, projectedPercent: 90 });
  standaloneSingle.open?.();
  expect(opened).toEqual([{ providerId: pluginProviderId, agentDeviceId: shareSingleId }]);
});

// 2026-12-02 用户反馈（dash）：关系图里悬停引用「Fable 5.2 · Anthropic」的自定义路由时，把不支持 Fable 的 Antigravity
// 和它的账号也连带高亮，且引用格第二行误写整条合并供应商的 4 个来源。
// 覆盖缺口：buildRelationGraph 与 relatedGraph 此前未给合并模型引用边带支持成员/账号范围，也未按该模型展开的候选计来源数。
// 最小失败输入：合并供应商 Anthropic 有本机 2 账号 + Mac mini + Antigravity(只借 Opus)，自定义路由 A 引用 Fable(3 来源)、
// 自定义路由 B 引用 Opus(4 来源)。失效后果：悬停 A/Fable 误亮 Antigravity；悬停 Antigravity 误亮 A/Fable。
it('scopes merged model reference edges, source counts, and hover highlights strictly to members supporting that model', () => {
  const agyProviderId = 'acp-plugin:antigravity:agy';
  const anthropicA = account('sub1', 20, 72 * HOUR, {
    identity: 'sub1@huang.co',
    usage: {
      claude: {
        fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 20, resetsAt: nowSec() + 72 * HOUR },
        scoped: [{ modelId: null, modelDisplayName: 'Fable', utilization: 100, resetsAt: nowSec() + 48 * HOUR }],
      },
    },
  });
  const anthropicB = account('sub3', 30, 72 * HOUR, {
    identity: 'sub3@huang.co',
    usage: {
      claude: {
        fiveHour: { utilization: 15, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 30, resetsAt: nowSec() + 72 * HOUR },
        scoped: [{ modelId: null, modelDisplayName: 'Fable', utilization: 100, resetsAt: nowSec() + 48 * HOUR }],
      },
    },
  });
  const agyAccount = {
    id: 'agy-1', identity: 'sub1@huang.co', paused: false, limit: 4, weight: 1, directory: 'agy', status: 'ready', running: 0,
    usage: {
      plugin: {
        windows: [
          { label: 'Claude', remainingPercent: 62, resetsAt: Date.now() + 4 * HOUR * 1000, models: ['claude-opus-5-5'] },
          { label: 'Gemini', remainingPercent: 40, resetsAt: Date.now() + 4 * HOUR * 1000, models: ['gemini-3-pro'] },
        ],
      },
    },
  } as unknown as SubscriptionAccountView;
  const agyAccount2 = {
    ...agyAccount,
    id: 'agy-2',
    identity: 'sub2@huang.co',
  } as unknown as SubscriptionAccountView;

  const sourceRoute: ModelGroupSourceRoute = {
    id: 'auto:anthropic',
    name: 'Anthropic',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: 'anthropic', accountId: 'sub1' },
      { providerId: 'anthropic', accountId: 'sub3' },
      { providerId: 'anthropic', agentDeviceId: 'mini' },
      { providerId: agyProviderId, sameModelsOnly: true },
    ],
  };
  const fableChild: ModelGroupRoute = {
    id: 'src:fable',
    name: 'Fable 5.2',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-fable-5-2' },
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub1', model: 'claude-fable-5-2' },
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub3', model: 'claude-fable-5-2' },
      { agentKind: 'cc', providerId: 'anthropic', agentDeviceId: 'mini', model: 'claude-fable-5-2' },
    ],
  };
  const opusChild: ModelGroupRoute = {
    id: 'src:opus',
    name: 'Opus 5.5',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-5-5' },
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub1', model: 'claude-opus-5-5' },
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub3', model: 'claude-opus-5-5' },
      { agentKind: 'cc', providerId: 'anthropic', agentDeviceId: 'mini', model: 'claude-opus-5-5' },
      { agentKind: 'acp', providerId: agyProviderId, model: 'claude-opus-5-5' },
    ],
  };
  const topAesthetic: ModelGroupRoute = {
    id: 'top',
    name: '顶级审美',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub1', model: 'claude-fable-5-2', merged: { id: 'auto:anthropic', model: 'claude-fable-5-2' } },
    ],
  };
  const dailyWork: ModelGroupRoute = {
    id: 'work',
    name: '工作主力',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub1', model: 'claude-opus-5-5', merged: { id: 'auto:anthropic', model: 'claude-opus-5-5' } },
    ],
  };
  const namesOf = ((candidate: { model: string; providerId: string; agentDeviceId?: string }) => ({
    modelName: candidate.model === 'claude-fable-5-2' ? 'Fable 5.2' : 'Opus 5.5',
    sourceName: candidate.providerId === agyProviderId ? 'Antigravity' : 'Anthropic',
    sourceLabel: candidate.providerId === agyProviderId ? 'Antigravity' : 'Anthropic',
    ...(candidate.agentDeviceId ? { location: 'Mac mini' } : {}),
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const graph = buildRelationGraph({
    userRoutes: [topAesthetic, dailyWork],
    providerRoutes: [{ route: sourceRoute, children: [fableChild, opusChild] }],
    standalone: [],
    pools: new Map<string, SubscriptionPoolView>([
      ['anthropic', { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [anthropicA, anthropicB] } as unknown as SubscriptionPoolView],
      [agyProviderId, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [agyAccount, agyAccount2] } as unknown as SubscriptionPoolView],
    ]),
    remotePools: new Map<string, SubscriptionPoolView>([
      ['mini\u0000anthropic', { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [account('sub2', 20, 72 * HOUR, { identity: 'sub2@huang.co' })] } as unknown as SubscriptionPoolView],
    ]),
    shareQuota: new Map(),
    providerGroups: {},
    providerName: (id) => (id === agyProviderId ? 'Antigravity' : 'Anthropic'),
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf,
    t,
    locale: 'en',
  });

  const modelSources = graph.groups.find((group) => group.key === 'model')!.sources;
  const providerSources = graph.groups.find((group) => group.key === 'provider')!.sources;
  const fableRef = modelSources.find((node) => node.name === 'Fable 5.2 · Anthropic')!;
  const opusRef = modelSources.find((node) => node.name === 'Opus 5.5 · Anthropic')!;
  const agyMember = providerSources.find((node) => node.name === 'Antigravity')!;
  const localAnthropicMember = providerSources.find((node) => node.name === 'Anthropic' && !node.detail)!;
  const miniAnthropicMember = providerSources.find((node) => node.name === 'Anthropic' && node.detail === 'Mac mini')!;
  const agyAccountIds = graph.accounts.filter((acc) => acc.id.startsWith(`account:${agyProviderId}\u0000`)).map((acc) => acc.id);
  const anthropicAccountIds = graph.accounts.filter((acc) => acc.id.startsWith('account:anthropic\u0000') || acc.id.startsWith('account:mini\u0000anthropic\u0000')).map((acc) => acc.id);

  // 1) 来源数按该模型展开的启用来源计：Fable 为 3，Opus 为 4。
  expect(fableRef.detail).toContain('{"count":3}');
  expect(opusRef.detail).toContain('{"count":4}');
  // 2) 引用格带单模型 scopedLeft：Opus 引用对本机 Anthropic 账号给出 Opus 剩余(80/70)，而非全账号最紧(Fable=0)。
  expect(opusRef.scopedLeft?.['account:anthropic\u0000sub1']).toBe(80);
  expect(opusRef.scopedLeft?.['account:anthropic\u0000sub3']).toBe(70);
  expect(opusRef.scopedLeft?.[`account:${agyProviderId}\u0000agy-1`]).toBe(62);
  expect(fableRef.scopedLeft?.['account:anthropic\u0000sub1']).toBe(0);
  expect(fableRef.scopedLeft?.[`account:${agyProviderId}\u0000agy-1`]).toBeUndefined();

  // 3) 悬停「顶级审美」或「Fable 5.2 · Anthropic」：高亮本机 Anthropic、Mac mini 与它们的账号，绝不高亮 Antigravity 及其账号。
  for (const hoveredId of [routeBalanceKey('top'), fableRef.id]) {
    const rel = relatedGraph(hoveredId, graph.edges);
    expect(rel.nodes.has('route:auto:anthropic')).toBe(true);
    expect(rel.nodes.has(localAnthropicMember.id)).toBe(true);
    expect(rel.nodes.has(miniAnthropicMember.id)).toBe(true);
    for (const accId of anthropicAccountIds) expect(rel.nodes.has(accId)).toBe(true);
    expect(rel.nodes.has(agyMember.id)).toBe(false);
    expect(rel.edges.has(`route:auto:anthropic>${agyMember.id}`)).toBe(false);
    for (const accId of agyAccountIds) expect(rel.nodes.has(accId)).toBe(false);
  }

  // 4) 悬停「Opus 5.5 · Anthropic」：支持 Opus 的 Antigravity 与其账号正常高亮。
  const opusRel = relatedGraph(opusRef.id, graph.edges);
  expect(opusRel.nodes.has(agyMember.id)).toBe(true);
  expect(opusRel.edges.has(`route:auto:anthropic>${agyMember.id}`)).toBe(true);
  for (const accId of agyAccountIds) expect(opusRel.nodes.has(accId)).toBe(true);

  // 5) 反向悬停 Antigravity 成员或其账号：只回溯高亮 Opus 与「工作主力」，不误亮「Fable 5.2 · Anthropic」与「顶级审美」。
  for (const hoveredId of [agyMember.id, agyAccountIds[0]!]) {
    const rel = relatedGraph(hoveredId, graph.edges);
    expect(rel.nodes.has('route:auto:anthropic')).toBe(true);
    expect(rel.nodes.has(opusRef.id)).toBe(true);
    expect(rel.nodes.has(routeBalanceKey('work'))).toBe(true);
    expect(rel.nodes.has(fableRef.id)).toBe(false);
    expect(rel.nodes.has(routeBalanceKey('top'))).toBe(false);
    expect(rel.edges.has(`${fableRef.id}>route:auto:anthropic`)).toBe(false);
  }

  // 6) 直接悬停「Anthropic（自动）」：整条合并供应商的所有成员与两个模型引用都高亮。
  const ownerRel = relatedGraph('route:auto:anthropic', graph.edges);
  expect(ownerRel.nodes.has(agyMember.id)).toBe(true);
  expect(ownerRel.nodes.has(fableRef.id)).toBe(true);
  expect(ownerRel.nodes.has(opusRef.id)).toBe(true);
});

// 2026-12-04 规则依据(model-groups.md §3.5)：自己另一台电脑上的插件引擎(如 Antigravity · Cindy's Mac mini)
// 在关系图里把读得到的账号画在最右侧、按 accountKey 与本机同登录去重、带上远端插件图标，
// 并在「只用同名模型」成员格与自定义路由单模型来源格上按对应模型组算 scopedLeft。
it.each([
  { localReading: 'older', expectedLeft: 20, expectedClaude: 20, expectedGemini: 23 },
  { localReading: 'missing', expectedLeft: 20, expectedClaude: 20, expectedGemini: undefined },
  { localReading: 'newer', expectedLeft: 23, expectedClaude: 87, expectedGemini: 23 },
  { localReading: 'older with a distinct remote window', expectedLeft: 0, expectedClaude: 0, expectedGemini: 23 },
  { localReading: 'older but more complete', expectedLeft: 0, expectedClaude: 0, expectedGemini: 23 },
])('deduplicates remote plugin accounts and combines scoped readings when the local reading is $localReading', ({
  localReading, expectedLeft, expectedClaude, expectedGemini,
}) => {
  const agyProviderId = 'acp-plugin:antigravity:agy';
  const now = Date.now();
  const resetMs = now + 3 * HOUR * 1000;
  const agyAcc = (id: string, identity: string, accountKey: string, geminiLeft: number, claudeLeft: number): SubscriptionAccountView => ({
    id,
    identity,
    accountKey,
    paused: false,
    limit: 4,
    weight: 1,
    directory: id,
    status: 'ready',
    running: 0,
    usage: {
      plugin: {
        updatedAt: now - 1000,
        windows: [
          { label: 'Gemini', remainingPercent: geminiLeft, resetsAt: resetMs, models: ['gemini-4-neon'] },
          { label: 'Claude', remainingPercent: claudeLeft, resetsAt: resetMs, windowMinutes: 60, models: ['claude-opus-5-5', 'claude-sonnet-5'] },
        ],
      },
    },
  });

  const localShared = agyAcc('local-1', 'sub1@huang.co', 'plugin:antigravity:agy:fp-sub1', 23, 87);
  if (localReading === 'older but more complete') {
    localShared.usage!.plugin!.windows!.push({ label: 'Claude', remainingPercent: 0, resetsAt: resetMs, windowMinutes: 60, models: ['claude-opus-5-5', 'claude-sonnet-5'] });
  }
  const localOther = agyAcc('local-2', 'dash@gmail.com', 'plugin:antigravity:agy:fp-dash', 58, 91);
  const remoteShared = {
    ...agyAcc('mini-1', 'sub1@huang.co', 'plugin:antigravity:agy:fp-sub1', 23, 20),
    usage: { plugin: { updatedAt: now - 500, windows: [
      { label: 'Claude', remainingPercent: 20, resetsAt: resetMs, windowMinutes: 60, models: ['claude-opus-5-5', 'claude-sonnet-5'] },
      ...(localReading === 'older with a distinct remote window'
        ? [{ label: 'Claude', remainingPercent: 0, resetsAt: resetMs + HOUR * 1000, windowMinutes: 60, models: ['claude-opus-5-5', 'claude-sonnet-5'] }]
        : []),
    ] } },
  };
  const localPoolShared = localReading === 'missing' ? { ...localShared, usage: undefined }
    : localReading === 'newer' ? { ...localShared, usage: { plugin: { ...localShared.usage!.plugin!, updatedAt: now } } }
      : localShared;
  const remoteOnly = agyAcc('mini-2', 'cindy@huang.co', 'plugin:antigravity:agy:fp-cindy', 80, 100);
  remoteOnly.usage!.plugin!.windows!.push({ label: 'Gemini', remainingPercent: 40, resetsAt: resetMs, models: ['gemini-4-neon'] });

  const anthropicRoute: ModelGroupSourceRoute = {
    id: 'auto:anthropic',
    name: 'Anthropic',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: agyProviderId, sameModelsOnly: true },
      { providerId: agyProviderId, agentDeviceId: 'cindy-mini', sameModelsOnly: true },
    ],
  };
  const opusChild: ModelGroupRoute = {
    id: 'auto:anthropic:opus',
    name: 'Opus 5.5',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-5-5' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'claude-opus-5-5' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cindy-mini', model: 'claude-opus-5-5' },
    ],
  };
  const agyRoute: ModelGroupSourceRoute = {
    id: 'auto:antigravity',
    name: 'Antigravity',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: agyProviderId },
      { providerId: agyProviderId, agentDeviceId: 'cindy-mini' },
    ],
  };
  const geminiChild: ModelGroupRoute = {
    id: 'auto:antigravity:gemini',
    name: 'Gemini 4 Neon',
    strategy: 'expiring',
    parent: { id: 'auto:antigravity', name: 'Antigravity', model: 'gemini-4-neon' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cindy-mini', model: 'gemini-4-neon' },
    ],
  };

  const iconsSeen: Array<[string, string | undefined]> = [];
  const namesOf = ((candidate: { model: string; providerId: string; agentDeviceId?: string }) => ({
    provider: undefined,
    pluginEngine: {
      providerId: candidate.providerId,
      name: 'Antigravity',
      iconDataUrl: candidate.agentDeviceId ? 'data:image/png;base64,REMOTE' : 'data:image/png;base64,LOCAL',
      accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] },
    },
    modelName: candidate.model === 'claude-opus-5-5' ? 'Opus 5.5' : 'Gemini 4 Neon',
    sourceName: 'Antigravity',
    sourceLabel: candidate.agentDeviceId ? "Antigravity · Cindy's Mac mini" : 'Antigravity',
    ...(candidate.agentDeviceId ? { location: "Cindy's Mac mini" } : {}),
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const graph = buildRelationGraph({
    userRoutes: [],
    providerRoutes: [
      { route: anthropicRoute, children: [opusChild, {
        ...opusChild, id: 'auto:anthropic:sonnet', name: 'Sonnet 5',
        parent: { ...opusChild.parent!, model: 'claude-sonnet-5' },
        candidates: opusChild.candidates.map((candidate) => ({ ...candidate, model: 'claude-sonnet-5' })),
      }] },
      { route: agyRoute, children: [geminiChild] },
    ],
    standalone: [],
    pools: new Map<string, SubscriptionPoolView>([
      [agyProviderId, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [localPoolShared, localOther] }],
    ]),
    remotePools: new Map<string, SubscriptionPoolView>([
      [`cindy-mini\u0000${agyProviderId}`, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [remoteShared, remoteOnly] } as unknown as SubscriptionPoolView],
    ]),
    shareQuota: new Map(),
    providerGroups: {},
    providerName: () => 'Antigravity',
    providerIcon: (id, iconDataUrl) => { iconsSeen.push([id, iconDataUrl]); return null; },
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf,
    t,
    locale: 'en',
  });

  // 三个独立账号：本机两个(其中 sub1 与远端共享同一格) + 远端独有一个(cindy@huang.co)。
  expect(graph.accounts.map((acc) => acc.name)).toEqual(['sub1@huang.co', 'dash@gmail.com', 'cindy@huang.co']);
  const sharedAccount = graph.accounts.find((acc) => acc.name === 'sub1@huang.co')!;
  expect(sharedAccount.left).toBe(expectedLeft);
  if (localReading === 'older with a distinct remote window' || localReading === 'older but more complete') {
    const windows = sharedAccount.usageCard!.windows.filter((window) => window.title === 'Claude');
    expect(windows.map((window) => window.window.utilization))
      .toEqual(localReading === 'older but more complete' ? [13, 100] : [80, 100]);
    expect(new Set(windows.map((window) => window.key)).size).toBe(2);
  }
  expect(sharedAccount.usageCard?.windows.find((window) => window.title === 'Gemini')?.window.utilization)
    .toBe(expectedGemini === undefined ? undefined : 100 - expectedGemini);
  const cindyAccount = graph.accounts.find((acc) => acc.name === 'cindy@huang.co')!;
  expect(cindyAccount.detail).toBe("Cindy's Mac mini");
  expect(cindyAccount.left).toBe(40);
  expect(cindyAccount.usageCard?.windows.filter((window) => window.title === 'Gemini')
    .map((window) => window.window.utilization)).toEqual([20, 60]);
  expect(iconsSeen).toContainEqual([agyProviderId, 'data:image/png;base64,REMOTE']);

  const providerSources = graph.groups.find((group) => group.key === 'provider')!.sources;
  const remoteWhole = providerSources.find((node) => node.detail === "Cindy's Mac mini")!;
  const remoteSameOnly = providerSources.find((node) => node.detail?.startsWith("Cindy's Mac mini · "))!;

  expect(remoteWhole.left).toBe(Math.round((expectedLeft + 40) / 2));
  expect(remoteSameOnly.left).toBe(Math.round((expectedClaude + 100) / 2));
  expect(remoteSameOnly.scopedLeft).toEqual({
    [`account:${agyProviderId}\u0000local-1`]: expectedClaude,
    [`account:cindy-mini\u0000${agyProviderId}\u0000mini-2`]: 100,
  });
});
