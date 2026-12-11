import { and, eq, isNotNull, isNull, like, ne, or, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { sessions } from '../../localDb/schema';

type Db = Pick<BetterSQLite3Database, 'update'>;
type Log = { warn: (message: string) => void };

export async function backfillPersonalFeishuSessions(db: Db, log: Log): Promise<void> {
  const personalFeishu = and(eq(sessions.source, 'feishu'), isNotNull(sessions.feishuBotAppId));
  const inManagedDir = or(
    isNull(sessions.workingDir),
    sql`substr(replace(${sessions.workingDir}, char(92), '/'), -length('/im-working-dir/' || ${sessions.feishuBotAppId})) = '/im-working-dir/' || ${sessions.feishuBotAppId}`,
  );
  try {
    await db
      .update(sessions)
      .set({ workspaceKind: 'dialogue' })
      .where(and(personalFeishu, inManagedDir, ne(sessions.workspaceKind, 'dialogue')));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`feishu sessions workspaceKind backfill failed (non-fatal): ${msg}`);
  }
  try {
    await db
      .update(sessions)
      .set({ title: sql`'[飞书·DM] ' || substr(${sessions.title}, 6)` })
      .where(and(personalFeishu, like(sessions.title, '飞书 · %')));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`feishu sessions title backfill failed (non-fatal): ${msg}`);
  }
}
