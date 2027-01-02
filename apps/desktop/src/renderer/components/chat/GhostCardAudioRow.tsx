import { useEffect, useLayoutEffect, useReducer, useRef, useSyncExternalStore } from 'react';
import { Pause, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { MediaScrubber } from '@/components/ui/media-scrubber';
import {
  audioPlaybackButtonLabelKey,
  audioPlaybackMessageKey,
  type AudioPlayback,
} from '@/lib/audioPlayback';

function formatAudioClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, '0')}`;
}

export function GhostCardAudioRow({
  audio,
  playback,
  declaredDuration,
  onLayoutChange,
}: {
  audio: HTMLAudioElement;
  playback: AudioPlayback;
  declaredDuration: number;
  onLayoutChange: () => void;
}) {
  const { t } = useTranslation();
  const state = useSyncExternalStore(playback.subscribe, playback.getSnapshot);
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const durationRef = useRef(declaredDuration);
  if (Number.isFinite(audio.duration) && audio.duration > 0) durationRef.current = audio.duration;
  const duration = durationRef.current;
  const messageKey = audioPlaybackMessageKey(state);

  useEffect(() => {
    const onEnded = (): void => {
      audio.currentTime = 0;
      refresh();
    };
    audio.addEventListener('timeupdate', refresh);
    audio.addEventListener('loadedmetadata', refresh);
    audio.addEventListener('ended', onEnded);
    refresh();
    return () => {
      audio.removeEventListener('timeupdate', refresh);
      audio.removeEventListener('loadedmetadata', refresh);
      audio.removeEventListener('ended', onEnded);
    };
  }, [audio]);
  useLayoutEffect(onLayoutChange, [onLayoutChange, messageKey]);

  return (
    <>
      <div data-x-row>
        <button
          type="button"
          data-x-play
          aria-label={t(audioPlaybackButtonLabelKey(state))}
          aria-busy={state.phase === 'loading' || undefined}
          onClick={playback.toggle}
        >
          {state.phase === 'loading' ? (
            <span data-xdt-busy-spinner aria-hidden="true" />
          ) : state.phase === 'playing' ? (
            <Pause size={14} fill="currentColor" aria-hidden="true" />
          ) : (
            <Play size={14} fill="currentColor" style={{ marginLeft: 1 }} aria-hidden="true" />
          )}
        </button>
        <span data-x-cur>{formatAudioClock(audio.currentTime)}</span>
        <div data-x-track>
          <MediaScrubber
            currentTime={audio.currentTime}
            duration={duration}
            label={t('chat.media.audioProgress')}
            onSeek={(seconds) => {
              audio.currentTime = seconds;
              refresh();
            }}
          />
        </div>
        <span data-x-dur>{formatAudioClock(duration)}</span>
      </div>
      {messageKey ? (
        <div data-x-status role="status">
          <span>{t(messageKey)}</span>
          {state.phase === 'failed' ? (
            <button type="button" data-x-retry onClick={playback.retry}>
              {t('attachmentPreview.retry')}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
