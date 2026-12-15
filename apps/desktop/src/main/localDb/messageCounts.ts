import { and, count, inArray, isNull, sql } from 'drizzle-orm';
import type { DbClient } from './client/DbClient.js';
import { messages } from './schema.js';

export async function fetchMessageCounts(db: DbClient['drizzle'], sessionIds: string[]): Promise<Map<string, number>> {
  if (!sessionIds.length) return new Map();
  const rows = await db.select({ sessionId: messages.sessionId, cnt: count() })
    .from(messages)
    .where(and(inArray(messages.sessionId, sessionIds), isNull(sql`+${messages.rewindAt}`)))
    .groupBy(messages.sessionId).all();
  return new Map(rows.map(row => [row.sessionId, Number(row.cnt)]));
}
