import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';

export type ProfileReleaseFailure = { code: 'PRECONDITION_FAILED'; reason: 'HOST_PROFILE_RELEASE_FAILED'; message: string };
const ownerWriteDrain = {
  code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING', message: 'The active account is changing',
} as const;
export type ProfileHold = string | ProfileReleaseFailure | typeof ownerWriteDrain;

export function createHostWriteAdmission(profileHold: () => ProfileHold | null, isDraining: () => boolean) {
  const reason = () => isDraining() ? ownerWriteDrain : profileHold();
  return { reason, assertWritable() { const held = reason(); if (held) throw holdError(held); } };
}

export function releaseFailure(): ProfileReleaseFailure {
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  return { code: 'PRECONDITION_FAILED', reason: 'HOST_PROFILE_RELEASE_FAILED', message: i18n.t('ipcError.PRECONDITION_FAILED') };
}

export function holdRefusal(hold: ProfileHold) {
  return typeof hold === 'string' ? { code: 'PRECONDITION_FAILED' as const, message: hold } : hold;
}

export function holdError(hold: ProfileHold) {
  const { code, message, ...details } = holdRefusal(hold);
  return Object.assign(createIpcError(code, message), details);
}

export function createProfileHoldNotifier() {
  const listeners = new Set<() => void>();
  const releaseGates = new Set<() => Promise<boolean> | boolean>();
  return {
    notify(): void {
      for (const listener of [...listeners]) {
        try { listener(); } catch { }
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    addReleaseGate(gate: () => Promise<boolean> | boolean): () => void {
      releaseGates.add(gate);
      return () => { releaseGates.delete(gate); };
    },
    async mayRelease(): Promise<boolean> {
      for (const gate of [...releaseGates]) {
        try {
          if (!await gate()) return false;
        } catch {
          return false;
        }
      }
      return true;
    },
  };
}
