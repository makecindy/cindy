import { Activity, ArrowDownToLine, ChevronDown, ChevronRight, Star } from 'lucide-react';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { PLUGIN_USAGE_KINDS, type PluginAuthorUsage, type PluginDailyDeviceCount, type PluginRatingStatistics } from '@cindy/plugin-protocol';
import { TD_CLASS, TH_CLASS } from '@/components/settings/usage/UsageBreakdownTables';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { parsePluginMarketSortValue, type PluginMarketItem, type PluginMarketMetric } from '../../../shared/pluginMarket';
import { usePluginRatingStatistics } from './lib/usePluginReviews';

function formatCompactCount(count: bigint): string {
  const unit = count >= 1_000_000n ? 1_000_000n : count >= 1_000n ? 1_000n : 1n;
  if (unit === 1n) return count.toString();
  const decimal = ((count % unit) * 10n) / unit;
  return `${count / unit}${decimal ? `.${decimal}` : ''}${unit === 1_000n ? 'k' : 'M'}`;
}

function calendarDay(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

export function formatPluginMarketMetric(metric: PluginMarketMetric, value: PluginMarketItem['sortValue'], locale: string) {
  const sortValue = parsePluginMarketSortValue(value, metric.kind);
  if (typeof sortValue === 'number') {
    return {
      text: formatCompactCount(BigInt(sortValue)),
      label: `${metric.label} ${sortValue.toLocaleString(locale, { useGrouping: true })}`,
    };
  }
  if (typeof sortValue !== 'string') return null;
  const date = new Date(sortValue);
  const days = Math.min(0, (calendarDay(date) - calendarDay(new Date())) / 86_400_000);
  return {
    text: days >= -29
      ? new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(days, 'day')
      : new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date),
    label: `${metric.label} ${new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)}`,
  };
}

/** Shared counters from the authorized server catalog; personal/custom sources never grant access. */
export function PluginSharedUsage({
  detail,
  variant = 'detail',
  onClick,
  onRatingClick,
  leadingSeparator = true,
}: {
  detail: PluginMarketItem;
  variant?: 'detail' | 'list';
  /** Forward clicks when metadata sits above a sibling card-detail button. */
  onClick?: () => void;
  onRatingClick?: () => void;
  leadingSeparator?: boolean;
}) {
  const rating = usePluginRatingStatistics(detail);
  if (detail.sourceType !== 'server' || detail.scope === 'personal') return null;
  return (
    <PluginUsageCounters
      downloadCount={detail.downloadStatistics?.requestCount}
      usageCount={detail.usageStatistics?.usageCount}
      rating={rating}
      variant={variant}
      onClick={onClick}
      onRatingClick={onRatingClick}
      leadingSeparator={leadingSeparator}
    />
  );
}

/** A detail-only read. Author metrics never enter the public catalog or its cache. */
export function PluginAuthorUsageSection({ pluginId }: { pluginId: string }) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [loaded, setLoaded] = useState<{ owner: typeof owner; pluginId: string; usage: PluginAuthorUsage }>();
  useEffect(() => {
    if (!owner.dataOwnerId) return;
    let active = true;
    void window.electronAPI?.pluginMarket?.authorUsage?.(pluginId).then(usage => {
      if (active && usage && isDataOwnerGenerationCurrent(owner)) setLoaded({ owner, pluginId, usage });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [owner, pluginId]);
  if (!loaded || loaded.owner !== owner || loaded.pluginId !== pluginId) return null;
  return <PluginAuthorUsageDetails usage={loaded.usage} />;
}

function PluginAuthorUsageDetails({ usage }: { usage: PluginAuthorUsage }) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const prefix = 'settings.ghosts.usage.author';
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const dateFormat = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const averageFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const formatCount = (count: PluginDailyDeviceCount) => count.state === 'exact'
    ? count.value.includes('.') ? averageFormat.format(Number(count.value)) : BigInt(count.value).toLocaleString(locale)
    : t(`${prefix}.${count.state}`);

  return (
    <section className="mt-4 border-t border-[var(--border-default)]">
      <div className="flex flex-wrap items-center gap-x-2 py-1.5">
        <Button
          size="sm"
          tone="quiet"
          compact
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded(open => !open)}
        >
          <Chevron size={14} aria-hidden="true" />
          {t(`${prefix}.title`)}
        </Button>
        <span className="text-13 tabular-nums text-[var(--text-secondary)]">
          {t(`${prefix}.average`)} · {formatCount(usage.dailyAverage.total)}
        </span>
      </div>
      <div id={contentId}>
        <Collapse open={expanded}>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <caption className="mb-2 text-left text-13 leading-normal text-[var(--text-secondary)]">
                {t(`${prefix}.caption`)}
              </caption>
              <thead>
                <tr>
                  <th className={cn(TH_CLASS, 'pl-0 pr-3 text-left')} scope="col">{t(`${prefix}.kind`)}</th>
                  {usage.days.map(({ date }) => (
                    <th key={date} className={TH_CLASS} scope="col">
                      <time dateTime={date}>{dateFormat.format(new Date(`${date}T00:00:00Z`))}</time>
                    </th>
                  ))}
                  <th className={TH_CLASS} scope="col">{t(`${prefix}.average`)}</th>
                </tr>
              </thead>
              <tbody>
                {(['total', ...PLUGIN_USAGE_KINDS] as const).map(kind => (
                  <tr key={kind}>
                    <th className={cn(TD_CLASS, 'pl-0 pr-3 text-left font-medium')} scope="row">
                      {t(`${prefix}.kinds.${kind}`)}
                    </th>
                    {usage.days.map(day => (
                      <td key={day.date} className={TD_CLASS}>
                        {formatCount(kind === 'total' ? day.total : day.byKind[kind])}
                      </td>
                    ))}
                    <td className={TD_CLASS}>
                      {formatCount(kind === 'total' ? usage.dailyAverage.total : usage.dailyAverage.byKind[kind])}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Collapse>
      </div>
    </section>
  );
}

/**
 * Download / use counters with their shared explanations. Counts are decimal strings from the
 * server; a missing count is unavailable and is not shown as zero.
 */
export function PluginUsageCounters({
  downloadCount,
  usageCount,
  rating,
  variant = 'detail',
  onClick,
  onRatingClick,
  leadingSeparator = true,
}: {
  downloadCount?: string;
  usageCount?: string;
  rating?: PluginRatingStatistics;
  variant?: 'detail' | 'list';
  onClick?: () => void;
  onRatingClick?: () => void;
  /** False when the counters start a line: no dot before the first one. */
  leadingSeparator?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const metrics = [
    ...(downloadCount !== undefined
      ? [
          {
            key: 'downloadsValue',
            count: downloadCount,
            explanation: 'downloadExplanation',
            Icon: ArrowDownToLine,
          },
        ]
      : []),
    ...(variant === 'detail' && usageCount !== undefined
      ? [
          {
            key: 'usesValue',
            count: usageCount,
            explanation: 'usesExplanation',
            Icon: Activity,
          },
        ]
      : []),
  ];
  const renderedMetrics = metrics.map(({ key, count, explanation, Icon }, index) => {
    const numericCount = BigInt(count);
    const label = t(`settings.ghosts.usage.${key}`, {
      value: numericCount.toLocaleString(i18n.language),
    });
    const description = t(`settings.ghosts.usage.${explanation}`);
    return (
      <span key={key} className="inline-flex max-w-full items-center gap-1.5">
        {leadingSeparator || index > 0 ? <span aria-hidden="true">·</span> : null}
        <Tip text={variant === 'list' ? label : description}>
          <span
            role="group"
            aria-label={label}
            aria-description={description}
            onClick={onClick}
            tabIndex={variant === 'detail' ? 0 : undefined}
            className={`inline-flex min-w-0 items-center gap-1 rounded-full tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] ${variant === 'detail' ? '-mx-1 min-h-7 px-1' : 'pointer-events-auto relative z-[1]'}`}
          >
            <Icon size={12} className="shrink-0" aria-hidden="true" />
            <span className="break-words [overflow-wrap:anywhere]">{variant === 'list' ? formatCompactCount(numericCount) : label}</span>
          </span>
        </Tip>
      </span>
    );
  });
  const scoreLabel = rating?.average != null && rating.count > 0
    ? t('settings.ghosts.reviews.score', { value: rating.average.toFixed(1), count: rating.count }) : null;
  const score = scoreLabel && rating ? <>
    <Star size={12} aria-hidden="true" />
    <span>{rating.average!.toFixed(1)}</span>
    <span className="text-[var(--text-tertiary)]">({rating.count.toLocaleString(i18n.language)})</span>
  </> : null;
  const ratingMetric = score ? <span key="rating" className="inline-flex max-w-full items-center gap-1.5">
    {leadingSeparator || renderedMetrics.length > 0 ? <span aria-hidden="true">·</span> : null}
    <Tip text={scoreLabel!}>
      {variant === 'detail' && onRatingClick ? <Button size="sm" variant="secondary" tone="quiet" compact className="-mx-1 px-1 tabular-nums" onClick={onRatingClick} aria-label={scoreLabel!}>{score}</Button>
        : <span role="group" aria-label={scoreLabel!} onClick={onClick} className="pointer-events-auto relative z-[1] inline-flex items-center gap-1 tabular-nums">{score}</span>}
    </Tip>
  </span> : null;
  return <>{renderedMetrics.length ? renderedMetrics[0] : null}{ratingMetric}{renderedMetrics.slice(1)}</>;
}
