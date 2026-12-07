/**
 * Fail-closed guard for shared-task guest turns that cannot enforce per-turn owner
 * confirmation (`turnPermissionPolicy` unsupported, or `bypassPermissions` cannot
 * temporarily downgrade to `auto`).
 *
 * When active for a `(session, turnGeneration)` pair, `cindy_memory` MCP calls for
 * that session are refused at the MCP boundary instead of running unconfirmed.
 */

import {
  isTerminalAgentErrorEvent,
  type AgentEvent,
  type Session,
  type SessionSendOptions,
  type SessionSendResult,
  type SessionStatus,
} from '@cindy/maker-core';
import { isProductTurnDoneEvent } from '@cindy/maker-shared/turn-continuation';

export interface SharedGuestMemoryGuardSession {
  id: string;
  instanceId: string;
  getStatus?(): SessionStatus;
  getTurnGeneration?: Session['getTurnGeneration'];
  getObservedCurrentTurnTerminal?: Session['getObservedCurrentTurnTerminal'];
  onEvent?: (listener: (event: AgentEvent) => void) => () => void;
  onStatusChange?: (listener: (status: SessionStatus) => void) => () => void;
}

interface BlockedGuestTurn {
  session: SharedGuestMemoryGuardSession;
  generation: number;
}

const blockedGuestTurns = new Map<string, BlockedGuestTurn>();

function isEntryStale(entry: BlockedGuestTurn): boolean {
  const status = entry.session.getStatus?.();
  if (status === 'closed' || status === 'error') {
    return true;
  }
  if (
    typeof entry.session.getTurnGeneration === 'function'
    && entry.session.getTurnGeneration() !== entry.generation
  ) {
    return true;
  }
  const terminal = entry.session.getObservedCurrentTurnTerminal?.();
  if (terminal && terminal.generation === entry.generation && terminal.kind !== 'none') {
    return true;
  }
  return false;
}

export function isSharedGuestMemoryBlocked(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  const entry = blockedGuestTurns.get(sessionId);
  if (!entry) return false;
  if (isEntryStale(entry)) {
    blockedGuestTurns.delete(sessionId);
    return false;
  }
  return true;
}

export function assertSharedGuestMemoryAllowed(sessionId: string | undefined): void {
  if (isSharedGuestMemoryBlocked(sessionId)) {
    throw new Error('Memory access requires owner confirmation and is unavailable in this shared guest turn');
  }
}

export async function withBlockedSharedGuestMemory(
  session: SharedGuestMemoryGuardSession,
  send: (options: Partial<SessionSendOptions>) => Promise<SessionSendResult>,
): Promise<SessionSendResult> {
  let activeEntry: BlockedGuestTurn | null = null;
  let unsubscribe = () => {};
  let unsubscribeStatus = () => {};
  const cleanup = () => {
    unsubscribe();
    unsubscribe = () => {};
    unsubscribeStatus();
    unsubscribeStatus = () => {};
    if (activeEntry && blockedGuestTurns.get(session.id) === activeEntry) {
      blockedGuestTurns.delete(session.id);
    }
    activeEntry = null;
  };
  try {
    const result = await send({
      afterTurnReserved: async () => {
        const generation = typeof session.getTurnGeneration === 'function'
          ? session.getTurnGeneration()
          : 0;
        activeEntry = { session, generation };
        blockedGuestTurns.set(session.id, activeEntry);
        if (typeof session.onEvent === 'function') {
          unsubscribe = session.onEvent((event) => {
            const terminal = session.getObservedCurrentTurnTerminal?.();
            if (
              (typeof session.getTurnGeneration !== 'function' || session.getTurnGeneration() === generation)
              && event.sessionInstanceId === session.instanceId
              && event.sessionTurnGeneration === generation
              && (!terminal || (terminal.generation === generation && terminal.kind !== 'none'))
              && event.turnScope !== 'background'
              && !event.agentMeta?.parentUuid
              && (isProductTurnDoneEvent(event) || isTerminalAgentErrorEvent(event))
            ) {
              cleanup();
            }
          });
        }
        if (typeof session.onStatusChange === 'function') {
          unsubscribeStatus = session.onStatusChange((status) => {
            if (status === 'closed' || status === 'error') cleanup();
          });
        }
      },
    });
    if (!result.accepted) cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}
