import { and, eq, isNull, or } from 'drizzle-orm';

import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';

import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration } from '../ownerContext.js';

export function captureLocalCompanionConversation(sessionId: string) {
  const db = getCurrentDbClientSnapshot();
  const ownerId = activeDataOwnerId();
  const generation = ownerGeneration();
  const ownerCurrent = () => !!ownerId && db?.userId === ownerId && db === getCurrentDbClientSnapshot()
    && ownerGeneration() === generation && activeDataOwnerId() === ownerId && !isOwnerBoundaryPending();

  return async () => {
    if (!db || !ownerCurrent()) return undefined;
    try {
      const [link] = await db.client.drizzle
        .select({ botId: botSessionLinks.botId, linkId: botSessionLinks.id })
        .from(botSessionLinks)
        .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
        .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.role, 'canonical'),
          isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'), eq(sessions.status, 'active'),
          isNull(sessions.remoteHostId), or(isNull(sessions.orcaRole), eq(sessions.orcaRole, 'lead'))))
        .limit(1);
      return ownerCurrent() ? link : undefined;
    } catch {
      return undefined;
    }
  };
}

export type BotCanonicalSessionResolution =
  | { status: 'resolved'; sessionId: string }
  | { status: 'missing' | 'conflict'; sessionId: null };

/**
 * Read the one authoritative canonical Session registration for a Bot.
 *
 * `bot_profiles.canonical_session_id` is intentionally absent here. That
 * column is only a compatibility mirror repaired by the migration/reconcile
 * path; runtime ownership and delivery must never fall back to it.
 */
export async function resolveBotCanonicalSession(
  botId: string, client = getDbClient(),
): Promise<BotCanonicalSessionResolution> {
  const rows = await client
    .drizzle.select({ sessionId: botSessionLinks.sessionId })
    .from(botSessionLinks)
    .where(and(
      eq(botSessionLinks.botId, botId),
      eq(botSessionLinks.role, 'canonical'),
      isNull(botSessionLinks.archivedAt),
    ))
    .limit(2);
  if (rows.length === 0) return { status: 'missing', sessionId: null };
  if (rows.length !== 1) return { status: 'conflict', sessionId: null };
  return { status: 'resolved', sessionId: rows[0]!.sessionId };
}
