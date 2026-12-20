import { sql } from 'drizzle-orm';

import { sessions } from './schema.js';

export const lastUserMessageOriginSql = sql<string | null>`(
  SELECT CASE
    WHEN json_valid(tail.agent_meta)
      THEN COALESCE(json_extract(tail.agent_meta, '$.origin.kind'), '')
    ELSE ''
  END
  FROM messages tail
  WHERE tail.session_id = ${sessions.id}
    AND tail.role = 'user'
    AND tail.rewind_at IS NULL
    AND COALESCE(json_extract(tail.agent_meta, '$.autoResume'), 0) <> 1
  ORDER BY tail.created_at DESC, tail.rowid DESC
  LIMIT 1
)`.as('last_user_message_origin');
