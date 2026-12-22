import type { AgentEvent, Session } from '@cindy/maker-core';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';

export interface ContextSnapshotStatusData {
  isRunning?: boolean;
  status?: string;
  contextTokens?: number;
  contextWindow?: number;
  contextSnapshotAuthoritative?: boolean;
}

function isContextCompactionSnapshot(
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

function contextSnapshotForStatus(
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

export function contextSnapshotForEvent(
  session: Pick<Session, 'agentKind' | 'instanceId' | 'getTurnGeneration'>,
  event: AgentEvent,
): { contextTokens: number; contextWindow: number } | null {
  if (event.type === 'status' && event.data) {
    const data = event.data as ContextSnapshotStatusData;
    return contextSnapshotForStatus(isContextCompactionSnapshot(session, event, data), data);
  }
  if (event.type !== 'done' || session.agentKind !== 'acp' || event.turnScope === 'background'
    || event.sessionInstanceId !== session.instanceId || event.sessionTurnGeneration !== session.getTurnGeneration()
    || isTurnContinuationBoundaryEvent(event)) return null;
  const data = event.data as { type?: string; status?: string; stopReason?: string; silentStop?: boolean;
    contextSnapshot?: { contextTokens?: number; contextWindow?: number } } | undefined;
  if (data?.type !== 'acp/prompt_end' || data.status !== 'completed' || data.stopReason !== 'end_turn'
    || data.silentStop === true) return null;
  const { contextTokens, contextWindow } = data.contextSnapshot ?? {};
  if (typeof contextTokens !== 'number' || !Number.isSafeInteger(contextTokens) || contextTokens < 0
    || typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return null;
  return { contextTokens, contextWindow };
}
