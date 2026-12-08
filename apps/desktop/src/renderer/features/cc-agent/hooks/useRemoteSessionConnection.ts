import { useEffect, useState, useSyncExternalStore } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';

type LinkStatus = 'stopped' | 'connecting' | 'online';

export type RemoteConnectionStatus =
  | 'local'
  | 'connected'
  | 'reconnecting'
  | 'host-offline'
  | 'degraded'
  | 'identity-untrusted';

export function deriveRemoteConnectionStatus(
  linkStatus: LinkStatus,
  hostOnline: boolean,
  hostUnresponsive = false,
  hostIdentityUntrusted = false,
): Exclude<RemoteConnectionStatus, 'local'> {
  if (linkStatus !== 'online') return 'reconnecting';
  if (hostIdentityUntrusted) return 'identity-untrusted';
  if (!hostOnline) return 'host-offline';
  if (hostUnresponsive) return 'degraded';
  return 'connected';
}

export function useDeviceLinkConnectionIssue(
  enabled: boolean,
  deviceId?: string,
): DeviceLinkConnectionIssuePayload | null {
  const [issue, setIssue] = useState<DeviceLinkConnectionIssuePayload | null>(null);

  useEffect(() => {
    if (!enabled || (deviceId && isSharedTaskPeer(deviceId))) {
      setIssue(null);
      return;
    }
    let cancelled = false;
    let pushSeen = false;

    void window.electronAPI.deviceLink
      .getState()
      .then((s) => {
        if (!cancelled && !pushSeen) setIssue(s.connectionIssue);
      })
      .catch(() => {
      });
    const offIssue = window.electronAPI.deviceLink.onConnectionIssue((p) => {
      if (cancelled) return;
      pushSeen = true;
      setIssue(p.issue);
    });

    return () => {
      cancelled = true;
      offIssue();
    };
  }, [enabled, deviceId]);

  return enabled && !(deviceId && isSharedTaskPeer(deviceId)) ? issue : null;
}

export function useRemoteSessionConnection(deviceId: string | undefined): RemoteConnectionStatus {
  const [linkStatus, setLinkStatus] = useState<LinkStatus>('online');
  const [directReadyFor, setDirectReadyFor] = useState<string | undefined>();

  useEffect(() => {
    if (!deviceId) return;
    if (isSharedTaskPeer(deviceId)) return;
    let cancelled = false;
    let pushSeen = false;

    void window.electronAPI.deviceLink
      .getState()
      .then((s) => {
        if (!cancelled && !pushSeen) {
          setLinkStatus(s.linkStatus);
          setDirectReadyFor(s.directDataDeviceIds?.includes(deviceId) ? deviceId : undefined);
        }
      })
      .catch(() => {
      });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged((p) => {
      if (cancelled) return;
      pushSeen = true;
      setLinkStatus(p.status);
      setDirectReadyFor(p.directDataDeviceIds?.includes(deviceId) ? deviceId : undefined);
    });

    return () => {
      cancelled = true;
      offStatus();
    };
  }, [deviceId]);

  const hostOnline = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => (deviceId ? remoteProjectsStore.getDeviceIds().includes(deviceId) : false),
  );

  const hostUnresponsive = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    () => (deviceId ? unresponsiveDevicesStore.getSnapshot().has(deviceId) : false),
  );
  const hostIdentityUntrusted = useSyncExternalStore(
    untrustedTransportDevicesStore.subscribe,
    () => (deviceId ? untrustedTransportDevicesStore.getSnapshot().has(deviceId) : false),
  );

  if (!deviceId) return 'local';
  const directReady = directReadyFor === deviceId;
  return deriveRemoteConnectionStatus(isSharedTaskPeer(deviceId) || directReady ? 'online' : linkStatus,
    hostOnline || directReady, hostUnresponsive, hostIdentityUntrusted);
}
