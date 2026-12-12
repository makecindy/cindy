import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'xiaomi-mimo-token-plan-cn',
  name: '小米 MiMo Token Plan',
  source: 'user',
  connected: true,
  auth: { method: 'apiKey' },
  access: { kind: 'api' },
  routing: {
    'claude-code': { upstream: 'https://token-plan-cn.xiaomimimo.com/anthropic' },
    codex: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1' },
    pi: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1' },
  },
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
                kind: 'mimo-token-plan-quota',
                planCode: 'pro',
                periodStartAt: Date.now() - 15 * 86_400_000,
                resetsAt: Date.now() + (ctx.data.expired ? -1_000 : 15 * 86_400_000),
                totalCredits: 10_000_000,
                usedCredits: 1_500_000,
                remainingCredits: 8_500_000,
                usedPercent: 15,
                autoRenew: ctx.data.expired ? false : true,
                fetchedAt: Date.now(),
              },
            },
    },
    openExternal: async () => {},
  }),
  render: () => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div data-testid="mimo-token-plan-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="codex" providerId="xiaomi-mimo-token-plan-cn" />
      </div>
    </main>
  ),
});
