import { mountPage, subscription } from '../../ui-page/harness';
import { SessionSubscriptionAccountProvider } from '../../../src/renderer/components/new-chat/SessionSubscriptionAccount';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

void mountPage({
  host: () => ({
    subscriptionAccounts: {
      sessionAccount: async (query: { sessionId: string }) => {
        const isCredits = ['default', 'mixed'].includes(query.sessionId);
        return {
          providerId: 'openai',
          state: 'bound',
          account: {
            isDefault: false, number: 2, kind: 'subscription', identity: 'alex@example.test', paused: false, status: 'ready',
            usage: { codex: {
              buckets: { codex: {
                limitId: 'codex', limitName: 'Codex', updatedAt: Date.now(),
                primary: { usedPercent: 20, windowMinutes: 300, resetsAt: null },
                secondary: { usedPercent: query.sessionId === 'normal' ? 60 : 100, windowMinutes: 10080, resetsAt: null },
              } },
              credits: isCredits ? { hasCredits: true, unlimited: false, balance: '32804.31' } : null,
            } },
          },
        };
      },
      onChanged: subscription('task-credits'),
    },
    openExternal: async () => {},
  }),
  render: (ctx) => (
    <main className="flex min-h-screen items-start justify-start bg-content-area p-8">
      <SessionSubscriptionAccountProvider providerId="openai" deviceId={null} sessionId={ctx.case} nativeSessionId={null}>
        <TodaySpendChip vendorKey="codex" providerId="openai" modelId="gpt-6.1-sol" sessionId={ctx.case}
          mixedBalance={ctx.case === 'mixed' ? { name: 'OpenAI 自动', left: 0, usageCard: { windows: [] }, resetSoon: [] } : null} />
      </SessionSubscriptionAccountProvider>
    </main>
  ),
});
