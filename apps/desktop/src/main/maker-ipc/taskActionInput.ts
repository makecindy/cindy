import type { Session } from '@cindy/maker-core';
import { isBotGroupClientId, isBotGroupInTaskClientId } from '../../shared/botGroupChat.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import { dispatchReplyTargetOf } from './dispatchReceipt.js';
import { resolveGhostFsSessionSnapshot } from './ghostFsSessionSnapshot.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';

export function readTaskActionInput(sessionId: string,
  getSession: (id: string) => Session | undefined, coordinator: AgentInputCoordinator | null, rewindLocked?: boolean) {
  const session = getSession(sessionId);
  const accepted = coordinator?.getAcceptedInputProvenance(sessionId) ?? null;
  const direct = accepted ? null : coordinator?.getActiveDirectTurn(sessionId) ?? null;
  const sourceClientId = accepted?.retrySourceClientId ?? accepted?.clientId ?? direct?.clientId;
  const input = { input: accepted, executing: !!accepted || (session?.isTurnRunning() ?? false) };
  const sharedGuest = isSharedGuestTurnActive(sessionId);
  const ownerInput = !sharedGuest && (coordinator?.isActiveInputOwnerAuthored(sessionId) ?? false);
  const accountScoped = !sharedGuest && (coordinator?.isActiveInputAccountScoped(sessionId) ?? false);
  return {
    key: JSON.stringify({ ...input, direct: direct ? [direct.clientId, direct.generation] : undefined }),
    permission: resolveGhostFsSessionSnapshot(getSession, sessionId, session?.instanceId),
    ownerInput,
    accountScoped,
    groupInput: isBotGroupClientId(sourceClientId) || isBotGroupInTaskClientId(sourceClientId),
    automatic: accepted ? !ownerInput : direct?.automatic ?? false,
    orcaSenderSessionId: accepted?.orcaSenderSessionId
      ?? (direct?.origin?.kind === 'orca' ? direct.origin.senderSessionId : undefined),
    dispatcherSessionId: accepted?.dispatcherSessionId ?? dispatchReplyTargetOf(direct),
    boundary: `${session?.instanceId ?? ''}:${coordinator?.getGeneration(sessionId) ?? -1}`,
    clearBoundaryMs: coordinator?.getClearBoundaryMs(sessionId) ?? null,
    ...(rewindLocked !== undefined && coordinator ? { rewind: {
      generation: coordinator.getGeneration(sessionId),
      signal: coordinator.getInputAbortSignal(sessionId),
      locked: rewindLocked,
      idle: !input.executing,
    } } : {}),
  };
}
