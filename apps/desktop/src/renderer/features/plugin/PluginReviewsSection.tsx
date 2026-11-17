import { useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PluginReview } from '@cindy/plugin-protocol';
import type { PluginReviewTargetRequest } from '../../../shared/pluginMarket';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { PluginReviewEditor } from './PluginReviewEditor';
import { usePluginReviews } from './lib/usePluginReviews';

export function PluginReviewTabs({ active, onChange }: { active: 'about' | 'reviews'; onChange: (value: 'about' | 'reviews') => void }) {
  const { t } = useTranslation();
  return <div role="tablist" aria-label={t('settings.ghosts.reviews.title')} className="mt-6 flex flex-wrap gap-2 border-b border-[var(--border-default)] pb-3">
    {(['about', 'reviews'] as const).map(tab => <Button key={tab} size="sm" variant={active === tab ? 'primary' : 'secondary'} tone={active === tab ? undefined : 'quiet'}
      role="tab" aria-selected={active === tab} onClick={() => onChange(tab)}>{t(`settings.ghosts.reviews.${tab === 'about' ? 'about' : 'title'}`)}</Button>)}
  </div>;
}

function ReviewContent({ review }: { review: PluginReview }) {
  const { t, i18n } = useTranslation();
  return <>
    <div className="flex flex-wrap items-center gap-2 text-12 text-[var(--text-tertiary)]">
      <span role="img" aria-label={t('settings.ghosts.reviews.stars', { count: review.stars })} className="flex gap-0.5 text-[var(--text-secondary)]">
        {([1, 2, 3, 4, 5] as const).map(value => <Star key={value} size={13} fill={value <= review.stars ? 'currentColor' : 'none'} aria-hidden="true" />)}
      </span>
      <span>v{review.version}</span>
      <time dateTime={review.updatedAt}>{new Date(review.updatedAt).toLocaleDateString(i18n.language)}</time>
    </div>
    {review.text ? <p className="mt-3 whitespace-pre-wrap break-words text-13 leading-6 text-[var(--text-secondary)]">{review.text}</p> : null}
  </>;
}

export function PluginReviewsSection({ request, name, onChanged }: { request: PluginReviewTargetRequest; name: string; onChanged?: () => void }) {
  const { t } = useTranslation();
  const state = usePluginReviews(request, true, onChanged);
  const [editing, setEditing] = useState(false);
  const identity = JSON.stringify(request);
  useEffect(() => setEditing(false), [identity]);
  return <section role="tabpanel" aria-label={t('settings.ghosts.reviews.title')} className="mt-6 min-w-0 space-y-6">
    {state.loading ? <p role="status" className="text-13 text-[var(--text-tertiary)]">{t('settings.ghosts.reviews.loading')}</p> : null}
    {state.error ? <ErrorNotice role="alert" message={t(state.error)} actions={<Button size="sm" onClick={state.retry}>{t('settings.ghosts.remote.retry')}</Button>} /> : null}
    {state.summary ? <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] items-center gap-5">
      <div>
        {state.summary.average !== null && state.summary.count > 0 ? <>
          <p className="text-28 font-medium tabular-nums text-[var(--text-primary)]">{state.summary.average.toFixed(1)}</p>
          <p className="mt-1 text-12 text-[var(--text-tertiary)]">{t('settings.ghosts.reviews.count', { count: state.summary.count })}</p>
        </> : <p className="text-13 text-[var(--text-tertiary)]">{t('settings.ghosts.reviews.empty')}</p>}
      </div>
      <div className="space-y-1.5" aria-label={t('settings.ghosts.reviews.rating')}>
        {(['5', '4', '3', '2', '1'] as const).map(value => <div key={value} className="flex items-center gap-2 text-11 tabular-nums text-[var(--text-tertiary)]">
          <span className="inline-flex w-5 shrink-0 items-center gap-0.5">{value}<Star size={10} aria-hidden="true" /></span>
          <progress className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--surface-chip)] [&::-webkit-progress-bar]:bg-[var(--surface-chip)] [&::-webkit-progress-value]:bg-[var(--text-tertiary)]"
            aria-label={t('settings.ghosts.reviews.stars', { count: Number(value) })} max={state.summary!.count || 1} value={state.summary!.distribution[value]} />
          <span className="w-5 shrink-0 text-right">{state.summary!.distribution[value]}</span>
        </div>)}
      </div>
    </div> : null}
    {state.target?.installedVersion && !state.loading ? <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
      {editing ? <PluginReviewEditor key={pluginEditorKey(state.target)} request={state.target} name={name} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged?.(); }} /> : <>
        <h3 className="mb-3 text-13 font-medium text-[var(--text-primary)]">{t('settings.ghosts.reviews.mine')}</h3>
        {state.review ? <ReviewContent review={state.review} /> : null}
        <div className="mt-3 flex flex-wrap gap-2">
          {state.target.installedVersion ? <Button size="sm" variant="secondary" onClick={() => setEditing(true)} disabled={!state.ready}>
            {t(state.review ? 'settings.ghosts.reviews.edit' : 'settings.ghosts.reviews.submit')}
          </Button> : !state.review ? <p className="text-12 text-[var(--text-tertiary)]">{t('settings.ghosts.reviews.notInstalled')}</p> : null}
          {state.review ? <Button size="sm" variant="secondary" tone="quiet" loading={state.busy} onClick={() => void state.remove()}>{t('settings.ghosts.reviews.withdraw')}</Button> : null}
        </div>
      </>}
    </div> : null}
    <div>
      <h3 className="text-14 font-medium text-[var(--text-primary)]">{t('settings.ghosts.reviews.all')}</h3>
      <div className="mt-2 divide-y divide-[var(--border-default)]">
        {state.page?.items.map(review => <article key={review.id} className="space-y-3 py-4">
          <div className="flex min-w-0 items-center gap-2 text-13 text-[var(--text-primary)]">
            {review.author.avatarUrl ? <img src={review.author.avatarUrl} alt="" className="size-7 shrink-0 rounded-full object-cover" referrerPolicy="no-referrer" /> : null}
            <span className="min-w-0 break-words">{review.author.label}</span>
          </div>
          <ReviewContent review={review} />
        </article>)}
      </div>
      {state.page?.nextCursor ? <Button size="sm" variant="secondary" loading={state.busy} onClick={() => void state.loadMore()}>{t('settings.ghosts.reviews.more')}</Button> : null}
    </div>
  </section>;
}

function pluginEditorKey(target: { ownerKey: string; serverRoot: string; pluginId: string }): string {
  return JSON.stringify([target.ownerKey, target.serverRoot, target.pluginId]);
}
