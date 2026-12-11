import { memo } from 'react';

import { BotAvatar, type BotAvatarSize } from '../BotAvatar';
import { useRemoteCompanionAvatarActivity, useRemoteCompanionBot } from './useRemoteCompanionAvatarActivity';

export interface RemoteCompanionAvatarProps {
  deviceId: string;
  sessionId: string | null;
  ownerId: string;
  name: string;
  avatar: string | null;
  avatarUrl?: string | null;
  avatarColor: string | null;
  ownerKey: string;
  size?: BotAvatarSize;
  className?: string;
  animateWhenIdle?: boolean;
  pokeOnClick?: boolean;
}

export const RemoteCompanionAvatar = memo(function RemoteCompanionAvatar({
  deviceId,
  sessionId,
  ownerId,
  name,
  avatar,
  avatarUrl,
  avatarColor,
  ownerKey,
  size,
  className,
  animateWhenIdle,
  pokeOnClick,
}: RemoteCompanionAvatarProps) {
  const snapshot = useRemoteCompanionBot(deviceId, ownerId);
  const activity = useRemoteCompanionAvatarActivity({ deviceId, sessionId, ownerId }, snapshot);
  return (
    <BotAvatar
      bot={{ deviceId, name, avatar, avatarUrl, avatarColor }}
      size={size}
      className={className}
      motion={{ ownerKey, activity, animateWhenIdle, pokeOnClick }}
    />
  );
});
