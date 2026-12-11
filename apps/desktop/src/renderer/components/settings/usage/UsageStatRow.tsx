import React from 'react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { formatCompactTokens } from '@/lib/usageFormat';
import { type UsageSummary } from './usageHistoryStats';
import { formatUsagePercent } from './formatUsagePercent';

const UNKNOWN_VALUE = '—';

function StatCell({
  value,
  label,
  tip,
}: {
  value: string;
  label: string;
  tip?: string | null;
}): React.JSX.Element {
  const cell = (
    <div className="usage-paper-stat flex min-w-0 flex-1 flex-col gap-0.5 rounded-lg bg-[var(--surface-chip)] px-3 py-2">
      <span className="break-words text-16 font-medium leading-[1.4] tabular-nums text-[var(--text-primary)]">
        {value}
      </span>
      <span className="mt-auto break-words text-12 leading-[1.5] text-[var(--text-secondary)]">
        {label}
      </span>
    </div>
  );
  return tip ? <Tip text={tip}>{cell}</Tip> : cell;
}

export function UsageStatRow({
  summary,
  rangeLabel,
  todayLabel,
  hideToday = false,
}: {
  summary: UsageSummary;
  rangeLabel: string;
  todayLabel?: string;
  hideToday?: boolean;
}): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="flex gap-2">
      {!hideToday ? (
        <StatCell
          value={summary.todayTokens > 0 ? formatCompactTokens(summary.todayTokens) : UNKNOWN_VALUE}
          label={todayLabel ?? t('usageHistory.stats.todayTokens')}
        />
      ) : null}
      <StatCell
        value={
          summary.last30DaysTokens > 0
            ? formatCompactTokens(summary.last30DaysTokens)
            : UNKNOWN_VALUE
        }
        label={t('usageHistory.stats.totalTokensInRange', { range: rangeLabel })}
      />
      <StatCell
        value={t('usageDashboard.streakValue', {
          current: summary.streak.current,
          longest: summary.streak.longest,
        })}
        label={t('usageHistory.stats.streak')}
      />
      <StatCell
        value={
          summary.cacheHitRate === null ? UNKNOWN_VALUE : formatUsagePercent(summary.cacheHitRate)
        }
        label={t('usageHistory.stats.cacheHitRateInRange', { range: rangeLabel })}
        tip={t('usageHistory.cacheHitTooltip')}
      />
      <StatCell value={String(summary.modelCount)} label={t('usageHistory.stats.models')} />
    </div>
  );
}
