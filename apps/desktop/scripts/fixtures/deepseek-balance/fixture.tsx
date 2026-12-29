import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import type { DeepSeekAccountUsageSnapshot, ProviderAccountUsageResult } from '../../../src/shared/providerAccountUsage';

const provider: ProviderView = {
  id: 'deepseek', name: 'DeepSeek', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' }, agents: ['codex'], models: {},
  routing: { codex: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' } },
};

const originalAmount = { currency: 'CNY', totalBalance: '194.06', grantedBalance: '0.00', toppedUpBalance: '194.06' };
const initialTime = Date.now() - 60_000;
const expiredTime = Date.now() - 8 * 60_000;
const refreshedTime = Date.now();
void mountPage({
  host: ({ data }) => {
    let refreshes = 0;
    let keyChanged = false;
    let releaseNewBalance!: () => void;
    const newBalanceReady = new Promise<void>(resolve => { releaseNewBalance = resolve; });
    subscription('deepseek-fixture-balance-ready')(releaseNewBalance);
    return {
      maker: {
        onProvidersChanged: (callback: () => void) => subscription('maker:provider:changed')(() => {
          keyChanged = true;
          callback();
        }),
        fetchProviderAccountUsage: async ({ forceRefresh }: { forceRefresh: boolean }): Promise<ProviderAccountUsageResult> => {
          if (data.error) return { status: 'unavailable', error: 'server' };
          if (forceRefresh) refreshes++;
          if (keyChanged) await newBalanceReady;
          const fetchedAt = keyChanged || refreshes ? refreshedTime : data.expired ? expiredTime : initialTime;
          const newAmount = keyChanged ? '80.00' : '180.00';
          const balance = keyChanged || refreshes ? { ...originalAmount, totalBalance: newAmount, toppedUpBalance: newAmount } : originalAmount;
          const snapshot: DeepSeekAccountUsageSnapshot = {
            kind: 'deepseek-balance', isAvailable: true, fetchedAt, balances: [balance],
          };
          return refreshes > 1 || data.expired
            ? { status: 'ready', stale: true, error: 'server', snapshot }
            : { status: 'ready', stale: false, snapshot };
        },
      },
    };
  },
  render: ({ data }) => (
    <main className="min-w-0 bg-content-area p-4">
      <ProviderAccountUsageModule provider={data.suspended ? { ...provider, suspended: true } : provider} />
    </main>
  ),
});
