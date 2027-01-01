import type Database from 'better-sqlite3';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { createLogger } from '../logger.js';
import type { DbClient } from './client/DbClient.js';
import { drizzleForWrite } from './client/drizzleProxy.js';
import { messages } from './schema.js';

const log = createLogger('localDb/staleAsyncAskUserReconcile');

function isAsyncAskUserContentSql() {
  return sql`(
    json_extract(${messages.content}, '$.delivery') = 'async'
    OR json_extract(${messages.content}, '$.requestId') GLOB 'async-question:*'
    OR json_extract(${messages.content}, '$.requestId') GLOB 'codex:*:async:*'
  )`;
}

function cancelledContentSql() {
  return sql`json_set(${messages.content}, '$.status', 'cancelled', '$.answers', json('{}'))`;
}

function cancelledAgentMetaSql(acceptedAt: number) {
  return sql`json_set(
    CASE WHEN json_valid(${messages.agentMeta}) AND json_type(${messages.agentMeta}) = 'object'
      THEN ${messages.agentMeta} ELSE '{}' END,
    '$.autoReviewUserText',
    json_object('acceptedAt', ${acceptedAt}, 'text', '')
  )`;
}

function hasMessagesTable(db: Database.Database): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get());
}

const CARD_ROWIDS_FROM_INDEXES_SQL = `
  SELECT authority.rowid FROM messages AS authority INDEXED BY idx_messages_session_authority
  WHERE authority.role IN ('user', 'ask_user', 'plan_review')
    AND authority.rewind_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM messages AS visible INDEXED BY idx_messages_session_visible
      WHERE visible.session_id = authority.session_id
        AND visible.created_at = authority.created_at
        AND visible.rowid = authority.rowid
        AND visible.role IN ('user', 'assistant')
        AND visible.rewind_at IS NULL
    )`;

function canFindCardsFromIndexes(db: Database.Database): boolean {
  return db.prepare(`
    SELECT count(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages'
      AND name IN ('idx_messages_session_authority', 'idx_messages_session_visible')
  `).pluck().get() === 2;
}

export function reconcileStaleAsyncAskUserRows(db: Database.Database, acceptedAt = Date.now()): number {
  if (!hasMessagesTable(db)) return 0;
  const fromIndexes = canFindCardsFromIndexes(db);
  const result = db.prepare(`
    UPDATE messages ${fromIndexes ? 'NOT INDEXED' : ''}
    SET
      content = json_set(content, '$.status', 'cancelled', '$.answers', json('{}')),
      agent_meta = json_set(
        CASE WHEN json_valid(agent_meta) AND json_type(agent_meta) = 'object' THEN agent_meta ELSE '{}' END,
        '$.autoReviewUserText',
        json_object('acceptedAt', ?, 'text', '')
      )
    WHERE ${fromIndexes ? `rowid IN (${CARD_ROWIDS_FROM_INDEXES_SQL})` : "role IN ('user', 'ask_user', 'plan_review')"}
      AND role = 'ask_user'
      AND rewind_at IS NULL
      AND json_valid(content)
      AND json_extract(content, '$.status') = 'pending'
      AND (
        json_extract(content, '$.delivery') = 'async'
        OR json_extract(content, '$.requestId') GLOB 'async-question:*'
        OR json_extract(content, '$.requestId') GLOB 'codex:*:async:*'
      )
  `).run(acceptedAt);
  return result.changes;
}

export function reconcileStaleAsyncAskUserRowsAtStartup(db: Database.Database): void {
  try {
    const startedAt = performance.now();
    const cleared = reconcileStaleAsyncAskUserRows(db);
    const elapsedMs = Math.round(performance.now() - startedAt);
    log.info(JSON.stringify({ event: 'localDb.reconcile.staleAsyncAskUser.cleared', cleared, elapsedMs }));
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    log.warn(JSON.stringify({
      event: 'localDb.reconcile.staleAsyncAskUser.failed',
      code: typeof code === 'string' ? code : 'UNKNOWN',
    }));
  }
}

export async function cancelPendingAsyncAskUserByRequestId(
  client: DbClient,
  sessionId: string,
  requestId: string,
  acceptedAt = Date.now(),
  live?: { clientId: string; withdrawalReason?: string },
): Promise<Array<typeof messages.$inferSelect>> {
  if (!sessionId || !requestId) return [];
  const restarted = client.captureWorkerRestart?.();
  const cancel = (check?: () => void) => drizzleForWrite(client, check)
    .update(messages)
    .set({
      content: live?.withdrawalReason === undefined ? cancelledContentSql()
        : sql`json_set(${cancelledContentSql()}, '$.withdrawalReason', ${live.withdrawalReason})`,
      agentMeta: cancelledAgentMetaSql(acceptedAt),
    })
    .where(and(
      eq(messages.sessionId, sessionId),
      live ? eq(messages.clientId, live.clientId) : undefined,
      sql`${messages.role} IN ('user', 'ask_user', 'plan_review')`,
      eq(messages.role, 'ask_user'),
      isNull(messages.rewindAt),
      sql`json_valid(${messages.content})`,
      sql`json_extract(${messages.content}, '$.status') = 'pending'`,
      sql`json_extract(${messages.content}, '$.requestId') = ${requestId}`,
      isAsyncAskUserContentSql(),
    ))
    .returning();
  try {
    return await cancel();
  } catch (error) {
    if (!restarted?.()) throw error;
    return cancel(() => {
      if (!restarted()) throw error;
    });
  }
}
