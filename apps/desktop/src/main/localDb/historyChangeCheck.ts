import { createHash } from 'node:crypto';
import { getDbClient } from './client/current.js';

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

export interface TaskArchiveHumanState {
  revision: string;
  lastHumanAt: number | null;
}

export async function readTaskArchiveHumanState(
  sessionId: string,
  client = getDbClient(),
): Promise<TaskArchiveHumanState | undefined> {
  const row = await client.queryOne<{ id: string | null; created_at: number | null }>(
    `SELECT latest.id AS id, latest.created_at AS created_at
    FROM sessions s
    LEFT JOIN (
      SELECT id, created_at FROM (
        SELECT id, created_at, rowid AS seq, CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END AS meta
        FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL
      ) WHERE trim(COALESCE(json_extract(meta, '$.sourcePlugin.pluginId'), '')) = ''
        AND (json_extract(meta, '$.origin') IS NULL OR
          (json_extract(meta, '$.origin.kind') = 'scheduler' AND json_extract(meta, '$.origin.scheduleId') GLOB 'hook:*'))
        AND json_extract(meta, '$.autoResume') IS NOT 1
        AND trim(COALESCE(json_extract(meta, '$.parentToolUseId'), json_extract(meta, '$.parent_tool_use_id'), '')) = ''
      ORDER BY created_at DESC, seq DESC LIMIT 1
    ) AS latest ON 1 = 1
    WHERE s.id = ? AND s.status = 'active' AND s.pinned_at IS NULL`,
    [sessionId, sessionId],
  );
  if (!row) return undefined;
  return {
    revision: row.id ? createHash('sha256').update(row.id).digest('hex') : 'empty',
    lastHumanAt: typeof row.created_at === 'number' && Number.isFinite(row.created_at) ? row.created_at : null,
  };
}

export async function readTaskArchiveHumanRevision(sessionId: string, client = getDbClient()): Promise<string | undefined> {
  return (await readTaskArchiveHumanState(sessionId, client))?.revision;
}
