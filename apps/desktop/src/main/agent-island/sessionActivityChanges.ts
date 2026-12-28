import type { AgentIslandSessionActivity } from '../../shared/agentIsland.js';

export function taskStateActivityChanged(
  previous: AgentIslandSessionActivity | null, current: AgentIslandSessionActivity | null,
): boolean {
  if (!previous || !current) return previous !== current;
  return previous.phase !== current.phase || previous.currentTurnActive !== current.currentTurnActive
    || previous.turnGeneration !== current.turnGeneration || previous.startedAtMs !== current.startedAtMs
    || previous.recordStatus !== current.recordStatus || previous.gracefulStopState !== current.gracefulStopState
    || previous.interactionKind !== current.interactionKind;
}
