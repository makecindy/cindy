import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';

import { mountPage } from '../../ui-page/harness';
import { MixedBalanceLookupProvider, MixedBalanceSummary } from '../../../src/renderer/components/new-chat/MixedBalance';
import { UnifiedModelRail } from '../../../src/renderer/components/new-chat/UnifiedModelRail';
import { MixedBalanceHeader, mixedBalanceSections, mixedBalanceSegments } from '../../../src/renderer/components/status/MixedBalanceCard';
import { QuotaHoverCard } from '../../../src/renderer/components/status/QuotaHoverCard';
import { buildSubscriptionAccountUsageCard, type UsageCardAccount } from '../../../src/renderer/components/status/usageCardModel';
import { Popover, PopoverContent, PopoverTrigger } from '../../../src/renderer/components/ui/popover';
import type { RouteBalance } from '../../../src/renderer/features/model-groups/relationGraph';
import type { SubscriptionAccountUsage } from '../../../src/shared/subscriptionAccounts';

// 2026-11-30 用户要的体验页：选的是路由(或有几个账号的供应商)时，模型选择器左栏、列表分组标题、任务右下角各写什么，
// 悬停各看到什么。每个情况给一份算好的混合余额(RouteBalance，线上由 relationGraph.tsx 算出)和任务正在用的那个账号，
// 画的是线上同一套部件；右下角那一枚的外壳(悬停开合)在这里用一个简单的浮层代替。
const HOUR = 3_600;
const now = () => Math.floor(Date.now() / 1000);
const claude = (fiveHourUsed: number, weekUsed: number, weekResetIn = 3 * 86_400): SubscriptionAccountUsage => ({ claude: {
  source: 'oauth-endpoint', updatedAt: Date.now(),
  fiveHour: { utilization: fiveHourUsed, resetsAt: now() + 2 * HOUR }, sevenDay: { utilization: weekUsed, resetsAt: now() + weekResetIn },
} } as unknown as SubscriptionAccountUsage);
const member = (title: string, left: number) => ({ key: title, title, showRemaining: true, window: { utilization: 100 - left } });
const expiring = (name: string, remaining: number, hours: number) => ({
  key: name, name, remaining, resetsAt: now() + hours * HOUR, level: hours <= 6 ? 'crit' as const : 'warn' as const,
});
const average = (values: number[]) => Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
const balance = (name: string, members: [string, number][], soon: ReturnType<typeof expiring>[] = [], notes: string[] = []): RouteBalance => ({
  name, left: average(members.map(([, left]) => left)),
  usageCard: { title: name, windows: members.map(([title, left]) => member(title, left)), ...(notes.length ? { details: notes } : {}) },
  resetSoon: soon,
});

interface Scenario {
  id: string;
  title: string;
  about: string;
  brand: 'openai' | 'anthropic';
  /** 不是路由，是一个有几个账号的普通供应商(那一格没有路由的角标)。 */
  plain?: true;
  balance: RouteBalance | null;
  /** 任务正在用的账号：名字、套餐、它各窗口的用量。 */
  current: { identity: string; plan: string; usage: SubscriptionAccountUsage };
}

const SCENARIOS: Scenario[] = [
  { id: 'calm', title: '一切正常', about: '路由里三个来源都有余量。模型选择器只写一个数，任务右下角并列列出各成员余量；悬停先看到路由一共剩多少，再是正在用的账号。',
    brand: 'anthropic',
    balance: balance('Anthropic', [['ada@example.com', 70], ['lin@example.com', 82], ['Mac mini · ops@example.com', 64]]),
    current: { identity: 'ada@example.com', plan: 'Max 20x', usage: claude(20, 30) } },
  { id: 'current-low', title: '正在用的账号快用完', about: '这个账号 5 小时窗口只剩 6%，但路由还有别的来源：选择器不变色、不提醒，右下角按成员分别显示余量（仅 6% 着色），悬停能看到是它快用完了。',
    brand: 'anthropic',
    balance: balance('Anthropic', [['ada@example.com', 6], ['lin@example.com', 88], ['Mac mini · ops@example.com', 79]]),
    current: { identity: 'ada@example.com', plan: 'Max 20x', usage: claude(94, 41) } },
  { id: 'one-expiring', title: '有一份配额可以尽情用', about: 'lin 的周限 5 小时后重置，还剩 65%，照现在的速度用不完：外面多一个青绿的小饼图和「尽情用」，有颜色的那一块是还没用完的。',
    brand: 'anthropic',
    balance: balance('Anthropic', [['ada@example.com', 48], ['lin@example.com', 65], ['Mac mini · ops@example.com', 55]],
      [expiring('lin@example.com', 65, 5)]),
    current: { identity: 'ada@example.com', plan: 'Max 20x', usage: claude(35, 52) } },
  { id: 'little-expiring', title: '可以尽情用，但剩得不多', about: 'kai 的周限 4 小时后重置，只剩 22%：饼图里青绿的那一块就小，一眼看出能尽情用的不多。',
    brand: 'anthropic',
    balance: balance('Anthropic', [['ada@example.com', 61], ['kai@example.com', 22], ['Mac mini · ops@example.com', 70]],
      [expiring('kai@example.com', 22, 4)]),
    current: { identity: 'ada@example.com', plan: 'Max 20x', usage: claude(30, 39) } },
  { id: 'many-expiring', title: '很多配额可以尽情用', about: '六个账号的周限都在一天内重置：右下角列出前三个成员并折成 +3，外面仍是一个饼图(几份合起来占总量多少)，卡片里一句话说有几份，只列最先回满的三个。',
    brand: 'openai',
    balance: balance('OpenAI', [['ada@example.com', 71], ['lin@example.com', 64], ['kai@example.com', 80], ['mo@example.com', 58],
      ['Studio · ops@example.com', 77], ['Mac mini · dev@example.com', 69]], [
      expiring('kai@example.com', 80, 3), expiring('ada@example.com', 71, 5), expiring('Studio · ops@example.com', 77, 9),
      expiring('Mac mini · dev@example.com', 69, 14), expiring('lin@example.com', 64, 19), expiring('mo@example.com', 58, 22),
    ]),
    current: { identity: 'ada@example.com', plan: 'Pro', usage: claude(18, 29, 5 * HOUR) } },
  { id: 'pool', title: '有几个账号的供应商', about: '没建路由，一个供应商下登了三个账号(一个暂停了)：同样写这几个账号一共剩多少。这一格是普通供应商，没有路由的那颗星；sub3 的周限快重置、可以尽情用。',
    brand: 'anthropic', plain: true,
    balance: balance('Anthropic', [['sub1@example.com', 35], ['sub3@example.com', 61]], [expiring('sub3@example.com', 61, 10)], ['sub2@example.com：没在用']),
    current: { identity: 'sub3@example.com', plan: 'Max 5x', usage: claude(12, 39) } },
  { id: 'route-low', title: '整条路由都快用完', about: '所有来源加起来只剩 7%：这时数字才变红，因为已经没有别的来源可换。',
    brand: 'openai',
    balance: balance('OpenAI', [['ada@example.com', 4], ['lin@example.com', 12], ['OpenAI-Codex', 5]]),
    current: { identity: 'ada@example.com', plan: 'Pro', usage: claude(96, 88) } },
];

const provider = (id: string, name: string, brand: Scenario['brand']) => ({
  id, name, source: 'builtin', agents: [brand === 'openai' ? 'codex' : 'claude-code'], auth: { method: 'oauth' }, connected: true,
  routing: {}, models: {}, logoKind: brand === 'openai' ? 'openai' : 'anthropic',
}) as unknown as ProviderView;

function currentCard(scenario: Scenario, t: ReturnType<typeof useTranslation>['t']): UsageCardAccount {
  const card = buildSubscriptionAccountUsageCard(scenario.current.usage, t, Date.now()) ?? { windows: [] };
  return { ...card, title: t('modelGroups.balance.current'), identity: scenario.current.identity, planLabel: scenario.current.plan };
}

/** 任务右下角那一枚：悬停打开卡片(线上是 TodaySpendChip 的浮层，开合逻辑不在这次改动里)。 */
function Indicator({ scenario }: { scenario: Scenario }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const timer = useRef(0);
  const show = () => { window.clearTimeout(timer.current); setOpen(true); };
  const hide = () => { timer.current = window.setTimeout(() => setOpen(false), 160); };
  const mixed = scenario.balance!;
  const segments = [...mixedBalanceSegments(mixed, t), '$8.15'];
  return (
    <Popover open={open} onOpenChange={setOpen} modal={false}>
      <PopoverTrigger asChild>
        <button type="button" data-testid="task-usage-trigger" onMouseEnter={show} onMouseLeave={hide}
          className="inline-flex h-5 items-center rounded-full text-12 font-medium leading-none tabular-nums text-[var(--msg-tool-card-chevron)] transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          {segments.map((segment, index) => (
            <span key={index} className="inline-flex items-center">
              {index > 0 && <span aria-hidden className="mx-2 opacity-30">|</span>}
              {segment}
            </span>
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={8} collisionPadding={8} onMouseEnter={show} onMouseLeave={hide}
        onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()}
        className="w-auto max-w-[calc(100vw-16px)] border-0 bg-transparent p-0 shadow-none">
        <QuotaHoverCard account={currentCard(scenario, t)} nowMs={Date.now()}
          header={<MixedBalanceHeader balance={mixed} t={t} />} sections={mixedBalanceSections(mixed, t)} />
      </PopoverContent>
    </Popover>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <span className="text-11 text-[var(--text-tertiary)]">{label}</span>
      {children}
    </div>
  );
}

function ScenarioCard({ scenario }: { scenario: Scenario }) {
  // 路由的那一格带路由的角标(品牌图形右上角的一颗星)；没建路由、只是有几个账号的供应商是普通的一格，没有角标。
  const id = scenario.plain ? `provider-${scenario.id}` : `sroute:${scenario.id}`;
  const providers = [provider(id, scenario.balance!.name, scenario.brand)];
  return (
    <section data-scenario={scenario.id} className="flex flex-col gap-4 rounded-2xl border border-[var(--border-default)] p-5">
      <div>
        <h2 className="text-14 font-medium text-[var(--text-primary)]">{scenario.title}</h2>
        <p className="mt-1 text-12 leading-5 text-[var(--text-secondary)]">{scenario.about}</p>
      </div>
      <MixedBalanceLookupProvider lookup={(providerId) => (providerId === id ? scenario.balance : null)}>
        <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
          <Labelled label="模型选择器左栏">
            <div className="flex rounded-xl border border-[var(--model-dropdown-border)]">
              <UnifiedModelRail items={[{ kind: 'provider', providerId: id }]} active={{ kind: 'all' }} onSelect={() => {}}
                providers={providers} providerLabel={() => scenario.balance!.name} providerUsage={{ deviceId: null }} />
            </div>
          </Labelled>
          <Labelled label="列表分组标题">
            <div className="flex w-[180px] items-center gap-1.5 rounded-lg border border-[var(--model-dropdown-border)] px-2.5 py-2 text-12 font-medium text-[var(--cmd-palette-item-meta)]">
              <span className="truncate">{scenario.balance!.name}</span>
              <MixedBalanceSummary balance={scenario.balance!} />
            </div>
          </Labelled>
          <Labelled label="任务右下角">
            <Indicator scenario={scenario} />
          </Labelled>
        </div>
      </MixedBalanceLookupProvider>
    </section>
  );
}

void mountPage({
  host: () => ({}),
  render: () => (
    <main className="mx-auto w-full max-w-[1180px] p-6">
      <header className="pb-5">
        <h1 className="text-16 font-medium text-[var(--text-primary)]">混合余额：各种情况</h1>
        <p className="mt-1 text-12 leading-5 text-[var(--text-secondary)]">
          选的是一条路由，或一个有几个账号的供应商时：左栏与分组标题写「剩余 N%」，任务右下角按成员并列写出各来源余量（超过 4 个折成 +N），不写平均、不写时间。把鼠标放到三个位置上看悬停的内容。
        </p>
      </header>
      <div className="grid grid-cols-2 gap-4">
        {SCENARIOS.map((scenario) => <ScenarioCard key={scenario.id} scenario={scenario} />)}
      </div>
    </main>
  ),
});
