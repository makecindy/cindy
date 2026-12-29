import { useEffect, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { ChevronRight, Info, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PluginAuthorMetric as Metric, PluginAuthorUsage } from '@cindy/plugin-protocol';
import type { PluginMarketDetail } from '../../../shared/pluginMarket';
import { Button } from '@/components/ui/button';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Tip } from '@/components/ui/tooltip';
import { PluginShareButton } from './PluginShareButton';
import { usePluginReviews } from './lib/usePluginReviews';

const copy = 'settings.ghosts.contribution';
const maxPreviewCandidates = 12;
const singleColumnPreviewHeight = 240;
const fallbackPreviewCount = 3;
const maxLinesPerReview = 3;
type Day = PluginAuthorUsage['days'][number];

function total(days: Day[], metric: Metric) {
  let sum = 0;
  for (const day of days) {
    const value = day.counts?.[metric];
    if (value == null) return null;
    sum += value;
  }
  return sum;
}

export type AuthorPreferences = {
  pluginId: string;
  metric: Metric;
};

function InstallationTrend({ ref, usage, publishedAt, version, preferences, change }: {
  ref?: Ref<HTMLElement>;
  usage: PluginAuthorUsage;
  publishedAt?: string;
  version: string;
  preferences: AuthorPreferences;
  change: (next: Partial<AuthorPreferences>) => void;
}) {
  const { t, i18n } = useTranslation();
  const metrics: Metric[] = usage.metrics ?? ['installs', 'updates', 'uninstalls'];
  const metric = metrics.includes(preferences.metric) ? preferences.metric : metrics[0];
  const [hover, setHover] = useState<string>();
  const days = usage.days.slice(-7);
  const values = days.map(day => day.counts?.[metric] ?? undefined);
  const recent = total(days, metric);
  const previous = usage.days.length === 14 ? total(usage.days.slice(0, 7), metric) : null;
  const delta = recent != null && previous != null ? recent - previous : null;
  const noValues = values.every(value => value == null);
  const max = Math.max(1, ...values.map(v => v ?? 0));
  const step = Math.ceil(max / 4);
  const incomplete = !noValues && recent === null;
  const format = new Intl.DateTimeFormat(i18n.language, { timeZone: 'UTC', month: 'numeric', day: 'numeric' });
  const date = (iso: string) => format.format(new Date(iso));
  const published = days.findIndex(day => day.date === publishedAt?.slice(0, 10));
  const x = (i: number) => i * 100 / (days.length - 1);
  const y = (v: number) => 100 - v * 25 / step;
  return <section ref={ref} className="plugin-author-trend flex min-h-0 min-w-0 flex-col">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="inline-flex items-center gap-1.5 text-16 font-medium">
        {t(`${copy}.trend`)}
        {metrics.includes('installs') && metrics.includes('updates') ? <Tip text={t(`${copy}.trendHelp`)}>
          <button type="button" className="text-[var(--text-tertiary)]" aria-label={t(`${copy}.trendHelp`)}><Info size={14} /></button>
        </Tip> : null}
      </h2>
      <span className="text-13 text-[var(--text-secondary)]">{t(`${copy}.trendPeriod`, { days: 7 })}</span>
    </div>
    <div className="mt-4 flex items-center gap-2">
      {metrics.map(key => <button type="button" key={key} aria-pressed={key === metric}
        className="min-w-0 flex-1 rounded-lg text-start text-13 text-[var(--text-tertiary)] aria-pressed:text-[var(--text-primary)]"
        onClick={() => change({ metric: key })}>
        <span className="flex items-center gap-1.5">
          {key === metric ? <span className="size-1.5 shrink-0 rounded-full bg-[var(--info-700)]" /> : null}
          {t(`${copy}.${key}`)}
        </span>
        <span className="mt-0.5 block text-20 font-medium tabular-nums">
          {total(days, key)?.toLocaleString(i18n.language) ?? '—'}
        </span>
      </button>)}
    </div>
    {delta !== null ? <p className="mt-2 text-12 text-[var(--text-secondary)]" aria-live="polite">
      {t(`${copy}.weekChange`, { metric: t(`${copy}.${metric}`) })}{' '}
      <span className="tabular-nums">{delta.toLocaleString(i18n.language, { signDisplay: 'exceptZero' })}</span>
    </p> : null}
    {noValues || recent === 0 ? <p role="status" className="grid flex-1 place-items-center text-13 text-[var(--text-secondary)]">
      {noValues ? t(`${copy}.statsUnavailable`) : t(`${copy}.noOperations`, { metric: t(`${copy}.${metric}`) })}
    </p> : null}
    {!noValues && recent !== 0 && <div className="relative me-5 ms-9 mb-7 mt-11 flex-1 text-11 tabular-nums text-[var(--text-tertiary)]">
      {[0, 1, 2, 3, 4].map(n => <div key={n} className="absolute w-full border-t border-dashed border-[var(--border-default)]"
        style={{ bottom: `${n * 25}%` }}><span className="absolute end-full -translate-y-1/2 whitespace-nowrap pe-2">{(n * step).toLocaleString(i18n.language, { notation: 'compact' })}</span></div>)}
      <svg width="100%" height="100%" aria-hidden className="absolute overflow-visible text-[var(--info-700)]">
        {values.map((value, i) => {
          if (value === undefined) return null;
          const previous = values[i - 1];
          return <g key={i}>
            {previous !== undefined ? <line x1={`${x(i - 1)}%`} y1={`${y(previous)}%`}
              x2={`${x(i)}%`} y2={`${y(value)}%`} stroke="currentColor" strokeWidth="1.6" /> : null}
            <circle cx={`${x(i)}%`} cy={`${y(value)}%`} r={hover === days[i].date || published === i ? 4 : 2.5}
              stroke="currentColor" strokeWidth="1.5" fill={published === i ? 'currentColor' : 'var(--surface)'} />
          </g>;
        })}
      </svg>
      {days.map((day, i) => <div key={day.date} className="absolute inset-y-0"
        style={{ left: `${x(i)}%` }}>
        {i === published ? <span className="absolute inset-y-0 border-s border-dashed border-[var(--text-tertiary)]" /> : null}
        {(hover ? day.date === hover : i === published) ? <span className="absolute bottom-full mb-1 max-w-36 truncate rounded bg-[var(--surface-chip)] px-2 py-0.5 text-[var(--text-secondary)]"
          style={{ transform: `translateX(-${x(i)}%)` }}>
          {hover ? `${date(day.date)} · ${values[i] ?? '—'}` : `v${version}`}
        </span> : null}
        {i % 2 === 0
          ? <span className="absolute top-full mt-2 -translate-x-1/2 whitespace-nowrap">{date(day.date)}</span> : null}
      </div>)}
      <div className="absolute inset-y-0 flex" style={{ insetInline: 0 }}
        onMouseLeave={() => setHover(undefined)}>
        {days.map((day, i) => <span key={day.date} className="flex-1 first:grow-[.5] last:grow-[.5]" onMouseEnter={() => setHover(day.date)}
          aria-label={`${day.date} · ${values[i] ?? '—'}`} />)}
      </div>
    </div>}
    {incomplete ? <p className="mt-2 text-12 text-[var(--text-tertiary)]">{t(`${copy}.missingDays`)}</p> : null}
  </section>;
}

function fitReviews(list: HTMLElement, budget: number) {
  const rows = Array.from(list.children) as HTMLElement[];
  if (!rows.length) return { count: 0 };
  const listTop = list.getBoundingClientRect().top;
  const firstRect = rows[0].getBoundingClientRect();
  if (firstRect.height <= 0 || budget <= 0) {
    return { count: Math.min(rows.length, fallbackPreviewCount) };
  }
  const bottom = listTop + budget;
  for (const [index, row] of rows.entries()) {
    const overflow = row.getBoundingClientRect().bottom - bottom;
    if (overflow <= 1) continue;
    const text = row.querySelector('p');
    if (text) {
      const available = text.getBoundingClientRect().height - overflow;
      const lineHeight = parseFloat(getComputedStyle(text).lineHeight) || 22;
      const lines = Math.min(maxLinesPerReview, Math.floor((available + 1) / lineHeight));
      if (lines >= 1) return { count: index + 1, lines };
    }
    return index === 0 ? { count: 1, lines: 1 } : { count: index };
  }
  return { count: rows.length };
}

export function PluginAuthorOverview({ pluginId, published, version, refresh, preferences, hasFeedback = false, onChange, onViewReviews, versionKeys, onVersion }: {
  pluginId: string;
  published?: PluginMarketDetail | null;
  version: string;
  refresh: string;
  preferences?: AuthorPreferences;
  hasFeedback?: boolean;
  onChange: (next: AuthorPreferences) => void;
  onViewReviews?: () => void;
  versionKeys: ReadonlyMap<string, string>;
  onVersion: (key: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [usage, setUsage] = useState<PluginAuthorUsage | 'failed' | null>(null);
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<AuthorPreferences>(preferences?.pluginId === pluginId ? preferences
    : { pluginId, metric: 'installs' });
  const change = (next: Partial<AuthorPreferences>) => {
    const value = { ...view, ...next };
    setView(value);
    onChange(value);
  };
  useEffect(() => {
    let current = true;
    void window.electronAPI.pluginMarket.authorUsage(pluginId).then(result => {
      if (current) setUsage(result?.metrics?.length === 0 ? null : result);
    }).catch(() => { if (current) setUsage('failed'); });
    return () => { current = false; };
  }, [pluginId, refresh, retry]);
  const reviews = usePluginReviews({ pluginId }, { includePublic: true, includeMine: false, initialTextOnly: true, refreshKey: refresh });
  const { page, summary, textOnly, setTextOnly } = reviews;
  const fallbackToAll = Boolean(!reviews.error && textOnly && page && !page.items.length && summary?.count);
  useEffect(() => {
    if (fallbackToAll) setTextOnly(false);
  }, [fallbackToAll, setTextOnly]);
  const allItems = page?.items ?? [];
  const candidates = [...allItems.filter(item => item.text.trim()), ...allItems.filter(item => !item.text.trim())].slice(0, maxPreviewCandidates);
  const more = Boolean(page?.nextCursor);
  const loading = !page || fallbackToAll;
  const showFooter = Boolean(onViewReviews && ((!loading && (candidates.length > 0 || more)) || hasFeedback));
  const trend = useRef<HTMLElement>(null);
  const section = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const lastObserved = useRef({ width: -1, height: -1 });
  const [preview, setPreview] = useState<ReturnType<typeof fitReviews>>();
  useLayoutEffect(() => {
    setPreview(undefined);
    if (!section.current || typeof ResizeObserver === 'undefined') return;
    lastObserved.current = {
      width: Math.round(section.current.getBoundingClientRect().width),
      height: Math.round(trend.current?.getBoundingClientRect().height ?? -1),
    };
    const observer = new ResizeObserver(() => {
      const width = Math.round(section.current?.getBoundingClientRect().width ?? -1);
      const height = Math.round(trend.current?.getBoundingClientRect().height ?? -1);
      if (width === lastObserved.current.width && height === lastObserved.current.height) return;
      lastObserved.current = { width, height };
      setPreview(undefined);
    });
    observer.observe(section.current);
    if (trend.current) observer.observe(trend.current);
    return () => observer.disconnect();
  }, [usage, page, showFooter, versionKeys, i18n.language]);
  useLayoutEffect(() => {
    if (preview !== undefined || !list.current || !candidates.length) return;
    const trendRect = trend.current?.getBoundingClientRect();
    const sectionRect = section.current?.getBoundingClientRect();
    const listRect = list.current.getBoundingClientRect();
    const sideBySide = Boolean(trendRect && sectionRect && trendRect.height > 0 && Math.abs(trendRect.top - sectionRect.top) < 8);
    const footerSpace = footer.current ? footer.current.getBoundingClientRect().height + 8 : 0;
    const budget = sideBySide && trendRect
      ? Math.max(0, trendRect.bottom - listRect.top - footerSpace)
      : singleColumnPreviewHeight;
    setPreview(fitReviews(list.current, budget));
  });
  const items = preview ? candidates.slice(0, preview.count) : candidates;
  return <div className="plugin-author-overview">
    {usage === 'failed' ? <section ref={trend} className="plugin-author-trend flex min-w-0 flex-col">
      <h2 className="text-16 font-medium">{t(`${copy}.trend`)}</h2>
      <div className="flex flex-1 flex-col items-center justify-center gap-3">
        <p role="status" className="text-13 text-[var(--text-secondary)]">{t(`${copy}.statsUnavailable`)}</p>
        <Button size="sm" variant="secondary" onClick={() => setRetry(value => value + 1)}>{t('settings.ghosts.remote.retry')}</Button>
      </div>
    </section> : usage ? <InstallationTrend ref={trend} usage={usage} publishedAt={published?.publishedAt} version={version} preferences={view} change={change} /> : null}
    <section ref={section} className="flex min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-16 font-medium">
          {t(`${copy}.feedback`)}
          {summary?.average != null && summary.count > 0 ? <span className="inline-flex items-center gap-1 text-14 text-[var(--text-secondary)]">
            <Star size={14} fill="currentColor" />{summary.average.toFixed(1)}
          </span> : null}
        </h2>
        {summary?.count ? <span className="text-13 tabular-nums text-[var(--text-secondary)]">
          {t('settings.ghosts.reviews.count', { count: summary.count })}
        </span> : null}
      </div>
      {reviews.error ? <Button variant="secondary" size="sm" className="mt-4 self-start" onClick={reviews.retry}>{t('settings.ghosts.remote.retry')}</Button>
        : loading ? <p role="status" className="mt-5 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.loading')}</p>
          : !items.length ? <div className="mt-5 grid justify-items-start gap-3 text-14 text-[var(--text-secondary)]">
            {t('settings.ghosts.reviews.noPublicReviews')}
            {!summary?.count ? <PluginShareButton pluginId={pluginId} label={t(`${copy}.invite`)} /> : null}
          </div> : <div ref={list} className="plugin-author-reviews mt-2 min-h-0 min-w-0 overflow-hidden divide-y divide-[var(--border-default)]">
            {items.map((review, index) => {
              const key = review.version && versionKeys.get(review.version);
              const lines = preview?.lines && index === items.length - 1 ? preview.lines : undefined;
              return <div key={review.id} className="py-2.5 text-[var(--text-secondary)]">
                <div className="flex min-w-0 items-center gap-2 text-12">
                  {review.isMine ? <span>{t('settings.ghosts.reviews.mine')}</span> : null}
                  <span className="flex shrink-0 gap-0.5" role="img"
                    data-five-stars={review.stars === 5 || undefined}
                    aria-label={t('settings.ghosts.reviews.stars', { count: review.stars })}>
                    {[1, 2, 3, 4, 5].map(n => <span key={n} className="plugin-review-glyph" data-filled={n <= (review.stars ?? 0) || undefined}>
                      <Star className="plugin-review-star-icon" size={12} fill={n <= (review.stars ?? 0) ? 'currentColor' : 'none'} strokeWidth={1.7} aria-hidden="true" />
                    </span>)}
                  </span>
                  {review.version ? <span className="truncate">v{review.version}</span> : null}
                  {key ? <button type="button" className="truncate hover:text-[var(--text-primary)]" onClick={() => onVersion(key)}>
                    {t(`${copy}.viewChanges`)}
                  </button> : null}
                  <time className="ms-auto shrink-0" dateTime={review.updatedAt}>{new Date(review.updatedAt).toLocaleDateString(i18n.language)}</time>
                </div>
                {review.text.trim() ? <p dir="auto"
                  className="mt-1 line-clamp-3 select-text whitespace-pre-wrap text-14 leading-relaxed text-[var(--text-primary)] [overflow-wrap:anywhere]"
                  style={lines ? { WebkitLineClamp: lines } : undefined}>
                  {review.text}
                </p> : null}
              </div>;
            })}
          </div>}
      {showFooter ? <div ref={footer} className={items.length ? 'mt-2 shrink-0' : 'mt-4 shrink-0'}>
        <button type="button" onClick={onViewReviews}
          className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-[color-mix(in_srgb,var(--surface-chip)_60%,transparent)] px-3 text-13 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          {hasFeedback ? <AttentionDot tone="done" /> : null}
          <span>{t('settings.ghosts.reviews.viewMore')}</span>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div> : null}
    </section>
  </div>;
}
