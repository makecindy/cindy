import { AsyncLocalStorage } from 'node:async_hooks';
import { TurnPermissionPolicyUnsupportedError, type PermissionMode, type Session } from '@cindy/maker-core';
import { ATTACHED_TURN_POLICY_MODE_CAP } from '@cindy/maker-shared/execution-policy';

export interface TemporaryImPermissionLimit {
  mode?: PermissionMode;
  allowWiden?: boolean;
  enforceTurnPolicy: boolean;
  isCurrent(): boolean;
}

interface ImPermissionAttempt {
  session: Session;
  active: boolean;
  temporary?: {
    previous: PermissionMode;
    mode: PermissionMode;
    generation: number;
    isCurrent?: () => boolean;
  };
}

const imPermissionAttempt = new AsyncLocalStorage<ImPermissionAttempt>();

export async function withImPermissionAttempt<T>(session: Session, send: () => Promise<T>): Promise<T> {
  const attempt: ImPermissionAttempt = { session, active: true };
  try {
    return await imPermissionAttempt.run(attempt, send);
  } finally {
    attempt.active = false;
  }
}

function currentImPermissionAttempt(session: Session): ImPermissionAttempt | undefined {
  const attempt = imPermissionAttempt.getStore();
  return attempt?.active && attempt.session === session ? attempt : undefined;
}

export function temporaryImPermissionForDispatch(session: Session) {
  return currentImPermissionAttempt(session)?.temporary;
}

export async function beginTemporaryImPermission(
  session: Session,
  setCleanup: (cleanup: () => void) => void,
  warn: (error: unknown) => void,
  limit?: TemporaryImPermissionLimit,
): Promise<void> {
  const previous = session.stablePermissionModeState;
  const mode = limit ? limit.mode : ATTACHED_TURN_POLICY_MODE_CAP;
  if (limit && !limit.isCurrent()) throw new Error('IM group permissions changed before dispatch');
  if (
    previous?.mode
    && (
      !mode
      || previous.mode === mode
      || (!limit?.allowWiden && (previous.mode === 'ask' || (mode === 'auto' && previous.mode !== 'bypassPermissions')))
    )
  ) {
    const attempt = limit && currentImPermissionAttempt(session);
    if (attempt) attempt.temporary = {
      previous: previous.mode, mode: previous.mode, generation: previous.generation, isCurrent: limit.isCurrent,
    };
    return;
  }
  if (!mode || (!limit && previous?.mode !== 'bypassPermissions')) return;
  const unsupported = () => new TurnPermissionPolicyUnsupportedError(session.agentKind, mode);
  if (!previous?.mode || !session.capabilities.setPermissionModeMidSession?.supported ||
      !session.capabilities.permissionModes?.some(candidate => candidate.id === mode) ||
      ((limit?.enforceTurnPolicy ?? true) &&
        (!session.capabilities.turnPermissionPolicy?.supported?.supported ||
          session.capabilities.turnPermissionPolicy.unsupportedPermissionModes?.includes(mode)))) {
    if (limit) throw unsupported();
    return;
  }

  const originalMode = previous.mode;
  const release = session.acquireTurnLease();
  const switching = session.setPermissionModeIfUnchanged(previous, mode);
  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    void switching.then(async changed => {
      if (changed) await session.setPermissionModeIfUnchanged(
        { mode, generation: previous.generation + 1 }, originalMode,
      );
    }).catch(warn).finally(release);
  };
  setCleanup(cleanup);
  try {
    if (await switching) {
      const attempt = currentImPermissionAttempt(session);
      if (attempt) attempt.temporary = {
        previous: originalMode, mode, generation: previous.generation + 1, isCurrent: limit?.isCurrent,
      };
    } else if (limit) {
      throw new Error('IM group permissions changed before dispatch');
    }
  }
  catch (error) { cleanup(); throw error; }
}
