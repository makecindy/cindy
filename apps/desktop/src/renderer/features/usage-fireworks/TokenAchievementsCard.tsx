import { Award, Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { useUsageFireworks } from './UsageFireworksProvider';
import { TOKEN_MILESTONES } from './usageFireworkMilestones';

export function TokenAchievementsCard() {
  const { t, i18n } = useTranslation();
  const achievements = useUsageFireworks();
  if (!achievements?.progress) return null;

  const { total, unlocked } = achievements.progress;
  const locale = i18n.resolvedLanguage || i18n.language;
  const formatNumber = new Intl.NumberFormat(locale);
  const formatDate = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
  const next = TOKEN_MILESTONES.find((threshold) => !unlocked[threshold]);
  const remainingLabel = next === undefined ? null : t('usageHistory.achievements.remaining', {
    tokens: formatNumber.format(next - total),
  });

  return (
    <section className="mb-4 border-b border-[var(--border-default)] pb-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-14 font-medium text-[var(--text-primary)]">
          {t('usageHistory.achievements.title')}
        </h3>
        <span className="text-12 text-[var(--text-secondary)] tabular-nums">
          {t('usageHistory.achievements.total', { tokens: formatNumber.format(total) })}
        </span>
      </div>
      <ul className="mt-3 flex flex-wrap gap-2">
        {TOKEN_MILESTONES.map((threshold) => {
          const day = unlocked[threshold];
          return (
            <li key={threshold}>
              <Badge size="md" tone={day ? 'neutral' : 'outline'} icon={day ? <Award size={12} /> : <Lock size={12} />}>
                <span className="tabular-nums">{formatNumber.format(threshold)}</span>
                {day ? (
                  <time className="ml-0.5 tabular-nums" dateTime={day}>{formatDate.format(new Date(day))}</time>
                ) : <span className="sr-only">{t('usageHistory.achievements.locked')}</span>}
              </Badge>
            </li>
          );
        })}
      </ul>
      {next !== undefined && remainingLabel && (
        <div className="mt-3 space-y-1.5">
          <div
            role="progressbar"
            aria-label={remainingLabel}
            aria-valuemin={0}
            aria-valuemax={next}
            aria-valuenow={total}
            className="h-1 overflow-hidden rounded-full bg-[var(--surface-chip)]"
          >
            <div className="h-full rounded-full bg-[var(--accent-emphasis)]" style={{ width: (total / next) * 100 + '%' }} />
          </div>
          <div className="text-12 text-[var(--text-secondary)] tabular-nums">{remainingLabel}</div>
        </div>
      )}
    </section>
  );
}
