import { useSyncExternalStore } from 'react';
import { View } from 'react-native';
import { resolveRemoteText } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { useDeviceLinkOnline } from '@/device-link/deviceLinkStateStore';
import { cachedTaskFollowers, subscribeRemoteResourceCache } from '@/device-link/remoteResourceCache';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { iconSize } from '@/theme/tokens';

export function useTaskFollowers(session: { id: string; status: string; deviceLinkDeviceId?: string | null }) {
  const userId = useAuth().user?.id ?? '';
  const deviceId = session.status === 'active' ? session.deviceLinkDeviceId ?? '' : '';
  const read = () => cachedTaskFollowers(userId, deviceId, session.id);
  return useSyncExternalStore(subscribeRemoteResourceCache, read, read);
}

export function taskFollowerNames(followers: readonly HostedRemoteCollectionItem[], language: string): string {
  const separator = /^(zh|ja)/.test(language) ? '、' : ', ';
  return followers.map((row) => resolveRemoteText(row.item.display.title, language)).join(separator);
}

export function TaskFollowMark({ follower, testID }: { follower: HostedRemoteCollectionItem; testID: string }) {
  const { host, item } = follower;
  const online = useDeviceLinkOnline(host.deviceId);
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" testID={testID}>
      <RemoteCompanionAvatar
        avatar={item.display.avatar}
        deviceId={host.deviceId}
        framed
        name={resolveRemoteText(item.display.title)}
        online={online}
        size={iconSize.md}
      />
    </View>
  );
}

export function TaskCreatorMark({ teammate, deviceId, testID }: {
  teammate: import('./teammateTaskSource').TaskTeammate; deviceId: string; testID: string;
}) {
  const online = useDeviceLinkOnline(deviceId);
  return <View accessible={false} importantForAccessibility="no-hide-descendants" testID={testID}>
    <RemoteCompanionAvatar avatar={teammate.avatar} deviceId={deviceId} name={teammate.name}
      framed size={iconSize.md} online={online} />
  </View>;
}
