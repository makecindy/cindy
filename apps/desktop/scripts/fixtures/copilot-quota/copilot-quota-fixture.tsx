import { providerPresetOAuth, type ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'fixture-copilot',
  name: 'GitHub Copilot',
  source: 'user',
  connected: true,
  auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot') },
  routing: { codex: { upstream: 'https://api.business.githubcopilot.com' } },
} as ProviderView;

void mountPage({
  host: (ctx) => ({
    maker: {
      onProvidersChanged: subscription('providers'),
      fetchProviderAccountUsage: async () =>
        ctx.data.error
          ? { status: 'unavailable', error: 'auth' }
          : {
              status: 'ready',
              stale: ctx.data.stale === true,
              agent: 'codex',
              snapshot: {
                kind: 'copilot-quota',
                plan: 'business',
                unit: 'credits',
                state: ctx.data.shared ? 'shared' : 'personal',
                hasQuota: true,
                resetsAt: Date.now() + (ctx.data.expired ? -1_000 : 15 * 86_400_000),
                used: ctx.data.shared ? null : 150,
                remaining: ctx.data.shared ? null : 850,
                percentRemaining: ctx.data.shared ? null : 85,
                fetchedAt: Date.now(),
              },
            },
    },
    openExternal: async () => {},
  }),
  render: () => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div data-testid="copilot-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="codex" providerId="fixture-copilot" />
      </div>
    </main>
  ),
});
