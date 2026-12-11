import type Database from 'better-sqlite3';

import { createLogger } from '../logger';

const log = createLogger('orca-stranded-lead-reconcile');

export function reconcileStrandedOrcaLeads(db: Database.Database): void {
  try {
    const run = db.transaction(() => {
      const archivedTeams = db.prepare(`
        UPDATE orca_teams SET status = 'completed', completed_at = ?, updated_at = ?
        WHERE status = 'active' AND lead_session_id IN (
          SELECT id FROM sessions WHERE source = 'side-chat' AND side_chat_close_pending = 1 AND status = 'archived'
        )
      `).run(Date.now(), Date.now()).changes;
      const archivedWorkerSessions = db
        .prepare(
          `UPDATE sessions SET status = 'archived'
           WHERE orca_role = 'worker' AND status = 'active'
             AND id IN (
               SELECT w.session_id FROM orca_workers w
               JOIN orca_teams t ON w.team_id = t.id
               WHERE t.status != 'active'
             )`,
        )
        .run().changes;

      const doneWorkers = db
        .prepare(
          `UPDATE orca_workers SET status = 'done'
           WHERE status != 'done'
             AND team_id IN (SELECT id FROM orca_teams WHERE status != 'active')`,
        )
        .run().changes;

      const clearedLeads = db
        .prepare(
          `UPDATE sessions SET orca_role = NULL
           WHERE orca_role = 'lead'
             AND id NOT IN (
               SELECT lead_session_id FROM orca_teams WHERE status = 'active'
             )`,
        )
        .run().changes;

      const promotedLeads = db.prepare(`
        UPDATE sessions SET side_chat_promoted = 1
        WHERE source = 'side-chat' AND side_chat_promoted = 0 AND status <> 'deleted'
          AND id IN (
            SELECT team.lead_session_id FROM orca_teams team
            WHERE team.status IN ('active', 'completed', 'cancelled')
              AND EXISTS (SELECT 1 FROM orca_workers worker WHERE worker.team_id = team.id)
          )
      `).run().changes;
      db.prepare(`
        UPDATE sessions SET side_chat_close_pending = 0
        WHERE source = 'side-chat' AND side_chat_close_pending = 1 AND status = 'archived'
      `).run();
      return { archivedTeams, archivedWorkerSessions, doneWorkers, clearedLeads, promotedLeads };
    });

    const res = run();
    if (res.archivedTeams || res.archivedWorkerSessions || res.doneWorkers || res.clearedLeads || res.promotedLeads) {
      log.warn(
        JSON.stringify({
          event: 'localDb.reconcile.strandedOrcaState.cleared',
          ...res,
          reason:
            'repaired an interrupted Orca lifecycle change',
        }),
      );
    }
  } catch (err) {
    log.warn(
      JSON.stringify({
        event: 'localDb.reconcile.strandedOrcaState.failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}
