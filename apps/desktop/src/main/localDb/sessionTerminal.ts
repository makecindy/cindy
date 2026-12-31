import { notRuntimeNoticeSql } from '@cindy/maker-shared/runtime-notice';
import { sessionErrorAttentionCutoffMs } from '@cindy/maker-shared/session-activity';
import { and, desc, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import type { DbClient } from './client/DbClient';
import { getDbClient } from './client/current';
import { messages } from './schema';

const messageRowid = sql<number>`"messages"."rowid"`;

export function nonTerminalBoundaryMessageSql(alias: 'tail' | 'm'): string {
  return `${notRuntimeNoticeSql(alias)} AND NOT (
    ${alias}.role IN ('agent_switch', 'context_rebuild')
    OR CASE
      WHEN ${alias}.role = 'assistant' AND json_valid(${alias}.agent_meta) THEN
        CASE WHEN (
          json_type(${alias}.agent_meta, '$.modelChange') IS 'object'
          OR json_type(${alias}.agent_meta, '$.contextRebuild') IS 'object'
          OR json_type(${alias}.agent_meta, '$.sessionImport') IS 'object'
          OR json_type(${alias}.agent_meta, '$.taskMove') IS 'object'
        ) THEN ${alias}.content IN ('""', '') ELSE 0 END
      ELSE 0
    END IS 1
  )`;
}

export function nonTerminalBoundaryMessage(alias?: 'tail') {
  if (alias === 'tail') {
    return sql.raw(nonTerminalBoundaryMessageSql('tail'));
  }
  return sql`${sql.raw(notRuntimeNoticeSql('"messages"'))} AND NOT (
    ${messages.role} IN ('agent_switch', 'context_rebuild')
    OR CASE
      WHEN ${messages.role} = 'assistant' AND json_valid(${messages.agentMeta}) THEN
        CASE WHEN (
          json_type(${messages.agentMeta}, '$.modelChange') IS 'object'
          OR json_type(${messages.agentMeta}, '$.contextRebuild') IS 'object'
          OR json_type(${messages.agentMeta}, '$.sessionImport') IS 'object'
          OR json_type(${messages.agentMeta}, '$.taskMove') IS 'object'
        ) THEN ${messages.content} IN ('""', '') ELSE 0 END
      ELSE 0
    END IS 1
  )`;
}

export interface SessionTerminalHint {
  status: 'error';
  createdAt?: number;
}

export async function readLatestSessionTerminal(
  sessionId: string,
  clearedAt: number | null,
): Promise<SessionTerminalHint | undefined> {
  const db = getDbClient().drizzle;
  const where: SQL<unknown>[] = [
    eq(messages.sessionId, sessionId),
    isNull(messages.rewindAt),
    nonTerminalBoundaryMessage(),
  ];
  if (clearedAt !== null) where.push(gt(messages.createdAt, clearedAt));
  const [latest] = await db
    .select({
      role: messages.role,
      content: sql<string | null>`CASE WHEN ${messages.role} = 'error' THEN ${messages.content} END`,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(and(...where))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  if (latest?.role !== 'error') return undefined;
  if (typeof latest.content === 'string') {
    try {
      const parsed = JSON.parse(latest.content) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).dismissed === true
      ) {
        return undefined;
      }
    } catch {
    }
  }
  return {
    status: 'error',
    ...(Number.isFinite(latest.createdAt) ? { createdAt: latest.createdAt } : {}),
  };
}

export function undismissedSidebarError() {
  return sql`CASE WHEN json_valid(${messages.content})
    THEN json_extract(${messages.content}, '$.dismissed') IS NOT 1 ELSE 1 END`;
}

export function sidebarErrorOccurredAfter(cutoff: number) {
  return sql`(CASE WHEN json_valid(${messages.content}) THEN
    CASE WHEN json_type(${messages.content}, '$.occurredAtMs') IN ('integer', 'real')
        AND json_extract(${messages.content}, '$.occurredAtMs') > 0
      THEN json_extract(${messages.content}, '$.occurredAtMs')
      ELSE ${messages.createdAt} END
    ELSE ${messages.createdAt} END) > ${cutoff}`;
}

export async function readSidebarErrorTailIds(
  db: DbClient['drizzle'],
  boundaries: ReadonlyArray<readonly [sessionId: string, clearedAt: number | null]>,
  nowMs: number = Date.now(),
): Promise<Set<string>> {
  if (boundaries.length === 0) return new Set();
  const cutoff = sessionErrorAttentionCutoffMs(nowMs);
  const requested = sql`json_each(${JSON.stringify(Object.fromEntries(boundaries))}) AS requested`;
  const rows = await db.select({ id: messages.sessionId })
    .from(requested)
    .innerJoin(messages, sql`${messageRowid} = (
      SELECT tail.rowid FROM messages tail
      WHERE tail.session_id = requested.key AND tail.rewind_at IS NULL
        AND tail.created_at > COALESCE(requested.value, 0)
        AND ${nonTerminalBoundaryMessage('tail')}
      ORDER BY tail.created_at DESC, tail.rowid DESC LIMIT 1
    )`)
    .where(sql`CASE WHEN ${messages.role} = 'error'
      THEN (${sidebarErrorOccurredAfter(cutoff)}) AND (${undismissedSidebarError()}) ELSE 0 END`);
  return new Set(rows.map(row => row.id));
}
