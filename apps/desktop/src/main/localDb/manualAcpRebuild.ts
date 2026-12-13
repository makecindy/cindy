import type Database from 'better-sqlite3';

export function pendingAcpRebuild(db: Database.Database, sessionId: string, clearedAt: number | null): number | undefined {
  const latest = db.prepare(`SELECT role, content, created_at, rowid FROM messages
    WHERE session_id=? AND (? IS NULL OR created_at>?)
    AND ((role='agent_switch' AND rewind_at IS NULL) OR role='context_rebuild')
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(sessionId, clearedAt, clearedAt) as
    { role: string; content: string; created_at: number; rowid: number } | undefined;
  if (latest) {
    let marker: { handoff?: unknown; consumed?: unknown } | null;
    try { marker = JSON.parse(latest.content); } catch { marker = null; }
    if (typeof marker?.handoff === 'string' && marker.handoff.length && marker.consumed !== true) {
      const laterUser = db.prepare(`SELECT 1 FROM messages WHERE session_id=? AND role='user'
        AND rewind_at IS NULL AND (created_at,rowid)>(?,?) LIMIT 1`).get(sessionId, latest.created_at, latest.rowid);
      if (!laterUser) return latest.created_at;
    }
  }
  return undefined;
}

export function applyManualAcpRebuild(
  db: Database.Database, sessionId: string, sdkSessionId: unknown, clearedAt: number | null, updatedAt: number,
): { updatedAt: number; reused?: true } {
  if (sdkSessionId !== null && typeof sdkSessionId !== 'string') throw new TypeError('Invalid original SDK id');
  const matches = "id=? AND status='active' AND agent_kind='acp' AND cleared_at IS ? AND sdk_session_id IS ?";
  if (!db.prepare('SELECT 1 FROM sessions WHERE ' + matches).get(sessionId, clearedAt, sdkSessionId)) {
    throw Object.assign(new Error('Original ACP session changed'), { code: 'PRECONDITION_FAILED' });
  }
  const existing = pendingAcpRebuild(db, sessionId, clearedAt);
  if (existing !== undefined) return { updatedAt: existing, reused: true };
  const history = db.prepare('SELECT MAX(created_at) AS last FROM messages WHERE session_id=?').get(sessionId) as { last: number | null };
  const timestamp = Math.max(updatedAt, (clearedAt ?? -1) + 1, (history.last ?? -1) + 1);
  if (!Number.isSafeInteger(timestamp)) {
    throw Object.assign(new Error('Cannot order manual handoff after session history'), { code: 'PRECONDITION_FAILED' });
  }
  const result = db.prepare('UPDATE sessions SET sdk_session_id=NULL, context_tokens=0, updated_at=?, list_message_count=NULL WHERE ' + matches)
    .run(timestamp, sessionId, clearedAt, sdkSessionId);
  if (result.changes !== 1) throw Object.assign(new Error('Original ACP session changed'), { code: 'PRECONDITION_FAILED' });
  return { updatedAt: timestamp };
}
