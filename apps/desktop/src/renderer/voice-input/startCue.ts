import {
  VOICE_INPUT_END_CUE_ATTACK_SECONDS,
  VOICE_INPUT_END_CUE_GAIN_SCALE,
  voiceInputEndCueAttackGain,
} from '@cindy/voice-input-core';

let audioContext: AudioContext | null = null;

type VoiceInputCue = {
  fromFrequency: number;
  toFrequency: number;
  rampAt: number;
  duration: number;
  volume: number;
  bodyVolume: number;
  decayAt: number;
  delay?: number;
  attack?: number;
};

function getAudioContext(): AudioContext {
  if (!audioContext || audioContext.state === 'closed') {
    audioContext = new AudioContext();
  }
  return audioContext;
}

export function prepareVoiceInputCues(): void {
  try {
    getAudioContext();
  } catch {
  }
}

function playVoiceInputCue(cue: VoiceInputCue, kind?: 'start' | 'end'): Promise<void> {
  return new Promise((resolve) => {
    let oscillator: OscillatorNode | undefined;
    let gain: GainNode | undefined;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (oscillator) {
        oscillator.onended = null;
        try {
          oscillator.stop();
        } catch {
        }
        oscillator.disconnect();
      }
      gain?.disconnect();
      resolve();
    };
    const timer = setTimeout(finish, Math.ceil(((cue.delay ?? 0) + cue.duration) * 1000) + 200);
    try {
      const context = getAudioContext();
      const startedAt = context.currentTime + 0.005 + (cue.delay ?? 0);
      const endedAt = startedAt + cue.duration;
      oscillator = context.createOscillator();
      gain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(cue.fromFrequency, startedAt);
      oscillator.frequency.exponentialRampToValueAtTime(cue.toFrequency, startedAt + cue.rampAt);
      const attack = cue.attack ?? 0.01;
      if (kind === 'start') {
        gain.gain.setValueCurveAtTime(startCueGainCurve, startedAt, cue.duration);
      } else {
        const scale = kind === 'end' ? VOICE_INPUT_END_CUE_GAIN_SCALE : 1;
        if (kind === 'end') {
          const attackCue = { ...cue, attack };
          const curveIntervals = 64;
          const curve = Float32Array.from({ length: curveIntervals + 1 }, (_, i) =>
            voiceInputEndCueAttackGain(
              attackCue,
              (i * VOICE_INPUT_END_CUE_ATTACK_SECONDS) / curveIntervals,
            ),
          );
          gain.gain.setValueCurveAtTime(curve, startedAt, VOICE_INPUT_END_CUE_ATTACK_SECONDS);
        } else {
          gain.gain.setValueAtTime(0.0001, startedAt);
          gain.gain.exponentialRampToValueAtTime(cue.volume, startedAt + attack);
        }
        gain.gain.exponentialRampToValueAtTime(cue.bodyVolume * scale, startedAt + cue.decayAt);
        gain.gain.exponentialRampToValueAtTime(0.0001 * scale, endedAt);
      }
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.onended = finish;
      oscillator.start(startedAt);
      oscillator.stop(endedAt);
      if (context.state === 'suspended') void context.resume().catch(finish);
    } catch {
      finish();
    }
  });
}

const interactionNote: VoiceInputCue = {
  fromFrequency: 880,
  toFrequency: 987.77,
  rampAt: 0.032,
  duration: 0.11,
  volume: 0.18,
  bodyVolume: 0.065,
  decayAt: 0.04,
  attack: 0.008,
};

const startCuePitchRatio = 2 ** (-3 / 12);
const startCueCurveIntervals = 512;
const startCueGainCurve = Float32Array.from({ length: startCueCurveIntervals + 1 }, (_, i) => {
  const progress = i / startCueCurveIntervals;
  return 0.12248 * (progress / 0.25) ** 2 * ((1 - progress) / 0.75) ** 6;
});

export function playVoiceInputStartCue(): Promise<void> {
  return playVoiceInputCue(
    {
      ...interactionNote,
      fromFrequency: interactionNote.fromFrequency * startCuePitchRatio,
      toFrequency: interactionNote.toFrequency * startCuePitchRatio,
    },
    'start',
  );
}

export function playVoiceCallConnectCue(): Promise<void> {
  return playVoiceInputCue(interactionNote);
}

export const START_CUE_CAPTURE_WAIT_MS = 300;
export const START_CUE_ECHO_TAIL_MS = 280;
export const START_CUE_ECHO_MAX_WINDOW_MS = 900;

export type StartCueEchoTracker = {
  markCueStarted: () => void;
  markCueEnded: () => void;
  reset: () => void;
  isInEchoWindow: () => boolean;
};

export function createStartCueEchoTracker(options?: {
  tailMs?: number;
  maxWindowMs?: number;
  now?: () => number;
}): StartCueEchoTracker {
  const tailMs = options?.tailMs ?? START_CUE_ECHO_TAIL_MS;
  const maxWindowMs = options?.maxWindowMs ?? START_CUE_ECHO_MAX_WINDOW_MS;
  const now = options?.now ?? (() => performance.now());
  let cueStartedAt: number | null = null;
  let cueEndedAt: number | null = null;

  return {
    markCueStarted() {
      cueStartedAt = now();
      cueEndedAt = null;
    },
    markCueEnded() {
      if (cueStartedAt === null) return;
      cueEndedAt = now();
    },
    reset() {
      cueStartedAt = null;
      cueEndedAt = null;
    },
    isInEchoWindow() {
      if (cueStartedAt === null) return false;
      const current = now();
      if (current - cueStartedAt > maxWindowMs) return false;
      if (cueEndedAt === null) return true;
      return current - cueEndedAt <= tailMs;
    },
  };
}

export type StartCueGate = {
  released: Promise<boolean>;
  release: () => void;
  abandon: () => void;
};

export function createStartCueGate(waitMs = START_CUE_CAPTURE_WAIT_MS): StartCueGate {
  let settle!: (play: boolean) => void;
  const released = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), waitMs);
    settle = (play) => {
      clearTimeout(timer);
      resolve(play);
    };
  });
  return { released, release: () => settle(true), abandon: () => settle(false) };
}

export function playVoiceInputEndCue(): void {
  void playVoiceInputCue(interactionNote, 'end');
  const lowerPitchRatio = 2 ** (-3 / 12);
  void playVoiceInputCue(
    {
      ...interactionNote,
      fromFrequency: interactionNote.fromFrequency * lowerPitchRatio,
      toFrequency: interactionNote.toFrequency * lowerPitchRatio,
      delay: 0.14,
    },
    'end',
  );
}

export function playVoiceDisconnectCue(): void {
  void playVoiceInputCue({
    fromFrequency: 659.25,
    toFrequency: 587.33,
    rampAt: 0.04,
    duration: 0.14,
    volume: 0.22,
    bodyVolume: 0.09,
    decayAt: 0.055,
    attack: 0.008,
  });
  void playVoiceInputCue({
    fromFrequency: 493.88,
    toFrequency: 440,
    rampAt: 0.045,
    duration: 0.19,
    volume: 0.22,
    bodyVolume: 0.09,
    decayAt: 0.075,
    attack: 0.008,
    delay: 0.16,
  });
}
