import { Pause, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  audioPlaybackButtonLabelKey,
  audioPlaybackMessageKey,
  type AudioPlaybackSnapshot,
} from '@/lib/audioPlayback';
import { cn } from '@/lib/utils';
import { CHAT_MEDIA_PLAY_BUTTON_CLASS } from './chatChrome';

export function AudioPlayButton({ state, onToggle }: { state: AudioPlaybackSnapshot; onToggle: () => void }) {
  const { t } = useTranslation();
  const label = t(audioPlaybackButtonLabelKey(state));
  return (
    <Tip text={label}>
      <button
        type="button"
        data-chat-copy-exclude
        onClick={onToggle}
        aria-label={label}
        aria-busy={state.phase === 'loading' || undefined}
        className={CHAT_MEDIA_PLAY_BUTTON_CLASS}
      >
        {state.phase === 'loading' ? (
          <Spinner size={14} />
        ) : state.phase === 'playing' ? (
          <Pause size={14} fill="currentColor" />
        ) : (
          <Play size={14} fill="currentColor" style={{ marginLeft: 'var(--space-px)' }} />
        )}
      </button>
    </Tip>
  );
}

export function AudioPlaybackStatus({
  state,
  onRetry,
  className,
}: {
  state: AudioPlaybackSnapshot;
  onRetry: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const messageKey = audioPlaybackMessageKey(state);
  if (!messageKey) return null;
  return (
    <span
      role="status"
      data-chat-copy-exclude
      className={cn('flex min-w-0 items-center gap-2 text-12 leading-snug text-[var(--text-secondary)]', className)}
    >
      <span className="min-w-0">{t(messageKey)}</span>
      {state.phase === 'failed' ? (
        <Button variant="secondary" size="sm" compact onClick={onRetry}>
          {t('attachmentPreview.retry')}
        </Button>
      ) : null}
    </span>
  );
}
