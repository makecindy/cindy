import type { DbClient } from './client/DbClient.js';
import { invalidateSessionGetFlight } from './ipc/sessionGetSingleFlight.js';
import { messageToCamel } from './mapper.js';
import { ackSessionTurnEndedIfUnchanged, dismissObservedError, listInterruptedPendingRows, scanPendingErrors } from './sessionActiveTurn.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';

export interface SessionAlertScope {
  client: DbClient;
  assertCommit(): void;
  waitForError?(sessionId: string, clientId: string): Promise<void>;
  publishMessage(message: ReturnType<typeof messageToCamel>): void;
  publishTiming(sessionId: string, patch: { activeTurnStartedAt: number | null; lastTurnEndedAt: number | null }): void;
}

export async function dismissSessionAlerts(input: unknown, scope: SessionAlertScope) {
  if (!Array.isArray(input) || input.length > 500) throwIpcError('INVALID_PARAMS', 'Expected up to 500 session IDs');
  const ids = [...new Set(input.map(value => {
    const id = requireString(value, 'sessionId');
    if (id.length > 128) throwIpcError('INVALID_PARAMS', 'Session ID is too long');
    return id;
  }))];
  scope.assertCommit();
  if (!ids.length) return { dismissed: 0, processed: [], failed: [] };
  for (const id of ids) invalidateSessionGetFlight(id);
  try {
    const [errors, turns] = await Promise.all([
      scanPendingErrors(scope.client, ids), listInterruptedPendingRows({ client: scope.client, ids }),
    ]);
    const processed = new Set<string>();
    const failed = new Set<string>();
    const actions = [
      ...errors.map(error => ({
        id: error.sessionId,
        apply: async () => {
          await scope.waitForError?.(error.sessionId, error.clientId);
          const row = await dismissObservedError(scope.client, error, scope.assertCommit);
          if (!row) return undefined;
          scope.publishMessage(messageToCamel(row));
          return true;
        },
      })),
      ...turns.map(turn => ({
        id: turn.sessionId,
        apply: () => ackSessionTurnEndedIfUnchanged(turn.sessionId, turn.startedAt,
          { client: scope.client, assertCommit: scope.assertCommit, publish: scope.publishTiming }),
      })),
    ];
    for (const [index, action] of actions.entries()) {
      try {
        scope.assertCommit();
        const landed = await action.apply();
        if (landed) processed.add(action.id);
        else if (landed === false) failed.add(action.id);
      } catch {
        try { scope.assertCommit(); } catch (admission) {
          if (!processed.size) throw admission;
          for (const remaining of actions.slice(index)) failed.add(remaining.id);
          break;
        }
        failed.add(action.id);
      }
    }
    for (const id of failed) processed.delete(id);
    return { dismissed: processed.size, processed: [...processed], failed: [...failed] };
  } finally {
    for (const id of ids) invalidateSessionGetFlight(id);
  }
}
