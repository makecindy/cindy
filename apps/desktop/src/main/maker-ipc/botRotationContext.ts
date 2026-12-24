import type { AgentEvent, Session } from '@cindy/maker-core';
import type { DbClient } from '../localDb/client/DbClient.js';
import { tryGetDbClient } from '../localDb/client/current.js';

export interface BotRotationContext {
  sdkSessionId: string;
  capturedAt: number;
  contextTokens: number;
}

// sessions.context_tokens alone carries neither the native id nor the rebuild boundary.
const snapshots = new WeakMap<DbClient, Map<string, BotRotationContext>>();

export function rememberRotationContext(
  session: Pick<Session, 'id' | 'sdkSessionId' | 'instanceId' | 'getTurnGeneration'>,
  event: AgentEvent,
  contextTokens: number,
) {
  const client = tryGetDbClient();
  if (!client || event.turnScope === 'background'
    || (event.sessionInstanceId !== undefined && event.sessionInstanceId !== session.instanceId)
    || (event.sessionTurnGeneration !== undefined && event.sessionTurnGeneration !== session.getTurnGeneration())) return;
  const entries = snapshots.get(client) ?? new Map<string, BotRotationContext>();
  entries.delete(session.id);
  if (!session.sdkSessionId || session.sdkSessionId === '<pending>'
    || !Number.isSafeInteger(contextTokens) || contextTokens <= 0) return;
  entries.set(session.id, { sdkSessionId: session.sdkSessionId, capturedAt: Date.now(), contextTokens });
  snapshots.set(client, entries);
}

export function readRotationContext(client: DbClient, id: string) {
  return snapshots.get(client)?.get(id);
}
