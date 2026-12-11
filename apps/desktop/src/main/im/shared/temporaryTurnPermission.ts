import { AsyncLocalStorage } from 'node:async_hooks';
import type { Session } from '@cindy/maker-core';

interface DingTalkPermissionAttempt {
  session: Session;
  active: boolean;
  autoGeneration?: number;
}

const dingTalkPermissionAttempt = new AsyncLocalStorage<DingTalkPermissionAttempt>();

export async function withDingTalkPermissionAttempt<T>(session: Session, send: () => Promise<T>): Promise<T> {
  const attempt: DingTalkPermissionAttempt = { session, active: true };
  try {
    return await dingTalkPermissionAttempt.run(attempt, send);
  } finally {
    attempt.active = false;
  }
}

function currentDingTalkAttempt(session: Session): DingTalkPermissionAttempt | undefined {
  const attempt = dingTalkPermissionAttempt.getStore();
  return attempt?.active && attempt.session === session ? attempt : undefined;
}

export function dingTalkTemporaryAutoGeneration(session: Session): number | undefined {
  return currentDingTalkAttempt(session)?.autoGeneration;
}

export async function beginTemporaryImPermission(
  session: Session,
  setCleanup: (cleanup: () => void) => void,
  warn: (error: unknown) => void,
): Promise<void> {
  const previous = session.stablePermissionModeState;
  if (previous?.mode !== 'bypassPermissions' ||
      !session.capabilities.setPermissionModeMidSession?.supported ||
      !session.capabilities.permissionModes?.some(mode => mode.id === 'auto') ||
      !session.capabilities.turnPermissionPolicy?.supported?.supported ||
      session.capabilities.turnPermissionPolicy.unsupportedPermissionModes?.includes('auto')) return;

  const originalMode = previous.mode;
  const release = session.acquireTurnLease();
  const switching = session.setPermissionModeIfUnchanged(previous, 'auto');
  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    void switching.then(async changed => {
      if (changed) await session.setPermissionModeIfUnchanged(
        { mode: 'auto', generation: previous.generation + 1 }, originalMode,
      );
    }).catch(warn).finally(release);
  };
  setCleanup(cleanup);
  try {
    if (await switching) {
      const attempt = currentDingTalkAttempt(session);
      if (attempt) attempt.autoGeneration = previous.generation + 1;
    }
  }
  catch (error) { cleanup(); throw error; }
}
