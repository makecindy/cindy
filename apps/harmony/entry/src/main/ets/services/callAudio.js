import audio from '@ohos.multimedia.audio';
import access from '@ohos.abilityAccessCtrl';
import util from '@ohos.util';

const PLAYBACK_LEVEL_INTERVAL_MS = 50;
const PCM16_MONO_BYTES_PER_SAMPLE = 2;

function playbackLevel(buffer, byteOffset, byteLength) {
  const samples = new Int16Array(buffer, byteOffset, byteLength / 2);
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  return Math.min(1, (3.5 / 32768) * Math.sqrt(energy / samples.length));
}

export async function callPermission(context) {
  const result = await access.createAtManager().requestPermissionsFromUser(context, ['ohos.permission.MICROPHONE']);
  return result.authResults?.[0] === 0 ? 'granted' : 'denied';
}

export async function callAudio(options) {
  let microphone,
    speaker,
    closed = false,
    muted = false,
    buffered = 0,
    playId = null,
    played = 0,
    lastLevelMs = 0,
    pendingFinish = null,
    chunkIndex = 0;
  const queue = [],
    base64 = new util.Base64Helper();
  const stream = (samplingRate) => ({
    samplingRate,
    channels: 1,
    sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
    encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW,
  });
  const stop = async () => {
    if (closed) return;
    closed = true;
    pendingFinish = null;
    queue.length = 0;
    buffered = 0;
    await Promise.all(
      [microphone, speaker].map(async (device) => {
        if (!device) return;
        try {
          await device.stop();
        } catch {
        } finally {
          await device.release().catch(() => {});
        }
      }),
    );
  };
  try {
    microphone = await audio.createAudioCapturer({
      streamInfo: stream(options.sampleRate),
      capturerInfo: {
        source: audio.SourceType.SOURCE_TYPE_VOICE_COMMUNICATION,
        capturerFlags: 0,
      },
    });
    speaker = await audio.createAudioRenderer({
      streamInfo: stream(options.playbackSampleRate),
      rendererInfo: {
        usage: audio.StreamUsage.STREAM_USAGE_VOICE_COMMUNICATION,
        rendererFlags: 0,
      },
    });
    if (!options.canStart()) {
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
    microphone.on('audioInterrupt', (event) => {
      if (!closed && event.eventType === audio.InterruptType.INTERRUPT_TYPE_BEGIN)
        options.onError(Error('AUDIO_INTERRUPTED'));
    });
    speaker.on('writeData', (buffer) => {
      const dest = new Uint8Array(buffer);
      dest.fill(0);
      if (pendingFinish) {
        const receipt = pendingFinish;
        pendingFinish = null;
        options.onPlaybackFinished(receipt);
      }
      let offset = 0;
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
    await microphone.start();
    if (!options.canStart()) throw Error('CALL_CANCELLED');
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    stop,
    setCaptureMuted: async (value) => {
      muted = value;
    },
    playCue: async () => {},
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
      queue.length = 0;
      buffered = 0;
      played = 0;
      playId = null;
      if (!closed) await speaker.flush().catch(() => {});
      return receipt;
    },
  };
}
