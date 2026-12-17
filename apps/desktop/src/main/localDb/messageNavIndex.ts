import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';

import {
  deriveNavRailEntriesFromDbRows,
  type NavRailEntry,
} from '../../shared/messageNavIndex.js';

import { getDbClient } from './client/current.js';
import type { DbClient } from './client/DbClient.js';
import { messages, sessions } from './schema.js';

const messageRowid = sql<number>`rowid`;

export async function readSessionNavIndex(
  sessionId: string,
  dbClient: DbClient = getDbClient(),
): Promise<NavRailEntry[]> {
  const db = dbClient.drizzle;
  const [sessionRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!sessionRow) return [];

  const clearedAtMs = sessionRow.clearedAt ?? null;
  const conds = [
    eq(messages.sessionId, sessionId),
    inArray(messages.role, ['user', 'assistant', 'ask_user']),
    isNull(messages.rewindAt),
    ...(clearedAtMs !== null ? [gt(messages.createdAt, clearedAtMs)] : []),
  ];

  const rows = await db
    .select({
      clientId: messages.clientId,
      role: messages.role,
      content: messages.content,
      agentMeta: messages.agentMeta,
      sessionId: messages.sessionId,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(and(...conds))
    .orderBy(asc(messages.createdAt), asc(messageRowid));

  return deriveNavRailEntriesFromDbRows(rows);
}
