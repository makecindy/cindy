import { mountPage, subscription } from '../../ui-page/harness';
import { SessionSubscriptionAccountProvider } from '../../../src/renderer/components/new-chat/SessionSubscriptionAccount';
import { ContextCapacityRing } from '../../../src/renderer/components/status/ContextCapacityRing';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

void mountPage({
  host: () => ({
    subscriptionAccounts: {
      sessionAccount: async (query: { sessionId: string }) => {
        const isCredits = ['default', 'mixed'].includes(query.sessionId);
        const narrow = query.sessionId === 'narrow';
        const now = Date.now() / 1000;
        return {
          providerId: 'openai',
          state: 'bound',
          account: {
            isDefault: false, number: 2, kind: 'subscription', identity: 'alex@example.test', paused: false, status: 'ready',
            usage: { codex: {
              buckets: { codex: {
                limitId: 'codex', limitName: 'Codex', updatedAt: Date.now(),
                primary: { usedPercent: 20, windowMinutes: 300, resetsAt: narrow ? now + 4 * 3600 : null },
                secondary: {
                  usedPercent: narrow || query.sessionId === 'normal' ? 60 : 100,
                  windowMinutes: 10080,
                  resetsAt: narrow ? now + 124 * 3600 : null,
                },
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
  render: (ctx) => {
    const usage = (
      <SessionSubscriptionAccountProvider providerId="openai" deviceId={null} sessionId={ctx.case} nativeSessionId={null}>
        <TodaySpendChip vendorKey="codex" providerId="openai" modelId="gpt-6.1-sol" sessionId={ctx.case}
          mixedBalance={ctx.case === 'mixed' ? { name: 'OpenAI 自动', left: 0, usageCard: { windows: [] }, resetSoon: [] } : null} />
      </SessionSubscriptionAccountProvider>
    );
    if (ctx.case !== 'narrow') return <main className="flex min-h-screen items-start justify-start bg-content-area p-8">{usage}</main>;
    const directory = 'sample-project-with-a-long-directory-name';
    return (
      <main className="flex items-center justify-between gap-3 bg-content-area p-4">
        <span className="min-w-0 truncate text-12" title={directory}>{directory}</span>
        <div className="flex max-w-full items-center gap-3">
          {usage}
          <ContextCapacityRing vendorKey="codex" model="gpt-6.1-sol" contextTokens={42000} sdkContextWindow={200000} reportedOnly />
        </div>
      </main>
    );
  },
});
