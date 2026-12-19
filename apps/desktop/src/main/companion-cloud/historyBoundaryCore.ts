import { and, eq, exists, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema.js';
import { invalidateSessionGetFlight } from '../localDb/ipc/sessionGetSingleFlight.js';

function canonicalLink(botId: string | typeof botProfiles.id) {
  return and(eq(botSessionLinks.botId, botId), eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt));
}

export function confirmedHistoryClear(db: DbClient['drizzle']) {
  const boundary = db.select({ clearedAt: sessions.clearedAt }).from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(canonicalLink(botProfiles.id), eq(sessions.status, 'active'), isNotNull(sessions.clearedAt),
      exists(db.select({ id: messages.id }).from(messages)
        .where(and(eq(messages.sessionId, sessions.id), lte(messages.createdAt, sessions.clearedAt)))))).limit(1);
  return sql<number | null>`${boundary}`;
}

export async function readHistoryBoundary(db: DbClient['drizzle'], botId: string, sessionId: string) {
  const [row] = await db.select({ clearedAt: sessions.clearedAt }).from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(canonicalLink(botId), eq(sessions.status, 'active'), eq(sessions.id, sessionId))).limit(1);
  if (!row) throw new Error('COMPANION_TASK_UNAVAILABLE');
  return row.clearedAt;
}

export async function advanceHistoryBoundary(
  db: DbClient['drizzle'], botId: string, sessionId: string, clearedAt: number,
) {
  const canonical = db.select({ id: botSessionLinks.sessionId }).from(botSessionLinks).where(canonicalLink(botId));
  invalidateSessionGetFlight(sessionId);
  await db.update(sessions).set({
    clearedAt, sdkSessionId: null, codexPlanJson: null, listPreview: null, listPreviewRole: null,
    updatedAt: sql`MAX(COALESCE(${sessions.updatedAt}, 0), ${clearedAt})`,
  }).where(and(eq(sessions.id, sessionId), eq(sessions.status, 'active'), inArray(sessions.id, canonical),
    or(isNull(sessions.clearedAt), lt(sessions.clearedAt, clearedAt))));
  return readHistoryBoundary(db, botId, sessionId);
}
