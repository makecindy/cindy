import { mountPage, subscription } from '../../ui-page/harness';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

void mountPage({
  host: (ctx) => ({
    billing: {
      getCreditUsage: async () => ({
        available: '2.48', observedAt: new Date().toISOString(),
        plan: { remaining: '2.48', used: '0.52', total: '3' },
        purchased: { remaining: '0', used: '0', total: '0' },
        promotional: { remaining: '0', used: '0', total: '0' },
      }),
    },
    maker: { usage: {
      getAccount: async () => ({
        spend: 3, maxBudget: 30, currency: 'USD', fetchedAt: Date.now(),
        todaySpend: ctx.data.todaySpend,
        ...(ctx.data.dailyLimitEnabled === undefined ? {} : { dailyLimitEnabled: ctx.data.dailyLimitEnabled }),
      }),
      onClaudeAccountChanged: subscription('quota'),
    } },
  }),
  render: () => (
    <main className="flex h-full items-end justify-end p-8">
      <TodaySpendChip vendorKey="cc" providerId="xd" />
    </main>
  ),
});
