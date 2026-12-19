import { and, count, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { DbClient } from './client/DbClient.js';
import { messages } from './schema.js';

type LocalDrizzle = DbClient['drizzle'];

function messagesByRewindIndex() {
  return sql`${messages} INDEXED BY idx_messages_rewind_at`;
}

export async function fetchMessageCounts(db: LocalDrizzle, sessionIds: string[]): Promise<Map<string, number>> {
  if (!sessionIds.length) return new Map();
  const totals = await db.select({ sessionId: messages.sessionId, totalCount: count() })
    .from(messages)
    .where(inArray(messages.sessionId, sessionIds))
    .groupBy(messages.sessionId)
    .all();
  const requestedRows = totals.reduce((sum, row) => sum + Number(row.totalCount), 0);
  if (!requestedRows) return new Map();
  if (await countRewoundRowsUpTo(db, requestedRows + 1) > requestedRows) {
    return countActiveRowsBySession(db, sessionIds);
  }
  const rewound = await countRewoundRowsBySession(db, sessionIds);
  const counts = new Map<string, number>();
  for (const row of totals) {
    const active = Number(row.totalCount) - (rewound.get(row.sessionId) ?? 0);
    if (active > 0) counts.set(row.sessionId, active);
  }
  return counts;
}

async function countRewoundRowsUpTo(db: LocalDrizzle, limit: number): Promise<number> {
  const sample = db.select({ hit: sql<number>`1`.as('hit') })
    .from(messagesByRewindIndex())
    .where(isNotNull(messages.rewindAt))
    .limit(limit)
    .as('rewound_sample');
  const [row] = await db.select({ rows: count() }).from(sample).all();
  return Number(row?.rows ?? 0);
}

async function countRewoundRowsBySession(db: LocalDrizzle, sessionIds: string[]): Promise<Map<string, number>> {
  const rows = await db.select({ sessionId: sql<string>`${messages.sessionId}`, rewoundCount: count() })
    .from(messagesByRewindIndex())
    .where(and(isNotNull(messages.rewindAt), inArray(messages.sessionId, sessionIds)))
    .groupBy(messages.sessionId)
    .all();
  return new Map(rows.map(row => [row.sessionId, Number(row.rewoundCount)]));
}

async function countActiveRowsBySession(db: LocalDrizzle, sessionIds: string[]): Promise<Map<string, number>> {
  const rows = await db.select({ sessionId: messages.sessionId, activeCount: count() })
    .from(messages)
    .where(and(inArray(messages.sessionId, sessionIds), isNull(sql`+${messages.rewindAt}`)))
    .groupBy(messages.sessionId)
    .all();
  return new Map(rows.map(row => [row.sessionId, Number(row.activeCount)]));
}
