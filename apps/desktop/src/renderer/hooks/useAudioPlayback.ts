import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react';

import {
  createAudioPlayback,
  IDLE_AUDIO_PLAYBACK,
  type AudioPlayback,
  type AudioPlaybackSnapshot,
} from '@/lib/audioPlayback';

const subscribeToNothing = () => () => undefined;
const readIdle = () => IDLE_AUDIO_PLAYBACK;

export function useAudioPlayback(
  audioRef: RefObject<HTMLAudioElement | null>,
  src: string,
  { reportIdleErrors = false }: { reportIdleErrors?: boolean } = {},
): AudioPlaybackSnapshot & { toggle: () => void; retry: () => void } {
  const [playback, setPlayback] = useState<AudioPlayback | null>(null);
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const next = createAudioPlayback(audio, src, { reportIdleErrors });
    setPlayback(next);
    return () => {
      next.dispose();
      setPlayback(null);
    };
  }, [audioRef, src, reportIdleErrors]);
  const snapshot = useSyncExternalStore(
    playback?.subscribe ?? subscribeToNothing,
    playback?.getSnapshot ?? readIdle,
  );
  return {
    ...snapshot,
    toggle: () => playback?.toggle(),
    retry: () => playback?.retry(),
  };
}
