import { PROVIDER_GROUP_REMOTE_CHANNEL, isSharedTaskPeer } from '@cindy/device-link';

import type { RemoteProviderGroupEntry } from '@/lib/remoteProviderGroups';

import {
  parseProviderGroupRemoteSessionGroup,
  type ProviderGroupSessionGroup,
} from '../../../shared/providerGroup';

export async function readSessionProviderGroup(
  sessionId: string,
  hostDeviceId?: string,
): Promise<RemoteProviderGroupEntry | null> {
  try {
    let group: ProviderGroupSessionGroup;
    if (hostDeviceId) {
      const deviceLink = window.electronAPI?.deviceLink;
      if (typeof deviceLink?.invoke !== 'function' || isSharedTaskPeer(hostDeviceId)) return null;
      group = parseProviderGroupRemoteSessionGroup(
        await deviceLink.invoke(hostDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'session-group', sessionId }]),
      );
    } else {
      const api = window.electronAPI?.providerGroup;
      if (typeof api?.command !== 'function') return null;
      group = (await api.command({ action: 'session-group', sessionId })) as ProviderGroupSessionGroup;
    }
    if (!group) return null;
    return {
      deviceId: hostDeviceId && group.groupDeviceId === hostDeviceId ? null : group.groupDeviceId,
      providerId: group.providerId,
    };
  } catch {
    return null;
  }
}
