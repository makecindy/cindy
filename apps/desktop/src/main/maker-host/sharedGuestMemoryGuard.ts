import type { SessionSendResult } from '@cindy/maker-core';
import { createSharedGuestTurnRegistry, type SharedGuestTurnSend, type SharedGuestTurnSession } from './sharedGuestTurnRegistry.js';

export type SharedGuestMemoryGuardSession = SharedGuestTurnSession;

const blockedGuestTurns = createSharedGuestTurnRegistry();

export function isSharedGuestMemoryBlocked(sessionId: string | undefined): boolean {
  return blockedGuestTurns.isActive(sessionId);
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

export function blockSharedGuestMemoryForTurn(session: SharedGuestMemoryGuardSession): () => void {
  return blockedGuestTurns.mark(session);
}
