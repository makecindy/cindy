import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'bailian-personal', name: 'Bailian Token Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', catalogPresetId: 'aliyun-bailian-token-plan-cn' } },
} as ProviderView;

const secondProvider = { ...provider, id: 'bailian-personal-b', name: 'Bailian B' };
const unrelatedProvider = { ...provider, id: 'bailian-personal-unbound', name: 'Bailian unbound' };

void mountPage({
  host: (ctx) => ({
    maker: {
      onBailianQuotaChanged: subscription('bailian'),
      onProvidersChanged: subscription('providers'),
      fetchProviderAccountUsage: async ({ providerId }: { providerId: string }) => ctx.data.error || providerId === unrelatedProvider.id
        ? { status: 'unavailable', error: ctx.data.error ? 'auth' : 'no-credentials' }
        : { status: 'ready', stale: false, snapshot: {
          kind: 'bailian-personal-quota', fetchedAt: Date.now(), usedPercent: providerId === secondProvider.id ? 65 : 20,
          resetsAt: ctx.data.expired ? Date.now() - 1000 : Date.now() + 20 * 86400_000,
        }},
    },
    openExternal: async () => {},
  }),
  render: (ctx) => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <section data-testid="bailian-first">{ctx.data.multi && <h2>Bailian A</h2>}<ProviderAccountUsageModule provider={provider} /></section>
      {ctx.data.multi && <>
        <section data-testid="bailian-second"><h2>Bailian B</h2><ProviderAccountUsageModule provider={secondProvider} /></section>
        <section data-testid="bailian-unbound"><h2>Bailian C · 未绑定</h2><ProviderAccountUsageModule provider={unrelatedProvider} /></section>
      </>}
      <div data-testid="bailian-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="codex" providerId={provider.id} />
      </div>
    </main>
  ),
});
