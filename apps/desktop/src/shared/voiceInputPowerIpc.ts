export const VOICE_INPUT_POWER_STATE_CHANNEL = 'voice-input:power-state-change';

export type VoiceInputPowerReleaseReason = 'system_suspend' | 'screen_locked';

export interface VoiceInputPowerStatePayload {
  reason: VoiceInputPowerReleaseReason;
}
