import { parseTurnEndRecord, type TurnEndRecord } from '@cindy/maker-shared/turn-end';
import { and, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';

import type { DbClient } from './client/DbClient.js';
import { getDbClient } from './client/current.js';
import { patchMessageAgentMetaWithResultRow } from './messageMutations.js';
import { messages } from './schema.js';

const RECENT_MESSAGE_LIMIT = 20;
const messageRowid = sql<number>`"messages"."rowid"`;

export async function saveTurnEndRecord(
  client: DbClient,
  sessionId: string,
  record: TurnEndRecord,
  anchorAt = record.endedAt,
): Promise<boolean> {
  const [anchor] = await client.drizzle
    .select({ clientId: messages.clientId })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      inArray(messages.role, ['assistant', 'user']),
      isNull(messages.rewindAt),
      lte(messages.createdAt, anchorAt),
    ))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  if (!anchor?.clientId) return false;
  return (await patchMessageAgentMetaWithResultRow(client, sessionId, anchor.clientId, { turnEnd: record })) !== null;
}

export async function readLatestTurnEndRecord(
  sessionId: string,
  turnStartedAt: number | null,
): Promise<TurnEndRecord | null> {
  const rows = await getDbClient().drizzle
    .select({ agentMeta: messages.agentMeta })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      inArray(messages.role, ['assistant', 'user']),
      isNull(messages.rewindAt),
    ))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(RECENT_MESSAGE_LIMIT);
  for (const { agentMeta } of rows) {
    if (!agentMeta) continue;
    try {
      const record = parseTurnEndRecord((JSON.parse(agentMeta) as { turnEnd?: unknown } | null)?.turnEnd);
      if (record) return record.endedAt >= (turnStartedAt ?? 0) ? record : null;
    } catch {
      continue;
    }
  }
  return null;
}
