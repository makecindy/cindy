import { createHash } from 'node:crypto';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { invalidateSessionGetFlight } from '../../../desktop/src/main/localDb/ipc/sessionGetSingleFlight.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export function captureSessionClearCommit(id: string, assertCurrent: () => void) {
  const owner = getCurrentDbClientSnapshot();
  return (
    request: { at: number; explicitAt?: number; controllerId?: string; liveBoundary: number | null },
    mode: 'commit' | 'preview' | 'controller-only' = 'commit',
  ) => {
    const preview = mode === 'preview';
    assertCurrent();
    if (!owner?.client.withMemberDatabase || getCurrentDbClientSnapshot() !== owner) {
      throwIpcError('PRECONDITION_FAILED', 'Session database owner changed');
    }
    const result = owner.client.withMemberDatabase(db => db.transaction(() => {
      assertCurrent();
      const session = db.prepare('SELECT cleared_at, created_at FROM sessions WHERE id = ?').get(id) as
        { cleared_at: number | null; created_at: number } | undefined;
      if (!session) throwIpcError('NOT_FOUND', 'Session does not exist');
      const stored = session.cleared_at;
      if (stored !== null && (!Number.isSafeInteger(stored) || stored < 0))
        throwIpcError('PRECONDITION_FAILED', 'Stored clear boundary is invalid');
      const previous = Math.max(stored ?? -1, request.liveBoundary ?? -1);
      if (request.explicitAt !== undefined) {
        if (request.controllerId === undefined) {
          if (request.explicitAt <= previous) return { applied: false, boundary: previous, goalCleared: false };
        } else {
          const source = JSON.stringify([id, session.created_at, request.controllerId]);
          const key = 'session-clear:controller:' + createHash('sha256').update(source).digest('hex');
          const stamp = db.prepare('SELECT value FROM migration_meta WHERE key = ?').pluck().get(key);
          if (stamp !== undefined) {
            const last = Number(stamp);
            if (!Number.isSafeInteger(last) || last < 0 || String(last) !== stamp)
              throwIpcError('PRECONDITION_FAILED', 'Stored controller clear timestamp is invalid');
            if (request.explicitAt <= last) return { applied: false, boundary: previous, goalCleared: false };
          }
          if (request.explicitAt > request.at)
            throwIpcError('INVALID_PARAMS', 'Remote clear timestamp is ahead of the Host clock');
          if (!preview) db.prepare(`INSERT INTO migration_meta(key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(request.explicitAt));
        }
      }
      if (mode === 'controller-only') return { applied: true, boundary: previous, goalCleared: false };
      const boundary = Math.max(request.at, previous + 1);
      if (!Number.isSafeInteger(boundary)) throwIpcError('PRECONDITION_FAILED', 'Clear boundary cannot advance');
      if (preview) return { applied: true, boundary, goalCleared: false };
      db.prepare(`UPDATE sessions SET cleared_at = ?, updated_at = MAX(COALESCE(updated_at, 0), ?),
        sdk_session_id = NULL, codex_plan_json = NULL, list_preview = NULL, list_preview_role = NULL,
        list_message_count = NULL
        WHERE id = ?`).run(boundary, boundary, id);
      db.prepare('DELETE FROM agent_input_queue_snapshots WHERE session_id = ?').run(id);
      const goalCleared = db.prepare('DELETE FROM session_goals WHERE session_id = ?').run(id).changes > 0;
      assertCurrent();
      return { applied: true, boundary, goalCleared };
    }).immediate());
    if (mode === 'commit' && result.applied) invalidateSessionGetFlight(id);
    return result;
  };
}

export function applyMonotonicSessionClearBoundary(
  id: string,
  clearedAtMs: number,
  assertCurrent: () => void,
): { applied: boolean; boundary: number; goalCleared: boolean } {
  const owner = getCurrentDbClientSnapshot();
  assertCurrent();
  if (!owner?.client.withMemberDatabase || getCurrentDbClientSnapshot() !== owner) {
    throwIpcError('PRECONDITION_FAILED', 'Session database owner changed');
  }
  const result = owner.client.withMemberDatabase(db => db.transaction(() => {
    assertCurrent();
    const session = db.prepare('SELECT cleared_at FROM sessions WHERE id = ?').get(id) as
      { cleared_at: number | null } | undefined;
    if (!session) throwIpcError('NOT_FOUND', 'Session does not exist');
    const stored = session.cleared_at;
    if (stored !== null && (!Number.isSafeInteger(stored) || stored < 0)) {
      throwIpcError('PRECONDITION_FAILED', 'Stored clear boundary is invalid');
    }
    if (stored !== null && stored >= clearedAtMs) {
      return { applied: false, boundary: stored, goalCleared: false };
    }
    db.prepare(`UPDATE sessions SET cleared_at = ?, updated_at = MAX(COALESCE(updated_at, 0), ?),
      sdk_session_id = NULL, codex_plan_json = NULL, list_preview = NULL, list_preview_role = NULL,
      list_message_count = NULL WHERE id = ?`).run(clearedAtMs, clearedAtMs, id);
    db.prepare('DELETE FROM agent_input_queue_snapshots WHERE session_id = ?').run(id);
    const goalCleared = db.prepare('DELETE FROM session_goals WHERE session_id = ?').run(id).changes > 0;
    assertCurrent();
    return { applied: true, boundary: clearedAtMs, goalCleared };
  }).immediate());
  if (result.applied) invalidateSessionGetFlight(id);
  return result;
}
