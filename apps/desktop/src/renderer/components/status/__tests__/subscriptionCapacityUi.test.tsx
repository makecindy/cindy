// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
import {
  CAPACITY_FIVE_HOUR_POOL_KEY,
  CAPACITY_MONTHLY_POOL_KEY,
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import { QuotaHoverCard } from '../QuotaHoverCard';
import { buildClaudeUsageCard, buildCodexUsageCard, type UsageCardAccount } from '../usageCardModel';
import { attachCapacityNotesToCard } from '@/hooks/useSubscriptionCapacity';
import { SubscriptionCapacityStrip } from '../../settings/SubscriptionCapacityStrip';
import { Detail, Usage } from '../../../quota-tray-pages';
import type { MenubarView } from '../../../../shared/menubarQuota';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

const t = ((key: string, vars?: Record<string, unknown>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key) as unknown as TFunction;

const READY: SubscriptionCapacityEstimate = {
  poolKey: CAPACITY_WEEKLY_POOL_KEY,
  windowMinutes: 10_080,
  status: 'ready',
  fullUsd: 200,
  fullTokens: 40_000_000,
  remainingUsd: 100,
  remainingTokens: 20_000_000,
  remainingPercent: 50,
  currentWindowUsd: 100,
  currentWindowTokens: 20_000_000,
  cacheReadRatio: 0.8,
  sampleCount: 4,
  observedDeltaPercent: 28,
  requiredDeltaPercent: 10,
  updatedAtMs: NOW,
};

const WARMING: SubscriptionCapacityEstimate = {
  ...READY,
  status: 'warming',
  fullUsd: null,
  fullTokens: null,
  remainingUsd: null,
  remainingTokens: null,
  cacheReadRatio: null,
  sampleCount: 1,
  observedDeltaPercent: 4,
};

describe('Subscription capacity UI surfaces', () => {
  afterEach(() => {
    cleanup();
  });

  it('Surface 3: renders capacity line in popover QuotaHoverCard ONLY when ready and omits when warming or embedded', () => {
    const base = buildClaudeUsageCard(
      {
        fiveHour: { utilization: 20, resetsAt: Math.floor(NOW / 1000) + 3600 },
        sevenDay: { utilization: 50, resetsAt: Math.floor(NOW / 1000) + 86_400 * 3 },
        updatedAt: NOW,
      },
      t,
    );

    const warmingCard = attachCapacityNotesToCard(base, [WARMING], 'en-US', t);
    const { rerender } = render(<QuotaHoverCard account={warmingCard} nowMs={NOW} />);
    expect(screen.queryByTestId('quota-capacity')).toBeNull();

    const readyCard = attachCapacityNotesToCard(base, [READY], 'en-US', t);
    rerender(<QuotaHoverCard account={readyCard} nowMs={NOW} />);
    const lines = screen.getAllByTestId('quota-capacity');
    expect(lines).toHaveLength(1);
    expect(lines[0]!.textContent).toContain('~$100');
    expect(lines[0]!.textContent).toContain('~$200');
    expect(lines[0]!.textContent).toContain('40M');

    rerender(<QuotaHoverCard variant="embedded" account={readyCard} nowMs={NOW} />);
    expect(screen.queryByTestId('quota-capacity')).toBeNull();
  });

  it.each([
    { primary: 300, secondary: undefined, expected: [true] },
    { primary: 10_080, secondary: 300, expected: [true, false] },
    { primary: undefined, secondary: 43_200, expected: [true] },
    { primary: 1440, secondary: undefined, expected: [false] },
  ])('matches capacity to the selected Codex window ($primary / $secondary)', ({ primary, secondary, expected }) => {
    const quota = (windowMinutes: number | undefined) => windowMinutes === undefined ? null : {
      usedPercent: 50, windowMinutes, resetsAt: NOW / 1000 + 3600,
    };
    const card = buildCodexUsageCard({ primary: quota(primary), secondary: quota(secondary) }, null, t, NOW);
    const annotated = attachCapacityNotesToCard(card, [
      READY,
      { ...READY, poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300 },
      { ...READY, poolKey: CAPACITY_MONTHLY_POOL_KEY, windowMinutes: 43_200 },
    ], 'en-US', t);
    expect(annotated.windows.map(window => Boolean(window.capacityNote))).toEqual(expected);
    render(<QuotaHoverCard account={annotated} nowMs={NOW} />);
    expect(screen.queryAllByTestId('quota-capacity')).toHaveLength(expected.filter(Boolean).length);
  });

  it('Surface 2: SubscriptionCapacityStrip renders single-pool and multi-pool rows', () => {
    const { rerender } = render(<SubscriptionCapacityStrip estimates={[READY]} locale="en-US" />);
    const strip = screen.getByTestId('subscription-account-capacity');
    expect(strip.textContent).toContain('~$200');
    expect(strip.textContent).toContain('~$100');
    expect(screen.getByText('subscriptionAccounts.capacity.remainingAmount:{"remaining":"~$100"}')).toBeTruthy();
    expect(screen.getByText('subscriptionAccounts.capacity.totalWithTokens:{"full":"~$200","tokens":"40M"}')).toBeTruthy();

    rerender(
      <SubscriptionCapacityStrip
        estimates={[
          { ...READY, poolKey: capacityGroupPoolKey('Gemini'), poolLabel: 'Gemini', fullUsd: 140, remainingUsd: 126 },
          { ...WARMING, poolKey: capacityGroupPoolKey('Claude & GPT'), poolLabel: 'Claude & GPT' },
        ]}
        locale="en-US"
      />,
    );
    expect(screen.getByText('Gemini')).toBeTruthy();
    expect(screen.getByText('Claude & GPT')).toBeTruthy();
    expect(screen.getByText('subscriptionAccounts.capacity.remainingAmount:{"remaining":"~$126"}')).toBeTruthy();
    expect(screen.getByText('subscriptionAccounts.capacity.totalWithTokens:{"full":"~$140","tokens":"40M"}')).toBeTruthy();
    expect(screen.getByText('subscriptionAccounts.capacity.warmingProgress:{"current":4,"target":10}')).toBeTruthy();
  });

  it('labels a standalone total and distinguishes an exhausted quota from an unknown balance', () => {
    const monthly = { ...READY, poolKey: CAPACITY_MONTHLY_POOL_KEY, windowMinutes: 43_200, fullTokens: null, remainingTokens: null };
    const { rerender } = render(
      <SubscriptionCapacityStrip estimates={[{ ...monthly, remainingPercent: null, remainingUsd: null }]} locale="en-US" />,
    );
    expect(screen.getByText('subscriptionAccounts.capacity.monthlyLabel')).toBeTruthy();
    expect(screen.getByText('subscriptionAccounts.capacity.totalAmount:{"full":"~$200"}')).toBeTruthy();
    expect(screen.queryByText(/subscriptionAccounts\.capacity\.remainingAmount/)).toBeNull();

    rerender(<SubscriptionCapacityStrip estimates={[{ ...monthly, remainingPercent: 0, remainingUsd: 0 }]} locale="en-US" />);
    expect(screen.getByText('subscriptionAccounts.capacity.remainingAmount:{"remaining":"~$0"}')).toBeTruthy();
    expect(screen.getByText('subscriptionAccounts.capacity.totalAmount:{"full":"~$200"}')).toBeTruthy();
  });

  it('Windows/Linux Tray parity: Detail expands fact provenance and Usage renders Plans 3rd tab', () => {
    const view: MenubarView = {
      locale: 'en-US',
      moneySymbol: '$',
      strings: {
        range7: '7d',
        range30: '30d',
        range90: '90d',
        wideCaptionMoney: 'Last {{n}}d',
        scopeLocal: 'This computer',
        scopeAll: 'All',
        dailyAverage: 'Avg',
        paid: 'Paid',
        tokenUnit: 'tokens',
        today: 'Today',
        'harness.claude-code': 'Claude',
        'harness.codex': 'Codex',
        'harness.pi': 'Pi',
        listModels_other: 'Models {{n}}d',
        listTasks: 'Tasks',
        listPlans: 'Plans',
        plansNote: 'Local capacity estimate note',
        noTasksToday: 'None',
      },
      statusTextByMode: { icon: null, lowest: null, today: null, task: null },
      updatedAtMs: NOW,
      headlinePrimary: 'Claude',
      headlineSecondary: null,
      headlineAlert: false,
      sources: [],
      details: {
        anthropic: {
          id: 'anthropic',
          logoSvg: '<svg/>',
          title: 'Claude',
          plan: 'Max',
          rings: [{ fraction: 0.5, color: 'claude' }],
          bigValue: '50',
          bigUnit: '%',
          bigColor: null,
          bigCompact: false,
          bigCaption: 'Weekly left',
          legend: [],
          sayPrimary: 'On pace',
          saySecondary: null,
          facts: [
            {
              label: 'Est. weekly capacity',
              value: '~$200',
              sub: '~$100 left · ~40M tokens',
              detail: 'Estimated locally from 4 quota deltas.',
            },
          ],
          actionLabel: 'New task',
          action: { kind: 'none' },
        },
      },
      taskSummary: '',
      tasks: [],
      usage: {
        days: ['2026-12-02'],
        scopes: {
          local: { daily: [{ money: [10, 0, 0], paid: 0, tokens: [1000, 0, 0] }], models: { '7': [], '30': [], '90': [] }, note: 'Scope note' },
          all: { daily: [{ money: [10, 0, 0], paid: 0, tokens: [1000, 0, 0] }], models: { '7': [], '30': [], '90': [] }, note: 'Scope note' },
        },
        plans: [
          {
            id: 'anthropic:weekly',
            sourceId: 'anthropic',
            name: 'Claude',
            subtitle: 'Max',
            logoSvg: '<svg/>',
            color: 'claude',
            ready: true,
            fullValue: 200,
            remainingValue: 100,
            valueLabel: '~$200',
            meta: '~$100 left · ~40M tokens · 50%',
            remainingFraction: 0.5,
          },
        ],
      },
      manage: [],
      settings: {
        enabled: true,
        order: [],
        hidden: [],
        shown: [],
        statusText: 'icon',
        lowAlert: true,
        privacy: false,
        scope: 'local',
      },
    };

    const { rerender } = render(<Detail view={view} id="anthropic" />);
    const factBtn = screen.getByRole('button', { name: /Est\. weekly capacity/i });
    expect(screen.queryByText('Estimated locally from 4 quota deltas.')).toBeNull();
    fireEvent.click(factBtn);
    expect(screen.getByText('Estimated locally from 4 quota deltas.')).toBeTruthy();

    const openDetail = vi.fn();
    rerender(<Usage view={view} onOpenDetail={openDetail} />);
    fireEvent.click(screen.getByRole('button', { name: 'Plans' }));
    expect(screen.getByText('Local capacity estimate note')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Claude/i }));
    expect(openDetail).toHaveBeenCalledWith('anthropic');
  });

  it.each(['en', 'zh-CN'])('shows a generic weekly estimate on a single named %s plugin pool', (locale) => {
    const account: UsageCardAccount = {
      title: 'Antigravity',
      windows: [
        { key: 'short', title: 'Gemini Models · 5h', window: { utilization: 25, resetsAt: null }, paceWindowMinutes: 300 },
        { key: 'long', title: locale === 'en' ? 'Gemini Models · Weekly' : 'Gemini Models · 周限',
          window: { utilization: 30, resetsAt: null }, paceWindowMinutes: 10_080 },
      ],
    };
    const annotated = attachCapacityNotesToCard(account, [READY], locale, t);
    expect(annotated.windows[0]?.capacityNote).toBeUndefined();
    expect(annotated.windows[1]?.capacityNote).toBeDefined();
  });

  it('matches localized multi-pool plugin window titles (e.g. zh-CN 周限) to their pool estimates', () => {
    const localizedPluginAccount: UsageCardAccount = {
      title: 'Antigravity',
      planLabel: 'Google AI Pro',
      windows: [
        { key: 'w0', title: 'Gemini Models · 5 小时', window: { utilization: 8, resetsAt: null }, paceWindowMinutes: 300 },
        { key: 'w1', title: 'Gemini Models · 周限', window: { utilization: 15, resetsAt: null }, paceWindowMinutes: 10_080 },
        { key: 'w2', title: 'Claude and GPT Models · 5 小时', window: { utilization: 30, resetsAt: null }, paceWindowMinutes: 300 },
        { key: 'w3', title: 'Claude and GPT Models · 周限', window: { utilization: 45, resetsAt: null }, paceWindowMinutes: 10_080 },
      ],
    };
    const annotated = attachCapacityNotesToCard(
      localizedPluginAccount,
      [
        { ...READY, poolKey: 'pool:gemini', poolLabel: 'Gemini', fullUsd: 140, fullTokens: 64_000_000 },
        { ...READY, poolKey: 'pool:claude-gpt', poolLabel: 'Claude & GPT', fullUsd: 88, fullTokens: 17_600_000 },
      ],
      'zh-CN',
      t,
    );
    expect(annotated.windows[0]?.capacityNote).toBeUndefined();
    expect(annotated.windows[1]?.capacityNote).toContain('~$140');
    expect(annotated.windows[2]?.capacityNote).toBeUndefined();
    expect(annotated.windows[3]?.capacityNote).toContain('~$88');
  });

  it('never attaches a weekly capacity estimate onto a 5h-only window or non-finite utilization', () => {
    const fiveHourOnly: UsageCardAccount = {
      title: 'Claude',
      windows: [
        { key: 'five-hour', title: '5h', window: { utilization: 30, resetsAt: null }, paceWindowMinutes: 300 },
      ],
    };
    const res1 = attachCapacityNotesToCard(fiveHourOnly, [READY], 'en-US', t);
    expect(res1.windows[0]?.capacityNote).toBeUndefined();

    const nanWindow: UsageCardAccount = {
      title: 'Claude',
      windows: [
        { key: 'seven-day', title: 'Weekly', window: { utilization: Number.NaN, resetsAt: null }, paceWindowMinutes: 10_080 },
      ],
    };
    const res2 = attachCapacityNotesToCard(nanWindow, [READY], 'en-US', t);
    expect(res2.windows[0]?.capacityNote).toBeUndefined();
  });
});
