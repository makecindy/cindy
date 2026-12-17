import type { AgentInputProjection } from '../../shared/agentInputQueue.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';

type HoldCapableCoordinator = Pick<
  AgentInputCoordinator,
  'ensureQueueRestored' | 'hold' | 'releaseHold'
>;

export async function applyQueueHold(
  coordinator: HoldCapableCoordinator,
  sessionId: string,
  clientId: string | null,
): Promise<AgentInputProjection> {
  await coordinator.ensureQueueRestored(sessionId);
  return clientId === null
    ? coordinator.releaseHold(sessionId)
    : coordinator.hold(sessionId, clientId);
}
