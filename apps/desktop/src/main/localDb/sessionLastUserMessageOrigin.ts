import { sql } from 'drizzle-orm';

const OUTER_SESSION_ID_SQL = sql`${sql.identifier('sessions')}.${sql.identifier('id')}`;

export const lastUserMessageOriginSql = sql<string | null>`(
  SELECT CASE
    WHEN json_valid(tail.agent_meta)
      THEN COALESCE(json_extract(tail.agent_meta, '$.origin.kind'), '')
    ELSE ''
  END
  FROM messages tail
  WHERE tail.session_id = ${OUTER_SESSION_ID_SQL}
    AND tail.role = 'user'
    AND tail.rewind_at IS NULL
    AND CASE WHEN json_valid(tail.agent_meta)
      THEN COALESCE(json_extract(tail.agent_meta, '$.autoResume'), 0)
      ELSE 0
    END <> 1
  ORDER BY tail.created_at DESC, tail.rowid DESC
  LIMIT 1
)`.as('last_user_message_origin');
