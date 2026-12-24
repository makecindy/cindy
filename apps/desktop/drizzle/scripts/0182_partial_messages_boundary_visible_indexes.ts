import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all('messages') as Array<{ name: string }>;
  const names = new Set(columns.map(column => column.name));
  if (!names.has('session_id') || !names.has('created_at') || !names.has('role') || !names.has('rewind_at')) return;
  db.exec(
    `CREATE INDEX IF NOT EXISTS \`idx_messages_session_boundary\` ON \`messages\` (\`session_id\`, \`created_at\`) WHERE "messages"."role" IN ('context_rebuild', 'agent_switch')`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS \`idx_messages_session_visible\` ON \`messages\` (\`session_id\`, \`created_at\`) WHERE "messages"."role" IN ('user', 'assistant') AND "messages"."rewind_at" IS NULL`,
  );
}

module.exports = { run };
