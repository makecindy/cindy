import {
  MAKER_EVENT_BATCH_CHANNEL,
  SESSION_ACTIVITY_CHANNEL,
  expandMakerEventBatchPayload,
} from '@cindy/device-link';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { MAKER_PUSH } from '../maker-ipc/channels.js';

function extractRunningStatusEventSessionId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as { sessionId?: unknown; event?: unknown };
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) return undefined;
  const event = record.event && typeof record.event === 'object'
    ? record.event as { type?: unknown; turnScope?: unknown; turnContinuationId?: unknown; data?: unknown }
    : null;
  if (!event || event.turnScope === 'background' || isTurnContinuationBoundaryEvent(event)) return undefined;
  if (event.type !== 'status') return undefined;
  const data = event.data && typeof event.data === 'object'
    ? event.data as { isRunning?: unknown }
    : null;
  return data?.isRunning === true ? record.sessionId : undefined;
}

export function extractRemoteTurnStartedSessionIds(channel: string, payload: unknown): string[] {
  if (channel === SESSION_ACTIVITY_CHANNEL) {
    const record = payload && typeof payload === 'object'
      ? payload as { sessionId?: unknown; phase?: unknown }
      : null;
    return typeof record?.sessionId === 'string' && record.sessionId.length > 0 && record.phase === 'running'
      ? [record.sessionId]
      : [];
  }
  if (channel === MAKER_PUSH.EVENT) {
    const sessionId = extractRunningStatusEventSessionId(payload);
    return sessionId ? [sessionId] : [];
  }
  if (channel === MAKER_EVENT_BATCH_CHANNEL) {
    const sessionIds = new Set<string>();
    for (const entry of expandMakerEventBatchPayload(payload)) {
      const sessionId = extractRunningStatusEventSessionId(entry);
      if (sessionId) sessionIds.add(sessionId);
    }
    return [...sessionIds];
  }
  return [];
}
