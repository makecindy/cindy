import type { VoiceInputShortcut } from '../../shared/voiceInputData';
import { createLogger } from '../logger';

const log = createLogger('voice-input:shortcut-registration');
const listeners = new Set<() => void>();
let pendingCandidate: VoiceInputShortcut | null | undefined;

export function getPendingVoiceShortcutCandidate(): VoiceInputShortcut | null | undefined {
  return pendingCandidate;
}

export async function withPendingVoiceShortcutCandidate<T>(
  shortcut: VoiceInputShortcut | null,
  apply: (replaceCandidate: (value: VoiceInputShortcut | null) => void) => Promise<T>,
): Promise<T> {
  const previous = pendingCandidate;
  pendingCandidate = shortcut;
  notifyVoiceShortcutRegistrationChanged();
  try {
    return await apply((value) => {
      pendingCandidate = value;
      notifyVoiceShortcutRegistrationChanged();
    });
  } finally {
    pendingCandidate = previous;
    notifyVoiceShortcutRegistrationChanged();
  }
}

export function onVoiceShortcutRegistrationChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyVoiceShortcutRegistrationChanged(): void {
  for (const listener of listeners) {
    try { listener(); }
    catch (error) { log.warn('shortcut registration listener failed', error); }
  }
}
