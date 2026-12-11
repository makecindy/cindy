import type { AgentEvent, Session } from '@cindy/maker-core';

export interface ContextSnapshotStatusData {
  isRunning?: boolean;
  status?: string;
  contextTokens?: number;
  contextWindow?: number;
  contextSnapshotAuthoritative?: boolean;
}

export function isContextCompactionSnapshot(
  session: Pick<Session, 'instanceId' | 'getTurnGeneration'>,
  event: AgentEvent,
  data: ContextSnapshotStatusData,
): boolean {
  return event.source === 'pi' && data.isRunning === true
    && data.contextSnapshotAuthoritative === true && event.turnScope !== 'background'
    && (event.sessionInstanceId === undefined || event.sessionInstanceId === session.instanceId)
    && (event.sessionTurnGeneration === undefined || event.sessionTurnGeneration === session.getTurnGeneration())
    && typeof data.contextTokens === 'number' && Number.isFinite(data.contextTokens) && data.contextTokens >= 0
    && typeof data.contextWindow === 'number' && Number.isFinite(data.contextWindow) && data.contextWindow > 0;
}

export function contextSnapshotForStatus(
  isCompactionSnapshot: boolean,
  data: ContextSnapshotStatusData,
): { contextTokens: number; contextWindow: number } | null {
  if (
    (isCompactionSnapshot || (data.isRunning === false && data.status === 'Done')) &&
    typeof data.contextTokens === 'number'
  ) {
    return {
      contextTokens: data.contextTokens,
      contextWindow: data.contextWindow ?? 0,
    };
  }
  return null;
}
