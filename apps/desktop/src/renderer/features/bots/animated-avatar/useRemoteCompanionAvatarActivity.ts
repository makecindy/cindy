import { useMemo, useSyncExternalStore } from 'react';

import {
  getRemoteLiveGeneration,
  getRemoteSessionLifecycle,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { readWorkingPhase } from '../../../../shared/workingStatus';
import { getRemoteBotsSnapshot, subscribeRemoteBotsSnapshot } from '../remoteBotsSnapshot';
import type { RemoteBot } from '../remoteBotRoster';
import {
  remoteCompanionSnapshotActivity,
  resolveRemoteCompanionAvatarActivity,
  type RemoteCompanionAvatarIdentity,
} from '../teammateRosterStatus';
import type { CompanionAvatarActivity } from './companionAvatarState';

const KEY_SEPARATOR = '\u0000';

export function remoteCompanionLiveActivityKey(identity: RemoteCompanionAvatarIdentity): string {
  if (!identity.sessionId) return '';
  const activity = getRemoteSessionLifecycle(identity.sessionId, identity.deviceId);
  if (!activity) return '';
  const workingPhase = readWorkingPhase(activity.workingPhase) ?? '';
  const generation = getRemoteLiveGeneration(identity.deviceId);
  return `${generation}${KEY_SEPARATOR}${activity.phase}${KEY_SEPARATOR}${workingPhase}${KEY_SEPARATOR}${activity.completionToken ?? ''}`;
}

export function remoteCompanionBotKey(bot: RemoteBot | null): string {
  if (!bot) return '';
  return [
    bot.sessionId ?? '',
    bot.generation?.phase ?? '',
    bot.teammateActivity?.phase ?? '',
    bot.activityAt,
    bot.lastReplyAt ?? '',
  ].join(KEY_SEPARATOR);
}

const remoteBotIndexCache = new WeakMap<readonly RemoteBot[], ReadonlyMap<string, RemoteBot>>();
const remoteBotIndexStats = { builds: 0, entryVisits: 0 };

function remoteBotIndexKey(deviceId: string, botId: string): string {
  return `${deviceId}${KEY_SEPARATOR}${botId}`;
}

function remoteBotIndex(): ReadonlyMap<string, RemoteBot> {
  const roster = getRemoteBotsSnapshot();
  const cached = remoteBotIndexCache.get(roster);
  if (cached) return cached;
  const index = new Map<string, RemoteBot>();
  for (const bot of roster) {
    remoteBotIndexStats.entryVisits += 1;
    index.set(remoteBotIndexKey(bot.deviceId, bot.id), bot);
  }
  remoteBotIndexStats.builds += 1;
  remoteBotIndexCache.set(roster, index);
  return index;
}

function findRemoteBot(deviceId: string, botId: string): RemoteBot | null {
  return remoteBotIndex().get(remoteBotIndexKey(deviceId, botId)) ?? null;
}

export function remoteCompanionRosterIndexStatsForTests(): { builds: number; entryVisits: number } {
  return { ...remoteBotIndexStats };
}

export function resetRemoteCompanionRosterIndexStatsForTests(): void {
  remoteBotIndexStats.builds = 0;
  remoteBotIndexStats.entryVisits = 0;
}

export function useRemoteCompanionBot(deviceId: string, botId: string): RemoteBot | null {
  const key = useSyncExternalStore(
    subscribeRemoteBotsSnapshot,
    () => remoteCompanionBotKey(findRemoteBot(deviceId, botId)),
    () => remoteCompanionBotKey(findRemoteBot(deviceId, botId)),
  );
  return useMemo(() => findRemoteBot(deviceId, botId), [botId, deviceId, key]);
}

export function useRemoteCompanionAvatarActivity(
  identity: RemoteCompanionAvatarIdentity,
  snapshot: RemoteBot | null,
): CompanionAvatarActivity | null {
  const liveKey = useSyncExternalStore(
    subscribeRemoteSessionActivity,
    () => remoteCompanionLiveActivityKey(identity),
    () => remoteCompanionLiveActivityKey(identity),
  );
  const snapshotKey = remoteCompanionBotKey(snapshot);
  return useMemo(
    () => resolveRemoteCompanionAvatarActivity(
      identity,
      snapshot ? remoteCompanionSnapshotActivity(snapshot) : null,
    ),
    [identity.deviceId, identity.ownerId, identity.sessionId, liveKey, snapshotKey],
  );
}
