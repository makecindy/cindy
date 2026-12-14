import { eq } from 'drizzle-orm';

import type { DbClient } from './client/DbClient.js';
import { clampAroundRadius } from './ipc/history.js';
import { hydrateLegacyUserTurnCosts, messageToCamelWithRowid } from './ipc/localHistoryViewReader.js';
import { sessions } from './schema.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';

type AroundRow = Parameters<typeof messageToCamelWithRowid>[0];
type SnapshotRow = AroundRow & { clearedAtMs: number | null };
type AnchorField = 'messageId' | 'clientId';
type AroundSnapshot =
  | { rows: SnapshotRow[]; clearedAtMs: number | null }
  | { missing: 'session' | 'message' };


function neighborRowids(side: 'before' | 'after'): string {
  const comparison = side === 'before' ? '<' : '>';
  const order = side === 'before' ? 'DESC' : 'ASC';
  return `SELECT m.rowid AS message_rowid
    FROM anchor a CROSS JOIN messages m
    WHERE m.session_id = a.session_id AND m.rewind_at IS NULL
      AND (a.cleared_at IS NULL OR m.created_at > a.cleared_at)
      AND (m.created_at, m.rowid) ${comparison} (a.created_at, a.message_rowid)
    ORDER BY m.created_at ${order}, m.rowid ${order}
    LIMIT ?`;
}

export async function readMessagesAroundSnapshot(
  client: DbClient,
  sid: string,
  id: string,
  radius: number,
  anchorField: AnchorField,
): Promise<AroundSnapshot> {
  const anchorColumn = anchorField === 'clientId' ? 'client_id' : 'id';
  const rows = await client.query<SnapshotRow>(
    `WITH anchor AS (
      SELECT m.rowid AS message_rowid, m.session_id, m.created_at, s.cleared_at
      FROM messages m JOIN sessions s ON s.id = m.session_id
      WHERE m.session_id = ? AND m.${anchorColumn} = ? AND m.rewind_at IS NULL
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)
      LIMIT 1
    ), window_rowids AS (
      SELECT message_rowid FROM (${neighborRowids('before')})
      UNION ALL SELECT message_rowid FROM anchor
      UNION ALL SELECT message_rowid FROM (${neighborRowids('after')})
    )
    SELECT m.rowid AS rowid, m.id, m.client_id AS clientId, m.session_id AS sessionId,
      m.role, m.content, m.tool_use_id AS toolUseId, m.agent_meta AS agentMeta,
      m.agent_kind AS agentKind, m.created_at AS createdAt, m.rewind_at AS rewindAt,
      a.cleared_at AS clearedAtMs
    FROM window_rowids w JOIN messages m ON m.rowid = w.message_rowid
    CROSS JOIN anchor a
    ORDER BY m.created_at, m.rowid`,
    [sid, id, radius, radius],
  );
  if (!rows.length) {
    const [session] = await client.drizzle.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sid)).limit(1);
    return { missing: session ? 'message' : 'session' };
  }
  return { rows, clearedAtMs: rows[0].clearedAtMs };
}

export async function readMessagesAround(
  client: DbClient,
  sessionId: unknown,
  anchorId: unknown,
  opts: unknown,
  restoreTaskImages?: (client: DbClient, rows: AroundRow[]) => Promise<AroundRow[]>,
  anchorField: AnchorField = 'messageId',
) {
  const sid = requireString(sessionId, 'sessionId');
  const id = requireString(anchorId, anchorField);
  const radius = clampAroundRadius((opts as { radius?: unknown } | undefined)?.radius);
  const snapshot = await readMessagesAroundSnapshot(client, sid, id, radius, anchorField);
  if ('missing' in snapshot) {
    throwIpcError('NOT_FOUND', snapshot.missing === 'session' ? 'Session 不存在' : 'Message 不存在');
  }
  const { rows, clearedAtMs } = snapshot;
  const restored = restoreTaskImages ? await restoreTaskImages(client, rows) : rows;
  return hydrateLegacyUserTurnCosts(restored.map(messageToCamelWithRowid), { clearedAtMs, contiguousWindow: true });
}
