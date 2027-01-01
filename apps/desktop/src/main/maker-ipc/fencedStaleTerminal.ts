import type { AgentEvent } from '@cindy/maker-core';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import { isTerminalTurnErrorEvent } from './sessionTurnActivityTracker.js';

type Fence = Pick<AgentInputCoordinator, 'isFencedStaleTerminal'>;

export function isFencedStaleTerminalEvent(
  fence: Fence | null | undefined, sessionId: string, event: AgentEvent,
): boolean {
  if (!fence || isTurnContinuationBoundaryEvent(event) || event.turnScope === 'background') return false;
  const terminal = event.type === 'done' || isTerminalTurnErrorEvent(event)
    || (event.type === 'status' && (event.data as { isRunning?: unknown } | null | undefined)?.isRunning === false);
  return terminal && fence.isFencedStaleTerminal(sessionId, {
    sessionTurnGeneration: event.sessionTurnGeneration, sessionInstanceId: event.sessionInstanceId,
  });
}
