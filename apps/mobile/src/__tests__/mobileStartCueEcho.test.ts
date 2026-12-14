import { expect, it } from 'vitest';
import { createMobileStartCueEchoFilter } from '@/session/mobileStartCueEcho';

it('attenuates the cue sweep while keeping overlapping speech-band samples and exact frame length', () => {
  const rate = 16_000;
  const startedAt = 1000;
  const count = 1760;
  const trace = { capturedAt: startedAt, convertedAt: startedAt, sampleRate: rate, chunkIndex: 0, durationMs: 110 };
  let phase = 0;
  const cue = Int16Array.from({ length: count }, (_, index) => {
    const frequency = 880 * (987.77 / 880) ** Math.min(1, index / 512);
    const time = index / rate;
    const gain = time < .008 ? .0001 * (.18 / .0001) ** (time / .008)
      : time < .04 ? .18 * (.065 / .18) ** ((time - .008) / .032)
      : .065 * (.0001 / .065) ** ((time - .04) / .07);
    phase += 2 * Math.PI * frequency / rate;
    return Math.sin(phase) * gain * 32767;
  });
  const voice = Int16Array.from(cue, (_, index) => 1200 * Math.sin(2 * Math.PI * 280 * index / rate));
  const mixed = Int16Array.from(cue, (sample, index) => sample + voice[index]);
  const filteredCue = createMobileStartCueEchoFilter(startedAt)(cue.buffer, trace)!;
  const filteredMixed = createMobileStartCueEchoFilter(startedAt)(mixed.buffer, trace)!;
  const rms = (buffer: ArrayBuffer) => Math.sqrt(new Int16Array(buffer).reduce((sum, sample) => sum + sample ** 2, 0) / count);
  expect(filteredCue.trace.startCueEchoWindow).toBe(true);
  expect(rms(filteredCue.pcm16)).toBeLessThan(rms(cue.buffer) * 0.06);
  expect(filteredMixed.trace.startCueEchoWindow).toBeUndefined();
  expect(filteredMixed.pcm16.byteLength).toBe(mixed.byteLength);
  expect(rms(filteredMixed.pcm16)).toBeGreaterThan(rms(voice.buffer) * 0.8);
  expect(createMobileStartCueEchoFilter(startedAt)(mixed.buffer, { ...trace, capturedAt: startedAt + 650 })).toBeUndefined();
});
