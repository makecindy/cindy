import { useTranslation } from 'react-i18next';

import type { MarketSourceSummary } from '../../../shared/pluginMarket';

export interface MarketplaceDiscoveryNoticeProps {
  summary: Pick<MarketSourceSummary, 'name' | 'pluginCount' | 'skippedCount' | 'unreadableCount'>;
  action: 'added' | 'refreshed';
}

export function MarketplaceDiscoveryNotice({ summary, action }: MarketplaceDiscoveryNoticeProps) {
  const { t } = useTranslation();
  const emptyWithSkippedEntries =
    summary.pluginCount === 0 && summary.skippedCount > 0 && summary.unreadableCount === 0;
  return (
    <div
      role="status"
      className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3"
    >
      <p className="text-12 leading-5 text-[var(--text-primary)]">
        {t(
          action === 'added'
            ? 'settings.ghosts.market.sources.addedReceipt'
            : 'settings.ghosts.market.sources.refreshedReceipt',
          { name: summary.name, count: summary.pluginCount },
        )}
      </p>
      {summary.skippedCount > 0 ? (
        <p className="mt-1 text-11 leading-4 text-[var(--text-tertiary)]">
          {t('settings.ghosts.market.sources.skippedEntries', { count: summary.skippedCount })}
        </p>
      ) : null}
      {emptyWithSkippedEntries ? (
        <p className="mt-1 text-11 leading-4 text-[var(--warning-fg)]">
          {t('settings.ghosts.market.sources.emptyWithSkippedEntries')}
        </p>
      ) : null}
      {summary.unreadableCount > 0 ? (
        <p className="mt-1 text-11 leading-4 text-[var(--warning-fg)]">
          {t('settings.ghosts.market.sources.unreadableEntries', {
            count: summary.unreadableCount,
          })}
        </p>
      ) : null}
    </div>
  );
}
