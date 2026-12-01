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
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({ useModelGroupCandidateNames: () => () => ({}) }));
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({ useLocalProviderGroups: () => ({}) }));
vi.mock('@/hooks/usePluginEngines', () => ({ usePluginEngines: () => [] }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/hooks/useLiveQuotaForeground', () => ({ useLiveQuotaForeground: (live: boolean) => live }));

import type { TFunction } from 'i18next';

import type { ModelGroupRoute } from '../../../../shared/modelGroups';
import type { SubscriptionAccountView, SubscriptionPoolView } from '../../../../shared/subscriptionAccounts';
import { accountResetSoon } from '../providerAccountPools';
import { buildRelationGraph, routeBalanceKey, type CandidateNames, type RelationGraphInput } from '../relationGraph';

const HOUR = 3_600;
const nowSec = () => Math.floor(Date.now() / 1000);
const t = ((key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key)) as unknown as TFunction;
/** 一个 Claude 订阅账号：周限用了 weekUsed%，weekResetIn 秒后重置。 */
const account = (id: string, weekUsed: number, weekResetIn: number, extra: Partial<SubscriptionAccountView> = {}): SubscriptionAccountView => ({
  id, identity: `${id}@example.com`, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0,
  usage: { claude: {
    fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
    sevenDay: { utilization: weekUsed, resetsAt: nowSec() + weekResetIn },
  } },
  ...extra,
} as unknown as SubscriptionAccountView);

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

  const node = routeNode([route]);
  // 两个在用的账号各自最紧的窗口：周限剩 50 与 80，平均 65；暂停的不算。
  expect(node.left).toBe(65);
  expect(node.resetSoon).toEqual([expect.objectContaining({ name: 'soon@example.com', level: 'crit', remaining: 50 })]);
  // 悬停卡片里收成一块写：是谁、还剩多少、什么时候重置；不再是一条条标红的提示。
  expect(node.usageCard?.expiring).toEqual(node.resetSoon);
  expect(node.usageCard?.notices ?? []).toEqual([]);
  // 两个以上来源时卡片写「剩余 N%」，不写「平均」。
  expect(node.usageCard?.identity ?? '').not.toContain('average');

  // 这个来源在路由里关掉了：路由不用它，不为它的账号提醒，也不拿它算平均。
  const off = routeNode([{ ...route, candidates: [{ ...route.candidates[0]!, off: true }] }]);
  expect(off.resetSoon ?? []).toEqual([]);
  expect(off.usageCard?.expiring ?? []).toEqual([]);
});
