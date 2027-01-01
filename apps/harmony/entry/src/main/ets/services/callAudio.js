import audio from '@ohos.multimedia.audio';
import util from '@ohos.util';
import { isAudioInterruption, requestMicrophonePermission } from './audioAccess';

const PLAYBACK_LEVEL_INTERVAL_MS = 50;
const PCM16_MONO_BYTES_PER_SAMPLE = 2;

function interactionCue(kind, rate) {
  const ending = kind === 'disconnect';
  const pcm = new Int16Array(Math.ceil(rate * (ending ? 0.28 : 0.12)));
  const pulse = (delay, from, to, duration) => {
    let phase = 0;
    const start = Math.round(rate * delay);
    for (let i = 0; i < Math.round(rate * duration); i++) {
      const t = i / rate;
      phase += 2 * Math.PI * (from + (to - from) * Math.min(1, t / 0.032)) / rate;
      const gain = Math.min(1, t / 0.008) * Math.exp(-23 * t) * Math.min(1, (duration - t) / 0.016);
      pcm[start + i] = Math.round(6300 * gain * Math.sin(phase));
    }
  };
  if (ending) {
    pulse(0, 740, 659.25, 0.11);
    pulse(0.14, 587.33, 523.25, 0.13);
  } else pulse(0, 880, 987.77, 0.11);
  return new Uint8Array(pcm.buffer);
}

function playbackLevel(buffer, byteOffset, byteLength) {
  const samples = new Int16Array(buffer, byteOffset, byteLength / 2);
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  return Math.min(1, (3.5 / 32768) * Math.sqrt(energy / samples.length));
}

export function callPermission(context, shouldContinue) {
  return requestMicrophonePermission(context, shouldContinue);
}

export async function callAudio(options) {
  const initialCapture = options.captureState?.();
  let microphone,
    speaker,
    closed = false,
    micInterrupted = false,
    speakerInterrupted = false,
    muted = initialCapture?.muted === true,
    buffered = 0,
    playId = null,
    played = 0,
    lastLevelMs = 0,
    pendingFinish = null,
    chunkIndex = 0,
    cue;
  const queue = [],
    base64 = new util.Base64Helper();
  const stream = (samplingRate) => ({
    samplingRate,
    channels: 1,
    sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
    encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW,
  });
  const deviceCleanups = new WeakMap();
  const isCancelled = () => closed || options.signal?.aborted === true || !options.canStart();
  const releaseDevice = (device, events) => {
    if (!device) return Promise.resolve();
    const existing = deviceCleanups.get(device);
    if (existing) return existing;
    const cleanup = (async () => {
      for (const event of events) {
        try {
          device.off?.(event);
        } catch {}
      }
      try {
        await device.stop();
      } catch {
      } finally {
        try {
          await device.release();
        } catch {}
      }
    })();
    deviceCleanups.set(device, cleanup);
    return cleanup;
  };
  let detachAbort = () => {};
  const stop = async () => {
    closed = true;
    detachAbort();
    cue = undefined;
    pendingFinish = null;
    queue.length = 0;
    buffered = 0;
    await Promise.all([
      releaseDevice(microphone, ['readData', 'audioInterrupt']),
      releaseDevice(speaker, ['writeData', 'audioInterrupt']),
    ]);
  };
  const onAbort = () => {
    void stop();
  };
  if (options.signal) {
    options.signal.addEventListener?.('abort', onAbort, { once: true });
    detachAbort = () => {
      try {
        options.signal.removeEventListener?.('abort', onAbort);
      } catch {}
    };
  }
  try {
    if (isCancelled()) throw Error('CALL_CANCELLED');
    microphone = await audio.createAudioCapturer({
      streamInfo: stream(options.sampleRate),
      capturerInfo: {
        source: audio.SourceType.SOURCE_TYPE_VOICE_COMMUNICATION,
        capturerFlags: 0,
      },
    });
    if (isCancelled()) throw Error('CALL_CANCELLED');
    speaker = await audio.createAudioRenderer({
      streamInfo: stream(options.playbackSampleRate),
      rendererInfo: {
        usage: audio.StreamUsage.STREAM_USAGE_VOICE_COMMUNICATION,
        rendererFlags: 0,
      },
    });
    if (isCancelled()) {
      throw Error('CALL_CANCELLED');
    }
    microphone.on('readData', (pcm) => {
      if (closed || muted || !options.canStart()) return;
      const deliveredAt = Date.now();
      options.onChunk({
        pcm16: pcm.slice(0),
        trace: {
          capturedAt: deliveredAt,
          convertedAt: deliveredAt,
          chunkIndex: chunkIndex++,
          sampleRate: options.sampleRate,
          durationMs: (pcm.byteLength * 1000) / (options.sampleRate * PCM16_MONO_BYTES_PER_SAMPLE),
        },
        timestampSource: 'delivery',
      });
    });
    const handleMicInterrupt = (event) => {
      if (closed || micInterrupted || speakerInterrupted || !isAudioInterruption(audio, event)) return;
      micInterrupted = true;
      options.onError?.(Error('AUDIO_INTERRUPTED'), { canRetry: true, playbackFailed: false });
    };
    const handleSpeakerInterrupt = (event) => {
      if (closed || speakerInterrupted || !isAudioInterruption(audio, event)) return;
      speakerInterrupted = true;
      options.onError?.(Error('AUDIO_INTERRUPTED'), { canRetry: true, playbackFailed: true });
    };
    microphone.on('audioInterrupt', handleMicInterrupt);
    speaker.on('audioInterrupt', handleSpeakerInterrupt);
    speaker.on('writeData', (buffer) => {
      const dest = new Uint8Array(buffer);
      dest.fill(0);
      if (pendingFinish) {
        const receipt = pendingFinish;
        pendingFinish = null;
        options.onPlaybackFinished(receipt);
      }
      let offset = 0;
      if (!closed && cue) {
        offset = Math.min(cue.length, dest.length);
        dest.set(cue.subarray(0, offset));
        cue = offset === cue.length ? undefined : cue.subarray(offset);
      }
      while (!closed && queue.length && offset < dest.length) {
        const first = queue[0];
        if (playId !== first.id) {
          playId = first.id;
          played = 0;
          lastLevelMs = 0;
        }
        const n = Math.min(dest.length - offset, first.data.length - first.pos);
        dest.set(first.data.subarray(first.pos, first.pos + n), offset);
        first.pos += n;
        offset += n;
        buffered -= n;
        played += (n * 500) / options.playbackSampleRate;
        if (n > 0 && (lastLevelMs === 0 || played - lastLevelMs >= PLAYBACK_LEVEL_INTERVAL_MS)) {
          lastLevelMs = played;
          options.onPlaybackLevel({ itemId: playId, level: playbackLevel(buffer, offset - n, n), playedMs: Math.round(played) });
        }
        if (first.pos === first.data.length) {
          queue.shift();
          if (first.done) {
            const receipt = { itemId: playId, playedMs: Math.round(played) };
            if (offset > 0 && (offset === dest.length || queue.length === 0)) pendingFinish = receipt;
            else options.onPlaybackFinished(receipt);
          }
        }
      }
      return audio.AudioDataCallbackResult.VALID;
    });
    await speaker.start();
    if (isCancelled()) throw Error('CALL_CANCELLED');
    await microphone.start();
    if (isCancelled()) throw Error('CALL_CANCELLED');
  } catch (error) {
    await stop();
    throw error;
  } finally {
    detachAbort();
  }
  return {
    captureRound: initialCapture?.round,
    stop,
    setCaptureMuted: async (value) => {
      muted = value;
    },
    async playCue(kind) {
      if (!closed && options.canStart()) cue = interactionCue(kind, options.playbackSampleRate);
    },
    async enqueuePlayback(id, encoded, rate, done) {
      if (closed || rate !== options.playbackSampleRate) return false;
      const data = encoded ? base64.decodeSync(encoded) : new Uint8Array(0);
      if (data.byteLength % 2 || buffered + data.length > options.playbackSampleRate * 2 * 15) return false;
      buffered += data.length;
      queue.push({ id, data, pos: 0, done });
      return true;
    },
    async stopPlayback() {
      const receipt = { itemId: playId, playedMs: Math.round(played) };
      pendingFinish = null;
      cue = undefined;
      queue.length = 0;
      buffered = 0;
      played = 0;
      playId = null;
      if (!closed) await speaker.flush().catch(() => {});
      return receipt;
    },
  };
}
