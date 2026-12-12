import { and, eq, isNull } from 'drizzle-orm';

import { getDbClient } from './client/current';
import { botProfiles, botSessionLinks } from './schema';

export async function readCompanionFailoverSnapshot(sessionId: string, isShadowed: (botId: string) => boolean) {
  const [row] = await getDbClient().drizzle.select({
    botId: botSessionLinks.botId, role: botSessionLinks.role,
    profileStatus: botProfiles.status, hiddenAt: botProfiles.hiddenAt,
  }).from(botSessionLinks)
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(eq(botSessionLinks.sessionId, sessionId), isNull(botSessionLinks.archivedAt)))
    .limit(1);
  return row ? { ...row, shadowed: isShadowed(row.botId) } : null;
}
