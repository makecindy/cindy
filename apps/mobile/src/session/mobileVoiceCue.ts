import { createAudioPlayer } from 'expo-audio';
import { requestNativeDictationEndCue } from '@/session/mobileRealtimeAudio';
import {
  VOICE_INPUT_END_CUE_ATTACK_SECONDS,
  VOICE_INPUT_END_CUE_GAIN_SCALE,
  voiceInputEndCueAttackGain,
} from '@cindy/voice-input-core';

export type MobileVoiceCue = {
  fromFrequency: number;
  toFrequency: number;
  rampAt: number;
  duration: number;
  volume: number;
  bodyVolume: number;
  decayAt: number;
  attack: number;
  delay?: number;
};

const SAMPLE_RATE = 44_100;
const SILENCE_TAIL_SECONDS = 0.025;
const CUE_RELEASE_TIMEOUT_MS = 3_000;
const SILENT_GAIN = 0.0001;

export const MOBILE_VOICE_INTERACTION_NOTE: MobileVoiceCue = {
  fromFrequency: 880,
  toFrequency: 987.77,
  rampAt: 0.032,
  duration: 0.11,
  volume: 0.18,
  bodyVolume: 0.065,
  decayAt: 0.04,
  attack: 0.008,
};

const LOWER_PITCH_RATIO = 2 ** (-3 / 12);
export const MOBILE_VOICE_END_CUES: readonly MobileVoiceCue[] = [
  MOBILE_VOICE_INTERACTION_NOTE,
  {
    ...MOBILE_VOICE_INTERACTION_NOTE,
    fromFrequency: MOBILE_VOICE_INTERACTION_NOTE.fromFrequency * LOWER_PITCH_RATIO,
    toFrequency: MOBILE_VOICE_INTERACTION_NOTE.toFrequency * LOWER_PITCH_RATIO,
    delay: 0.14,
  },
];

let endCueWav: Uint8Array | undefined;
let endCueDataUri: string | undefined;

export function playMobileVoiceInputEndCue(): void {
  const wav = endCueWav ??= buildCueWav(MOBILE_VOICE_END_CUES);
  const playFallback = (): void => playCue(endCueDataUri ??= `data:audio/wav;base64,${encodeBase64(wav)}`);
  if (requestNativeDictationEndCue(wav, playFallback)) return;
  playFallback();
}

const playingCues = new Set<{ release(): void }>();

function playCue(uri: string): void {
  try {
    const player = createAudioPlayer(uri);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscription: { remove(): void } | undefined;
    const entry = {
      release() {
        if (!playingCues.delete(entry)) return;
        if (timer) clearTimeout(timer);
        subscription?.remove();
        try {
          player.release();
        } catch {
        }
      },
    };
    playingCues.add(entry);
    subscription = player.addListener('playbackStatusUpdate', (status) => {
      if (status.didJustFinish) entry.release();
    });
    timer = setTimeout(() => entry.release(), CUE_RELEASE_TIMEOUT_MS);
    player.play();
  } catch {
  }
}

function buildCueWav(cues: readonly MobileVoiceCue[]): Uint8Array {
  const duration = cues.reduce((max, cue) => Math.max(max, (cue.delay ?? 0) + cue.duration), 0)
    + SILENCE_TAIL_SECONDS;
  const sampleCount = Math.max(1, Math.ceil(duration * SAMPLE_RATE));
  const samples = new Int16Array(sampleCount);
  for (const cue of cues) {
    mixCue(samples, cue);
  }
  return buildWav(samples);
}

export function mobileVoiceCueGain(cue: MobileVoiceCue, t: number): number {
  const ramp = (from: number, to: number, start: number, end: number): number =>
    from * ((to / from) ** Math.min(1, Math.max(0, (t - start) / (end - start))));
  if (t < cue.attack) return ramp(SILENT_GAIN, cue.volume, 0, cue.attack);
  if (t < cue.decayAt) return ramp(cue.volume, cue.bodyVolume, cue.attack, cue.decayAt);
  return ramp(cue.bodyVolume, SILENT_GAIN, cue.decayAt, cue.duration);
}

function mixCue(samples: Int16Array, cue: MobileVoiceCue): void {
  const startSample = Math.max(0, Math.floor((cue.delay ?? 0) * SAMPLE_RATE));
  const durationSamples = Math.max(1, Math.floor(cue.duration * SAMPLE_RATE));
  const rampSamples = Math.max(1, Math.floor(cue.rampAt * SAMPLE_RATE));
  let phase = 0;

  for (let i = 0; i < durationSamples && startSample + i < samples.length; i += 1) {
    const frequencyProgress = Math.min(1, i / rampSamples);
    const frequency = cue.fromFrequency * ((cue.toFrequency / cue.fromFrequency) ** frequencyProgress);
    const time = i / SAMPLE_RATE;
    const envelope =
      time < VOICE_INPUT_END_CUE_ATTACK_SECONDS
        ? voiceInputEndCueAttackGain(cue, time)
        : mobileVoiceCueGain(cue, time) * VOICE_INPUT_END_CUE_GAIN_SCALE;
    phase += (2 * Math.PI * frequency) / SAMPLE_RATE;
    const next = samples[startSample + i] + Math.round(Math.sin(phase) * envelope * 32767);
    samples[startSample + i] = Math.max(-32768, Math.min(32767, next));
  }
}

export function buildWav(samples: Int16Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (const sample of samples) {
    view.setInt16(offset, sample, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

function writeAscii(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    view.setUint8(offset + i, value.charCodeAt(i));
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  if (typeof btoa === 'function') return btoa(binary);
  return encodeBase64Binary(binary);
}

function encodeBase64Binary(binary: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  for (let i = 0; i < binary.length; i += 3) {
    const byte1 = binary.charCodeAt(i);
    const byte2 = i + 1 < binary.length ? binary.charCodeAt(i + 1) : Number.NaN;
    const byte3 = i + 2 < binary.length ? binary.charCodeAt(i + 2) : Number.NaN;
    const triplet = (byte1 << 16)
      | ((Number.isNaN(byte2) ? 0 : byte2) << 8)
      | (Number.isNaN(byte3) ? 0 : byte3);
    output += alphabet[(triplet >> 18) & 0x3f];
    output += alphabet[(triplet >> 12) & 0x3f];
    output += Number.isNaN(byte2) ? '=' : alphabet[(triplet >> 6) & 0x3f];
    output += Number.isNaN(byte3) ? '=' : alphabet[triplet & 0x3f];
  }
  return output;
}
