import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../../device-link/broadcast-tap';
import { getDbClient } from '../../localDb/client/current';
import { botProfiles, botSessionLinks, sessions } from '../../localDb/schema';
import { createLogger } from '../../logger';
import { readPersonalChannelCompanionStrict } from '../shared/personalChannelStore';

const log = createLogger('im:feishu:notification-scope');

export interface FeishuNotificationScope {
  ownsTasks(): Promise<boolean>;
  isCurrent(): boolean;
}

function readBoundCompanion(): string | null | undefined {
  try {
    return readPersonalChannelCompanionStrict('feishu');
  } catch {
    log.warn('notification withheld: channel binding unavailable');
    return undefined;
  }
}

async function companionOwnsTasks(botId: string, sessionIds: readonly (string | undefined)[]): Promise<boolean> {
  const ids = [...new Set(sessionIds)];
  if (!ids.length || !ids.every((id): id is string => !!id)) return false;
  try {
    const links = await getDbClient().drizzle.select({ id: botSessionLinks.id }).from(botSessionLinks)
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .where(and(
        inArray(botSessionLinks.sessionId, ids), eq(botSessionLinks.botId, botId),
        isNull(botSessionLinks.archivedAt), ne(botSessionLinks.role, 'history'),
        or(eq(sessions.source, 'bot'), eq(botSessionLinks.role, 'collab')),
        eq(sessions.status, 'active'), isNull(sessions.remoteHostId), eq(botProfiles.status, 'active'),
      ));
    return links.length === ids.length;
  } catch {
    log.warn('notification withheld: task ownership unavailable');
    return false;
  }
}

export function captureFeishuNotificationScope(sessionIds: readonly (string | undefined)[]): FeishuNotificationScope {
  const owner = captureDataOwnerBroadcastScope();
  const companionBotId = readBoundCompanion();
  return {
    ownsTasks: async () => companionBotId === null
      || (companionBotId !== undefined && await companionOwnsTasks(companionBotId, sessionIds)),
    isCurrent: () => companionBotId !== undefined
      && isDataOwnerBroadcastScopeCurrent(owner) && readBoundCompanion() === companionBotId,
  };
}
