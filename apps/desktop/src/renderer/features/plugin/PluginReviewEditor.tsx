import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Pencil, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { MyPluginReview, PluginReviewStars } from '@cindy/plugin-protocol';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Switch } from '@/components/ui/switch';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { usePluginReviews } from './lib/usePluginReviews';
import { useReducedMotion } from '@/hooks/useReducedMotion';

function PluginReviewStar({ filled }: { filled: boolean }) {
  return <Star size={23} className="plugin-review-star-icon [@container(max-width:249px)]:size-5"
    fill={filled ? 'currentColor' : 'transparent'} strokeWidth={1.7} />;
}

export function PluginReviewModerationStatus({ status }: { status: MyPluginReview['textModerationStatus'] }) {
  const { t } = useTranslation();
  if (status !== 'pending' && status !== 'rejected') return null;
  return <p role="status" className={status === 'rejected' ? 'text-12 font-medium text-[var(--text-primary)]' : 'text-12 text-[var(--text-secondary)]'}>
    {t(status === 'rejected' ? 'settings.ghosts.reviews.moderationRejected' : 'settings.ghosts.reviews.moderationPending')}
  </p>;
}

export type PendingReviewHandler = (submit: (() => Promise<boolean>) | undefined) => void;

interface PluginReviewEditorFormProps {
  scene?: 'detail' | 'share' | 'uninstall';
  state: ReturnType<typeof usePluginReviews>;
  name?: string;
  disabled?: boolean;
  onSaved?: () => void;
  onPendingChange?: PendingReviewHandler;
  detail: {
    start?: (from: 'rating' | 'text') => void;
    focusText: boolean;
  };
}

export function PluginReviewEditorForm({ state, name, disabled, onSaved, onPendingChange, detail, scene = 'detail' }: PluginReviewEditorFormProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [stars, setStars] = useState<PluginReviewStars | 0>(0);
  const [previewStars, setPreviewStars] = useState<PluginReviewStars | null>(null);
  const [pulse, setPulse] = useState(0);
  const [pulsing, setPulsing] = useState(false);
  const [fiveEntered, setFiveEntered] = useState(false);
  const [text, setText] = useState('');
  const quick = scene !== 'detail';
  const firstReview = !quick && !state.review;
  const expandedDetail = !quick && !detail.start;
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const compact = quick && Boolean(detail.start);
  const showRatingHint = !stars && Boolean(text.trim());
  const formRef = useRef<HTMLFormElement>(null);
  const [anonymous, setAnonymous] = useState(true);
  const [showLoading, setShowLoading] = useState(false);
  const dirty = useRef(false);
  const id = useId();
  const displayedStars = stars === 5 ? stars : previewStars ?? stars;
  const editable = !disabled && state.ready && !state.busy && state.canWrite;
  const changed = !state.review || stars !== state.review.stars
    || text !== (state.review.text ?? '') || anonymous !== state.review.anonymous;
  const canSubmit = editable && changed && stars !== 0;
  const submit = canSubmit && stars ? () => state.save(stars, text, anonymous) : undefined;
  useLayoutEffect(() => {
    if (!state.busy) onPendingChange?.(submit);
  }, [onPendingChange, state.busy, submit]);
  const submitLabel = t(state.review ? 'settings.ghosts.reviews.update' : 'settings.ghosts.reviews.submit');
  const textLabel = t('settings.ghosts.reviews.textOptional');
  useLayoutEffect(() => {
    if (firstReview && !detail.start) commentRef.current?.focus({ preventScroll: true });
  }, [firstReview, detail.start]);
  const publicName = !anonymous && state.authorPreview
    ? t('settings.ghosts.reviews.publicName', { name: state.authorPreview.label }) : undefined;
  useLayoutEffect(() => {
    if (quick && !compact) formRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
  }, [quick, compact, showRatingHint, publicName, state.error]);
  useLayoutEffect(() => {
    if (!state.ready || dirty.current) return;
    setStars(state.review?.stars ?? 0);
    setText(state.review?.text ?? '');
    setAnonymous(state.review?.anonymous ?? true);
  }, [state.ready, state.review]);
  useEffect(() => {
    if (!state.loading) { setShowLoading(false); return; }
    const timer = setTimeout(() => setShowLoading(true), 300);
    return () => clearTimeout(timer);
  }, [state.loading]);
  useEffect(() => {
    if (reducedMotion) setFiveEntered(false);
  }, [reducedMotion]);
  const version = state.target?.installedVersion;
  const versionLabel = version ? <span className={cn('truncate tabular-nums', quick
    ? 'ml-auto text-11 text-[var(--text-tertiary)]' : 'text-12 text-[var(--text-secondary)]')} title={`v${version}`}>v{version}</span> : null;
  const comment = <Textarea textareaRef={commentRef} aria-label={textLabel}
    placeholder={t(firstReview ? 'settings.ghosts.reviews.howWasIt' : scene === 'share' ? 'settings.ghosts.reviews.sharePrompt'
      : scene === 'uninstall' ? 'settings.ghosts.reviews.uninstallPrompt'
      : state.review?.text.trim() ? 'settings.ghosts.reviews.experiencePrompt' : 'settings.ghosts.reviews.addExperience')}
    rows={quick ? 2 : 1} maxLength={500} value={text} disabled={!editable} autoFocus={detail.focusText}
    onFocus={firstReview ? () => detail.start?.('text') : undefined}
    onChange={value => { dirty.current = true; setText(value); }}
    className={cn('block w-full resize-none',
      quick ? '[@container(max-width:359px)]:min-h-24' : 'max-h-32 text-14 leading-[1.714] [field-sizing:content]',
      expandedDetail && 'min-h-16',
      !quick && detail.start && 'order-first mb-3 min-h-6 rounded-none border-0 p-0 focus:ring-0')} />;
  const controls = !detail.start && <>
    {showRatingHint ? <span role="status" className="text-12 text-[var(--text-secondary)]">
      {t('settings.ghosts.reviews.pickStars')}
    </span> : null}
    <div className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-x-1 gap-y-2 text-11 text-[var(--text-secondary)] [&>button]:ml-auto">
      <Tip text={publicName ?? t('settings.ghosts.reviews.anonymousToggle')}>
        <label className="inline-flex shrink-0 items-center gap-1" htmlFor={`${id}-anonymous`}>
          <Switch id={`${id}-anonymous`} checked={anonymous} disabled={!editable}
            aria-describedby={publicName ? `${id}-public` : undefined}
            onCheckedChange={value => { dirty.current = true; setAnonymous(value); }} />
          <span>{t('settings.ghosts.reviews.anonymousToggle')}</span>
        </label>
      </Tip>
      {scene === 'share' ? <span>{t('settings.ghosts.reviews.publicNote')}</span> : null}
      {scene === 'uninstall' && stars !== 0 ? <span>{t('settings.ghosts.reviews.uninstallNote')}</span> : null}
      <Button type="submit" size="sm" className={canSubmit
        ? [
          'ml-1 whitespace-nowrap px-2.5 [--button-face-bg:var(--send-btn-bg)] [--button-face-border:transparent] text-[var(--send-btn-icon)]',
          'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--send-btn-hover-bg)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-border:transparent]',
          'enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--send-btn-pressed-bg)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-border:transparent]',
        ].join(' ')
        : 'ml-1 whitespace-nowrap px-2.5'}
        loading={state.busy} disabled={!canSubmit}>
        {submitLabel}
      </Button>
    </div>
  </>;
  const notices = <>
    {state.error ? <ErrorNotice role="alert" message={t(state.error)} actions={
      <Button size="sm" type={quick ? 'submit' : 'button'} onClick={quick ? undefined : state.retry}>
        {t('settings.ghosts.remote.retry')}
      </Button>
    } /> : null}
    <PluginReviewModerationStatus status={state.review?.textModerationStatus} />
    {!state.loading && state.target && !state.canWrite ? <p className="text-12 text-[var(--text-secondary)]">
      {t(state.target.installedVersion ? 'settings.ghosts.reviews.signIn' : 'settings.ghosts.reviews.notInstalled')}
    </p> : null}
  </>;
  const ratingRow = <div className={quick ? 'contents' : cn('flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1',
    detail.start && 'justify-between', expandedDetail && state.review && 'pr-8')}>
    {quick ? <span className={compact ? 'text-11 text-[var(--text-tertiary)]' : 'text-13 font-medium'}>{t('settings.ghosts.reviews.quick')}</span> : null}
    {expandedDetail ? <h3 className="text-14 font-medium">{t('settings.ghosts.reviews.mine')}</h3> : null}
    <div className={expandedDetail ? 'flex min-w-0 items-center gap-2' : 'contents'}>
      <div role="radiogroup" aria-required={true} aria-label={t('settings.ghosts.reviews.rating')}
        className={cn('relative flex shrink-0', compact && '[&_.plugin-review-star-icon]:size-3.5',
          expandedDetail && '[&_.plugin-review-star-icon]:size-[18px]')}
        data-reduced={reducedMotion || undefined}
        data-five-stars={stars === 5 || undefined}
        data-five-entered={fiveEntered && !reducedMotion || undefined}
        onPointerLeave={() => setPreviewStars(null)}>
        {([1, 2, 3, 4, 5] as const).map(value => <Button key={value} size={compact ? 'xs' : expandedDetail ? 'sm' : 'md'} variant="secondary" tone="quiet" type="button" role="radio"
            className={compact ? cn('w-6 px-0', value > displayedStars && 'text-[var(--text-tertiary)]')
              : expandedDetail ? 'w-6 px-0'
              : 'w-7 px-0 [@container(max-width:249px)]:w-6 [@container(min-width:360px)]:w-8'}
            aria-label={t('settings.ghosts.reviews.stars', { count: value })} aria-checked={stars === value}
            disabled={!editable}
            onPointerEnter={event => {
              if (event.pointerType !== 'touch' && editable) {
                setPulsing(false);
                setPreviewStars(value);
              }
            }}
            onFocus={() => { setPulsing(false); setPreviewStars(value); }} onBlur={() => setPreviewStars(null)}
            onClick={() => {
              detail.start?.('rating');
              dirty.current = true;
              setPreviewStars(null);
              if (value === stars) return;
              setFiveEntered(value === 5 && !reducedMotion);
              setStars(value);
              setPulse(sequence => sequence + 1);
              setPulsing(value !== 5);
            }}>
            <span className="plugin-review-glyph" data-review-tone={value} style={{ '--review-i': value - 1 } as CSSProperties} aria-hidden="true">
              <span className="plugin-review-color"><span key={pulse} className="plugin-review-star"
                data-preview={previewStars !== null && value <= previewStars && value > stars || undefined}
                data-pop={pulsing && value <= stars || undefined}
                data-halo={pulsing && value === stars || undefined}>
                <PluginReviewStar filled={value <= displayedStars} />
              </span></span>
              {value === 5 && fiveEntered && !reducedMotion ? <svg className="plugin-review-five-echo" viewBox="0 0 30 32" fill="none"
                onAnimationEnd={() => setFiveEntered(false)}>
                <circle cx="15" cy="16" r="13" pathLength="100" stroke="currentColor" strokeWidth="1.05" strokeDasharray="22 78" strokeLinecap="round" />
              </svg> : null}
            </span>
          </Button>)}
      </div>
      {detail.start ? <Button type="button" variant="secondary" size={quick ? 'xs' : 'sm'} disabled={!editable}
        tone={quick ? 'quiet' : 'default'} className={quick ? 'ml-auto gap-1 px-1.5 text-12 font-normal' : undefined}
        onClick={() => detail.start?.('text')}>
        {quick ? <Pencil size={12} aria-hidden="true" /> : null}
        {t(quick ? 'settings.ghosts.reviews.writeOne' : 'settings.ghosts.reviews.action')}
      </Button> : versionLabel}
    </div>
  </div>;
  return <form ref={formRef} className="relative flex min-w-0 flex-col gap-3 text-[var(--text-primary)] [container-type:inline-size]" aria-label={name ? t('settings.ghosts.reviews.reviewPlugin', { name }) : t('settings.ghosts.reviews.quick')}
    aria-busy={state.loading || state.busy}
    onKeyDown={event => {
      if (quick || !(event.target instanceof HTMLTextAreaElement)) return;
      if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey
        || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat && canSubmit) event.currentTarget.requestSubmit();
    }}
    onSubmit={async event => {
      event.preventDefault();
      if (!submit) return;
      const form = event.currentTarget;
      const saving = submit();
      onPendingChange?.(() => saving);
      if (await saving && (quick || form.isConnected)) onSaved?.();
    }}>
    <div className={state.loading ? 'invisible space-y-3' : 'space-y-3'} aria-hidden={state.loading || undefined}>
      {!expandedDetail ? notices : null}
      <div className={cn('flex min-w-0 flex-wrap items-center gap-x-2', (quick || expandedDetail) && 'gap-y-2')}>
        {ratingRow}
        {expandedDetail ? notices : null}
        {!compact ? comment : null}
        {firstReview ? <div className={cn(
          'grid w-full transition-[grid-template-rows,opacity] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none',
          detail.start ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100',
        )}>
          <div className="min-h-0 overflow-hidden">
            <div className="flex flex-wrap items-center gap-2">{controls}</div>
          </div>
        </div> : controls}
      </div>
      {!detail.start && publicName ? <p id={`${id}-public`} className="text-right text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">{publicName}</p> : null}
    </div>
    {state.loading && showLoading ? <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-12 text-[var(--text-tertiary)]">
      <Spinner size={16} />{t('settings.ghosts.reviews.loading')}
    </div> : null}
  </form>;
}
