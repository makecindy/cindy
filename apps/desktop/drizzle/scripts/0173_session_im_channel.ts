import type Database from 'better-sqlite3';

function columnSet(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return new Set(rows.map(row => row.name));
}

function run(db: Database.Database): void {
  const sessionColumns = columnSet(db, 'sessions');
  if (
    !sessionColumns.has('id')
    || !sessionColumns.has('source')
    || !sessionColumns.has('status')
    || !sessionColumns.has('im_channel')
  ) {
    return;
  }

  const messageColumns = columnSet(db, 'messages');
  const hasMessageEvidence =
    messageColumns.has('session_id')
    && messageColumns.has('role')
    && messageColumns.has('agent_meta')
    && messageColumns.has('created_at');

  if (hasMessageEvidence) {
    db.exec(`
      UPDATE sessions
         SET im_channel = COALESCE(
           (
             SELECT CASE
               WHEN json_valid(m.agent_meta) AND json_type(m.agent_meta, '$.hookSource.im') = 'text'
                 THEN NULLIF(trim(json_extract(m.agent_meta, '$.hookSource.im')), '')
               WHEN json_valid(m.agent_meta) AND json_type(m.agent_meta, '$.imSource.im') = 'text'
                 THEN NULLIF(trim(json_extract(m.agent_meta, '$.imSource.im')), '')
             END
             FROM messages m
             WHERE m.session_id = sessions.id AND m.role = 'user'
             ORDER BY m.created_at ASC, m.rowid ASC LIMIT 1
           ),
           im_channel
         )
       WHERE source = 'desktop'
         AND status <> 'deleted'
         AND (im_channel IS NULL OR trim(im_channel) = '')
    `);

    db.exec(`
      UPDATE sessions
         SET im_channel = COALESCE(
           (
             SELECT CASE
               WHEN json_valid(m.agent_meta) AND json_type(m.agent_meta, '$.sourcePlugin.relay.platform') = 'text'
                 THEN NULLIF(trim(json_extract(m.agent_meta, '$.sourcePlugin.relay.platform')), '')
             END
             FROM messages m
             WHERE m.session_id = sessions.id AND m.role = 'user'
             ORDER BY m.created_at ASC, m.rowid ASC LIMIT 1
           ),
           im_channel
         )
       WHERE source = 'plugin'
         AND status <> 'deleted'
         AND (im_channel IS NULL OR trim(im_channel) = '' OR trim(im_channel) = 'im')
    `);
  }

  const pluginRequestColumns = columnSet(db, 'plugin_task_requests');
  if (
    pluginRequestColumns.has('id')
    && pluginRequestColumns.has('operation')
    && pluginRequestColumns.has('payload')
  ) {
    db.exec(`
      UPDATE sessions
         SET im_channel = 'im'
       WHERE source = 'plugin'
         AND status <> 'deleted'
         AND (im_channel IS NULL OR trim(im_channel) = '')
         AND EXISTS (
           SELECT 1
           FROM plugin_task_requests r
           WHERE r.id = sessions.id
             AND r.operation = 'create'
             AND json_valid(r.payload)
             AND json_extract(r.payload, '$.imProject') IS NOT NULL
         )
    `);
  }
}

module.exports = { run };
