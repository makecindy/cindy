import { providerPresetOAuth, type ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderAccountUsageModule } from '../../../src/renderer/components/settings/ProviderAccountUsageModule';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';

const provider = {
  id: 'github-copilot',
  name: 'GitHub Copilot',
  source: 'user',
  connected: true,
  auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
  routing: { pi: { upstream: 'https://api.business.githubcopilot.com' } },
} as ProviderView;

void mountPage({
  host: (ctx) => ({
    maker: {
      onProvidersChanged: subscription('providers'),
      fetchProviderAccountUsage: async () =>
        ctx.data.error
          ? {
              status: 'unavailable',
              error: 'auth',
              dashboardUrl: 'https://github.com/settings/copilot',
            }
          : {
              status: 'ready',
              stale: ctx.data.stale === true,
              dashboardUrl: 'https://github.com/settings/copilot',
              snapshot: ctx.data.free
                ? {
                    kind: 'github-copilot-quota',
                    planLabel: 'Free',
                    planScope: 'individual',
                    tokenBasedBilling: false,
                    resetsAt: Date.now() + 10 * 86_400_000,
                    fetchedAt: Date.now(),
                    windows: [
                      {
                        id: 'chat',
                        unit: 'requests',
                        usedPercent: 30,
                        remaining: 35,
                        entitlement: 50,
                        overagePermitted: false,
                        overageCount: 0,
                        resetsAt: Date.now() + 10 * 86_400_000,
                      },
                      {
                        id: 'completions',
                        unit: 'requests',
                        usedPercent: 25,
                        remaining: 1500,
                        entitlement: 2000,
                        overagePermitted: false,
                        overageCount: 0,
                        resetsAt: Date.now() + 10 * 86_400_000,
                      },
                    ],
                    pooledQuota: null,
                    included: [],
                  }
                : ctx.data.pooled
                  ? {
                      kind: 'github-copilot-quota',
                      planLabel: 'Business',
                      planScope: 'organization',
                      tokenBasedBilling: true,
                      resetsAt: Date.now() + 14 * 86_400_000,
                      fetchedAt: Date.now(),
                      windows: [],
                      pooledQuota: {
                        unit: 'ai-credits',
                        creditsUsed: null,
                        depleted: false,
                        resetsAt: Date.now() + 14 * 86_400_000,
                      },
                      included: ['chat', 'completions'],
                    }
                  : {
                      kind: 'github-copilot-quota',
                      planLabel: 'Business',
                      planScope: 'organization',
                      tokenBasedBilling: ctx.data.aiCredits === true,
                      resetsAt: Date.now() + 14 * 86_400_000,
                      fetchedAt: Date.now(),
                      windows: ctx.data.includedOnly
                        ? []
                        : [
                            {
                              id: 'premium_interactions',
                              unit: ctx.data.aiCredits === true ? 'ai-credits' : 'requests',
                              usedPercent: 18,
                              remaining: ctx.data.aiCredits === true ? 1558 : 246,
                              entitlement: ctx.data.aiCredits === true ? 1900 : 300,
                              overagePermitted: false,
                              overageCount: 0,
                              resetsAt: Date.now() + 14 * 86_400_000,
                            },
                          ],
                      pooledQuota: null,
                      included: ['chat', 'completions'],
                    },
            },
    },
    openExternal: async () => {},
  }),
  render: () => (
    <main className="flex h-screen min-w-0 flex-col gap-8 overflow-auto bg-content-area p-4">
      <ProviderAccountUsageModule provider={provider} />
      <div data-testid="copilot-task-chip" className="flex min-w-0 justify-end">
        <TodaySpendChip vendorKey="pi" providerId="github-copilot" />
      </div>
    </main>
  ),
});
