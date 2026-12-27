import { useLayoutEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PluginReviewEditorForm, type PendingReviewHandler } from './PluginReviewEditor';
import { usePluginReviews } from './lib/usePluginReviews';

export function PluginQuickReview({ pluginId, scene, onPendingChange, onChanged }: {
  pluginId: string;
  scene: 'share' | 'uninstall';
  onPendingChange?: PendingReviewHandler;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const state = usePluginReviews({ pluginId }, { onChanged });
  const [from, setFrom] = useState<'rating' | 'text' | null>(null);
  const [saved, setSaved] = useState(false);
  const visible = state.ready && state.canWrite && (!state.review || saved);
  useLayoutEffect(() => {
    if (!visible || saved) onPendingChange?.(undefined);
  }, [visible, saved, onPendingChange]);
  if (!visible) return null;
  return <div className="border-t border-[var(--border-default)] pt-2">
    {saved ? <p role="status" className="text-12 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.sent')}</p>
      : <PluginReviewEditorForm state={state} scene={scene} onPendingChange={onPendingChange}
          detail={{ start: from ? undefined : setFrom, focusText: from === 'text' }}
          onSaved={() => setSaved(true)} />}
  </div>;
}
