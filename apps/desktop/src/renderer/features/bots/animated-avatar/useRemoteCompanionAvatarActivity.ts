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

function findRemoteBot(deviceId: string, botId: string): RemoteBot | null {
  return getRemoteBotsSnapshot().find((bot) => bot.deviceId === deviceId && bot.id === botId) ?? null;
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
