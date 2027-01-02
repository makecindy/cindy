import { useCallback, useMemo } from 'react';

import { useAgentIslandActivitySelection } from '@/state/agentIslandActivity';
import type { AgentIslandSessionActivity } from '../../../../shared/agentIsland';
import { BotAvatar, type BotAvatarProps, type BotAvatarSize } from '../BotAvatar';
import { companionAvatarOwnerKey } from './companionAvatarState';
import { useRemoteCompanionAvatarActivity, useRemoteCompanionBot } from './useRemoteCompanionAvatarActivity';
import { companionPortraitHubKey, sameCompanionActivity } from './companionPortraitRuntime';

export type LiveCompanionAvatarCompanion = BotAvatarProps['bot'] & { id: string };

export interface LiveCompanionAvatarProps {
  companion: LiveCompanionAvatarCompanion | null | undefined;
  sessionId?: string | null;
  remoteDeviceId?: string | null;
  visible?: boolean;
  size?: BotAvatarSize;
  className?: string;
  animateWhenIdle?: boolean;
  preview?: BotAvatarProps['preview'];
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
  preview,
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
      preview={preview}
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
  preview,
}: Omit<LiveCompanionAvatarProps, 'companion' | 'visible' | 'remoteDeviceId'> & {
  companion: LiveCompanionAvatarCompanion;
  remoteDeviceId: string;
}) {
  const remoteBot = useRemoteCompanionBot(remoteDeviceId, companion.id);
  const activity = useRemoteCompanionAvatarActivity(
    { deviceId: remoteDeviceId, sessionId: sessionId ?? null, ownerId: companion.id },
    remoteBot,
  );
  const ownerKey = useMemo(() => companionHubKey(companion, sessionId), [companion, sessionId]);
  return (
    <BotAvatar
      bot={companion}
      size={size}
      className={className}
      motion={{ ownerKey, activity, animateWhenIdle }}
      preview={preview}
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
  preview,
}: LiveCompanionAvatarProps) {
  if (!companion) return null;
  if (!visible) return <BotAvatar bot={companion} size={size} className={className} preview={preview} />;
  if (remoteDeviceId) {
    return (
      <RemoteLiveCompanionAvatar
        companion={companion}
        sessionId={sessionId}
        remoteDeviceId={remoteDeviceId}
        size={size}
        className={className}
        animateWhenIdle={animateWhenIdle}
        preview={preview}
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
      preview={preview}
    />
  );
}
