import { getActiveAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DeletionRetirement } from './runtimeOwners.js';

interface Ports {
  shuttingDown(): boolean;
  authClosed(): boolean;
  invalidating(): boolean;
  loggingOut(): boolean;
  loginSealed(): boolean;
  runningTurns(): boolean;
  user(): { id: string; passportId?: string | null } | null;
  realm(): string | null;
  clearTimer(): void;
  cancelLogin(): void;
  refresh(): Promise<boolean> | null;
  scheduleRefresh(): void;
  signOut(realm: string): void;
  cleanup(): void;
}

export function createAccountDeletionRetirement(ports: Ports) {
  let phase: 'preparing' | 'committed' | undefined;
  let detaching = false;
  const suspend: DeletionRetirement['suspend'] = original => {
    const check = () => {
      if (ports.shuttingDown() || ports.authClosed() || ports.invalidating() || ports.loggingOut() ||
          ports.loginSealed() || ports.runningTurns() || ports.user()?.id !== original.id ||
          ports.user()?.passportId !== original.passportId || ports.realm() !== original.realm ||
          getActiveAppSession().generation !== original.epoch)
        throwIpcError('PRECONDITION_FAILED', 'Account transition unavailable');
    };
    check();
    phase = 'preparing';
    return {
      async drain() {
        ports.clearTimer();
        ports.cancelLogin();
        await ports.refresh();
        check();
      },
      detach() {
        check();
        if (ports.refresh()) throwIpcError('PRECONDITION_FAILED', 'Account refresh in progress');
        detaching = true;
        queueMicrotask(() => { detaching = false; });
      },
      restore() {
        detaching = false;
        phase = undefined;
        if (!ports.authClosed() && !ports.loggingOut() && !ports.shuttingDown()) ports.scheduleRefresh();
      },
      committed() {
        detaching = false;
        phase = 'committed';
        ports.signOut(original.realm);
      },
      finished() {
        queueMicrotask(() => {
          const next = getActiveAppSession();
          if (phase !== 'committed') return;
          if (next.mode !== 'signed-out' || next.generation !== original.epoch + 1 || ports.shuttingDown()) {
            phase = undefined;
            return;
          }
          ports.cleanup();
        });
      },
    };
  };
  return {
    suspend,
    get committed() { return phase === 'committed'; },
    get busy() { return !!phase; },
    finishInvalidation() { phase = undefined; },
    invalidateDocuments(retire: () => void) {
      if (detaching) return;
      if (phase === 'preparing') phase = undefined;
      retire();
    },
  };
}
