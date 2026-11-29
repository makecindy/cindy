import { mountPage, subscription } from '../../ui-page/harness';
import { TodaySpendChip } from '../../../src/renderer/components/status/TodaySpendChip';
import { BotQuotaSummary } from '../../../src/renderer/components/status/BotQuotaSummary';
import { BotQuotaSettingsRow } from '../../../src/renderer/components/settings/BotQuotaSettingsRow';
import { SettingsCard } from '../../../src/renderer/components/ui/settings-rows';

void mountPage({
  host: () => ({ maker: { usage: {
    getClaudeSubscription: async () => ({ source: 'oauth-endpoint', updatedAt: Date.now(),
      fiveHour: { utilization: 100, resetsAt: Date.now() / 1000 + 4 * 3600 },
      sevenDay: { utilization: 35, resetsAt: Date.now() / 1000 + 6 * 86400 },
    }),
    onClaudeSubscriptionChanged: subscription('quota'),
  } } }),
  render: () => <main className="flex h-screen flex-col gap-8 bg-[var(--surface)] p-6">
    <SettingsCard><BotQuotaSettingsRow /></SettingsCard>
    <div className="flex min-w-0 justify-end" data-testid="buddy-footer">
      <BotQuotaSummary visible><TodaySpendChip vendorKey="cc" providerId="anthropic"
        modelId="claude-fable-5-2" sessionId="fixture" showSessionValue={false} /></BotQuotaSummary>
    </div>
  </main>,
});
