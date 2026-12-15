import { Monitor, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { mountPage } from '../../ui-page/harness';
import { BotCloudSyncRow } from '../../../src/renderer/features/bots/BotCloudSyncRow';
import type { CompanionLocalOnly } from '../../../src/shared/companionCloud';

const bot = { id: 'bot_mia', name: 'Mia' };

function Fixture({ localOnly }: { localOnly?: CompanionLocalOnly }) {
  const { t } = useTranslation();
  return <main className="min-h-screen bg-[var(--surface)] p-5 text-[var(--text-primary)]">
    <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      {localOnly ? null : (
        <div className="flex min-h-12 w-full items-center gap-3 border-b border-[var(--border-default)] px-4 py-3 text-left text-14">
          <Monitor size={18} className="shrink-0 text-[var(--text-secondary)]" />
          <span className="min-w-0 flex-1">{t('bots.cloud.homeLabel')}</span>
          <span className="min-w-0 max-w-48 truncate text-13 text-[var(--text-secondary)]">{t('bots.cloud.thisComputer')}</span>
          <ChevronRight size={14} className="shrink-0 text-[var(--text-tertiary)]" />
        </div>
      )}
      <BotCloudSyncRow bot={bot} localOnly={localOnly} />
    </div>
  </main>;
}

const localOnly: Record<string, CompanionLocalOnly | undefined> = {
  default: undefined, 'confirm-off': undefined, 'confirm-on': { botId: bot.id },
  off: { botId: bot.id }, clearing: { botId: bot.id, clearing: true }, cleared: { botId: bot.id, cleared: true },
};
void mountPage({ render: ({ case: state }) => <Fixture localOnly={localOnly[state]} /> });
