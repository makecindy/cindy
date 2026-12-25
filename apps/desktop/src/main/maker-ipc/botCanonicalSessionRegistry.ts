import { and, eq, inArray, isNull, notExists, or } from 'drizzle-orm';

import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';

import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current.js';
import { botDelegations, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';

import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration } from '../ownerContext.js';

function captureOwnerDatabase() {
  const db = getCurrentDbClientSnapshot();
  const ownerId = activeDataOwnerId();
  const generation = ownerGeneration();
  const ownerCurrent = () => !!ownerId && db?.userId === ownerId && db === getCurrentDbClientSnapshot()
    && ownerGeneration() === generation && activeDataOwnerId() === ownerId && !isOwnerBoundaryPending();
  return { db, ownerCurrent };
}

export function captureLocalCompanionConversation(sessionId: string) {
  const { db, ownerCurrent } = captureOwnerDatabase();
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

export function captureLocalCompanionDelegation(sessionId: string) {
  const { db, ownerCurrent } = captureOwnerDatabase();
  return async () => {
    if (!db || !ownerCurrent()) return undefined;
    try {
      const [delegation] = await db.client.drizzle
        .select({ botId: botDelegations.requestingBotId, linkId: botDelegations.id })
        .from(botDelegations)
        .innerJoin(sessions, eq(sessions.id, botDelegations.childSessionId))
        .innerJoin(botProfiles, eq(botProfiles.id, botDelegations.requestingBotId))
        .where(and(eq(botDelegations.childSessionId, sessionId), eq(botProfiles.status, 'active'),
          inArray(botDelegations.status, ['queued', 'running', 'waiting']),
          eq(sessions.status, 'active'), isNull(sessions.remoteHostId),
          or(isNull(sessions.orcaRole), eq(sessions.orcaRole, 'lead'))))
        .limit(1);
      if (!ownerCurrent()) return undefined;
      if (delegation) return delegation;

      const [child] = await db.client.drizzle.select({ createdBy: sessions.createdBySession })
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'active'),
          isNull(sessions.remoteHostId), or(isNull(sessions.orcaRole), eq(sessions.orcaRole, 'lead'))))
        .limit(1);
      const creator = parseSessionCreatedBy(child?.createdBy);
      if (!creator?.botId || creator.deviceId || creator.sessionId === sessionId || !ownerCurrent()) return undefined;
      const [link] = await db.client.drizzle.select({ botId: botSessionLinks.botId, linkId: botSessionLinks.id })
        .from(botSessionLinks)
        .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
        .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .where(and(eq(botSessionLinks.sessionId, creator.sessionId), eq(botSessionLinks.botId, creator.botId),
          eq(botSessionLinks.role, 'canonical'),
          isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'), eq(sessions.status, 'active'),
          eq(sessions.source, 'bot'), isNull(sessions.remoteHostId),
          or(isNull(sessions.orcaRole), eq(sessions.orcaRole, 'lead')),
          notExists(db.client.drizzle.select({ id: botDelegations.id }).from(botDelegations)
            .where(eq(botDelegations.childSessionId, sessionId)))))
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
