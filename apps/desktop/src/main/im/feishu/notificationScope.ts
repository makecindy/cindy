import { and, eq, inArray, isNull } from 'drizzle-orm';
import { parseSessionCreatedBy } from '../../../shared/sessionOrigin';
import { ownerScopedUserDataPath } from '../../appSessionState';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../../device-link/broadcast-tap';
import { getDbClient } from '../../localDb/client/current';
import { botProfiles, botSessionLinks, sessions } from '../../localDb/schema';
import { createLogger } from '../../logger';
import { readTaskResponsibilities } from '../../maker-ipc/botTaskResponsibility';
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

async function findTasksNeedingRecord(botId: string, ids: string[]): Promise<string[] | null> {
  const tasks = await getDbClient().drizzle.select({
    id: sessions.id, source: sessions.source, createdBy: sessions.createdBySession,
    orcaRole: sessions.orcaRole, orcaRemoteLead: sessions.orcaRemoteLead,
    linkedBotId: botSessionLinks.botId, linkRole: botSessionLinks.role, linkArchivedAt: botSessionLinks.archivedAt,
  }).from(sessions)
    .innerJoin(botProfiles, and(eq(botProfiles.id, botId), eq(botProfiles.status, 'active')))
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .where(and(inArray(sessions.id, ids), eq(sessions.status, 'active'), isNull(sessions.remoteHostId)));
  const eligible = tasks.length === ids.length && tasks.every((task) => {
    if (task.linkedBotId !== null) {
      return task.linkedBotId === botId && task.linkArchivedAt === null
        && task.linkRole !== 'history' && (task.source === 'bot' || task.linkRole === 'collab');
    }
    const origin = parseSessionCreatedBy(task.createdBy);
    return task.source === 'desktop' && task.orcaRole !== 'worker' && !task.orcaRemoteLead
      && origin?.botId === botId && !origin.deviceId;
  });
  return eligible ? tasks.filter(task => task.linkedBotId === null).map(task => task.id) : null;
}

async function companionOwnsTasks(botId: string, sessionIds: readonly (string | undefined)[]): Promise<boolean> {
  const ids = [...new Set(sessionIds)];
  if (!ids.length || !ids.every((id): id is string => !!id)) return false;
  try {
    const unlinked = await findTasksNeedingRecord(botId, ids);
    if (!unlinked?.length) return unlinked !== null;
    const records = await readTaskResponsibilities(ownerScopedUserDataPath(), botId);
    const current = await findTasksNeedingRecord(botId, ids);
    return current !== null && current.every(id => records[id]?.created === true && records[id].responsible);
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
