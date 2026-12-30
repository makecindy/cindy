import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { CINDY_MAKE_ENABLED } from '@cindy/maker-shared/cindy-make-feature';
import { sessionErrorAttentionCutoffMs } from '@cindy/maker-shared/session-activity';
import { getCindyMakeMessageAttention } from '../../shared/cindyMakeAttention.js';
import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

export async function listCindyMakePendingFailureSessionIds(nowMs: number = Date.now()): Promise<string[]> {
  if (!CINDY_MAKE_ENABLED) return [];
  const cutoff = sessionErrorAttentionCutoffMs(nowMs);
  const rows = await getDbClient()
    .drizzle.select({
      sessionId: messages.sessionId,
      role: messages.role,
      content: messages.content,
      agentMeta: messages.agentMeta,
    })
    .from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(
      and(
        eq(sessions.source, 'cindy-make'),
        eq(sessions.status, 'active'),
        eq(messages.role, 'assistant'),
        isNull(messages.rewindAt),
        gt(messages.createdAt, sql`COALESCE(${sessions.clearedAt}, 0)`),
        or(
          gt(messages.createdAt, cutoff),
          sql`json_valid(${messages.agentMeta})
            AND json_type(${messages.agentMeta}, '$.cindyMakeCompletion.reportedAt') IN ('integer', 'real')
            AND json_extract(${messages.agentMeta}, '$.cindyMakeCompletion.reportedAt') > ${cutoff}`,
        ),
        sql`NOT EXISTS (
          SELECT 1 FROM messages m2
          WHERE m2.session_id = ${messages.sessionId}
            AND m2.rewind_at IS NULL
            AND (m2.role != 'assistant' OR m2.agent_meta IS NULL OR NOT json_valid(m2.agent_meta) OR json_type(m2.agent_meta, '$.compactBoundary') IS NULL)
            AND (m2.created_at > ${messages.createdAt}
              OR (m2.created_at = ${messages.createdAt}
                AND m2.rowid > ${sql.raw('"messages"."rowid"')}))
        )`,
      ),
    );
  return rows
    .filter((row) => getCindyMakeMessageAttention(row)?.kind === 'error')
    .map((row) => row.sessionId);
}
