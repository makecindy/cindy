import type Database from 'better-sqlite3';

function columnSet(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return new Set(rows.map(row => row.name));
}

function run(db: Database.Database): void {
  const columns = columnSet(db, 'sessions');
  if (!columns.has('inbox_handled_at') || !columns.has('status')) return;
  const shown = ['last_activity_at', 'user_send_at'].filter(column => columns.has(column));
  if (shown.length === 0) return;
  const shownAt = shown.length === 1 ? shown[0] : `COALESCE(${shown.join(', ')})`;
  db.exec(`
    UPDATE sessions
       SET inbox_handled_at = ${shownAt}
     WHERE status = 'active'
       AND inbox_handled_at IS NULL
       AND ${shownAt} IS NOT NULL
  `);
}

module.exports = { run };
