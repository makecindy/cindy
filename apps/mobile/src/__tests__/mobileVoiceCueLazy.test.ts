import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as voiceInputCore from '@cindy/voice-input-core';

type FakePlayer = { uri: string };

const players = vi.hoisted(() => [] as FakePlayer[]);
vi.mock('@/session/mobileRealtimeAudio', () => ({ requestNativeDictationEndCue: () => false }));
vi.mock('expo-audio', () => ({
  createAudioPlayer: (uri: string) => {
    const player: FakePlayer = { uri };
    players.push(player);
    return {
      play: () => {},
      release: () => {},
      addListener: () => ({ remove: () => {} }),
    };
  },
}));

type CueModule = typeof import('@/session/mobileVoiceCue');

const eagerAttackGain = voiceInputCore.voiceInputEndCueAttackGain;
let attackGain: MockInstance<typeof voiceInputCore.voiceInputEndCueAttackGain>;
let cue: CueModule;
let attackCallsAtImport = 0;

beforeAll(async () => {
  attackGain = vi.spyOn(voiceInputCore, 'voiceInputEndCueAttackGain');
  cue = await import('@/session/mobileVoiceCue');
  attackCallsAtImport = attackGain.mock.calls.length;
});

afterAll(() => {
  attackGain.mockRestore();
});

function eagerEndCueDataUri(): string {
  const sampleRate = 44_100;
  const notes = cue.MOBILE_VOICE_END_CUES;
  const duration =
    notes.reduce((max, note) => Math.max(max, (note.delay ?? 0) + note.duration), 0) + 0.025;
  const samples = new Int16Array(Math.max(1, Math.ceil(duration * sampleRate)));
  for (const note of notes) {
    const startSample = Math.max(0, Math.floor((note.delay ?? 0) * sampleRate));
    const durationSamples = Math.max(1, Math.floor(note.duration * sampleRate));
    const rampSamples = Math.max(1, Math.floor(note.rampAt * sampleRate));
    let phase = 0;
    for (let i = 0; i < durationSamples && startSample + i < samples.length; i += 1) {
      const frequency =
        note.fromFrequency * ((note.toFrequency / note.fromFrequency) ** Math.min(1, i / rampSamples));
      const time = i / sampleRate;
      const envelope =
        time < voiceInputCore.VOICE_INPUT_END_CUE_ATTACK_SECONDS
          ? eagerAttackGain(note, time)
          : cue.mobileVoiceCueGain(note, time) * voiceInputCore.VOICE_INPUT_END_CUE_GAIN_SCALE;
      phase += (2 * Math.PI * frequency) / sampleRate;
      const next = samples[startSample + i] + Math.round(Math.sin(phase) * envelope * 32767);
      samples[startSample + i] = Math.max(-32768, Math.min(32767, next));
    }
  }
  return `data:audio/wav;base64,${Buffer.from(cue.buildWav(samples)).toString('base64')}`;
}

describe('lazy mobile voice end cue', () => {
  it('does not synthesise the end cue when the module is imported', () => {
    expect(attackCallsAtImport).toBe(0);
  });

  it('synthesises the end cue once on the first play and reuses it afterwards', () => {
    vi.useFakeTimers();
    try {
      const callsBeforeFirstPlay = attackGain.mock.calls.length;
      cue.playMobileVoiceInputEndCue();
      const callsAfterFirstPlay = attackGain.mock.calls.length;
      expect(callsAfterFirstPlay).toBeGreaterThan(callsBeforeFirstPlay);
      const firstUri = players.at(-1)!.uri;
      cue.playMobileVoiceInputEndCue();
      expect(players.at(-1)!.uri).toBe(firstUri);
      expect(attackGain.mock.calls.length).toBe(callsAfterFirstPlay);
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays exactly the bytes the eager build produced', () => {
    vi.useFakeTimers();
    try {
      cue.playMobileVoiceInputEndCue();
      expect(players.at(-1)!.uri).toBe(eagerEndCueDataUri());
    } finally {
      vi.useRealTimers();
    }
  });
});
