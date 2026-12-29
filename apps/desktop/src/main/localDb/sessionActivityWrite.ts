import { and, eq, sql } from 'drizzle-orm';

import type { DbClient } from './client/DbClient';
import { sessions } from './schema';
import { schedulerLastUserMessageOriginSql } from './sessionLastUserMessageOrigin.js';

export async function writeSessionListActivity(
  dbClient: DbClient,
  id: string,
  atMs: number,
  skipActiveGoal: boolean,
  cause?: 'automatic-input',
) {
  const db = dbClient.drizzle;
  return db.update(sessions)
    .set({
      lastActivityAt: sql`MAX(COALESCE(${sessions.lastActivityAt}, 0), ${atMs})`,
      updatedAt: sql`MAX(COALESCE(${sessions.updatedAt}, 0), ${atMs})`,
    })
    .where(and(
      eq(sessions.id, id),
      cause === 'automatic-input' ? sql`${sessions.source} IS NOT 'scheduler'` : undefined,
      sql`COALESCE(${sessions.lastActivityAt}, 0) < ${atMs}`,
      skipActiveGoal
        ? sql`NOT EXISTS (SELECT 1 FROM session_goals WHERE session_id = ${id} AND status = 'active')`
        : undefined,
    ))
    .returning({
      lastActivityAt: sessions.lastActivityAt,
      updatedAt: sessions.updatedAt,
      source: sessions.source,
      lastUserMessageOrigin: schedulerLastUserMessageOriginSql,
    });
}
