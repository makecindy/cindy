import type { Session } from '@cindy/maker-core';
import { isBotGroupClientId, isBotGroupInTaskClientId } from '../../shared/botGroupChat.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import { resolveGhostFsSessionSnapshot } from './ghostFsSessionSnapshot.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';

export function readTaskActionInput(sessionId: string,
  getSession: (id: string) => Session | undefined, coordinator: AgentInputCoordinator | null, rewindLocked?: boolean) {
  const session = getSession(sessionId);
  const accepted = coordinator?.getAcceptedInputProvenance(sessionId) ?? null;
  const sourceClientId = accepted?.retrySourceClientId ?? accepted?.clientId;
  const input = { input: accepted, executing: !!accepted || (session?.isTurnRunning() ?? false) };
  const sharedGuest = isSharedGuestTurnActive(sessionId);
  const ownerInput = !sharedGuest && (coordinator?.isActiveInputOwnerAuthored(sessionId) ?? false);
  const accountScoped = !sharedGuest && (coordinator?.isActiveInputAccountScoped(sessionId) ?? false);
  return {
    key: JSON.stringify({ ...input, direct: coordinator?.getActiveDirectTurnClientId(sessionId) }),
    permission: resolveGhostFsSessionSnapshot(getSession, sessionId, session?.instanceId),
    ownerInput,
    accountScoped,
    groupInput: isBotGroupClientId(sourceClientId) || isBotGroupInTaskClientId(sourceClientId),
    automatic: !!input.input && !ownerInput,
    orcaSenderSessionId: input.input?.orcaSenderSessionId,
    dispatcherSessionId: input.input?.dispatcherSessionId,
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
