import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';
import { BillingSettingsSection } from '../../../src/renderer/features/billing/BillingPage';

const provider = {
  id: 'minimax-plan', name: 'MiniMax', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://api.minimaxi.com/v1' } },
} as ProviderView;

void mountPage({
  route: '/settings?tab=billing',
  host: ctx => ({
    maker: {
      onProvidersChanged: subscription('providers'),
      fetchProviderAccountUsage: async ({ providerId }) => providerId === 'minimax-metered'
        ? { status: 'unsupported' }
        : { status: 'ready', stale: false, agent: 'codex', snapshot: {
        kind: 'minimax-plan-quota', fetchedAt: Date.now(),
        windows: providerId === 'minimax-personal'
          ? [{ id: 'weekly', remainingPercent: 46, resetsAt: null, durationMs: null }]
          : [
          { id: 'current', remainingPercent: 73, resetsAt: Date.now() + 3600_000, durationMs: 18_000_000 },
          ...ctx.data.partial ? [] : [{ id: 'weekly', remainingPercent: 45, resetsAt: null, durationMs: null }],
        ],
      } },
    },
    billing: {
      getCatalog: async () => ({ products: [] }),
      getCurrentSubscription: async () => ({ subscription: null }),
      getCreditUsage: async () => ({
        available: '20',
        plan: { remaining: '0', used: '0', total: '0' },
        purchased: { remaining: '0', used: '0', total: '0' },
        promotional: { remaining: '20', used: '0', total: '20' },
        promotionalGrants: [], promotionalGrantsComplete: true,
        promotionalGrantConsistency: 'OBSERVED', ledgerUpdatedAt: null,
        scale: 9, observedAt: '2026-11-05T08:00:00.000Z',
      }),
      listPaymentHistory: async () => ({ records: [], nextCursor: null }),
    },
  }),
  render: ctx => ctx.data.billing ? (
    <main className="h-screen overflow-auto bg-content-area p-4">
      <BillingSettingsSection accountId="minimax-billing-fixture" />
    </main>
  ) : (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div data-testid="minimax-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="codex" providerId={provider.id} />
      </div>
    </main>
  ),
});
