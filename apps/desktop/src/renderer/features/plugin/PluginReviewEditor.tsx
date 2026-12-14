import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { MyPluginReview, PluginReviewStars } from '@cindy/plugin-protocol';
import type { PluginReviewTarget, PluginReviewTargetRequest } from '../../../shared/pluginMarket';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Switch } from '@/components/ui/switch';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { pluginReviewKey, usePluginReviews } from './lib/usePluginReviews';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useReducedMotion } from '@/hooks/useReducedMotion';

export function PluginReviewStar({ filled, compact = false }: { filled: boolean; compact?: boolean }) {
  return <Star size={23} className={compact ? 'plugin-review-star-icon [@container(max-width:249px)]:size-5' : 'plugin-review-star-icon'}
    fill={filled ? 'currentColor' : 'transparent'} strokeWidth={1.7} />;
}

export function PluginReviewModerationStatus({ status }: { status: MyPluginReview['textModerationStatus'] }) {
  const { t } = useTranslation();
  if (status !== 'pending' && status !== 'rejected') return null;
  return <p role="status" className={status === 'rejected' ? 'text-12 font-medium text-[var(--text-primary)]' : 'text-12 text-[var(--text-secondary)]'}>
    {t(status === 'rejected' ? 'settings.ghosts.reviews.moderationRejected' : 'settings.ghosts.reviews.moderationPending')}
  </p>;
}

interface PluginReviewEditorFormProps {
  state: ReturnType<typeof usePluginReviews>;
  name: string;
  disabled?: boolean;
  onSaved?: () => void;
  onRatingRow?: (row: HTMLDivElement | null) => void;
  detail?: {
    start?: (from: 'rating' | 'text') => void;
    focusText: boolean;
  };
}

interface PluginReviewEditorProps extends Omit<PluginReviewEditorFormProps, 'state' | 'detail'> {
  request: PluginReviewTargetRequest | PluginReviewTarget;
  installedVersion?: string;
}

export function PluginReviewEditor(props: PluginReviewEditorProps) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const targetKey = 'ownerKey' in props.request ? pluginReviewKey(props.request) : null;
  const binding = useRef({ targetKey, owner });
  if (binding.current.targetKey !== targetKey) binding.current = { targetKey, owner };
  if (targetKey && !isDataOwnerGenerationCurrent(binding.current.owner)) return null;
  return <PluginReviewEditorWithTarget key={JSON.stringify([owner.dataOwnerId, owner.generation])} {...props} />;
}

function PluginReviewEditorWithTarget({ request, installedVersion, ...formProps }: PluginReviewEditorProps) {
  const state = usePluginReviews(request, { installedVersion });
  return <PluginReviewEditorForm {...formProps} state={state} />;
}

export function PluginReviewEditorForm({ state, name, disabled, onSaved, onRatingRow, detail }: PluginReviewEditorFormProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [stars, setStars] = useState<PluginReviewStars | 0>(0);
  const [previewStars, setPreviewStars] = useState<PluginReviewStars | null>(null);
  const [pulse, setPulse] = useState(0);
  const [pulsing, setPulsing] = useState(false);
  const [fiveEntered, setFiveEntered] = useState(false);
  const [text, setText] = useState('');
  const [anonymous, setAnonymous] = useState(true);
  const [showLoading, setShowLoading] = useState(false);
  const dirty = useRef(false);
  const id = useId();
  const displayedStars = stars === 5 ? stars : previewStars ?? stars;
  const editable = !disabled && state.ready && !state.busy && state.canWrite;
  const changed = !state.review || stars !== state.review.stars
    || text !== (state.review.text ?? '') || anonymous !== state.review.anonymous;
  const canSubmit = editable && changed && stars !== 0;
  const submitLabel = t(state.review ? 'settings.ghosts.reviews.update' : 'settings.ghosts.reviews.submit');
  const textLabel = t('settings.ghosts.reviews.textOptional');
  const publicName = !anonymous && state.authorPreview
    ? t('settings.ghosts.reviews.publicName', { name: state.authorPreview.label }) : undefined;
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
  const versionLabel = version ? <span className="truncate tabular-nums text-11 text-[var(--text-tertiary)]" title={`v${version}`}>v{version}</span> : null;
  const comment = <Textarea aria-label={textLabel} placeholder={detail ? t('settings.ghosts.reviews.experiencePrompt') : textLabel}
    rows={2} maxLength={500} value={text} disabled={!editable} autoFocus={detail?.focusText}
    onChange={value => { dirty.current = true; setText(value); }}
    className={detail ? 'block w-full resize-none [@container(max-width:359px)]:min-h-24' : 'block w-full resize-none'} />;
  return <form className="relative flex min-w-0 flex-col gap-3 text-[var(--text-primary)] [container-type:inline-size]" aria-label={t('settings.ghosts.reviews.reviewPlugin', { name })}
    aria-busy={state.loading || state.busy}
    onKeyDown={event => {
      if (!(event.target instanceof HTMLTextAreaElement)) return;
      if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey
        || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat && canSubmit) event.currentTarget.requestSubmit();
    }}
    onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      if (canSubmit && stars && await state.save(stars, text, anonymous) && form.isConnected) onSaved?.();
    }}>
    <div className={state.loading ? 'invisible space-y-3' : 'space-y-3'} aria-hidden={state.loading || undefined}>
      {state.error ? <ErrorNotice role="alert" message={t(state.error)} actions={
        <Button size="sm" onClick={state.retry}>{t('settings.ghosts.remote.retry')}</Button>
      } /> : null}
      <PluginReviewModerationStatus status={state.review?.textModerationStatus} />
      {!state.loading && state.target && !state.canWrite ? <p className="text-12 text-[var(--text-secondary)]">
        {t(state.target.installedVersion ? 'settings.ghosts.reviews.signIn' : 'settings.ghosts.reviews.notInstalled')}
      </p> : null}
      <div className={`flex min-w-0 flex-wrap items-center justify-between ${detail ? 'gap-2' : 'gap-1'}`}>
        <div ref={onRatingRow} role="radiogroup" aria-required={detail ? true : undefined} aria-label={t('settings.ghosts.reviews.rating')} className="relative flex shrink-0"
          data-reduced={reducedMotion || undefined}
          data-five-stars={stars === 5 || undefined}
          data-five-entered={fiveEntered && !reducedMotion || undefined}
          onPointerLeave={() => setPreviewStars(null)}>
          {([1, 2, 3, 4, 5] as const).map(value => <Button key={value} size="md" variant="secondary" tone="quiet" className="w-7 px-0 [@container(max-width:249px)]:w-6 [@container(min-width:360px)]:w-8" type="button" role="radio"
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
                detail?.start?.('rating');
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
                  <PluginReviewStar compact filled={value <= displayedStars} />
                </span></span>
                {value === 5 && fiveEntered && !reducedMotion ? <svg className="plugin-review-five-echo" viewBox="0 0 30 32" fill="none"
                  onAnimationEnd={() => setFiveEntered(false)}>
                  <circle cx="15" cy="16" r="13" pathLength="100" stroke="currentColor" strokeWidth="1.05" strokeDasharray="22 78" strokeLinecap="round" />
                </svg> : null}
              </span>
            </Button>)}
        </div>
        {detail && !detail.start ? <>{versionLabel}{comment}</> : null}
        {detail?.start ? <Button type="button" variant="secondary" size="sm" disabled={!editable}
          onClick={() => detail.start?.('text')}>{t('settings.ghosts.reviews.action')}</Button> :
        <div className={`flex min-w-0 max-w-full items-center text-11 text-[var(--text-secondary)] ${detail
          ? 'w-full flex-wrap gap-x-1 gap-y-2 [&>button]:ml-auto' : 'ml-auto justify-end gap-0.5'}`}>
          {!detail && versionLabel ? <>
            {versionLabel}
            <span aria-hidden="true" className="text-[var(--text-tertiary)]">·</span>
          </> : null}
          <Tip text={publicName ?? t('settings.ghosts.reviews.anonymousToggle')}>
            <label className="inline-flex shrink-0 items-center gap-1" htmlFor={`${id}-anonymous`}>
              <Switch id={`${id}-anonymous`} checked={anonymous} disabled={!editable}
                aria-describedby={publicName ? `${id}-public` : undefined}
                onCheckedChange={value => { dirty.current = true; setAnonymous(value); }} />
              <span className={detail ? undefined : '[@container(max-width:232px)]:sr-only'}>{t('settings.ghosts.reviews.anonymousToggle')}</span>
            </label>
          </Tip>
          {publicName && !detail ? <span id={`${id}-public`} className="sr-only">{publicName}</span> : null}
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
        </div>}
      </div>
      {detail && !detail.start && publicName ? <p id={`${id}-public`} className="text-right text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">{publicName}</p> : null}
      {!detail ? comment : null}
    </div>
    {state.loading && showLoading ? <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-12 text-[var(--text-tertiary)]">
      <Spinner size={16} />{t('settings.ghosts.reviews.loading')}
    </div> : null}
  </form>;
}
