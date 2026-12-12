import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'stepfun-plan', name: 'Step Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: {
    'claude-code': { upstream: 'https://opencode.ai/zen/go/v1' },
    pi: { upstream: 'https://api.stepfun.com/step_plan' },
  },
} as ProviderView;

void mountPage({
  host: (ctx) => ({
    maker: {
      onProvidersChanged: subscription('providers'),
      fetchProviderAccountUsage: async () => ctx.data.error
        ? { status: 'unavailable', error: 'auth' }
        : { status: 'ready', stale: ctx.data.stale === true, snapshot: {
          kind: 'stepfun-plan-quota', fetchedAt: Date.now(), buckets: [{
            total: '1000000000', remaining: '550000000', usedPercent: 45, resetsAt: null,
            expiresAt: Date.now() + (ctx.data.expired ? -1000 : 86400_000),
          }],
        } },
    },
    openExternal: async () => {},
  }),
  render: () => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div data-testid="stepfun-plan-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="pi" providerId="stepfun-plan" />
      </div>
    </main>
  ),
});
