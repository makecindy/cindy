import { mountPage, subscription } from '../../ui-page/harness';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

void mountPage({
  host: () => ({
    localDb: {
      messages: {
        estimatedSessionValue: async (sessionId: string) => ({
          entries: [],
          costBreakdown: [
            ...(sessionId === 'estimate'
              ? []
              : [
                  {
                    category: 'conversation',
                    providerName: 'Cindy AI',
                    model: 'Model A',
                    billingSource: 'cindy-ai',
                    money: {
                      amount: 1.5,
                      currency: 'CNY',
                      approximate: false,
                      kind: 'actual-cost',
                    },
                  },
                ]),
            ...(sessionId === 'actual'
              ? []
              : [
                  {
                    category: 'conversation',
                    providerName: 'OpenAI',
                    model: 'GPT',
                    billingSource: 'subscription',
                    money: {
                      amount: 0.68,
                      currency: 'USD',
                      approximate: true,
                      kind: 'value-estimate',
                    },
                  },
                ]),
          ],
        }),
      },
    },
    maker: {
      fetchProviderAccountUsage: async () => ({
        status: 'ready',
        stale: false,
        snapshot: {
          kind: 'deepseek-balance',
          isAvailable: true,
          fetchedAt: Date.now(),
          balances: [
            {
              currency: 'CNY',
              totalBalance: '100.36',
              grantedBalance: '0.00',
              toppedUpBalance: '100.36',
            },
          ],
        },
      }),
      usage: {
        getAccount: async () => ({
          spend: 0,
          maxBudget: 100.36,
          currency: 'CNY',
          fetchedAt: Date.now(),
        }),
        onClaudeAccountChanged: subscription('quota'),
      },
    },
  }),
  render: () => (
    <main className="min-h-screen bg-content-area p-8">
      <div className="mx-auto flex max-w-4xl flex-col items-start gap-12 pt-12">
        <section className="max-w-full" data-scenario="estimate">
          <TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="estimate" />
        </section>
        <section className="max-w-full" data-scenario="actual">
          <TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="actual" />
        </section>
        <section className="max-w-full" data-scenario="mixed">
          <TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="mixed" />
        </section>
      </div>
    </main>
  ),
});
