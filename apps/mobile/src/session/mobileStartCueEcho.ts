import type { AudioTrace } from '@cindy/voice-input-core';

const ECHO_WINDOW_MS = 650;
const FADE_OUT_MS = 20;
const CUE_BAND_CENTER_HZ = 932;
const NOTCH_Q = 1.4;
const NOTCH_SECTIONS = 4;

function createNotch(sampleRate: number) {
  const omega = 2 * Math.PI * CUE_BAND_CENTER_HZ / sampleRate;
  const alpha = Math.sin(omega) / (2 * NOTCH_Q);
  const scale = 1 / (1 + alpha);
  const b1 = -2 * Math.cos(omega) * scale;
  const a2 = (1 - alpha) * scale;
  let z1 = 0;
  let z2 = 0;
  return (sample: number): number => {
    const output = sample * scale + z1;
    z1 = b1 * (sample - output) + z2;
    z2 = sample * scale - a2 * output;
    return output;
  };
}

export function createMobileStartCueEchoFilter(startedAt: number) {
  let sampleRate = 0;
  let sections: ReturnType<typeof createNotch>[] = [];
  return (pcm16: ArrayBuffer, trace: AudioTrace): { pcm16: ArrayBuffer; trace: AudioTrace } | undefined => {
    if (trace.capturedAt + trace.durationMs <= startedAt || trace.capturedAt >= startedAt + ECHO_WINDOW_MS) return;
    const rate = trace.sampleRate;
    if (!rate || rate < 8_000 || rate > 192_000 || pcm16.byteLength % 2 !== 0) return;
    if (rate !== sampleRate) {
      sampleRate = rate;
      sections = Array.from({ length: NOTCH_SECTIONS }, () => createNotch(rate));
    }
    const input = new Int16Array(pcm16);
    const output = new Int16Array(input);
    const first = Math.min(input.length, Math.max(0, Math.ceil((startedAt - trace.capturedAt) * rate / 1000)));
    const limit = Math.min(input.length, Math.max(0, Math.ceil((startedAt + ECHO_WINDOW_MS - trace.capturedAt) * rate / 1000)));
    let sourceEnergy = 0;
    let remainingEnergy = 0;
    for (let index = first; index < limit; index++) {
      const source = input[index];
      let sample = source;
      for (const notch of sections) sample = notch(sample);
      const remainingMs = startedAt + ECHO_WINDOW_MS - (trace.capturedAt + index * 1000 / rate);
      const wet = Math.min(1, remainingMs / FADE_OUT_MS);
      output[index] = Math.round(Math.max(-32768, Math.min(32767, source + wet * (sample - source))));
      sourceEnergy += source * source;
      remainingEnergy += sample * sample;
    }
    const echoDominated = first === 0 && limit === input.length && remainingEnergy < sourceEnergy / 4 && remainingEnergy < 200 ** 2 * limit;
    return {
      pcm16: output.buffer,
      trace: echoDominated ? { ...trace, startCueEchoWindow: true } : trace,
    };
  };
}
