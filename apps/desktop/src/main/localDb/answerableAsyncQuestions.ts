import { and, eq, isNull, sql } from 'drizzle-orm';
import { ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import { getDbClient } from './client/current.js';
import { messages, sessions } from './schema.js';

export async function hasAnswerableAsyncQuestion(sessionId: string): Promise<boolean> {
  const [row] = await getDbClient().drizzle
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(
      eq(messages.sessionId, sessionId),
      eq(messages.role, 'ask_user'),
      isNull(messages.rewindAt),
      sql`${messages.createdAt} > coalesce(${sessions.clearedAt}, 0)`,
      sql`json_valid(${messages.content})`,
      sql`json_extract(${messages.content}, '$.delivery') = 'async'`,
      sql`(json_extract(${messages.content}, '$.status') = 'pending'
        OR (json_extract(${messages.content}, '$.status') = 'cancelled'
          AND json_extract(${messages.content}, '$.withdrawalReason') IS NULL
          AND NOT EXISTS (SELECT 1 FROM messages AS follow_up
            WHERE follow_up.session_id = ${messages.sessionId} AND follow_up.role = 'user'
              AND instr(follow_up.client_id, ${ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX} || json_extract(${messages.content}, '$.requestId') || ':') = 1)))`,
    ))
    .limit(1);
  return row !== undefined;
}
