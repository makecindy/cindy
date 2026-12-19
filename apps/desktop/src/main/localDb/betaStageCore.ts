import type Database from 'better-sqlite3';
import {
  checkMigrationCompatibility,
  readMigrationStartVersion,
  runMigrationReplay,
} from './migrationRunner';
import { initializeTaskTagPresets } from './taskTagPresets';

function pauseRestoredWork(db: Database.Database) {
  const now = Date.now();
  db.prepare(`UPDATE schedules
    SET status = 'paused', next_fire_at = NULL, schedule_revision = schedule_revision + 1, updated_at = ?
    WHERE status = 'active'`).run(now);
  db.prepare(`UPDATE schedule_runs SET status = 'interrupted', finished_at = ?
    WHERE status = 'running'`).run(now);
  db.prepare(`UPDATE session_goals SET status = 'paused', updated_at = ?
    WHERE status IN ('active', 'usageLimited')`).run(now);
  const pauseQueue = db.prepare(`UPDATE agent_input_queue_snapshots
    SET payload = json_insert(payload, '$[#]', json_object('type', @marker, 'version', 1))
    WHERE session_id IS NOT NULL AND json_array_length(payload) > 0 AND NOT EXISTS (
      SELECT 1 FROM json_each(payload) AS item
      WHERE CASE WHEN item.type = 'object' THEN
        json_extract(item.value, '$.type') = @marker AND json_extract(item.value, '$.version') = 1
        AND (SELECT count(*) FROM json_each(item.value)) = 2
      ELSE 0 END
    )`);
  pauseQueue.run({ marker: 'queue-user-paused' });
  pauseQueue.run({ marker: 'orca-report-stop' });
  db.exec(`
    UPDATE sessions SET active_turn_started_at = NULL, active_turn_pid = NULL
      WHERE active_turn_started_at IS NOT NULL OR active_turn_pid IS NOT NULL;
    UPDATE orca_workers SET pending_remote_report = NULL WHERE pending_remote_report IS NOT NULL;
    UPDATE wechat_inbox SET status = 'cancelled', lease_until = NULL
      WHERE status IN ('pending','dispatching','accepted_running','waiting_desktop','delivery_pending');
    UPDATE wechat_outbox SET status = 'failed_terminal' WHERE status IN ('pending','sending');
  `);
  const restoredToIngressSchema = !!db.prepare(
    `SELECT 1 FROM pragma_table_info('agent_input_queue_snapshots') WHERE name = 'phase'`).get();
  if (restoredToIngressSchema) {
    db.prepare(`UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
      WHERE source IS NOT NULL AND phase IN ('pending', 'claimed')`).run();
  }
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_inbox_waits'`).get()) {
    db.prepare(`UPDATE task_inbox_waits SET state = 'cancelled', matched_event_id = NULL
      WHERE state <> 'cancelled'`).run();
  }
}

export function migrateBetaStage(db: Database.Database, drizzleDir: string, schema: number, restoring: boolean) {
  if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
    throw new Error('BETA_RECOVERY_PENDING_JOURNAL');
  }
  db.pragma('foreign_keys = ON');
  db.transaction(() => {
    const currentVersion = readMigrationStartVersion(db);
    if (currentVersion > schema || (currentVersion >= 0) !== restoring) {
      throw new Error('BETA_RECOVERY_INVALID_SCHEMA');
    }
    runMigrationReplay(db, {
      drizzleDir,
      currentVersion,
      onMigrationHistoryWriteFailed: ({ error }) => { throw error; },
    });
    if (currentVersion < 110) initializeTaskTagPresets(db);
    const report = checkMigrationCompatibility(db, drizzleDir);
    if (!report.compatible || report.databaseVersion !== schema) {
      throw new Error('BETA_RECOVERY_UNVERIFIED_MIGRATIONS');
    }
    if (restoring) pauseRestoredWork(db);
    if (db.pragma('integrity_check(1)', { simple: true }) !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('BETA_RECOVERY_INVALID_DATABASE');
    }
  }).immediate();
}
