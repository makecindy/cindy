import {
  findForkParentSessionId,
  findPendingAgentHandoff,
  findPendingForkOrigin,
} from '../localDb/agentHandoffPendingQueries.js';
import {
  buildForkOriginHandoff,
  composeForkOriginHandoff,
  createAgentHandoffPendingRegistry,
  type AgentHandoffPendingRegistry,
} from './agentHandoff.js';

export function createAgentHandoffPending(deps: {
  markLatestAgentHandoffConsumed(sessionId: string, assertCommit?: () => void): Promise<void>;
  log: { warn(message: string, fields?: Record<string, unknown>): void };
}): AgentHandoffPendingRegistry {
  return createAgentHandoffPendingRegistry(async (sessionId) => {
    const [pending, forkParentSessionId] = await Promise.all([
      findPendingAgentHandoff(sessionId),
      findForkParentSessionId(sessionId).catch(() => null),
    ]);
    if (pending) {
      return forkParentSessionId
        ? composeForkOriginHandoff(forkParentSessionId, pending)
        : pending;
    }
    if (!forkParentSessionId) return null;
    const pendingForkOrigin = await findPendingForkOrigin(sessionId).catch(() => null);
    return pendingForkOrigin ? buildForkOriginHandoff(pendingForkOrigin) : null;
  },
    (sessionId, assertCommit) => {
      void deps.markLatestAgentHandoffConsumed(sessionId, assertCommit).catch((err) => {
        deps.log.warn('mark consumed failed', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      });
    },
    async (sessionId) => {
      const forkParentSessionId = await findForkParentSessionId(sessionId);
      return forkParentSessionId
        ? (handoff: string) => composeForkOriginHandoff(forkParentSessionId, handoff)
        : undefined;
    },
  );
}
