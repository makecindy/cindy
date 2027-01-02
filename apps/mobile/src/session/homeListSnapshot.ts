import { orcaLeadSessionKey } from '@cindy/maker-shared/orca-team';
import type { RemoteSessionScheduleInfo } from '@cindy/maker-shared/session-list';
import { getHomeViewSession } from './homeViewSession';
import type { HomeListSnapshot } from './mobileHomeListCache';
import { withoutCachedOrcaWorkers } from './offlineInboxSignals';
import { filterMobileScheduleIndexWithOptimisticReads, getAllOptimisticallyReadMobileRunIds } from './remoteReadReplay';
import { remoteSessionStore } from './remoteSessionStore';
import { collectMobileOrcaLeadFollowingKeys } from './teammateWorkspaceTasks';

export const HOME_SCHEDULE_INDEX_KEY = 'scheduleIndex';

export function collectHomeListSnapshot(): HomeListSnapshot {
  remoteSessionStore.flushHomeList();
  const sessions = remoteSessionStore.getSessions();
  const scheduleIndex = filterMobileScheduleIndexWithOptimisticReads(
    getHomeViewSession().read(HOME_SCHEDULE_INDEX_KEY, () => new Map<string, RemoteSessionScheduleInfo>()),
    getAllOptimisticallyReadMobileRunIds(),
  );
  const inboxSignals = new Map(
    remoteSessionStore.captureInboxSignals((sessionId) => scheduleIndex.get(sessionId)?.running === true),
  );
  const followingLeads = collectMobileOrcaLeadFollowingKeys(
    withoutCachedOrcaWorkers(sessions),
    (sessionId) => scheduleIndex.get(sessionId)?.hasActiveFollowUp === true,
  );
  for (const { id, deviceLinkDeviceId } of sessions) {
    if (!followingLeads.has(orcaLeadSessionKey(id, deviceLinkDeviceId))) continue;
    inboxSignals.set(id, { ...inboxSignals.get(id), following: true });
  }
  return { sessions, scheduleIndex, inboxSignals };
}
