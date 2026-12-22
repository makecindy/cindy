import type Database from 'better-sqlite3';

export interface OrcaIdentityWrite {
  workerId: string;
  leadSessionId?: string;
  previousRole: string;
  previousLabel: string | null;
  role: string;
  label: string | null;
  previousTitle: string | null;
  nextTitle: string | null;
  now: number;
}

export function updateOrcaIdentity(db: Database.Database, input: OrcaIdentityWrite) {
  return db.transaction(() => {
    const row = db.prepare(`SELECT w.team_id AS teamId, w.session_id AS sessionId FROM orca_workers w
      JOIN orca_teams t ON t.id = w.team_id AND t.status = 'active'
      JOIN sessions s ON s.id = w.session_id AND s.status = 'active'
      WHERE w.id = ? AND w.role = ? AND w.label IS ? AND (? IS NULL OR t.lead_session_id = ?)`)
      .get(input.workerId, input.previousRole, input.previousLabel, input.leadSessionId ?? null,
        input.leadSessionId ?? null) as { teamId: string; sessionId: string } | undefined;
    if (!row) return { ok: false as const, errorCode: 'NOT_FOUND' as const };
    if (input.label !== null) {
      db.prepare(`UPDATE orca_workers SET label = label || '~' || id, updated_at = ?
        WHERE team_id = ? AND id <> ? AND lower(label) = lower(?)
        AND session_id IN (SELECT id FROM sessions WHERE status <> 'active')`)
        .run(input.now, row.teamId, input.workerId, input.label);
    }
    db.prepare('UPDATE orca_workers SET role = ?, label = ?, updated_at = ? WHERE id = ?')
      .run(input.role, input.label, input.now, input.workerId);
    const changed = input.nextTitle !== null && input.previousTitle !== null &&
      db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND title = ?')
        .run(input.nextTitle, input.now, row.sessionId, input.previousTitle).changes === 1;
    return { ok: true as const, renamedSessionId: changed ? row.sessionId : null };
  })();
}

export function markOrcaMemberRole(db: Database.Database, input: { sessionId: string; role: 'lead' | 'worker' }) {
  return db.transaction(() => {
    const join = input.role === 'lead' ? 't.lead_session_id = s.id'
      : 'EXISTS (SELECT 1 FROM orca_workers w WHERE w.team_id = t.id AND w.session_id = s.id)';
    const row = db.prepare(`SELECT s.orca_role AS role, t.lead_session_id AS lead FROM sessions s
      JOIN orca_teams t ON ${join} WHERE s.id = ? AND s.status = 'active' AND s.source <> 'review' AND t.status = 'active'`)
      .get(input.sessionId) as { role: string | null; lead: string } | undefined;
    if (!row) throw new Error('[PRECONDITION_FAILED] Session is not an active team member');
    const changed = row.role !== input.role;
    if (changed) db.prepare('UPDATE sessions SET orca_role = ? WHERE id = ?').run(input.role, input.sessionId);
    return { changed, lead: row.lead };
  })();
}

export function promoteOrcaSideChatLead(db: Database.Database,
  input: { sessionId: string; teamId: string; workerId: string }, assertCommit?: () => void,
): { parentSessionId: string | null } | undefined {
  const promote = () => {
    const changed = db.prepare(`UPDATE sessions SET side_chat_promoted = 1
      WHERE id = ? AND source = 'side-chat' AND side_chat_promoted = 0 AND status <> 'deleted'
      AND EXISTS (SELECT 1 FROM orca_teams team JOIN orca_workers worker ON worker.team_id = team.id
        WHERE team.id = ? AND team.lead_session_id = sessions.id AND worker.id = ?)
      RETURNING parent_session_id AS parentSessionId`).get(input.sessionId, input.teamId, input.workerId) as
        { parentSessionId: string | null } | undefined;
    assertCommit?.();
    return changed;
  };
  return assertCommit ? db.transaction(promote).immediate() : promote();
}
