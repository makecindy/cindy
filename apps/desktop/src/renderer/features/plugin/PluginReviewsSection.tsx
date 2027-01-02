import { useContext, useEffect, useRef, useState } from 'react';
import { Pencil, Star, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PluginReview } from '@cindy/plugin-protocol';
import type { PluginMarketItem, PluginReviewTargetRequest } from '../../../shared/pluginMarket';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { usePluginReviewUpdates } from '@/contexts/PluginReviewUpdatesContext';
import { PluginReviewEditorForm, PluginReviewModerationStatus } from './PluginReviewEditor';
import { pluginReviewKey, usePluginReviews } from './lib/usePluginReviews';
import { PluginReviewReply, useReviewFeedback } from './PluginReviewReply';
import { PluginAskCindy, PluginQuestionContext, type PluginQuestionDetails } from './PluginAskCindy';
import { useReviewScrollAnchor } from './lib/useReviewScrollAnchor';

function ReviewHeader({ review, own }: { review: PluginReview; own: boolean }) {
  const { t, i18n } = useTranslation();
  const { anonymous } = review;
  return <header className="flex items-baseline justify-between gap-3">
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <div className="flex min-w-0 items-center gap-2 text-14 font-medium text-[var(--text-primary)]">
        {review.author.avatarUrl ? <img src={review.author.avatarUrl} alt="" className="size-7 shrink-0 rounded-full object-cover" referrerPolicy="no-referrer" /> : null}
        <span className="min-w-0 break-words">{anonymous ? t('settings.ghosts.reviews.anonymousAuthor') : review.author.label}</span>
        {own ? <span className="shrink-0 text-12 font-normal text-[var(--text-secondary)]">{t('settings.ghosts.reviews.mine')}</span> : null}
      </div>
      <ReviewRating review={review} />
    </div>
    <time className="shrink-0 text-12 text-[var(--text-secondary)]" dateTime={review.updatedAt}>{new Date(review.updatedAt).toLocaleDateString(i18n.language)}</time>
  </header>;
}

function ReviewRating({ review, showAuthor }: { review: PluginReview; showAuthor?: boolean }) {
  const { t } = useTranslation();
  const author = review.anonymous ? t('settings.ghosts.reviews.anonymousToggle') : review.author.label;
  return <div className="flex min-w-0 items-center gap-2 text-12 text-[var(--text-secondary)]">
    <span role="img" aria-label={t('settings.ghosts.reviews.stars', { count: review.stars })}
      data-five-stars={review.stars === 5 || undefined} className="flex shrink-0 gap-0.5">
      {[1, 2, 3, 4, 5].map(value => <span key={value} className="plugin-review-glyph" data-filled={value <= review.stars || undefined}>
        <Star className="plugin-review-star-icon" size={13} fill={value <= review.stars ? 'currentColor' : 'none'} strokeWidth={1.7} aria-hidden="true" />
      </span>)}
    </span>
    <span className="break-all">v{review.version}</span>
    {showAuthor ? <span className="min-w-0 truncate" title={author}>{author}</span> : null}
  </div>;
}

function ReviewBody({ review, feedback, own, allowAsk = true }: {
  review: PluginReview;
  feedback: ReturnType<typeof useReviewFeedback>;
  own: boolean;
  allowAsk?: boolean;
}) {
  if (!review.text.trim()) return null;
  const current = feedback.forReview(review);
  const discussionTarget = feedback.target
    ? {
      target: feedback.target,
      id: review.id,
      updatedAt: review.updatedAt,
      ...(current?.thread ? { revision: current.thread.revision } : {}),
    }
    : undefined;
  return <div className="mt-2 flex items-start justify-between gap-2">
    <p dir="auto" className="min-w-0 max-w-prose whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-14 leading-[1.7143] text-[var(--text-primary)]">{review.text}</p>
    {allowAsk && current?.kind !== 'review'
      ? (own
        ? <PluginAskCindy intent="mine" {...feedback.plugin} discussionTarget={discussionTarget} reviewVersion={current?.version ?? review.version} review={review.text} source={current ?? undefined} />
        : <PluginAskCindy intent="reader" {...feedback.plugin} discussionTarget={discussionTarget} reviewVersion={current?.version ?? review.version} review={review.text} />)
      : null}
  </div>;
}

export function PluginReviewsSection({ request, name, marketItem, installedVersion, pluginFallback, onChanged }: {
  request: PluginReviewTargetRequest;
  name: string;
  marketItem?: PluginMarketItem | null;
  installedVersion?: string;
  pluginFallback?: Partial<PluginQuestionDetails>;
  onChanged?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const origin = useContext(PluginQuestionContext);
  const { feedback: feedbackNotices = [], feedbackReady = true, readFeedback } = usePluginReviewUpdates();
  const requestPluginId = 'pluginId' in request ? request.pluginId : undefined;
  const [initialUnreplied] = useState(() =>
    Boolean(requestPluginId && feedbackNotices.some(item => item.pluginId === requestPluginId && item.kind === 'review')));
  const state = usePluginReviews(request, { includePublic: true, initialUnreplied, onChanged, installedVersion });
  const summary = state.summary;
  const average = summary?.average;
  const hasRating = summary && average != null && summary.count > 0;
  const { textCount, textOnly, setTextOnly, unreplied, unrepliedCount, setUnreplied } = state;
  const onlyRatings = !unreplied && hasRating && (textCount === 0 || (textCount === undefined && state.page &&
    !state.page.nextCursor && state.page.items.length === summary.count &&
    state.page.items.every(review => !review.text.trim())));
  const [editFrom, setEditFrom] = useState<'rating' | 'text' | null>(null);
  const editing = editFrom !== null;
  const toggleLabel = t(editing ? 'settings.ghosts.reviews.cancel' : 'settings.ghosts.reviews.edit');
  const mine = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const preserveReviewPosition = useReviewScrollAnchor();
  const identity = state.target && pluginReviewKey(state.target);
  useEffect(() => { setEditFrom(null); }, [identity]);
  const reviewPluginId = state.target?.pluginId ?? requestPluginId;
  const feedbackNoticesRef = useRef(feedbackNotices);
  feedbackNoticesRef.current = feedbackNotices;
  const targetRef = useRef(state.target);
  targetRef.current = state.target;
  const clearedEntryRef = useRef<string | null>(null);
  useEffect(() => {
    if (!reviewPluginId || !feedbackReady) {
      clearedEntryRef.current = null;
      return;
    }
    if (clearedEntryRef.current === reviewPluginId) return;
    clearedEntryRef.current = reviewPluginId;
    const current = feedbackNoticesRef.current;
    if (current.some(item => item.pluginId === reviewPluginId && item.kind === 'review')) {
      void readFeedback(reviewPluginId, 'review', targetRef.current);
    }
    if (current.some(item => item.pluginId === reviewPluginId && item.kind === 'reply')) {
      void readFeedback(reviewPluginId, 'reply', targetRef.current);
    }
  }, [reviewPluginId, feedbackReady, readFeedback]);
  const { loadMore, loadingMore, pageError, busy } = state;
  const nextCursor = onlyRatings ? null : state.page?.nextCursor;
  const items = state.page?.items ?? [];
  useEffect(() => {
    if (!nextCursor || loadingMore || pageError || busy || !list.current || !sentinel.current) return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (active && entry?.isIntersecting) void loadMore();
    }, { root: list.current, rootMargin: '0px 0px 80px' });
    observer.observe(sentinel.current);
    return () => { active = false; observer.disconnect(); };
  }, [nextCursor, loadingMore, pageError, busy, loadMore, textOnly, unreplied]);
  const closeEditor = () => {
    preserveReviewPosition(mine.current);
    if (mine.current?.contains(document.activeElement)) toggle.current?.focus({ preventScroll: true });
    setEditFrom(null);
  };
  const editableTarget = state.canWrite ? state.target : null;
  const firstReview = state.ready && state.review === null;
  const editorOpen = (editing || firstReview) && Boolean(editableTarget);
  const signInRequired = state.target?.installedVersion && state.target.canReadOwnReview === false;
  const signInHint = signInRequired ? <p className="text-12 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.signIn')}</p> : null;
  const noReviews = state.page?.items.length === 0;
  const ownReview = state.review;
  const status = ownReview?.textModerationStatus;
  const hasModerationNotice = status === 'pending' || status === 'rejected';
  const privateReview = ownReview && hasModerationNotice
    && !state.page?.items.some(item => item.id === ownReview.id && item.updatedAt === ownReview.updatedAt && item.text === ownReview.text)
    ? ownReview : null;
  const canAddText = Boolean(editableTarget && ownReview && !ownReview.text.trim());
  const pinnedReview = ownReview;
  const feedback = useReviewFeedback(state.target, {
    name,
    ghostId: marketItem?.ghostId ?? pluginFallback?.ghostId,
    description: marketItem?.description ?? pluginFallback?.description,
    whenToUse: marketItem?.whenToUse ?? pluginFallback?.whenToUse,
    installedVersion: installedVersion ?? state.target?.installedVersion ?? pluginFallback?.installedVersion,
    listedVersion: marketItem?.version ?? pluginFallback?.listedVersion,
    enabled: marketItem?.enabled ?? pluginFallback?.enabled,
  }, [...items, ...(pinnedReview ? [pinnedReview] : [])]);
  const [highlightedReviewId, setHighlightedReviewId] = useState<string | null>(null);
  const targetQuestionReviewId = origin?.reviewId;
  const clearQuestionReviewId = origin?.clearReviewId;
  useEffect(() => {
    if (!targetQuestionReviewId) return;
    const matched = pinnedReview?.id === targetQuestionReviewId || items.some(item => item.id === targetQuestionReviewId);
    if (!matched) return;
    const element = document.querySelector<HTMLElement>(`[data-review-id="${CSS.escape(targetQuestionReviewId)}"]`);
    element?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    setHighlightedReviewId(targetQuestionReviewId);
    feedback.reloadReview(targetQuestionReviewId);
    clearQuestionReviewId?.();
  }, [targetQuestionReviewId, clearQuestionReviewId, pinnedReview?.id, items, feedback.reloadReview]);
  useEffect(() => {
    if (!highlightedReviewId) return;
    const timer = window.setTimeout(() => setHighlightedReviewId(null), 2400);
    return () => window.clearTimeout(timer);
  }, [highlightedReviewId]);
  const showMine = editorOpen || Boolean(pinnedReview);
  const showUnreplied = unrepliedCount !== undefined && (unrepliedCount > 0 || unreplied);
  const mixed = !unreplied && hasRating && textCount !== undefined && textCount > 0 && textCount < summary.count;
  const showFilters = showUnreplied || mixed;
  const compact = !hasRating && noReviews;
  return <section aria-label={t('settings.ghosts.reviews.title')} className="min-w-0 pt-5 [container-type:inline-size]">
    {state.loading ? <p role="status" className="mb-3 text-13 text-[var(--text-tertiary)]">{t('settings.ghosts.reviews.loading')}</p> : null}
    {state.error && !editorOpen ? <ErrorNotice className="mb-3" role="alert" message={t(state.error)} actions={<Button size="sm" onClick={state.retry}>{t('settings.ghosts.remote.retry')}</Button>} /> : null}
    <div className={hasRating ? 'grid min-w-0 items-start gap-4 [@container(min-width:560px)]:grid-cols-[minmax(12rem,16rem)_minmax(0,1fr)]' : undefined}>
      {hasRating ? <div className="row-start-1 min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3">
        <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-28 font-medium leading-none tracking-tight tabular-nums text-[var(--text-primary)]">{average.toFixed(1)}</p>
            <p className="mt-1 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.count', { count: summary.count })}</p>
          </div>
          {signInHint}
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
        {signInHint}
      </div>}
      <div className={hasRating ? 'min-w-0 [@container(min-width:560px)]:col-start-2 [@container(min-width:560px)]:row-start-1' : undefined}>
        {showMine ? <div ref={mine} data-review-id={pinnedReview?.id}
          className={`${compact ? 'pt-3' : 'pb-3'} ${pinnedReview && highlightedReviewId === pinnedReview.id ? 'rounded-lg ring-2 ring-[var(--focus-ring)]' : ''}`}>
          <div role={pinnedReview && !editing ? 'article' : undefined}
            aria-label={pinnedReview && !editing ? t('settings.ghosts.reviews.mine') : undefined}
            className={editorOpen && !editing
              ? 'min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3'
              : 'relative -ml-1 min-w-0 overflow-y-auto pl-1 pr-2 [scrollbar-gutter:stable] [container-type:inline-size]'}>
            {pinnedReview ? <header className={editing ? 'absolute right-1 top-0 z-raised' : 'flex flex-wrap items-baseline gap-x-3 gap-y-1 text-12 text-[var(--text-secondary)]'}>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 [@container(max-width:390px)]:contents">
                {!editing ? <>
                  <h3 className="text-14 font-medium text-[var(--text-primary)]">{t('settings.ghosts.reviews.mine')}</h3>
                  {hasModerationNotice
                    ? <PluginReviewModerationStatus status={status} />
                    : <span role="status">{t('settings.ghosts.reviews.sent')}</span>}
                </> : null}
                <div className="flex min-w-0 items-center gap-1 [@container(max-width:390px)]:order-last [@container(max-width:390px)]:w-full">
                  {!editing ? <ReviewRating review={pinnedReview} showAuthor /> : null}
                  {editableTarget ? <Tip text={toggleLabel}>
                    <Button ref={toggle} size="sm" variant="secondary" tone="quiet"
                      className="w-7 px-0" aria-expanded={editing}
                      aria-label={toggleLabel} disabled={!state.ready || busy}
                      onClick={() => editing ? closeEditor() : setEditFrom('rating')}>
                      {editing ? <X size={15} /> : <Pencil size={14} />}
                    </Button>
                  </Tip> : null}
                </div>
              </div>
              {!editing ? <time className="ml-auto shrink-0" dateTime={pinnedReview.updatedAt}>{new Date(pinnedReview.updatedAt).toLocaleDateString(i18n.language)}</time> : null}
            </header> : null}
            {editorOpen ? <PluginReviewEditorForm key={identity} state={state}
              detail={{ start: editing ? undefined : setEditFrom, focusText: editFrom === 'text' }}
              name={name} disabled={!state.ready} onSaved={closeEditor} /> : pinnedReview ? <>
              <ReviewBody review={pinnedReview} feedback={feedback} own allowAsk={marketItem?.scope !== 'organization' && !hasModerationNotice} />
              <PluginReviewReply key={pinnedReview.updatedAt} review={pinnedReview} state={feedback} allowAsk={marketItem?.scope !== 'organization' && !hasModerationNotice} />
              {canAddText ? <button type="button"
                className="mt-2 rounded text-13 text-[var(--text-secondary)] underline underline-offset-4 hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                disabled={!state.ready || busy} onClick={() => setEditFrom('text')}>
                {t('settings.ghosts.reviews.action')}
              </button> : null}
            </> : null}
          </div>
        </div> : null}
        {feedback.failed ? <Button variant="secondary" size="sm" onClick={feedback.refresh}>{t('settings.ghosts.reviews.retryReplies')}</Button> : null}
        {showFilters ? <div className={`flex flex-wrap items-center gap-4 ${showMine ? 'border-t border-[var(--border-default)] pt-3' : ''}`}>
          {showUnreplied ? <label className="inline-flex cursor-pointer items-center gap-2 text-13 text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
            <Checkbox checked={unreplied} disabled={busy} onChange={event => setUnreplied(event.currentTarget.checked)} />
            {unrepliedCount ? t('settings.ghosts.reviews.unrepliedWithCount', { count: unrepliedCount >= 100 ? '99+' : unrepliedCount }) : t('settings.ghosts.reviews.unreplied')}
          </label> : null}
          {mixed ? <label className="inline-flex cursor-pointer items-center gap-2 text-13 text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
            <Checkbox checked={textOnly} disabled={busy} onChange={event => setTextOnly(event.currentTarget.checked)} />
            {t('settings.ghosts.reviews.textOnly', { count: textCount })}
          </label> : null}
        </div> : null}
        <div key={`${textOnly}:${unreplied}`} ref={list} role="region" hidden={compact} aria-label={t('settings.ghosts.reviews.all')} tabIndex={state.page?.items.length && !onlyRatings ? 0 : -1}
          className={`plugin-detail-reviews-scroll min-w-0 outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)] ${showFilters ? '' : 'border-t border-[var(--border-default)]'}`}
          aria-busy={loadingMore || undefined}
          onScroll={event => event.currentTarget.toggleAttribute('data-scrolled', event.currentTarget.scrollTop > 1)}>
          {!onlyRatings ? items.filter(review => review.id !== pinnedReview?.id).map(review => <article key={review.id} data-review-id={review.id}
            className={`border-t border-[var(--border-default)] py-3 first:border-t-0 ${highlightedReviewId === review.id ? 'rounded-lg ring-2 ring-[var(--focus-ring)]' : ''}`}>
            <ReviewHeader review={review} own={review.id === state.review?.id} />
            <ReviewBody review={review} feedback={feedback} own={review.id === state.review?.id} allowAsk={marketItem?.scope !== 'organization'} />
            <PluginReviewReply key={review.updatedAt} review={review} state={feedback} allowAsk={marketItem?.scope !== 'organization'} />
          </article>) : null}
          {onlyRatings ? <p className="py-3 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.noText')}</p> : null}
          {unreplied && noReviews ? <p className="py-3 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.unrepliedEmpty')}</p> : null}
          {!unreplied && noReviews && !compact && !onlyRatings ? <p className="py-3 text-13 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.loadFailed')}</p> : null}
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
