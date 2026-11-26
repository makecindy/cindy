import { useEffect, useRef, useState } from 'react';
import { Check, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PluginReview } from '@cindy/plugin-protocol';
import type { PluginReviewTargetRequest } from '../../../shared/pluginMarket';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { PluginReviewEditor } from './PluginReviewEditor';
import { GhostPluginIcon } from './GhostPluginIcon';
import { usePluginReviews } from './lib/usePluginReviews';
import { useReviewScrollAnchor } from './lib/useReviewScrollAnchor';

export function PluginReviewTabs({ active, onChange }: { active: 'about' | 'reviews'; onChange: (value: 'about' | 'reviews') => void }) {
  const { t } = useTranslation();
  return <div role="tablist" aria-label={t('settings.ghosts.reviews.title')} className="mt-6 flex flex-wrap gap-2 border-b border-[var(--border-default)] pb-3">
    {(['about', 'reviews'] as const).map(tab => <Button key={tab} size="sm" variant={active === tab ? 'primary' : 'secondary'} tone={active === tab ? undefined : 'quiet'}
      role="tab" aria-selected={active === tab} onClick={() => onChange(tab)}>{t(`settings.ghosts.reviews.${tab === 'about' ? 'about' : 'title'}`)}</Button>)}
  </div>;
}

function ReviewContent({ review, own }: { review: PluginReview; own: boolean }) {
  const { t, i18n } = useTranslation();
  const { anonymous } = review;
  return <>
    <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <div className="flex min-w-0 items-center gap-2 text-14 font-medium text-[var(--text-primary)]">
        {review.author.avatarUrl ? <img src={review.author.avatarUrl} alt="" className="size-7 shrink-0 rounded-full object-cover" referrerPolicy="no-referrer" /> : null}
        <span className="min-w-0 break-words">{anonymous ? t('settings.ghosts.reviews.anonymousAuthor') : review.author.label}</span>
        {own ? <span className="shrink-0 text-12 font-normal text-[var(--text-secondary)]">{t('settings.ghosts.reviews.mine')}</span> : null}
      </div>
      <time className="text-12 text-[var(--text-secondary)]" dateTime={review.updatedAt}>{new Date(review.updatedAt).toLocaleDateString(i18n.language)}</time>
    </header>
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-12 text-[var(--text-secondary)]">
      <span role="img" aria-label={t('settings.ghosts.reviews.stars', { count: review.stars })}
        data-five-stars={review.stars === 5 || undefined} className="flex gap-0.5">
        {[1, 2, 3, 4, 5].map(value => <span key={value} className="plugin-review-color" data-review-tone={value}>
          <Star className="plugin-review-star-icon" size={13} fill={value <= review.stars ? 'currentColor' : 'none'} strokeWidth={1.7} aria-hidden="true" />
        </span>)}
      </span>
      <span className="break-all">v{review.version}</span>
    </div>
    {review.text ? <p className="mt-2 max-w-prose whitespace-pre-wrap break-words text-14 leading-6 text-[var(--text-primary)]">{review.text}</p> : null}
  </>;
}

export function PluginReviewsSection({ request, name, iconId, iconDataUrl, onChanged }: {
  request: PluginReviewTargetRequest;
  name: string;
  iconId?: string;
  iconDataUrl?: string;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const state = usePluginReviews(request, true, onChanged);
  const summary = state.summary;
  const average = summary?.average;
  const hasRating = summary && average != null && summary.count > 0;
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const mine = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const preserveReviewPosition = useReviewScrollAnchor();
  const reducedMotion = useReducedMotion();
  const identity = JSON.stringify(request);
  useEffect(() => { setEditing(false); setSaved(false); }, [identity]);
  const { loadMore, loadingMore, pageError, busy } = state;
  const nextCursor = state.page?.nextCursor;
  useEffect(() => {
    if (!nextCursor || loadingMore || pageError || busy || !list.current || !sentinel.current) return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (active && entry?.isIntersecting) void loadMore();
    }, { root: list.current, rootMargin: '0px 0px 80px' });
    observer.observe(sentinel.current);
    return () => { active = false; observer.disconnect(); };
  }, [nextCursor, loadingMore, pageError, busy, loadMore]);
  const closeEditor = (submitted: boolean) => {
    preserveReviewPosition(mine.current);
    if (mine.current?.contains(document.activeElement)) toggle.current?.focus({ preventScroll: true });
    setEditing(false);
    setSaved(submitted);
    if (submitted) onChanged?.();
  };
  return <section role="tabpanel" aria-label={t('settings.ghosts.reviews.title')} className="mt-6 min-w-0 space-y-4 [container-type:inline-size]">
    {state.loading ? <p role="status" className="text-13 text-[var(--text-tertiary)]">{t('settings.ghosts.reviews.loading')}</p> : null}
    {state.error ? <ErrorNotice role="alert" message={t(state.error)} actions={<Button size="sm" onClick={state.retry}>{t('settings.ghosts.remote.retry')}</Button>} /> : null}
    <div className="grid min-w-0 items-start gap-x-[22px] gap-y-3.5 [@container(min-width:540px)]:grid-cols-[minmax(184px,220px)_minmax(0,1fr)]">
      <div className="min-w-0 rounded-xl border border-[color:color-mix(in_srgb,var(--border-default)_94%,var(--text-secondary))] bg-[var(--surface-elevated)] px-4 py-3.5">
        <div className="mb-3 flex min-w-0 items-center gap-2">
          <GhostPluginIcon iconId={iconId ?? name} iconName={name} iconDataUrl={iconDataUrl}
            size="sm" className="size-7 rounded-lg border-0 bg-[var(--surface-chip)]" />
          <h3 className="min-w-0 break-words text-15 font-medium leading-tight text-[var(--text-primary)]">{name}</h3>
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2">
          {summary ? <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
            {hasRating ? <p className="text-28 font-medium leading-none tracking-tight tabular-nums text-[var(--text-primary)]">
              {average.toFixed(1)}
            </p> : null}
            <p className="text-12 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.count', { count: summary.count })}</p>
          </div> : null}
          {state.target?.installedVersion && !state.loading ? <Button ref={toggle} size="sm" variant="cta"
            compact className="relative h-auto min-h-7 max-w-[50%] whitespace-normal py-1 leading-tight" aria-expanded={editing}
            onClick={() => { if (editing) closeEditor(false); else { setSaved(false); setEditing(true); } }} disabled={!state.ready}>
            {t('settings.ghosts.reviews.action')}
            {saved ? <span aria-hidden="true" className="plugin-review-detail-saved" onAnimationEnd={() => setSaved(false)}><Check size={14} /></span> : null}
          </Button> : null}
        </div>
        {summary ? <details open className="mt-2 text-[var(--text-secondary)]">
          <summary className="cursor-pointer text-12">{t('settings.ghosts.reviews.distribution')}</summary>
          <div className="mt-2 grid grid-cols-[max-content_minmax(0,1fr)_minmax(20px,max-content)] items-center gap-x-2 gap-y-1 text-11 tabular-nums">
            {(['5', '4', '3', '2', '1'] as const).map(value => {
              const label = t('settings.ghosts.reviews.stars', { count: Number(value) });
              return <div key={value} className="contents">
                <span>{label}</span>
                <progress className="h-1.5 w-full appearance-none overflow-hidden rounded-full bg-[var(--surface-chip)] [&::-webkit-progress-bar]:bg-[var(--surface-chip)] [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-[var(--text-secondary)]"
                  aria-label={label} max={Math.max(1, summary.count)} value={summary.distribution[value]} />
                <span className="text-right">{summary.distribution[value]}</span>
              </div>;
            })}
          </div>
        </details> : null}
      </div>
      <div className="min-w-0">
        <div ref={mine} className="plugin-review-motion" data-review-closing={!editing || undefined} data-reduced={reducedMotion || undefined}>
          <Collapse open={editing && Boolean(state.target?.installedVersion)} className="plugin-review-collapse" aria-hidden={!editing || undefined} inert={!editing || undefined}>
            {editing && state.target?.installedVersion ? <div className="pb-3">
              <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3">
                <h3 className="mb-2 text-14 font-medium text-[var(--text-primary)]">{t('settings.ghosts.reviews.mine')}</h3>
                <PluginReviewEditor key={pluginEditorKey(state.target)} request={state.target} name={name} onSaved={() => closeEditor(true)} />
              </div>
            </div> : null}
          </Collapse>
        </div>
        <h3 className="border-b border-[var(--border-default)] pb-2 text-14 font-medium text-[var(--text-primary)]">{t('settings.ghosts.reviews.all')}</h3>
        <div ref={list} role="region" aria-label={t('settings.ghosts.reviews.all')} tabIndex={state.page?.items.length ? 0 : -1}
          className="plugin-detail-reviews-scroll outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]"
          aria-busy={loadingMore || undefined}
          onScroll={event => event.currentTarget.toggleAttribute('data-scrolled', event.currentTarget.scrollTop > 1)}>
          {state.page?.items.map(review => <article key={review.id} className="border-t border-[var(--border-default)] py-3 first:border-t-0">
            <ReviewContent review={review} own={review.id === state.review?.id} />
          </article>)}
          {state.page?.items.length === 0 ? <p className="py-3 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.noReviews')}</p> : null}
          {loadingMore ? <p role="status" className="flex items-center gap-2 py-2 text-12 text-[var(--text-secondary)]">
            <Spinner size={12} />{t('settings.ghosts.reviews.loading')}
          </p> : null}
          {pageError ? <ErrorNotice role="alert" message={t(pageError)} actions={
            <Button size="sm" onClick={() => void loadMore()}>{t('settings.ghosts.remote.retry')}</Button>
          } /> : null}
          {nextCursor ? <div ref={sentinel} className="h-px" aria-hidden="true" /> : null}
        </div>
      </div>
    </div>
  </section>;
}

function pluginEditorKey(target: { ownerKey: string; serverRoot: string; pluginId: string }): string {
  return JSON.stringify([target.ownerKey, target.serverRoot, target.pluginId]);
}
