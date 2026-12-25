import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current';
import { messages, sessions } from '../localDb/schema';

const messageRowid = sql<number>`rowid`;
const SCAN_PAGE_SIZE = 50;
const MAX_SCANNED_ROWS = 1000;

export async function findLatestAssistantTranscriptUuid(sessionId: string): Promise<string | undefined> {
  const db = getDbClient().drizzle;
  const [sessionRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const clearedAt = sessionRow?.clearedAt ?? null;
  for (let offset = 0; offset < MAX_SCANNED_ROWS; offset += SCAN_PAGE_SIZE) {
    const rows = await db
      .select({ agentMeta: messages.agentMeta })
      .from(messages)
      .where(and(
        eq(messages.sessionId, sessionId),
        eq(messages.role, 'assistant'),
        isNull(messages.rewindAt),
        clearedAt === null ? undefined : gt(messages.createdAt, clearedAt),
      ))
      .orderBy(desc(messages.createdAt), desc(messageRowid))
      .limit(SCAN_PAGE_SIZE)
      .offset(offset);
    for (const row of rows) {
      const meta = parseAgentMeta(row.agentMeta);
      const uuid = meta?.uuid;
      const parentUuid = meta?.parentUuid;
      if (typeof uuid === 'string' && uuid && !(typeof parentUuid === 'string' && parentUuid)) return uuid;
    }
    if (rows.length < SCAN_PAGE_SIZE) break;
  }
  return undefined;
}

function parseAgentMeta(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
