import { REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { eq, sql } from 'drizzle-orm';
import type { DbClient } from './client/DbClient.js';
import { sessions } from './schema.js';

const OUTER_SESSION_ID_SQL = sql`${sql.identifier('sessions')}.${sql.identifier('id')}`;
const OUTER_LAST_ACTIVITY_AT_SQL = sql`${sql.identifier('sessions')}.${sql.identifier('last_activity_at')}`;
const OUTER_SOURCE_SQL = sql`${sql.identifier('sessions')}.${sql.identifier('source')}`;
const MAX_SQLITE_INT64_SQL = sql.raw('9223372036854775807');

const lastUserMessageOriginExpr = sql<string | null>`(
  SELECT CASE
    WHEN json_valid(tail.agent_meta)
      THEN COALESCE(json_extract(tail.agent_meta, '$.origin.kind'), '')
    ELSE ''
  END
  FROM messages tail
  WHERE tail.session_id = ${OUTER_SESSION_ID_SQL}
    AND tail.role IN ('user', 'ask_user', 'plan_review')
    AND tail.role = 'user'
    AND tail.rewind_at IS NULL
    AND tail.created_at <= CASE
      WHEN ${OUTER_SOURCE_SQL} = 'scheduler' AND ${OUTER_LAST_ACTIVITY_AT_SQL} IS NOT NULL
        THEN ${OUTER_LAST_ACTIVITY_AT_SQL}
      ELSE ${MAX_SQLITE_INT64_SQL}
    END
    AND substr(COALESCE(tail.client_id, ''), 1, ${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX.length}) <> ${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}
    AND CASE WHEN json_valid(tail.agent_meta)
      THEN COALESCE(json_extract(tail.agent_meta, '$.autoResume'), 0)
      ELSE 0
    END <> 1
  ORDER BY tail.created_at DESC, tail.rowid DESC
  LIMIT 1
)`;

export const lastUserMessageOriginSql = sql<string | null>`${lastUserMessageOriginExpr}`.as('last_user_message_origin');

export const schedulerLastUserMessageOriginSql = sql<string | null>`CASE
  WHEN ${OUTER_SOURCE_SQL} = 'scheduler' THEN ${lastUserMessageOriginExpr}
  ELSE NULL
END`.as('last_user_message_origin');

export async function readLastUserMessageOrigin(dbClient: DbClient, sessionId: string) {
  const [row] = await dbClient.drizzle
    .select({ lastUserMessageOrigin: lastUserMessageOriginSql })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row;
}
