import { useCallback, useMemo, useSyncExternalStore } from 'react';

import {
  getRemoteSessionLifecycle,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { useAgentIslandActivitySelection } from '@/state/agentIslandActivity';
import { readWorkingPhase } from '../../../../shared/workingStatus';
import type { AgentIslandSessionActivity } from '../../../../shared/agentIsland';
import { BotAvatar, type BotAvatarProps, type BotAvatarSize } from '../BotAvatar';
import { companionAvatarOwnerKey, type CompanionAvatarActivity } from './companionAvatarState';
import { companionPortraitHubKey, sameCompanionActivity } from './companionPortraitRuntime';

const REMOTE_ACTIVITY_KEY_SEPARATOR = '\u0000';

export type LiveCompanionAvatarCompanion = BotAvatarProps['bot'] & { id: string };

export interface LiveCompanionAvatarProps {
  companion: LiveCompanionAvatarCompanion | null | undefined;
  sessionId?: string | null;
  remoteDeviceId?: string | null;
  visible?: boolean;
  size?: BotAvatarSize;
  className?: string;
  animateWhenIdle?: boolean;
}

export function remoteCompanionSessionActivityKey(
  sessionId: string,
  remoteDeviceId: string | null | undefined,
): string {
  if (!sessionId || !remoteDeviceId) return '';
  const activity = getRemoteSessionLifecycle(sessionId, remoteDeviceId);
  if (!activity) return '';
  const workingPhase = readWorkingPhase(activity.workingPhase) ?? '';
  return `${activity.phase}${REMOTE_ACTIVITY_KEY_SEPARATOR}${workingPhase}${REMOTE_ACTIVITY_KEY_SEPARATOR}${activity.completionToken ?? ''}`;
}

export function remoteCompanionSessionActivity(key: string): CompanionAvatarActivity | null {
  if (!key) return null;
  const [phase, workingPhase, completionToken] = key.split(REMOTE_ACTIVITY_KEY_SEPARATOR);
  if (phase === 'running') {
    const known = readWorkingPhase(workingPhase);
    return known ? { phase, workingPhase: known } : { phase };
  }
  if (phase === 'completed' || phase === 'error') {
    return { phase, eventId: completionToken ? completionToken : null };
  }
  return null;
}

function companionHubKey(
  companion: LiveCompanionAvatarCompanion,
  sessionId: string | null | undefined,
): string {
  return companionPortraitHubKey(companionAvatarOwnerKey(companion), sessionId);
}

function useSessionActivitySelection(
  sessionId: string | null | undefined,
): AgentIslandSessionActivity | null {
  const select = useCallback(
    (activities: ReadonlyMap<string, AgentIslandSessionActivity>) =>
      (sessionId ? activities.get(sessionId) ?? null : null),
    [sessionId],
  );
  return useAgentIslandActivitySelection(select, sameCompanionActivity);
}

function LocalLiveCompanionAvatar({
  companion,
  sessionId,
  size,
  className,
  animateWhenIdle,
}: Omit<LiveCompanionAvatarProps, 'companion' | 'remoteDeviceId' | 'visible'> & {
  companion: LiveCompanionAvatarCompanion;
}) {
  const activity = useSessionActivitySelection(sessionId);
  const ownerKey = useMemo(() => companionHubKey(companion, sessionId), [companion, sessionId]);
  return (
    <BotAvatar
      bot={companion}
      size={size}
      className={className}
      motion={{ ownerKey, activity, animateWhenIdle }}
    />
  );
}

function RemoteLiveCompanionAvatar({
  companion,
  sessionId,
  remoteDeviceId,
  size,
  className,
  animateWhenIdle,
}: Omit<LiveCompanionAvatarProps, 'companion' | 'visible' | 'remoteDeviceId'> & {
  companion: LiveCompanionAvatarCompanion;
  remoteDeviceId: string;
}) {
  const readKey = useCallback(
    () => remoteCompanionSessionActivityKey(sessionId ?? '', remoteDeviceId),
    [remoteDeviceId, sessionId],
  );
  const activityKey = useSyncExternalStore(subscribeRemoteSessionActivity, readKey, readKey);
  const activity = useMemo(() => {
    const known = remoteCompanionSessionActivity(activityKey);
    return known
      ? { ...known, deviceId: remoteDeviceId, sessionId, ownerId: companion.id, stream: 'live' as const }
      : null;
  }, [activityKey, companion.id, remoteDeviceId, sessionId]);
  const ownerKey = useMemo(() => companionHubKey(companion, sessionId), [companion, sessionId]);
  return (
    <BotAvatar
      bot={companion}
      size={size}
      className={className}
      motion={{ ownerKey, activity, animateWhenIdle }}
    />
  );
}

export function LiveCompanionAvatar({
  companion,
  sessionId,
  remoteDeviceId,
  visible = true,
  size,
  className,
  animateWhenIdle,
}: LiveCompanionAvatarProps) {
  if (!companion) return null;
  if (!visible) return <BotAvatar bot={companion} size={size} className={className} />;
  if (remoteDeviceId) {
    return (
      <RemoteLiveCompanionAvatar
        companion={companion}
        sessionId={sessionId}
        remoteDeviceId={remoteDeviceId}
        size={size}
        className={className}
        animateWhenIdle={animateWhenIdle}
      />
    );
  }
  return (
    <LocalLiveCompanionAvatar
      companion={companion}
      sessionId={sessionId}
      size={size}
      className={className}
      animateWhenIdle={animateWhenIdle}
    />
  );
}
