import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'qianfan-personal', name: 'Baidu Qianfan Token Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal' } },
} as ProviderView;

void mountPage({
  host: ctx => ({
    maker: {
      setQianfanQuotaConnection: async () => ({ status: 'unavailable', error: 'no-credentials' }),
      onQianfanQuotaChanged: subscription('qianfan'),
      onProvidersChanged: subscription('providers'),
      fetchProviderAccountUsage: async () => ctx.data.disconnected
        ? { status: 'unavailable', error: 'no-credentials' }
        : { status: 'ready', stale: false, snapshot: {
          kind: 'qianfan-personal-quota', fetchedAt: Date.now(), unit: 'credits', used: 2000,
          total: 10_000, expiresAt: Date.now() + 20 * 86_400_000,
        } },
    },
    openExternal: async () => {},
  }),
  render: () => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div data-testid="qianfan-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="codex" providerId={provider.id} />
      </div>
    </main>
  ),
});
