import type Database from 'better-sqlite3';

export const SCHEDULE_INDEX_WRITES_TABLE = 'schedule_index_writes';

export function installScheduleIndexWriteCounters(db: Database.Database): void {
  const watched = {
    schedule_runs: ['id', 'schedule_id', 'session_id', 'status', 'cost_attribution', 'read_at', 'fired_at',
      'finished_at', 'error_msg', 'result_text', 'pre_run_hook_result'],
    schedules: ['id', 'name', 'status', 'source', 'next_fire_at', 'working_dir', 'project_config_id',
      'target_session_id', 'persistent_session', 'legacy_session_fallback', 'workspace_kind'],
    sessions: ['id', 'title', 'status', 'source', 'workspace_kind', 'working_dir'],
  };
  const hasColumns = (table: string, columns: string[]) => {
    const present = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table));
    return columns.every((column) => present.has(column));
  };
  if (!hasColumns('schedule_session_latest_runs', ['session_id', 'run_id'])
    || !hasColumns('schedules', ['updated_at']) || !hasColumns('sessions', ['updated_at'])
    || !Object.entries(watched).every(([table, columns]) => hasColumns(table, columns))) return;
  const bump = 'BEGIN UPDATE schedule_index_writes SET version = version + 1; END;';
  const changed = (columns: string[]) => columns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(' OR ');
  const updateTriggers = Object.entries(watched).map(([table, columns]) => `
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_${table}_update
    AFTER UPDATE OF ${columns.join(', ')} ON main.${table} WHEN ${changed(columns)} ${bump}`).join('');
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS schedule_index_writes (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      epoch TEXT NOT NULL,
      version INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO temp.schedule_index_writes VALUES (1, lower(hex(randomblob(16))), 0);
    ${updateTriggers}
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_schedule_runs_insert
    AFTER INSERT ON main.schedule_runs ${bump}
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_schedule_runs_delete
    AFTER DELETE ON main.schedule_runs ${bump}
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_schedules_insert
    AFTER INSERT ON main.schedules ${bump}
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_schedules_delete
    AFTER DELETE ON main.schedules ${bump}
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_schedules_legacy_order
    AFTER UPDATE OF updated_at ON main.schedules
    WHEN NEW.legacy_session_fallback = 1 AND OLD.updated_at IS NOT NEW.updated_at ${bump}
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_sessions_insert
    AFTER INSERT ON main.sessions WHEN NEW.source = 'scheduler' ${bump}
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_sessions_delete
    AFTER DELETE ON main.sessions ${bump}
    CREATE TEMP TRIGGER IF NOT EXISTS schedule_index_writes_sessions_legacy_read_at
    AFTER UPDATE OF updated_at ON main.sessions
    WHEN OLD.updated_at IS NOT NEW.updated_at
      AND NEW.source = 'scheduler' AND NEW.title LIKE '[Schedule] %'
      AND (NEW.status IS NOT 'active' OR NOT EXISTS (
        SELECT 1 FROM main.schedule_session_latest_runs AS latest
        JOIN main.schedule_runs AS run ON run.id = latest.run_id
        JOIN main.schedules AS schedule ON schedule.id = run.schedule_id
        WHERE latest.session_id = NEW.id AND schedule.source IS NOT 'bot'
      )) ${bump}
  `);
}
