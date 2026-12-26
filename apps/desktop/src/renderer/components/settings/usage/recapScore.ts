import type { RecapTheme } from './recapThemes';

const tones = {
  story: [38, 35, 31, 33, 35, 31, 33, 38, 35, 38],
  pulse: [33, 29, 36, 31, 33],
  prism: [42, 38, 35, 37, 42],
  lanterns: [38, 33, 35, 31, 38],
  mountains: [38, 35, 31, 33, 38],
  train: [33, 38, 35, 40, 33],
  orbit: [36, 32, 39, 34, 36],
  vinyl: [41, 38, 34, 36, 41],
};

export function renderScore(theme: RecapTheme, duration: number) {
  const rate = 48000;
  const ctx = new OfflineAudioContext(2, Math.round(duration * rate), rate);
  const bus = ctx.createGain();
  bus.gain.setValueAtTime(0.78, 0);
  bus.gain.setValueAtTime(0.78, duration - 1.45);
  bus.gain.linearRampToValueAtTime(0, duration);
  bus.connect(ctx.destination);
  const hz = (n: number) => 440 * 2 ** ((n - 69) / 12);
  function voice(
    t: number,
    pitch: number,
    volume: number,
    attack: number,
    length: number,
    pan: number,
    type: OscillatorType = 'sine',
    drop = false,
  ) {
    const osc = ctx.createOscillator(),
      envelope = ctx.createGain(),
      stereo = ctx.createStereoPanner();
    stereo.pan.value = pan;
    osc.type = type;
    osc.frequency.setValueAtTime(hz(pitch), t);
    if (drop) osc.frequency.exponentialRampToValueAtTime(49, t + 0.075);
    envelope.gain.setValueAtTime(0, t);
    envelope.gain.linearRampToValueAtTime(volume, t + attack);
    envelope.gain.exponentialRampToValueAtTime(0.0001, t + length);
    osc.connect(envelope).connect(stereo).connect(bus);
    osc.start(t);
    osc.stop(t + length);
  }
  const pulse = theme === 'story' || theme === 'pulse' || theme === 'vinyl' || theme === 'train';
  const notes =
    theme === 'lanterns'
      ? [24, 31, 26, 33, 31, 19, 26, 21]
      : theme === 'prism'
        ? [31, 35, 40, 38, 31, 35, 26, 28]
        : theme === 'pulse'
          ? [12, 12, 19, 24, 12, 19, 24, 26]
          : theme === 'orbit'
            ? [12, 19, 24, 26, 31, 26, 19, 24]
            : [12, 19, 24, 28, 26, 24, 19, 28];
  const roots = tones[theme];
  const bars = Array.from({ length: Math.ceil(duration / 4) }, (_, i) => roots[i % roots.length]);
  for (const [i, root] of bars.entries()) {
    const at = 4 * i;
    const third =
      theme === 'train'
        ? i === 0 || i === 1 || i === 3 || i === 4
        : i === 1 || (theme === 'orbit' && i % 4 === 0);
    const chord = (interval: number) => root + interval - (third && interval === 28 ? 1 : 0);
    for (const [index, interval] of [0, 7, 28, 19].entries()) {
      voice(at, chord(interval), index === 0 ? 0.154 : 0.056, 0.32, 6.5, index * 0.24 - 0.31);
    }
    for (let j = 0; j < (i === bars.length - 1 ? 4 : 8); j++) {
      if (theme === 'lanterns' && (j === 1 || j === 5 || j === 7)) continue;
      const time = at + j * 0.5 + (j % 2 === 1 && theme === 'vinyl' ? 0.068 : 0);
      const note = chord(notes[j]);
      const level = j % 2 ? 0.067 : 0.102;
      voice(
        time,
        note,
        level,
        0.009,
        theme === 'orbit' ? 2.8 : 1.88,
        0.21,
        theme === 'vinyl' ? 'triangle' : 'sine',
      );
      voice(time, note + 12, level * 0.34, 0.005, 0.78, -0.27);
      voice(time + 0.372, note, level * 0.27, 0.014, 2.08, -0.55);
      if (theme === 'pulse') {
        for (let k = 0; k < 4; k++)
          voice(time + k * 0.125, root + (k === 3 ? 12 : 0), 0.085, 0.009, 0.13, -0.1, 'triangle');
        voice(time + 0.25, root + 24, 0.09, 0.008, 0.21, 0.2, 'triangle');
      }
      if (pulse) {
        voice(time, 49, theme === 'vinyl' ? 0.185 : 0.098, 0.005, 0.31, 0, 'sine', true);
        voice(time + 0.24, 99, 0.009, 0.002, 0.08, 0.45, 'triangle');
        voice(time + 0.24, 105, 0.007, 0.002, 0.11, 0.31);
        if (j % 2 === 0) voice(time + 0.12, root, 0.091, 0.018, 0.62, 0, 'triangle');
      }
    }
    for (const [j, n] of [31, 33, 31, 26, 24].entries()) {
      if (theme === 'lanterns' && (j === 1 || j === 5 || j === 7)) continue;
      const time = at + [0.04, 0.84, 1.53, 2.03, 3.03][j];
      if (i === bars.length - 1 && j > 2) break;
      const key = i === bars.length - 1 ? root + [24, 31, 36][j] : root + n;
      voice(time, key, 0.091, 0.025, 2.32, -0.11);
      voice(time, key + 12, 0.019, 0.007, 0.89, 0.13);
    }
  }
  return ctx.startRendering();
}
