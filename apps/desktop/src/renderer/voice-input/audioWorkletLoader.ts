export const AUDIO_WORKLET_LOAD_TIMEOUT_MS = 2_000;

export class AudioWorkletLoadTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`AudioWorklet module load timed out after ${timeoutMs}ms.`);
    this.name = 'AudioWorkletLoadTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export function isAudioWorkletLoadTimeoutError(error: unknown): boolean {
  if (error instanceof AudioWorkletLoadTimeoutError) return true;
  if (!error || typeof error !== 'object') return false;
  return (error as { name?: unknown }).name === 'AudioWorkletLoadTimeoutError';
}

export function loadAudioWorkletModule(
  context: AudioContext,
  workletUrl: string,
  timeoutMs = AUDIO_WORKLET_LOAD_TIMEOUT_MS,
): Promise<void> {
  if (!context.audioWorklet || typeof context.audioWorklet.addModule !== 'function') {
    return Promise.reject(new Error('AudioWorklet is unavailable on AudioContext.'));
  }
  const addModulePromise = context.audioWorklet.addModule(workletUrl);
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
    return addModulePromise;
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timerId = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      void addModulePromise.catch(() => undefined);
      reject(new AudioWorkletLoadTimeoutError(timeoutMs));
    }, timeoutMs);

    addModulePromise.then(
      () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timerId);
        resolve();
      },
      (error) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timerId);
        reject(error);
      },
    );
  });
}
