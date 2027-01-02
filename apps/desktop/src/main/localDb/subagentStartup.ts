import type Database from 'better-sqlite3';
import { createLogger } from '../logger.js';

const log = createLogger('localDb/subagentStartup');

export function createSubagentStartupReconciler(startedAt = Math.floor(Date.now() - process.uptime() * 1000)) {
  let attempted = false;
  return (db: Database.Database, ownsRuntime: () => boolean): void => {
    if (attempted) return;
    attempted = true;
    try {
      if (!ownsRuntime()) return;
      db.prepare(`
        WITH previous AS MATERIALIZED (
          SELECT r.id, r.updated_at FROM subagent_runs r
          JOIN sessions s ON s.id = r.session_id
          WHERE r.provider IN ('claude-code', 'codex') AND r.status = 'running'
            AND r.started_at < @start AND r.updated_at < @start AND r.ended_at IS NULL
            AND r.deleted_at IS NULL AND r.rewind_at IS NULL
            AND s.remote_host_id IS NULL AND s.agent_device_id IS NULL
            AND s.status <> 'deleted' AND (s.cleared_at IS NULL OR r.started_at > s.cleared_at)
        )
        UPDATE subagent_runs SET status = 'stopped', ended_at = updated_at,
          capabilities = CASE WHEN provider = 'codex'
            THEN json_set(
              CASE WHEN json_valid(capabilities) = 1
                THEN CASE WHEN json_type(capabilities) = 'object' THEN capabilities ELSE '{}' END
                ELSE '{}' END,
              '$.stoppedOnRestart', json('true'))
            ELSE capabilities END
        WHERE status = 'running' AND (id, updated_at) IN (SELECT id, updated_at FROM previous)
      `).run({ start: startedAt });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      log.warn('subagent startup reconciliation failed', { code: typeof code === 'string' ? code : 'UNKNOWN' });
    }
  };
}

export const reconcileSubagentsAtStartup = createSubagentStartupReconciler();
