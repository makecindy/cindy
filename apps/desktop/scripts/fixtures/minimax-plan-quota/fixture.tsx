import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'minimax-plan', name: 'MiniMax', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://api.minimaxi.com/v1' } },
} as ProviderView;

void mountPage({
  host: ctx => ({
    maker: {
      onProvidersChanged: subscription('providers'),
      fetchProviderAccountUsage: async () => ({ status: 'ready', stale: false, agent: 'codex', snapshot: {
        kind: 'minimax-plan-quota', fetchedAt: Date.now(),
        windows: [
          { id: 'current', remainingPercent: 73, resetsAt: Date.now() + 3600_000, durationMs: 18_000_000 },
          ...ctx.data.partial ? [] : [{ id: 'weekly', remainingPercent: 45, resetsAt: null, durationMs: null }],
        ],
      } }),
    },
  }),
  render: () => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div data-testid="minimax-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="codex" providerId={provider.id} />
      </div>
    </main>
  ),
});
