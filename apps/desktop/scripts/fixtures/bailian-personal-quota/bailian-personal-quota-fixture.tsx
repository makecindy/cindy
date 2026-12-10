import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'bailian-personal', name: 'Bailian Token Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', catalogPresetId: 'aliyun-bailian-token-plan-cn' } },
} as ProviderView;

void mountPage({
  host: (ctx) => ({
    maker: {
      onBailianQuotaChanged: subscription('bailian'),
      onProvidersChanged: subscription('providers'),
      fetchProviderAccountUsage: async () => ctx.data.error
        ? { status: 'unavailable', error: 'auth' }
        : { status: 'ready', stale: false, snapshot: {
          kind: 'bailian-personal-quota', fetchedAt: Date.now(), usedPercent: 20,
          resetsAt: ctx.data.expired ? Date.now() - 1000 : Date.now() + 20 * 86400_000,
        }},
    },
    openExternal: async () => {},
  }),
  render: () => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div data-testid="bailian-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="codex" providerId={provider.id} />
      </div>
    </main>
  ),
});
