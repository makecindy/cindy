import type { ProviderView } from '@cindy/model-providers';
import { mountPage } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider: ProviderView = {
  id: 'command-code', name: 'Command Code', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' }, agents: ['codex'], models: {},
  routing: { codex: { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' } },
};

void mountPage({
  host: () => ({
    maker: {
      fetchProviderAccountUsage: async () => ({
        status: 'ready', stale: false, agent: 'codex',
        snapshot: {
          kind: 'command-code-quota', planId: 'goat', fetchedAt: Date.now(),
          monthlyCredits: 75, monthlyCreditsGranted: 100,
          windows: [
            { id: 'fiveHour', usedPercent: 40, resetsAt: Date.now() + 10_800_000 },
            { id: 'weekly', usedPercent: 30, resetsAt: Date.now() + 432_000_000 },
            { id: 'monthly', usedPercent: 25, resetsAt: Date.now() + 1_296_000_000 },
          ],
        },
      }),
    },
  }),
  render: () => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="codex" providerId={provider.id} />
      </div>
    </main>
  ),
});
