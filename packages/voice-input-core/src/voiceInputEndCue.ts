export const VOICE_INPUT_END_CUE_ATTACK_SECONDS = 0.012;
export const VOICE_INPUT_END_CUE_GAIN_SCALE = 10 ** (-5 / 20);

export function voiceInputEndCueAttackGain(
  cue: { volume: number; bodyVolume: number; decayAt: number; attack: number },
  time: number,
): number {
  const fadeStart = 0.001;
  const progress = Math.min(
    1,
    Math.max(
      0,
      (time - fadeStart) / (VOICE_INPUT_END_CUE_ATTACK_SECONDS - fadeStart),
    ),
  );
  const fade = (1 - Math.cos(Math.PI * progress)) / 2;
  const decayProgress = (time - cue.attack) / (cue.decayAt - cue.attack);
  return (
    VOICE_INPUT_END_CUE_GAIN_SCALE *
    cue.volume *
    (cue.bodyVolume / cue.volume) ** decayProgress *
    fade
  );
}
