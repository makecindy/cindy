import { UsageHistorySection } from '../../../src/renderer/components/settings/usage/UsageHistorySection';
import type { UsageHistoryDevice, UsageHistoryPayload } from '../../../src/renderer/hooks/useUsageHistory';
import { mountPage, subscription } from '../../ui-page/harness';

const today = '2026-11-20';
const yesterday = '2026-11-19';
const money = { amount: 0, currency: 'USD', kind: 'actual-cost', approximate: false } as const;
const actual = { ...money, amount: 87 };
const estimate = (amount: number, currency: 'USD' | 'CNY' = 'USD') => (
  { amount, currency, kind: 'value-estimate', approximate: true } as const
);
const base = { money, apiMoney: money, subscriptionEstimateMoney: estimate(0), tokens: 100_000 };
const antigravity = { ...base, agentKind: 'acp', providerId: 'acp-plugin:fixture:agy', engineName: 'Antigravity' } as const;
const local: UsageHistoryPayload['modelDaily'] = [
  { ...base, day: today, agentKind: 'codex', model: 'GPT', subscriptionEstimateMoney: estimate(1) },
  { ...base, day: today, agentKind: 'codex', model: 'GPT', money: actual, apiMoney: actual },
  { ...antigravity, day: yesterday, model: 'Gemini Neon', acpHasEstimate: true, subscriptionEstimateMoney: estimate(2) },
];
const remote: UsageHistoryPayload['modelDaily'] = [
  { ...antigravity, day: today, model: 'Gemini Carbon', acpHasEstimate: true, subscriptionEstimateMoney: estimate(4, 'CNY') },
  { ...antigravity, day: yesterday, model: 'Gemini Neon', acpMissingPrice: true },
  { ...base, day: today, agentKind: 'acp', providerId: 'acp-plugin:fixture:other', engineName: 'Zero quote', model: 'Gemini Carbon', acpHasEstimate: true },
];
const devices: UsageHistoryDevice[] = [
  { deviceId: 'self', name: 'This Mac', platform: 'darwin', isSelf: true, syncedAt: 1, status: 'ok' },
  { deviceId: 'peer', name: 'Studio Mac', platform: 'darwin', isSelf: false, syncedAt: 1, status: 'ok' },
];

async function getHistory({ device }: { device?: string }): Promise<UsageHistoryPayload> {
  const modelDaily = device === 'all' ? [...local, ...remote] : device === 'peer' ? remote : local;
  const paid = device === 'peer' ? money : actual;
  const days = [yesterday, today].map((day) => ({
    day, money, tokens: modelDaily.reduce((sum, row) => sum + (row.day === day ? row.tokens : 0), 0),
  }));
  return {
    todayKey: today, generatedAt: 1, devices, days, modelDaily, models: [],
    streak: { current: 2, longest: 2 },
    totals: {
      today: paid, last30Days: paid, last30DaysWithEstimatedValue: paid,
      last30DaysEstimatedValue: estimate(0), todayTokens: days[1].tokens,
      last30DaysTokens: days[0].tokens + days[1].tokens,
    },
    anomaly: { isAnomalous: false, trailing7DayAvg: null },
  };
}

void mountPage({
  host: { maker: { usage: {
    getHistory,
    onTodaySpendChanged: subscription('todaySpendChanged'),
    onTodayTokensChanged: subscription('todayTokensChanged'),
    onModelPricingChanged: subscription('modelPricingChanged'),
  } } },
  render: () => (
    <main className="min-h-screen bg-[var(--surface)] p-6 text-[var(--text-primary)]">
      <UsageHistorySection />
    </main>
  ),
});
