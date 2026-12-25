import { and, eq, isNull, or } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import type * as LocalDbSchema from '../localDb/schema.js';
import { forkError } from './sessionBranchCreationCore.js';

export interface CompanionMainChatPorts {
  db: DbClient['drizzle'];
  schema: {
    botProfiles: typeof LocalDbSchema.botProfiles;
    botSessionLinks: typeof LocalDbSchema.botSessionLinks;
    sessions: typeof LocalDbSchema.sessions;
  };
  owner: string | null;
  isShadowed(botId: string): boolean;
  assertCurrent(): void;
}

export async function assertCompanionMainChatEligible(
  ports: CompanionMainChatPorts,
  sessionId: string,
): Promise<void> {
  const { botProfiles, botSessionLinks, sessions } = ports.schema;
  const [link] = ports.owner ? await ports.db.select({ botId: botSessionLinks.botId })
    .from(botSessionLinks)
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.sessionId, sessionId),
      eq(botSessionLinks.role, 'canonical'),
      isNull(botSessionLinks.routeKey),
      isNull(botSessionLinks.archivedAt),
      eq(botProfiles.canonicalSessionId, sessionId),
      or(isNull(botProfiles.hiddenAt), eq(botProfiles.hiddenAt, 0)),
      eq(botProfiles.status, 'active'),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
    )).limit(1) : [];
  ports.assertCurrent();
  if (!link || ports.isShadowed(link.botId)) throw forkError('UNSUPPORTED_HISTORY', 'Open a side chat from the main task');
}
