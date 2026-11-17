import { useEffect, useId, useRef, useState } from 'react';
import { Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PluginReviewStars } from '@cindy/plugin-protocol';
import type { PluginReviewTarget, PluginReviewTargetRequest } from '../../../shared/pluginMarket';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Tip } from '@/components/ui/tooltip';
import { Switch } from '@/components/ui/switch';
import { usePluginReviews } from './lib/usePluginReviews';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';

interface PluginReviewEditorProps {
  request: PluginReviewTargetRequest | PluginReviewTarget;
  name: string;
  onCancel: () => void;
  onSaved?: () => void;
}
export function PluginReviewEditor(props: PluginReviewEditorProps) {
  const generation = useOptionalDataOwnerGeneration();
  const owner = getDataOwnerGeneration();
  return <PluginReviewEditorForm key={JSON.stringify([owner.dataOwnerId, owner.generation, generation])} {...props} />;
}
function PluginReviewEditorForm({ request, name, onCancel, onSaved }: PluginReviewEditorProps) {
  const { t } = useTranslation();
  const state = usePluginReviews(request);
  const [stars, setStars] = useState<PluginReviewStars | 0>(0);
  const [text, setText] = useState('');
  const [anonymous, setAnonymous] = useState(true);
  const dirty = useRef(false);
  const id = useId();
  useEffect(() => {
    if (!state.ready || dirty.current) return;
    setStars(state.review?.stars ?? 0);
    setText(state.review?.text ?? '');
    setAnonymous(state.review?.anonymous ?? true);
  }, [state.ready, state.review]);
  return <form className="min-w-0 space-y-3 text-[var(--text-primary)]" aria-label={t('settings.ghosts.reviews.reviewPlugin', { name })}
    onSubmit={async event => {
      event.preventDefault();
      if (stars && await state.save(stars, text, anonymous)) onSaved?.();
    }}>
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="text-13 font-medium">{t('settings.ghosts.reviews.reviewPlugin', { name })}</h3>
      {state.target?.installedVersion ? <span className="font-mono text-11 text-[var(--text-tertiary)]">v{state.target.installedVersion}</span> : null}
    </div>
    {state.loading ? <p role="status" className="text-12 text-[var(--text-tertiary)]">{t('settings.ghosts.reviews.loading')}</p> : null}
    {state.error ? <ErrorNotice role="alert" message={t(state.error)} actions={
      <Button size="sm" onClick={state.retry}>{t('settings.ghosts.remote.retry')}</Button>
    } /> : null}
    {!state.loading && state.target && !state.target.installedVersion ? <p className="text-12 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.notInstalled')}</p> : null}
    <div role="radiogroup" aria-label={t('settings.ghosts.reviews.rating')} className="flex w-fit gap-1">
      {([1, 2, 3, 4, 5] as const).map(value => <Tip key={value} text={t('settings.ghosts.reviews.stars', { count: value })}>
        <Button size="lg" variant="secondary" tone="quiet" className="w-9 px-0" type="button" role="radio"
          aria-label={t('settings.ghosts.reviews.stars', { count: value })} aria-checked={stars === value}
          disabled={!state.ready || state.busy || !state.target?.installedVersion}
          onClick={() => { dirty.current = true; setStars(value); }}>
          <Star size={23} fill={value <= stars ? 'currentColor' : 'none'} strokeWidth={1.7} aria-hidden="true" />
        </Button>
      </Tip>)}
    </div>
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-12 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.textOptional')}</label>
      <Textarea id={id} rows={2} maxLength={500} value={text} disabled={!state.ready || state.busy || !state.target?.installedVersion}
        onChange={value => { dirty.current = true; setText(value); }} className="w-full" />
    </div>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-12 text-[var(--text-secondary)]">
      <label className="inline-flex items-center gap-2" htmlFor={`${id}-anonymous`}>
        <Switch id={`${id}-anonymous`} checked={anonymous} disabled={!state.ready || state.busy || !state.target?.installedVersion}
          onCheckedChange={value => { dirty.current = true; setAnonymous(value); }} />
        {t('settings.ghosts.reviews.anonymousToggle')}
      </label>
      {!anonymous && state.authorPreview ? <span className="break-words">{t('settings.ghosts.reviews.publicName', { name: state.authorPreview.label })}</span> : null}
    </div>
    <div className="flex justify-end gap-2">
      <Button type="button" size="sm" variant="secondary" tone="quiet" onClick={onCancel} disabled={state.busy}>{t('settings.ghosts.reviews.cancel')}</Button>
      <Button type="submit" size="sm" loading={state.busy} disabled={!stars || !state.ready || !state.target?.installedVersion}>
        {t(state.review ? 'settings.ghosts.reviews.update' : 'settings.ghosts.reviews.submit')}
      </Button>
    </div>
  </form>;
}
