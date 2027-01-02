import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import { subscribeRemoteVoiceCallEvent } from '@/device-link/DeviceLinkContext';
import { decodeBase64ToArrayBuffer } from '@/session/mobileRealtimeAudio';
import { buildWav } from '@/session/mobileVoiceCue';

const MAX_CLIP_BYTES = 8 * 1024 * 1024;

export interface RemoteVoiceClip {
  data: Int16Array;
  rate: number;
}

export interface CancellableVoiceTask<T> {
  promise: Promise<T>;
  cancel(): void;
}

export function receiveRemoteVoiceClip({ callId, deviceId, itemId, request, timeoutMs }: {
  callId: string;
  deviceId: string;
  itemId: string;
  request(): Promise<unknown>;
  timeoutMs: number;
}): CancellableVoiceTask<RemoteVoiceClip> {
  let cancel = () => {};
  const promise = new Promise<RemoteVoiceClip>((resolve, reject) => {
    let seq = 0;
    let length = 0;
    let settled = false;
    const chunks: Uint8Array[] = [];
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      finish();
    };
    const fail = (reason: unknown) => settle(() => reject(reason));
    const timer = setTimeout(() => fail(new Error('audio_timeout')), timeoutMs);
    const unsubscribe = subscribeRemoteVoiceCallEvent((peer, payload) => {
      if (settled || peer !== deviceId || payload.callId !== callId) return;
      const frame = payload.event;
      if (frame.type === 'ended' || frame.type === 'error') return fail(new Error('call_ended'));
      if (frame.type !== 'realtime-audio-chunk' || frame.itemId !== itemId) return;
      if (frame.seq !== seq++) return fail(new Error('audio_interrupted'));
      const chunk = new Uint8Array(decodeBase64ToArrayBuffer(frame.pcmBase64));
      length += chunk.length;
      if (length > MAX_CLIP_BYTES) return fail(new Error('invalid_audio'));
      chunks.push(chunk);
      if (!frame.done) return;
      if (!length) return fail(new Error('empty_audio'));
      if (length % 2) return fail(new Error('invalid_audio'));
      const data = new Uint8Array(length);
      let offset = 0;
      for (const part of chunks) { data.set(part, offset); offset += part.length; }
      settle(() => resolve({ data: new Int16Array(data.buffer), rate: frame.sampleRate }));
    });
    cancel = () => fail(new Error('cancelled'));
    void request().catch(fail);
  });
  return { promise, cancel: () => cancel() };
}

export function playRemoteVoiceClip(
  clip: RemoteVoiceClip,
  name: string,
  { playsWhenMuted = false, onStarted }: { playsWhenMuted?: boolean; onStarted?(): void } = {},
): CancellableVoiceTask<void> {
  let cancelled = false;
  let stop = () => { cancelled = true; };
  const play = async () => {
    const file = new File(Paths.cache, `cindy-${name}.wav`);
    try {
      await file.write(buildWav(clip.data, clip.rate));
      if (cancelled) return;
      if (playsWhenMuted) {
        await setAudioModeAsync({ playsInSilentMode: true, interruptionMode: 'duckOthers' }).catch(() => undefined);
        if (cancelled) return;
      }
      const player = createAudioPlayer(file.uri);
      await new Promise<void>((resolve, reject) => {
        let released = false;
        const release = (finish: () => void) => {
          if (released) return;
          released = true;
          clearTimeout(timer);
          subscription.remove();
          player.release();
          finish();
        };
        const subscription = player.addListener('playbackStatusUpdate', (status) => {
          if (status.didJustFinish) release(resolve);
        });
        const timer = setTimeout(
          () => release(() => reject(new Error('playback_timeout'))),
          15_000 + clip.data.length * 1_000 / clip.rate,
        );
        stop = () => release(resolve);
        player.play();
        onStarted?.();
      });
    } finally {
      if (playsWhenMuted) {
        await setAudioModeAsync({ playsInSilentMode: false, interruptionMode: 'doNotMix' }).catch(() => undefined);
      }
      if (file.exists) await file.delete();
    }
  };
  return { promise: play(), cancel: () => stop() };
}
