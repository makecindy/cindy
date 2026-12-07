import { createHash } from 'node:crypto';
import { getDbClient } from './client/current.js';

/** Existence only: no message text, metadata or session identifiers leave the reader.
 * Scheduler-authored turns do not count as human conversation changes; manual replies
 * inside the same session do. Malformed or absent origin metadata remains a change.
 */
export async function hasConversationChanges(from: number, to: number): Promise<boolean> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to)
    throw new Error('INVALID_RANGE');
  const hit = await getDbClient().queryOne<{ found: number }>(
    `
    SELECT 1 AS found FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE m.created_at >= ? AND m.created_at < ? AND m.rewind_at IS NULL
      AND s.status <> 'deleted' AND m.role IN ('user', 'assistant')
      AND COALESCE(json_extract(CASE WHEN json_valid(m.agent_meta) THEN m.agent_meta ELSE '{}' END, '$.origin.kind'), '') <> 'scheduler'
      AND (m.role = 'user' OR COALESCE((
        SELECT json_extract(CASE WHEN json_valid(u.agent_meta) THEN u.agent_meta ELSE '{}' END, '$.origin.kind')
        FROM messages u WHERE u.session_id = m.session_id AND u.role = 'user' AND u.rewind_at IS NULL
          AND (u.created_at < m.created_at OR (u.created_at = m.created_at AND u.rowid <= m.rowid))
        ORDER BY u.created_at DESC, u.rowid DESC LIMIT 1
      ), '') <> 'scheduler')
    LIMIT 1`,
    [from, to],
  );
  return Boolean(hit);
}

/** Stable across display-cache eviction. No message body or origin metadata leaves the host. Inactive tasks have no revision. */
export async function readTaskArchiveHumanRevision(sessionId: string): Promise<string | undefined> {
  const row = await getDbClient().queryOne<{ id: string | null }>(
    `SELECT (SELECT id FROM (
      SELECT id, created_at, rowid AS seq, CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END AS meta
      FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL
    ) WHERE trim(COALESCE(json_extract(meta, '$.sourcePlugin.pluginId'), '')) = ''
      AND (json_extract(meta, '$.origin') IS NULL OR
        (json_extract(meta, '$.origin.kind') = 'scheduler' AND json_extract(meta, '$.origin.scheduleId') GLOB 'hook:*'))
      AND json_extract(meta, '$.autoResume') IS NOT 1
      AND trim(COALESCE(json_extract(meta, '$.parentToolUseId'), json_extract(meta, '$.parent_tool_use_id'), '')) = ''
    ORDER BY created_at DESC, seq DESC LIMIT 1) AS id
    FROM sessions WHERE id = ? AND status = 'active'`,
    [sessionId, sessionId],
  );
  if (!row) return undefined;
  return row.id ? createHash('sha256').update(row.id).digest('hex') : 'empty';
}
