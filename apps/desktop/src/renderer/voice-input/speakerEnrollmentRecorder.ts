import { createVoiceInputAudioProfile } from './audioProfile';
import { WebMicAudioEngine } from './WebMicAudioEngine';
import { getVoiceInputWorkletUrl } from './workletUrl';

export type SpeakerEnrollmentClipOptions = {
  deviceId?: string;
  durationMs: number;
  onLevel?: (level: number) => void;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  stopSignal?: AbortSignal;
};

export class SpeakerEnrollmentNoAudioError extends Error {
  constructor() {
    super('microphone delivered no audio');
    this.name = 'SpeakerEnrollmentNoAudioError';
  }
}

const NO_AUDIO_GRACE_MS = 5_000;

export class SpeakerEnrollmentAbortedError extends Error {
  constructor() {
    super('speaker enrollment recording aborted');
    this.name = 'SpeakerEnrollmentAbortedError';
  }
}

export async function recordSpeakerEnrollmentClip(options: SpeakerEnrollmentClipOptions): Promise<ArrayBuffer> {
  if (options.signal?.aborted) throw new SpeakerEnrollmentAbortedError();
  if (options.stopSignal?.aborted) throw new SpeakerEnrollmentNoAudioError();
  const engine = new WebMicAudioEngine({
    workletUrl: getVoiceInputWorkletUrl(),
    deviceId: options.deviceId,
    ...createVoiceInputAudioProfile(false),
  });
  const chunks: Int16Array[] = [];
  let samples = 0;
  const targetSamples = Math.round((options.durationMs / 1000) * 16_000);
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let stoppedEarly = false;
  const onStop = (): void => {
    stoppedEarly = true;
    finish();
  };
  options.stopSignal?.addEventListener('abort', onStop, { once: true });

  engine.onPcm16k(({ pcm16k }) => {
    if (options.signal?.aborted || stoppedEarly || samples >= targetSamples) return;
    const chunk = new Int16Array(pcm16k.slice(0));
    chunks.push(chunk);
    samples += chunk.length;
    let peak = 0;
    for (let i = 0; i < chunk.length; i += 1) {
      const value = Math.abs(chunk[i]);
      if (value > peak) peak = value;
    }
    options.onLevel?.(peak / 32768);
    options.onProgress?.(Math.min(1, samples / targetSamples));
    if (samples >= targetSamples) finish();
  });

  const onAbort = (): void => finish();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  let stalled = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await engine.start();
    watchdog = setTimeout(() => {
      stalled = true;
      finish();
    }, options.durationMs + NO_AUDIO_GRACE_MS);
    await done;
  } finally {
    clearTimeout(watchdog);
    options.signal?.removeEventListener('abort', onAbort);
    options.stopSignal?.removeEventListener('abort', onStop);
    await engine.stop().catch(() => undefined);
  }
  if (options.signal?.aborted) throw new SpeakerEnrollmentAbortedError();
  if (samples === 0 || (stalled && !stoppedEarly && samples < targetSamples)) throw new SpeakerEnrollmentNoAudioError();

  const out = new Int16Array(Math.min(samples, targetSamples));
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.length, out.length - offset);
    if (take <= 0) break;
    out.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return out.buffer;
}
