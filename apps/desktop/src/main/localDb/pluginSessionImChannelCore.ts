import { and, eq, sql } from 'drizzle-orm';
import type { DbClient } from './client/DbClient.js';
import { sessions } from './schema.js';

export async function writePluginSessionImChannel(
  db: DbClient['drizzle'],
  sessionId: string,
  imChannel: string,
): Promise<string | null> {
  const normalized = imChannel.trim();
  if (!normalized) return null;
  const updated = await db
    .update(sessions)
    .set({ imChannel: normalized })
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.source, 'plugin'),
        sql`(sessions.im_channel IS NULL OR trim(sessions.im_channel) = '' OR trim(sessions.im_channel) = 'im')`,
        sql`COALESCE(trim(sessions.im_channel), '') <> ${normalized}`,
        sql`NOT EXISTS (
            SELECT 1 FROM messages m
            WHERE m.session_id = sessions.id
              AND m.role = 'user'
              AND (
                CASE
                  WHEN json_valid(m.agent_meta)
                    AND json_type(m.agent_meta, '$.sourcePlugin.relay.platform') = 'text'
                    AND trim(json_extract(m.agent_meta, '$.sourcePlugin.relay.platform')) <> ''
                    THEN 1
                  ELSE 0
                END
              ) = 0
          )`,
      ),
    )
    .returning({ id: sessions.id });
  return updated.length > 0 ? normalized : null;
}
