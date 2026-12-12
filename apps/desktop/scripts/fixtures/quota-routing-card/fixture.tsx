import { useTranslation } from 'react-i18next';
import type { UsageCostRow } from '@cindy/maker-shared/usage-cost-details';

import { mountPage } from '../../ui-page/harness';
import {
  MixedBalanceHeader,
  mixedBalanceSections,
} from '../../../src/renderer/components/status/MixedBalanceCard';
import { QuotaHoverCard } from '../../../src/renderer/components/status/QuotaHoverCard';
import { CollapsibleUsageCostDetails } from '../../../src/renderer/components/status/useSessionQuotaInsights';
import type { RouteBalance } from '../../../src/renderer/features/model-groups/relationGraph';

const NOW_MS = Date.UTC(2026, 11, 6, 3, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);
const HOUR = 3_600;
const DAY = 86_400;

const estimateUsd = (amount: number) => ({
  amount,
  currency: 'USD' as const,
  approximate: true,
  kind: 'value-estimate' as const,
});

const geminiFallbackCostRows: UsageCostRow[] = [
  {
    category: 'conversation',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    billingSource: 'subscription',
    model: 'Claude Opus 4.6',
    money: estimateUsd(2.18),
  },
  {
    category: 'conversation',
    providerId: 'acp-plugin:antigravity',
    providerName: 'Google Gemini',
    billingSource: 'subscription',
    model: 'Gemini 3.1 Pro',
    money: estimateUsd(0.42),
  },
];

function Showcase() {
  const { t } = useTranslation();

  const isChinese = t('modelGroups.title').includes('路由');
  const routeName = t('modelGroups.title').includes('智慧') ? '編程主力' : isChinese ? '编程主力' : 'Coding Pro';

  const mixedRouteBalance: RouteBalance = {
    name: routeName,
    left: 74,
    resetSoon: [],
    usageCard: {
      title: routeName,
      windows: [
        { key: 'gemini', title: 'Google Gemini', showRemaining: true, window: { utilization: 14 } },
        { key: 'anthropic', title: 'Anthropic', showRemaining: true, window: { utilization: 38 } },
        { key: 'openai', title: 'OpenAI', showRemaining: true, window: { utilization: 100 } },
      ],
    },
  };

  return (
    <main className="min-h-screen bg-content-area p-6">
      <div className="mx-auto flex max-w-[1160px] flex-wrap items-start justify-center gap-6">
        <div data-card-case="smart-route-fallback" className="shrink-0">
          <QuotaHoverCard
            nowMs={NOW_MS}
            account={{
              title: 'Google Gemini',
              updatedAt: NOW_MS - 30_000,
              windows: [
                {
                  key: 'gemini-5h',
                  title: `Gemini Models · ${t('quotaCard.fiveHourLabel')}`,
                  showRemaining: true,
                  paceWindowMinutes: 300,
                  window: { utilization: 14, resetsAt: NOW_SEC + HOUR + 28 * 60 },
                },
                {
                  key: 'gemini-weekly',
                  title: `Gemini Models · ${t('quotaCard.weeklyLabel')}`,
                  showRemaining: true,
                  paceWindowMinutes: 10_080,
                  window: { utilization: 3, resetsAt: NOW_SEC + 6 * DAY + 20 * HOUR },
                },
                {
                  key: 'claude-gpt-weekly',
                  title: `Claude and GPT models · ${t('quotaCard.weeklyLabel')}`,
                  showRemaining: true,
                  paceWindowMinutes: 10_080,
                  window: { utilization: 100, resetsAt: NOW_SEC + 3 * DAY },
                },
              ],
            }}
            routingInfo={{
              routeName,
              strategyLabel: t('modelGroups.strategy.expiring.title'),
              autoSwitch: true,
              providerName: 'Google Gemini',
              modelName: 'Gemini 3.1 Pro',
            }}
            switchNotice={{
              kind: 'fallback',
              summary: t('quotaCard.switchSummaryWithReason', {
                reason: t('quotaCard.switchReasonQuota'),
                summary: t('quotaCard.switchSummaryFallback', {
                  from: 'Anthropic',
                  to: 'Google Gemini',
                }),
              }),
              detail: t('quotaCard.switchModelDetail', {
                from: 'Opus 4.6',
                to: 'Gemini 3.1 Pro',
              }),
            }}
            consumptionSummary={{
              totalCostText: '$2.60',
              totalCostIsEstimate: true,
              totalTokensText: '440.0k',
              segments: [
                {
                  key: 'gemini',
                  role: 'current',
                  scope: 'provider',
                  label: 'Google Gemini',
                  sublabel: 'Gemini 3.1 Pro',
                  costText: '$0.42',
                  costIsEstimate: true,
                  tokensText: '128.0k',
                  sharePercent: 16,
                },
                {
                  key: 'anthropic',
                  role: 'previous',
                  scope: 'provider',
                  label: 'Anthropic',
                  sublabel: 'Opus 4.6',
                  costText: '$2.18',
                  costIsEstimate: true,
                  tokensText: '312.0k',
                  sharePercent: 84,
                },
              ],
            }}
          >
            <CollapsibleUsageCostDetails rows={geminiFallbackCostRows} />
          </QuotaHoverCard>
        </div>

        <div data-card-case="mixed-route-pending" className="shrink-0">
          <QuotaHoverCard
            nowMs={NOW_MS}
            header={
              <MixedBalanceHeader
                balance={mixedRouteBalance}
                t={t}
                nowMs={NOW_MS}
                isSmartRoute
                strategyLabel={t('modelGroups.strategy.headroom.title')}
              />
            }
            sections={mixedBalanceSections(mixedRouteBalance, t, NOW_MS)}
            routingInfo={{
              routeName,
              strategyLabel: t('modelGroups.strategy.headroom.title'),
              autoSwitch: true,
              providerName: 'Google Gemini',
              modelName: 'Gemini 3.1 Pro',
            }}
            switchNotice={{
              kind: 'fallback',
              summary: t('quotaCard.switchSummaryWithReason', {
                reason: t('quotaCard.switchReasonUnavailable'),
                summary: t('quotaCard.switchSummaryFallback', {
                  from: 'OpenAI',
                  to: 'Google Gemini',
                }),
              }),
            }}
            account={{
              title: t('modelGroups.balance.current'),
              identity: 'chris@gmail.com',
              planLabel: 'Pro',
              updatedAt: NOW_MS - 15_000,
              windows: [
                {
                  key: 'gemini-5h',
                  title: `Gemini Models · ${t('quotaCard.fiveHourLabel')}`,
                  showRemaining: true,
                  paceWindowMinutes: 300,
                  window: { utilization: 14, resetsAt: NOW_SEC + HOUR + 28 * 60 },
                },
              ],
            }}
            consumptionSummary={{
              totalCostText: '$1.85',
              totalCostIsEstimate: true,
              totalTokensText: '210.0k',
              segments: [
                {
                  key: 'gemini',
                  role: 'current',
                  scope: 'provider',
                  label: 'Google Gemini',
                  sublabel: 'Gemini 3.1 Pro',
                  pending: true,
                  sharePercent: 0,
                },
                {
                  key: 'openai',
                  role: 'previous',
                  scope: 'provider',
                  label: 'OpenAI',
                  sublabel: 'GPT-5.3 Codex',
                  costText: '$1.85',
                  costIsEstimate: true,
                  tokensText: '210.0k',
                  sharePercent: 100,
                },
              ],
            }}
          />
        </div>

        <div data-card-case="manual-model-switch" className="shrink-0">
          <QuotaHoverCard
            nowMs={NOW_MS}
            switchNotice={{
              kind: 'manual',
              summary: t('quotaCard.switchSummaryManual', {
                from: 'Sonnet 4.6',
                to: 'Opus 4.6',
              }),
            }}
            account={{
              title: 'Anthropic',
              identity: 'team@example.com',
              planLabel: 'Max 20x',
              updatedAt: NOW_MS - 20_000,
              windows: [
                {
                  key: '5h',
                  title: t('quotaCard.fiveHourLabel'),
                  showRemaining: true,
                  paceWindowMinutes: 300,
                  window: { utilization: 36, resetsAt: NOW_SEC + 3 * HOUR + 12 * 60 },
                },
                {
                  key: 'week',
                  title: t('quotaCard.weeklyLabel'),
                  showRemaining: true,
                  paceWindowMinutes: 10_080,
                  window: { utilization: 48, resetsAt: NOW_SEC + 4 * DAY + 5 * HOUR },
                },
              ],
            }}
            consumptionSummary={{
              totalCostText: '$1.17 + ¥1.50',
              totalTokensText: '311.0k',
              actualCostText: '¥1.50',
              estimatedValueText: '$1.17',
              segments: [
                {
                  key: 'opus',
                  role: 'current',
                  scope: 'model',
                  label: 'Opus 4.6',
                  costText: '$0.85',
                  costIsEstimate: true,
                  tokensText: '96.0k',
                  sharePercent: 31,
                },
                {
                  key: 'sonnet',
                  role: 'previous',
                  scope: 'model',
                  label: 'Sonnet 4.6',
                  costText: '$0.32',
                  costIsEstimate: true,
                  tokensText: '140.0k',
                  sharePercent: 45,
                },
                {
                  key: 'earlier',
                  role: 'earlier',
                  scope: 'provider',
                  label: t('quotaCard.earlierProvidersFolded', { count: 2 }),
                  costText: '¥1.50',
                  tokensText: '75.0k',
                  sharePercent: 24,
                  foldedCount: 2,
                },
              ],
            }}
          />
        </div>
      </div>
    </main>
  );
}

void mountPage({
  render: () => <Showcase />,
});
