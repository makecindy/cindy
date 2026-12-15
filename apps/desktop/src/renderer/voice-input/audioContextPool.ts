import {
  AUDIO_WORKLET_LOAD_TIMEOUT_MS,
  AudioWorkletLoadTimeoutError,
  isAudioWorkletLoadTimeoutError,
  loadAudioWorkletModule,
} from './audioWorkletLoader';

const PCM16K_WORKLET_NAME = 'pcm16k-worklet';

type SharedAudioState = {
  context: AudioContext;
  workletReady: Promise<void>;
  workletUrl: string;
};

let sharedState: SharedAudioState | null = null;

function closeAudioContextQuietly(context: AudioContext | null | undefined): Promise<void> {
  if (!context || context.state === 'closed' || typeof context.close !== 'function') {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() => context.close())
    .catch(() => undefined);
}

function suspendAudioContextQuietly(context: AudioContext | null | undefined): Promise<void> {
  if (!context || context.state !== 'running' || typeof context.suspend !== 'function') {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() => context.suspend())
    .catch(() => undefined);
}

export async function prewarmVoiceInputAudio(
  workletUrl: string,
  options?: { timeoutMs?: number },
): Promise<SharedAudioState> {
  if (
    sharedState &&
    sharedState.workletUrl === workletUrl &&
    sharedState.context.state !== 'closed'
  ) {
    const existing = sharedState;
    await existing.workletReady;
    return existing;
  }

  if (sharedState) {
    const previous = sharedState;
    sharedState = null;
    void closeAudioContextQuietly(previous.context);
  }

  const context = new AudioContext();
  const entry: SharedAudioState = {
    context,
    workletReady: Promise.resolve(),
    workletUrl,
  };
  entry.workletReady = loadAudioWorkletModule(context, workletUrl, options?.timeoutMs)
    .then(() => suspendAudioContextQuietly(context))
    .catch((error) => {
      if (sharedState === entry) {
        sharedState = null;
      }
      void closeAudioContextQuietly(context);
      throw error;
    });

  sharedState = entry;
  await entry.workletReady;
  return entry;
}

export function getSharedVoiceInputAudio(): SharedAudioState | null {
  return sharedState;
}

/** Evict a failed graph without closing it underneath another active recorder. */
export function invalidateSharedVoiceInputAudio(context: AudioContext): void {
  if (sharedState?.context === context) sharedState = null;
}

export function disposeSharedVoiceInputAudio(): Promise<void> {
  const current = sharedState;
  sharedState = null;
  return closeAudioContextQuietly(current?.context);
}

export {
  AUDIO_WORKLET_LOAD_TIMEOUT_MS,
  AudioWorkletLoadTimeoutError,
  PCM16K_WORKLET_NAME,
  isAudioWorkletLoadTimeoutError,
  loadAudioWorkletModule,
};
