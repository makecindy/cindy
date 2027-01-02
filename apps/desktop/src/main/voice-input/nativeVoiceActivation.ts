export type NativeVoiceActivationPhase = 'start' | 'tap' | 'end' | 'cancel';
export type NativeVoiceActivationSource = 'shortcut' | 'hardware';

export interface NativeVoiceActivationDecision {
  owner: NativeVoiceActivationSource | null;
  deliver: boolean;
}

export function resolveNativeVoiceActivation(
  owner: NativeVoiceActivationSource | null,
  phase: NativeVoiceActivationPhase,
  source: NativeVoiceActivationSource,
  recording: boolean,
): NativeVoiceActivationDecision {
  if (phase !== 'end' && phase !== 'cancel' && recording) {
    if (phase === 'start' && owner === source) {
      return { owner: null, deliver: false };
    }
    return { owner, deliver: false };
  }
  if (phase === 'end' || phase === 'cancel') {
    if (owner !== source) return { owner, deliver: false };
    return { owner: null, deliver: true };
  }
  if (owner && owner !== source) {
    return { owner, deliver: false };
  }
  return { owner: phase === 'start' ? source : null, deliver: true };
}
