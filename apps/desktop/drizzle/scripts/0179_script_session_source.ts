import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const hasColumns = (table: string, required: string[]) => {
    const rows = db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{ name: string }>;
    return required.every(name => rows.some(row => row.name === name));
  };
  if (!hasColumns('sessions', ['id', 'source', 'cleared_at', 'parent_session_id', 'forked_at_message_id']) ||
      !hasColumns('messages', ['session_id', 'client_id', 'role', 'created_at', 'agent_meta'])) return;
  db.exec(`
    UPDATE sessions
    SET source = 'scheduler'
    WHERE source = 'desktop'
      AND cleared_at IS NULL
      AND parent_session_id IS NULL
      AND forked_at_message_id IS NULL
      AND (
        SELECT CASE WHEN json_valid(m.agent_meta) THEN
          json_extract(m.agent_meta, '$.origin.kind') = 'scheduler'
          AND json_type(m.agent_meta, '$.origin.scheduleId') = 'text'
          AND trim(json_extract(m.agent_meta, '$.origin.scheduleId')) <> ''
          AND json_extract(m.agent_meta, '$.origin.scheduleId') NOT GLOB 'hook:*'
          AND json_extract(m.agent_meta, '$.origin.runId') IS NULL
          AND coalesce(json_extract(m.agent_meta, '$.autoReviewUserText.kind'), '')
            NOT IN ('delegated-continuation', 'scheduled-continuation')
          AND coalesce(m.client_id, '') NOT GLOB 'schedule-delivery:*'
        ELSE 0 END
        FROM messages m
        WHERE m.session_id = sessions.id AND m.role = 'user'
        ORDER BY m.created_at, m.rowid
        LIMIT 1
      );
  `);
}

module.exports = { run };
