import type { Session, SessionSendResult } from '@cindy/maker-core';
import { createSharedGuestTurnRegistry, type SharedGuestTurnSend, type SharedGuestTurnSession } from './sharedGuestTurnRegistry.js';

export type SharedGuestMemoryGuardSession = SharedGuestTurnSession
  & Partial<Pick<Session, 'capabilities' | 'stablePermissionModeState'>>;

const blockedGuestTurns = createSharedGuestTurnRegistry();
const confirmedGuestTurns = createSharedGuestTurnRegistry();

export function canAttachSharedGuestMemoryPolicy(session: SharedGuestMemoryGuardSession): boolean {
  const tpCap = session.capabilities?.turnPermissionPolicy;
  if (tpCap?.supported?.supported !== true) return false;
  const state = session.stablePermissionModeState;
  if (!state) return true;
  const effectiveMode = state.mode ?? 'ask';
  return !tpCap.unsupportedPermissionModes?.includes(effectiveMode);
}

export function canConfirmSharedGuestMemory(session: SharedGuestMemoryGuardSession): boolean {
  const tpCap = session.capabilities?.turnPermissionPolicy;
  if (tpCap?.supported?.supported !== true) return false;
  const state = session.stablePermissionModeState;
  if (!state) return false;
  const effectiveMode = state.mode ?? 'ask';
  return !tpCap.unsupportedPermissionModes?.includes(effectiveMode);
}

export function isSharedGuestMemoryBlocked(sessionId: string | undefined): boolean {
  if (blockedGuestTurns.isActive(sessionId)) return true;
  const confirmedSession = confirmedGuestTurns.getActiveSession(sessionId);
  return confirmedSession !== undefined && !canConfirmSharedGuestMemory(confirmedSession);
}

export function isSharedGuestMemoryConfirmedForTurn(session: SharedGuestMemoryGuardSession): boolean {
  return confirmedGuestTurns.isActiveForSession(session) && canConfirmSharedGuestMemory(session);
}

export function assertSharedGuestMemoryAllowed(sessionId: string | undefined): void {
  if (isSharedGuestMemoryBlocked(sessionId)) {
    throw new Error('Memory access requires owner confirmation and is unavailable in this shared guest turn');
  }
}

export function withBlockedSharedGuestMemory(
  session: SharedGuestMemoryGuardSession,
  send: SharedGuestTurnSend,
): Promise<SessionSendResult> {
  return blockedGuestTurns.track(session, send);
}

export function withConfirmedSharedGuestMemory(
  session: SharedGuestMemoryGuardSession,
  send: SharedGuestTurnSend,
): SharedGuestTurnSend {
  return confirmedGuestTurns.wrap(session, send);
}

export function blockSharedGuestMemoryForTurn(session: SharedGuestMemoryGuardSession): () => void {
  return blockedGuestTurns.mark(session);
}
