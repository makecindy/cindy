import { useEffect, useRef, useState } from 'react';
import { Check, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { MyPluginReview, PluginReview } from '@cindy/plugin-protocol';
import type { PluginReviewTargetRequest } from '../../../shared/pluginMarket';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { PluginReviewEditorForm, PluginReviewModerationStatus } from './PluginReviewEditor';
import { pluginReviewKey, usePluginReviews } from './lib/usePluginReviews';
import { useReviewScrollAnchor } from './lib/useReviewScrollAnchor';

function ReviewContent({ review, own, moderationStatus }: {
  review: PluginReview;
  own: boolean;
  moderationStatus?: MyPluginReview['textModerationStatus'];
}) {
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
    {moderationStatus ? <div className="mt-2"><PluginReviewModerationStatus status={moderationStatus} /></div> : null}
    {review.text ? <p dir="auto" className="mt-2 max-w-prose whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-14 leading-[1.7143] text-[var(--text-primary)]">{review.text}</p> : null}
  </>;
}

export function PluginReviewsSection({ request, name, installedVersion, onChanged }: {
  request: PluginReviewTargetRequest;
  name: string;
  installedVersion?: string;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const state = usePluginReviews(request, { includePublic: true, onChanged, installedVersion });
  const summary = state.summary;
  const average = summary?.average;
  const hasRating = summary && average != null && summary.count > 0;
  const [editFrom, setEditFrom] = useState<'rating' | 'text' | null>(null);
  const editing = editFrom !== null;
  const [saved, setSaved] = useState(false);
  const mine = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const preserveReviewPosition = useReviewScrollAnchor();
  const reducedMotion = useReducedMotion();
  const identity = state.target && pluginReviewKey(state.target);
  useEffect(() => { setEditFrom(null); setSaved(false); }, [identity]);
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
    setEditFrom(null);
    setSaved(submitted);
  };
  const editableTarget = state.canWrite ? state.target : null;
  const firstReview = state.ready && state.review === null;
  const editorOpen = (editing || firstReview) && Boolean(editableTarget);
  const signInRequired = state.target?.installedVersion && state.target.canReadOwnReview === false;
  const action = editableTarget && state.review && !state.loading ? <Button ref={toggle} size="sm" variant="cta"
        compact className="relative h-auto min-h-7 max-w-full whitespace-normal py-1 leading-tight" aria-expanded={editing}
        onClick={() => { if (editing) closeEditor(false); else { setSaved(false); setEditFrom('rating'); } }} disabled={!state.ready}>
        {t('settings.ghosts.reviews.edit')}
        {saved ? <span aria-hidden="true" className="plugin-review-detail-saved" onAnimationEnd={() => setSaved(false)}><Check size={14} /></span> : null}
      </Button> : signInRequired ? <p className="text-12 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.signIn')}</p> : null;
  const noReviews = state.page?.items.length === 0;
  const ownReview = state.review;
  const status = ownReview?.textModerationStatus;
  const privateReview = ownReview && (status === 'pending' || status === 'rejected')
    && !state.page?.items.some(item => item.id === ownReview.id && item.updatedAt === ownReview.updatedAt && item.text === ownReview.text)
    ? ownReview : null;
  const canAddText = Boolean(editableTarget && ownReview && !ownReview.text.trim());
  const pinnedReview = canAddText ? ownReview : privateReview;
  const onlyRatings = Boolean(hasRating && state.page?.items.length &&
    !state.page.nextCursor && state.page.items.length === summary.count &&
    state.page.items.every(review => !review.text.trim()));
  const compact = !hasRating && noReviews;
  return <section aria-label={t('settings.ghosts.reviews.title')} className="min-w-0 pt-5 [container-type:inline-size]">
    {!compact ? <h2 className="mb-3 text-16 font-medium text-[var(--text-primary)]">{t('settings.ghosts.reviews.title')}</h2> : null}
    {state.loading ? <p role="status" className="mb-3 text-13 text-[var(--text-tertiary)]">{t('settings.ghosts.reviews.loading')}</p> : null}
    {state.error && !editorOpen ? <ErrorNotice className="mb-3" role="alert" message={t(state.error)} actions={<Button size="sm" onClick={state.retry}>{t('settings.ghosts.remote.retry')}</Button>} /> : null}
    <div className={hasRating ? 'grid min-w-0 items-start gap-4 [@container(min-width:560px)]:grid-cols-[minmax(12rem,16rem)_minmax(0,1fr)]' : undefined}>
      {hasRating ? <div className="row-start-1 min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3">
        <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-28 font-medium leading-none tracking-tight tabular-nums text-[var(--text-primary)]">{average.toFixed(1)}</p>
            <p className="mt-1 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.count', { count: summary.count })}</p>
          </div>
          {action}
        </div>
        <div role="group" aria-label={t('settings.ghosts.reviews.distribution')}
          className="grid min-w-0 grid-cols-[max-content_minmax(0,1fr)_minmax(20px,max-content)] items-center gap-x-2 gap-y-1 text-12 tabular-nums text-[var(--text-secondary)]">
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
      </div> : <div className="flex flex-wrap items-center gap-3">
        {compact ? <p className="text-13 text-[var(--text-secondary)]">
          {t(privateReview ? 'settings.ghosts.reviews.noPublicReviews' : 'settings.ghosts.reviews.noReviews')}
        </p> : null}
        {action}
      </div>}
      <div className={hasRating ? 'min-w-0 [@container(min-width:560px)]:col-start-2 [@container(min-width:560px)]:row-start-1' : undefined}>
        {pinnedReview && !editing ? <article aria-label={t('settings.ghosts.reviews.mine')}
          className={`min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 ${hasRating ? 'mb-3' : 'mt-3'}`}>
          <ReviewContent review={pinnedReview} own moderationStatus={pinnedReview.textModerationStatus} />
          {canAddText ? <Button type="button" variant="secondary" size="sm" className="mt-2"
            disabled={!state.ready || busy} onClick={() => setEditFrom('text')}>
            {t('settings.ghosts.reviews.action')}
          </Button> : null}
        </article> : null}
        <div ref={mine} className="plugin-review-motion" data-review-closing={!editorOpen || undefined} data-reduced={reducedMotion || undefined}>
          <Collapse open={editorOpen} openAfterPaint className="plugin-review-collapse" aria-hidden={!editorOpen || undefined} inert={!editorOpen || undefined}>
            {editorOpen && editableTarget ? <div className={compact ? 'pt-3' : 'pb-3'}>
              <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3">
                <h3 className="mb-2 text-14 font-medium text-[var(--text-primary)]">
                  {t(state.review ? 'settings.ghosts.reviews.mine' : 'settings.ghosts.reviews.howWasIt')}
                </h3>
                <PluginReviewEditorForm key={identity} state={state}
                  detail={{ start: editing ? undefined : setEditFrom, focusText: editFrom === 'text' }}
                  name={name} disabled={!state.ready} onSaved={() => closeEditor(true)} />
              </div>
            </div> : null}
          </Collapse>
        </div>
        <div ref={list} role="region" hidden={compact} aria-label={t('settings.ghosts.reviews.all')} tabIndex={state.page?.items.length && !onlyRatings ? 0 : -1}
          className="plugin-detail-reviews-scroll min-w-0 border-t border-[var(--border-default)] outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]"
          aria-busy={loadingMore || undefined}
          onScroll={event => event.currentTarget.toggleAttribute('data-scrolled', event.currentTarget.scrollTop > 1)}>
          {!onlyRatings ? state.page?.items.filter(review => review.id !== pinnedReview?.id).map(review => <article key={review.id} className="border-t border-[var(--border-default)] py-3 first:border-t-0">
            <ReviewContent review={review} own={review.id === state.review?.id} />
          </article>) : null}
          {onlyRatings ? <p className="py-3 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.noText')}</p> : null}
          {noReviews && !compact ? <p className="py-3 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.loadFailed')}</p> : null}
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
