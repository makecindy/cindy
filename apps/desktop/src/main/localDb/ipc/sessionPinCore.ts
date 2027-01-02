import { and, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { canPinBotDmThreadSql, isBotDmThreadSql } from '../botDmThreadAuthorityCore.js';
import type { DbClient } from '../client/DbClient.js';
import { sessions } from '../schema.js';

export type SessionPinWrite = 'topic' | 'task' | 'unchanged';

export async function writeSessionPin(
  db: DbClient['drizzle'],
  id: string,
  taskPinnedAt: number | null,
  mode: 'patch-meta' | 'update',
  pinning = taskPinnedAt != null,
): Promise<SessionPinWrite> {
  const topic = sql<number>`${sql.raw(isBotDmThreadSql)}`;
  const taskCondition = mode === 'patch-meta' ? and(
    ne(sessions.status, 'deleted'),
    pinning ? isNull(sessions.pinnedAt) : or(isNotNull(sessions.pinnedAt), isNotNull(sessions.summary)),
  ) : undefined;
  const topicCondition = pinning
    ? and(isNull(sessions.pinnedAt), sql.raw(canPinBotDmThreadSql))
    : and(ne(sessions.status, 'deleted'), isNotNull(sessions.pinnedAt));
  const [written] = await db.update(sessions)
    .set(pinning
      ? { pinnedAt: sql`CASE WHEN ${topic} THEN ${Date.now()} ELSE ${taskPinnedAt} END` }
      : { pinnedAt: null, summary: sql`CASE WHEN ${topic} THEN ${sessions.summary} ELSE NULL END` })
    .where(and(eq(sessions.id, id), or(and(topic, topicCondition), and(sql`NOT ${topic}`, taskCondition))))
    .returning({ topic });
  if (!written) return 'unchanged';
  return written.topic ? 'topic' : 'task';
}

export function assertSessionPinAvailable(row: { status: string; pinnedAt: number | null }, pinning: boolean): void {
  if (row.status === 'deleted') throwIpcError('PRECONDITION_FAILED', '已删除的任务不能置顶或取消置顶');
  if (pinning && row.pinnedAt == null) throwIpcError('PRECONDITION_FAILED', 'Private topic is unavailable');
}
