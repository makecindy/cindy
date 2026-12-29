import { useEffect, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { ChevronRight, Info, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PluginAuthorMetric as Metric, PluginAuthorUsage } from '@cindy/plugin-protocol';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { PluginShareButton } from './PluginShareButton';
import { usePluginReviews } from './lib/usePluginReviews';

const copy = 'settings.ghosts.contribution';
type Day = PluginAuthorUsage['days'][number];
const reviewFilters = ['allRatings', 'currentRatings', 'lowRatings'] as const;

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
  expanded: boolean;
  filter?: typeof reviewFilters[number];
  loadedReviews?: number;
};

function InstallationTrend({ ref, usage, publishedAt, version, preferences, change }: {
  ref: Ref<HTMLElement>;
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
  return <section ref={ref} className="flex min-h-0 min-w-0 flex-col">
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

function fitReviews(list: HTMLElement, trend: HTMLElement) {
  const bottom = trend.getBoundingClientRect().bottom;
  if (list.getBoundingClientRect().top >= bottom) return { count: list.childElementCount };

  for (const [index, row] of Array.from(list.children).entries()) {
    const overflow = row.getBoundingClientRect().bottom - bottom;
    if (overflow <= 0) continue;
    const text = row.querySelector('p');
    if (text) {
      const available = text.getBoundingClientRect().height - overflow;
      const lines = Math.floor(available / parseFloat(getComputedStyle(text).lineHeight));
      if (lines > 0) return { count: index + 1, lines };
    }
    return { count: index };
  }
  return { count: list.childElementCount };
}

export function PluginAuthorOverview({ pluginId, publishedAt, version, refresh, preferences, onChange, onViewReviews, versionKeys, onVersion }: {
  pluginId: string;
  publishedAt?: string;
  version: string;
  refresh: string;
  preferences?: AuthorPreferences;
  onChange: (next: AuthorPreferences) => void;
  onViewReviews?: () => void;
  versionKeys: ReadonlyMap<string, string>;
  onVersion: (key: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [usage, setUsage] = useState<PluginAuthorUsage | 'failed' | null>(null);
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<AuthorPreferences>(preferences?.pluginId === pluginId ? preferences
    : { pluginId, metric: 'installs', expanded: false });
  const change = (next: Partial<AuthorPreferences>) => {
    const value = { ...view, ...next };
    if (!value.expanded && (value.filter ?? 'allRatings') === 'allRatings') delete value.loadedReviews;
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
  const reviews = usePluginReviews({ pluginId }, { includePublic: true, includeMine: false, initialTextOnly: false, refreshKey: refresh });
  const { page, summary, loadMore, loadingMore, pageError } = reviews;
  const filter = view.filter ?? 'allRatings';
  const items = (page?.items ?? []).filter(item => filter === 'currentRatings' ? item.version === version
    : filter === 'lowRatings' ? item.stars <= 2 : true);
  const distribution = page?.summary.distribution;
  const more = Boolean(page?.nextCursor) && (filter !== 'lowRatings' || !distribution ||
    items.length < distribution[1] + distribution[2]);
  const seeking = filter !== 'allRatings' && !items.length && more;
  const loaded = page?.items.length ?? 0;
  const rememberDepth = view.expanded || filter !== 'allRatings';
  const restoring = more && loaded < (view.loadedReviews ?? 0);
  useEffect(() => {
    if (rememberDepth && loaded > (view.loadedReviews ?? 0)) change({ loadedReviews: loaded });
  }, [rememberDepth, loaded]);
  const [searchedNextPage, setSearchedNextPage] = useState(false);
  useEffect(() => { setSearchedNextPage(false); }, [filter, version, refresh]);
  useEffect(() => {
    if ((!restoring && (!seeking || searchedNextPage)) || loadingMore || pageError) return;
    setSearchedNextPage(true);
    void loadMore();
  }, [seeking, restoring, searchedNextPage, loadMore, loadingMore, pageError]);
  const trend = useRef<HTMLElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<ReturnType<typeof fitReviews>>();
  useLayoutEffect(() => {
    const reset = () => setPreview(undefined);
    reset();
    if (view.expanded || !trend.current || !heading.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reset);
    observer.observe(trend.current);
    observer.observe(heading.current);
    return () => observer.disconnect();
  }, [usage, page, filter, view.expanded, versionKeys, i18n.language]);
  useLayoutEffect(() => {
    if (!view.expanded && !preview && trend.current && list.current) {
      setPreview(fitReviews(list.current, trend.current));
    }
  });
  const displayed = view.expanded ? items : items.slice(0, preview?.count);
  const canExpand = Boolean((usage && !preview) || displayed.length < items.length || preview?.lines || more);
  const openAll = filter === 'allRatings' && !view.expanded && summary?.count ? onViewReviews : undefined;
  return <div className="plugin-author-overview">
    {usage === 'failed' ? <section ref={trend} className="flex min-w-0 flex-col">
      <h2 className="text-16 font-medium">{t(`${copy}.trend`)}</h2>
      <div className="flex flex-1 flex-col items-center justify-center gap-3">
        <p role="status" className="text-13 text-[var(--text-secondary)]">{t(`${copy}.statsUnavailable`)}</p>
        <Button size="sm" variant="secondary" onClick={() => setRetry(value => value + 1)}>{t('settings.ghosts.remote.retry')}</Button>
      </div>
    </section> : usage ? <InstallationTrend ref={trend} usage={usage} publishedAt={publishedAt} version={version} preferences={view} change={change} /> : null}
    <section className="flex min-h-0 min-w-0 flex-col">
      <div ref={heading} className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-16 font-medium">
          {t(`${copy}.feedback`)}
          {summary?.average != null && summary.count > 0 ? <span className="inline-flex items-center gap-1 text-14 text-[var(--text-secondary)]">
            <Star size={14} fill="currentColor" />{summary.average.toFixed(1)}
          </span> : null}
        </h2>
        {openAll || (items.length > 0 && (view.expanded || canExpand)) ? <button type="button" aria-expanded={openAll ? undefined : view.expanded}
          className="inline-flex items-center gap-1 rounded text-13 text-[var(--text-secondary)]"
          onClick={openAll ?? (() => change({ expanded: !view.expanded }))}>
          {view.expanded ? t('settings.ghosts.detail.descriptionCollapse')
            : filter === 'allRatings' ? t('settings.ghosts.reviews.all') : t('settings.ghosts.detail.descriptionExpand')}
          {summary && filter === 'allRatings' ? ` (${summary.count})` : ''}<ChevronRight size={14} />
        </button> : summary?.count && filter === 'allRatings' ? <span className="text-13 text-[var(--text-secondary)]">
          {t('settings.ghosts.reviews.count', { count: summary.count })}
        </span> : null}
        {summary?.count ? <div className="mt-1 flex w-full flex-wrap gap-1 text-13">
          {reviewFilters.map(key => <button type="button" key={key} aria-pressed={filter === key}
            onClick={() => change({ filter: key, expanded: false })}
            className="rounded-lg px-2.5 py-1 text-[var(--text-secondary)] aria-pressed:bg-[var(--surface-chip)] aria-pressed:text-[var(--text-primary)]">
            {t(`${copy}.${key}`, { release: version })}
          </button>)}
        </div> : null}
      </div>
      {reviews.error ? <Button variant="secondary" size="sm" className="mt-4 self-start" onClick={reviews.retry}>{t('settings.ghosts.remote.retry')}</Button>
        : !page || (seeking && loadingMore) ? <p role="status" className="mt-5 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.loading')}</p>
          : seeking ? null
          : !items.length && summary?.count ? <p role="status" className="mt-5 text-13 text-[var(--text-secondary)]">
            {t(`${copy}.noMatchingReviews`)}
          </p>
          : !items.length ? <div className="mt-5 grid justify-items-start gap-3 text-14 text-[var(--text-secondary)]">
            {t('settings.ghosts.reviews.noPublicReviews')}
            <PluginShareButton pluginId={pluginId} label={t(`${copy}.invite`)} />
          </div> : null}
      <div key={view.expanded ? 'expanded' : filter} className="plugin-author-reviews min-h-0 overflow-y-auto" ref={list}>
        {displayed.map((review, index) => {
          const key = versionKeys.get(review.version);
          const lines = !view.expanded && index === displayed.length - 1 ? preview?.lines : undefined;
          return <div key={review.id} className={`flex flex-col items-start text-[var(--text-secondary)] ${view.expanded ? 'gap-2 pt-4' : 'gap-1 pt-3'}`}>
            <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-12 text-[var(--text-tertiary)]">
              {review.isMine ? <span className="text-[var(--text-secondary)]">{t('settings.ghosts.reviews.mine')}</span> : null}
              <span className="flex shrink-0 gap-0.5" role="img"
                data-five-stars={review.stars === 5 || undefined}
                aria-label={t('settings.ghosts.reviews.stars', { count: review.stars })}>
                {[1, 2, 3, 4, 5].map(n => <span key={n} className="plugin-review-glyph" data-filled={n <= review.stars || undefined}>
                  <Star className="plugin-review-star-icon" size={13} fill={n <= review.stars ? 'currentColor' : 'none'} strokeWidth={1.7} aria-hidden="true" />
                </span>)}
              </span>
              <span className="break-all">v{review.version}</span>
              <time className="ms-auto" dateTime={review.updatedAt}>{new Date(review.updatedAt).toLocaleDateString(i18n.language)}</time>
            </div>
            {lines ? <button type="button" title={t('settings.ghosts.detail.descriptionExpand')} onClick={() => change({ expanded: true })}
              className="w-full text-start text-14 leading-relaxed">
              <span dir="auto" className="line-clamp-1 whitespace-pre-wrap [overflow-wrap:anywhere]" style={{ WebkitLineClamp: lines }}>{review.text}</span>
            </button> : review.text.trim() ? <p dir="auto" className="max-w-full select-text whitespace-pre-wrap text-14 leading-relaxed [overflow-wrap:anywhere]">{review.text}</p> : null}
            {key ? <button type="button" className="inline-flex items-center gap-1 rounded text-12" onClick={() => onVersion(key)}>
              {t(`${copy}.viewChanges`)}<ChevronRight size={12} />
            </button> : null}
          </div>;
        })}
      </div>
      {more && (view.expanded || (seeking && !loadingMore)) ? <Button size="sm" variant="secondary" className="mt-4 self-start" loading={loadingMore}
        onClick={() => void loadMore()}>{t(pageError ? 'settings.ghosts.remote.retry' : `${copy}.loadMore`)}</Button> : null}
    </section>
  </div>;
}
