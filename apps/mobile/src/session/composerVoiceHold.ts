import type { MobileVoiceState } from '@/session/mobileVoiceInput';

export function isMobileVoiceBusyState(state: MobileVoiceState): boolean {
  return state === 'listening' || state === 'submitting' || state === 'refining';
}

export function shouldArmComposerVoiceHold(
  previous: MobileVoiceState,
  next: MobileVoiceState,
): boolean {
  if (!isMobileVoiceBusyState(previous)) return false;
  return next === 'done' || next === 'error';
}

export function resolveComposerVoiceHoldActive(input: {
  armed: boolean;
  draftText: string;
}): boolean {
  return input.armed && input.draftText.length > 0;
}
