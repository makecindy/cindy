import { createLogger } from '@/lib/logger';
import { freshMediaUrl } from '../../shared/mediaReload';
import { parseRemoteMediaUrl } from '../../shared/remoteMediaUrl';
import { explainMediaFailure, type MediaFailureReason } from './remoteMediaFailure';

const log = createLogger('audio-playback');

export const AUDIO_SLOW_MS = 4000;
export const AUDIO_STALL_MS = 300;

const NETWORK_NO_SOURCE = 3;
const HAVE_FUTURE_DATA = 3;

export interface AudioPlaybackSnapshot {
  phase: 'idle' | 'loading' | 'playing' | 'failed';
  slow: boolean;
  failure: MediaFailureReason | null;
}

export interface AudioPlayback {
  subscribe(listener: () => void): () => void;
  getSnapshot(): AudioPlaybackSnapshot;
  toggle(): void;
  retry(): void;
  dispose(): void;
}

export const IDLE_AUDIO_PLAYBACK: AudioPlaybackSnapshot = { phase: 'idle', slow: false, failure: null };
const PLAYING: AudioPlaybackSnapshot = { phase: 'playing', slow: false, failure: null };
const LOADING: AudioPlaybackSnapshot = { phase: 'loading', slow: false, failure: null };

const FAILURE_MESSAGE_KEYS = {
  unreachable: 'chat.media.audioUnreachable',
  missing: 'chat.media.audioMissing',
  unknown: 'chat.media.audioLoadFailed',
} as const satisfies Record<MediaFailureReason, string>;

export function audioPlaybackMessageKey({ phase, slow, failure }: AudioPlaybackSnapshot) {
  if (phase === 'failed') return FAILURE_MESSAGE_KEYS[failure ?? 'unknown'];
  return phase === 'loading' && slow ? 'chat.media.audioSlow' : null;
}

export function audioPlaybackButtonLabelKey({ phase }: AudioPlaybackSnapshot) {
  if (phase === 'loading') return 'chat.media.audioLoading';
  return phase === 'playing' ? 'chat.media.audioPause' : 'chat.media.audioPlay';
}

export function createAudioPlayback(
  audio: HTMLAudioElement,
  src: string,
  options: { reportIdleErrors?: boolean } = {},
): AudioPlayback {
  const listeners = new Set<() => void>();
  let snapshot = IDLE_AUDIO_PLAYBACK;
  let attempt = 0;
  let retries = 0;
  let startedAt = 0;
  let failing = false;
  let disposed = false;
  let resumeAt = 0;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;

  const publish = (next: AudioPlaybackSnapshot): void => {
    if (disposed || next === snapshot) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const clearTimers = (): void => {
    clearTimeout(slowTimer);
    clearTimeout(stallTimer);
  };
  const beginAttempt = (): number => {
    failing = false;
    attempt += 1;
    return attempt;
  };
  const settle = (next: AudioPlaybackSnapshot): void => {
    clearTimers();
    publish(next);
  };
  const showLoading = (): void => {
    clearTimeout(stallTimer);
    if (snapshot.phase === 'loading') return;
    publish(LOADING);
    slowTimer = setTimeout(() => publish({ ...LOADING, slow: true }), AUDIO_SLOW_MS);
  };

  const fail = async (): Promise<void> => {
    if (failing || snapshot.phase === 'failed') return;
    failing = true;
    const current = attempt;
    const mediaError = audio.error?.code ?? 0;
    showLoading();
    const failure = await explainMediaFailure(src);
    if (disposed || current !== attempt) return;
    failing = false;
    settle({ phase: 'failed', slow: false, failure });
    audio.pause();
    log.warn('playback failed', {
      source: parseRemoteMediaUrl(src)?.origin.kind ?? 'local',
      reason: failure,
      mediaError,
      elapsedMs: Date.now() - startedAt,
      retries,
    });
  };

  const start = (reload: boolean): void => {
    const current = beginAttempt();
    startedAt = Date.now();
    if (reload || audio.error || audio.networkState === NETWORK_NO_SOURCE) {
      resumeAt = audio.currentTime || resumeAt;
      audio.src = freshMediaUrl(src);
    }
    if (audio.ended || audio.readyState >= HAVE_FUTURE_DATA) settle(PLAYING);
    else showLoading();
    audio.play().catch((error: unknown) => {
      if (disposed || current !== attempt) return;
      if (error instanceof Error && error.name === 'AbortError') return;
      void fail();
    });
  };
  const retry = (): void => {
    retries += 1;
    start(true);
  };
  const stop = (): void => {
    beginAttempt();
    settle(IDLE_AUDIO_PLAYBACK);
    audio.pause();
  };

  const onPlay = (): void => {
    if (snapshot.phase === 'idle') {
      startedAt = Date.now();
      settle(PLAYING);
    }
  };
  const onPlaying = (): void => settle(PLAYING);
  const onWaiting = (): void => {
    if (snapshot.phase !== 'playing') return;
    clearTimeout(stallTimer);
    stallTimer = setTimeout(showLoading, AUDIO_STALL_MS);
  };
  const onLoadedMetadata = (): void => {
    const target = resumeAt;
    resumeAt = 0;
    if (target <= 0) return;
    try {
      audio.currentTime = target;
    } catch {
      // The new source is not seekable; keep playing from the start.
    }
  };
  const onPause = (): void => {
    if (failing || !audio.paused || snapshot.phase === 'failed') return;
    beginAttempt();
    settle(IDLE_AUDIO_PLAYBACK);
  };
  const onEnded = (): void => {
    beginAttempt();
    settle(IDLE_AUDIO_PLAYBACK);
  };
  const onError = (): void => {
    if (snapshot.phase === 'loading' || snapshot.phase === 'playing') void fail();
    else if (options.reportIdleErrors) publish({ phase: 'failed', slow: false, failure: 'unknown' });
  };

  const events = [
    ['play', onPlay],
    ['playing', onPlaying],
    ['waiting', onWaiting],
    ['loadedmetadata', onLoadedMetadata],
    ['pause', onPause],
    ['ended', onEnded],
    ['error', onError],
  ] as const;
  for (const [type, handler] of events) audio.addEventListener(type, handler);
  if (audio.error) onError();
  else if (!audio.paused && !audio.ended) onPlay();

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    toggle() {
      if (snapshot.phase === 'loading' || snapshot.phase === 'playing') stop();
      else if (snapshot.phase === 'failed') retry();
      else start(false);
    },
    retry,
    dispose() {
      disposed = true;
      clearTimers();
      listeners.clear();
      for (const [type, handler] of events) audio.removeEventListener(type, handler);
    },
  };
}
