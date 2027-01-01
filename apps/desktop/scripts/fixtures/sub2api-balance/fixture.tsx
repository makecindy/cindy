import type { ProviderView } from '@cindy/model-providers';
import { mountPage } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import type { ProviderAccountUsageResult } from '../../../src/shared/providerAccountUsage';

const provider: ProviderView = {
  id: 'sub2api',
  name: 'Sub2API Relay',
  source: 'user',
  connected: true,
  auth: { method: 'apiKey' },
  access: { kind: 'api' },
  agents: ['codex'],
  models: {},
  routing: {
    codex: {
      upstream: 'https://relay.example/team/v1',
      authStrategy: 'api-key-header',
      catalogPresetId: 'sub2api',
    },
  },
};

void mountPage({
  host: {
    maker: {
      fetchProviderAccountUsage: async (): Promise<ProviderAccountUsageResult> => ({
        status: 'ready',
        agent: 'codex',
        stale: false,
        snapshot: {
          kind: 'sub2api-usage',
          mode: 'quota_limited',
          planName: 'Team',
          remaining: 63,
          unit: 'USD',
          quota: { limit: 100, used: 37, remaining: 63 },
          fetchedAt: Date.now(),
        },
      }),
    },
  },
  render: () => (
    <main className="min-w-0 bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
    </main>
  ),
});
