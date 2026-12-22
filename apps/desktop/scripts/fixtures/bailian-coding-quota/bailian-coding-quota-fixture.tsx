import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'bailian-coding', name: 'Bailian Coding Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://coding.dashscope.aliyuncs.com/v1', catalogPresetId: 'aliyun-bailian-coding' } },
} as ProviderView;

void mountPage({
  host: ctx => ({
    maker: {
      onBailianQuotaChanged: subscription('bailian'),
      onProvidersChanged: subscription('providers'),
      setBailianQuotaConnection: async () => ({ status: 'unavailable', error: 'official-cli-missing' }),
      fetchProviderAccountUsage: async () => ctx.data.cliMissing
        ? { status: 'unavailable', error: 'no-credentials' }
        : ctx.data.pending
        ? { status: 'unavailable', error: 'bailian-confirmation-required', bailianCodingBinding: { state: 'pending', confirmationId: '00000000-0000-4000-8000-000000000001' } }
        : ctx.data.failed
        ? { status: 'unavailable', error: 'invalid-response', bailianCodingBinding: { state: 'confirmed' } }
        : { status: 'ready', stale: false, bailianCodingBinding: { state: 'confirmed' }, snapshot: {
          kind: 'bailian-coding-quota', fetchedAt: Date.now(), level: 'pro',
          windows: [
            { id: 'per5Hour', remaining: 62, total: 100, resetsAt: Date.now() + 3_600_000 },
            { id: 'perWeek', remaining: 500, total: 1000, resetsAt: Date.now() + 86_400_000 },
            { id: 'perBillMonth', remaining: 50, total: 1000, resetsAt: Date.now() + 5 * 86_400_000 },
          ],
        } },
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
