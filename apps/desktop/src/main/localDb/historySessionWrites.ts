import type Database from 'better-sqlite3';

/** Temp table read by the history view revision; see installHistorySessionWriteCounters. */
export const HISTORY_SESSION_WRITES_TABLE = 'history_session_writes';

/**
 * Per-session write counters for history view revisions, on this connection only.
 *
 * History pages used `total_changes()` as their "anything may have changed" signal. It counts
 * every write on the connection (other tasks, usage accounting, notifications), so an unchanged
 * history looked changed on every read: phones re-projected whole pages and re-fetched expanded
 * details, and the settled page cache missed whenever the app was busy. These TEMP triggers bump
 * one counter per session for any write to its messages or to its clear boundary
 * (`sessions.cleared_at`), all a history page reads; usage totals and `updated_at` on the session
 * row do not count. Writes from other connections still move `data_version`.
 *
 * TEMP objects are not stored in the database file: no migration, and older clients are
 * unaffected. Create them after the connection's `temp_store` pragma (#3841); the reader falls
 * back to the connection-wide counter when they are missing.
 *
 * Keep this function self-contained: the inline worker embeds its source.
 */
export function installHistorySessionWriteCounters(db: Database.Database): void {
  const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (!hasTable('messages') || !hasTable('sessions')) return;
  const bump = (sessionId: string) => `INSERT INTO temp.history_session_writes(session_id, version) VALUES (${sessionId}, 1)
      ON CONFLICT(session_id) DO UPDATE SET version = version + 1;`;
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS history_session_writes (
      session_id TEXT PRIMARY KEY NOT NULL,
      version INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TEMP TRIGGER IF NOT EXISTS history_session_writes_message_insert
    AFTER INSERT ON main.messages BEGIN ${bump('NEW.session_id')} END;
    CREATE TEMP TRIGGER IF NOT EXISTS history_session_writes_message_update
    AFTER UPDATE ON main.messages BEGIN
      ${bump('NEW.session_id')}
      INSERT INTO temp.history_session_writes(session_id, version)
        SELECT OLD.session_id, 1 WHERE OLD.session_id IS NOT NEW.session_id
        ON CONFLICT(session_id) DO UPDATE SET version = version + 1;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS history_session_writes_message_delete
    AFTER DELETE ON main.messages BEGIN ${bump('OLD.session_id')} END;
    CREATE TEMP TRIGGER IF NOT EXISTS history_session_writes_session_clear
    AFTER UPDATE OF cleared_at ON main.sessions WHEN OLD.cleared_at IS NOT NEW.cleared_at
    BEGIN ${bump('NEW.id')} END;
    CREATE TEMP TRIGGER IF NOT EXISTS history_session_writes_session_delete
    AFTER DELETE ON main.sessions BEGIN ${bump('OLD.id')} END;
  `);
}
