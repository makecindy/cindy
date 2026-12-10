import { BotAvatar, type BotAvatarProps, type BotAvatarSize } from '../BotAvatar';
import type { RemoteBot } from '../remoteBotRoster';
import type { RemoteCompanionAvatarIdentity } from '../teammateRosterStatus';
import { useRemoteCompanionAvatarActivity } from './useRemoteCompanionAvatarActivity';

export interface RemoteCompanionAvatarProps {
  bot: BotAvatarProps['bot'] & { id: string };
  identity: RemoteCompanionAvatarIdentity;
  snapshot: RemoteBot | null;
  ownerKey: string;
  size?: BotAvatarSize;
  className?: string;
  animateWhenIdle?: boolean;
  pokeOnClick?: boolean;
}

export function RemoteCompanionAvatar({
  bot,
  identity,
  snapshot,
  ownerKey,
  size,
  className,
  animateWhenIdle,
  pokeOnClick,
}: RemoteCompanionAvatarProps) {
  const activity = useRemoteCompanionAvatarActivity(identity, snapshot);
  return (
    <BotAvatar
      bot={bot}
      size={size}
      className={className}
      motion={{ ownerKey, activity, animateWhenIdle, pokeOnClick }}
    />
  );
}
