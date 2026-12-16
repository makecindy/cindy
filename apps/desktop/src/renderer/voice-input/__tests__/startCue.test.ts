import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function audioContext(state = 'running') {
  const frequency = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  const gainParameter = {
    setValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    setValueCurveAtTime: vi.fn(),
  };
  const oscillator = {
    type: '',
    frequency,
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as (() => void) | null,
  };
  const gain = { gain: gainParameter, connect: vi.fn(), disconnect: vi.fn() };
  const context = {
    state,
    currentTime: 0,
    destination: {},
    createOscillator: () => oscillator,
    createGain: () => gain,
    resume: vi.fn(() => new Promise<void>(() => {})),
  };
  vi.stubGlobal(
    'AudioContext',
    vi.fn(function () {
      return context;
    }),
  );
  return { oscillator, gain, context };
}

describe('ready cue completion for system mute', () => {
  it('settles after playback ends and disconnects its audio nodes', async () => {
    const { oscillator, gain } = audioContext();
    const { playVoiceInputStartCue } = await import('../startCue');
    const done = vi.fn();
    const playback = playVoiceInputStartCue().then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    oscillator.onended?.();
    await playback;
    expect(done).toHaveBeenCalledOnce();
    expect(oscillator.disconnect).toHaveBeenCalledOnce();
    expect(gain.disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('plays a lower start note that fades in and out within the original duration', async () => {
    const { oscillator, gain } = audioContext();
    const { playVoiceInputStartCue } = await import('../startCue');
    const playback = playVoiceInputStartCue();

    expect(gain.gain.setValueCurveAtTime).toHaveBeenCalledOnce();
    const [[curve, start, duration]] = gain.gain.setValueCurveAtTime.mock.calls;
    expect(duration).toBe(0.11);
    expect(curve[0]).toBe(0);
    expect(curve.at(-1)).toBe(0);
    expect(Math.max(...curve)).toBeCloseTo(0.12248, 5);
    expect(curve.indexOf(Math.max(...curve)) / (curve.length - 1)).toBe(0.25);
    expect(gain.gain.exponentialRampToValueAtTime).not.toHaveBeenCalled();
    const pitchRatio = 2 ** (-3 / 12);
    expect(oscillator.frequency.setValueAtTime).toHaveBeenCalledWith(880 * pitchRatio, start);
    expect(oscillator.frequency.exponentialRampToValueAtTime).toHaveBeenCalledWith(
      987.77 * pitchRatio,
      start + 0.032,
    );
    expect(oscillator.stop).toHaveBeenCalledWith(start + 0.11);
    oscillator.onended?.();
    await playback;
  });

  it('bounds a suspended context and cancels the sound so it cannot play late', async () => {
    const { oscillator } = audioContext('suspended');
    const { playVoiceInputStartCue } = await import('../startCue');
    const playback = playVoiceInputStartCue();
    await vi.advanceTimersByTimeAsync(310);
    await playback;
    expect(oscillator.stop).toHaveBeenLastCalledWith();
    expect(oscillator.disconnect).toHaveBeenCalledOnce();
    expect(oscillator.onended).toBeNull();
  });

  it('does not prevent muting when playback is unavailable', async () => {
    vi.stubGlobal(
      'AudioContext',
      vi.fn(function () {
        throw new Error('unavailable');
      }),
    );
    const { playVoiceInputStartCue } = await import('../startCue');
    await expect(playVoiceInputStartCue()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('keeps the original voice call connect cue', async () => {
  const { oscillator, gain } = audioContext();
  const { playVoiceCallConnectCue } = await import('../startCue');
  const playback = playVoiceCallConnectCue();

  expect(gain.gain.setValueCurveAtTime).not.toHaveBeenCalled();
  expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.18, 0.005 + 0.008);
  oscillator.onended?.();
  await playback;
});

it('softens both end notes while preserving their timing', async () => {
  const { gain } = audioContext();
  const { playVoiceInputEndCue } = await import('../startCue');
  playVoiceInputEndCue();

  const [[firstCurve, firstStart, firstDuration], [secondCurve, secondStart, secondDuration]] =
    gain.gain.setValueCurveAtTime.mock.calls;
  expect(secondCurve).toEqual(firstCurve);
  expect(firstStart).toBeCloseTo(0.005);
  expect(secondStart - firstStart).toBeCloseTo(0.14);
  expect(firstDuration).toBe(0.012);
  expect(secondDuration).toBe(firstDuration);
  expect(firstCurve[0]).toBe(0);
  expect(Math.max(...firstCurve)).toBeCloseTo(0.0905, 3);
  expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledTimes(4);
  expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(
    0.065 * 10 ** (-5 / 20),
    firstStart + 0.04,
  );
});
