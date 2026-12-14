import { and, eq, gt, isNull, sql } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import { messages, sessions } from '../localDb/schema.js';
import { projectOrcaTurnErrorSummary, type OrcaTurnErrorSummary } from './orcaDiagnostics.js';

export async function readLatestWorkerTurnError(
  workerSessionId: string,
): Promise<OrcaTurnErrorSummary | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({ content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(
      and(
        eq(messages.sessionId, workerSessionId),
        eq(messages.role, 'error'),
        isNull(messages.rewindAt),
        gt(messages.createdAt, sql`COALESCE(${sessions.clearedAt}, 0)`),
        sql`NOT EXISTS (
          SELECT 1 FROM messages m2
          WHERE m2.session_id = ${messages.sessionId}
            AND m2.rewind_at IS NULL
            AND (m2.created_at > ${messages.createdAt}
              OR (m2.created_at = ${messages.createdAt}
                AND m2.rowid > ${sql.raw('"messages"."rowid"')}))
        )`,
      ),
    )
    .limit(1);
  if (!row) return null;
  let content: unknown = null;
  try {
    content = JSON.parse(row.content);
  } catch {
    return null;
  }
  return projectOrcaTurnErrorSummary(content, row.createdAt);
}
