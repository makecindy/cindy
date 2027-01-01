import { useCallback } from 'react';
import { useFocusEffect } from 'expo-router';
import { parseSharedTaskPeer } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useAuth } from '@/auth/AuthContext';
import { markDeviceAccessRevoked } from './accessRevoked';
import { useDeviceLinkSharedTaskState } from './deviceLinkStateStore';
import { useDeviceLinkActions } from './useDeviceLinkActions';
import { useSharedTaskApi } from './useSharedTaskApi';
import { revokedDevicesStore } from './revokedDevicesStore';
import { watchSharedTaskAccess } from './sharedTaskAccessWatch';

export function useSharedTaskAccess(deviceId: string | undefined, sessionId: string, appActive: boolean) {
  const api = useSharedTaskApi();
  const { accountGeneration } = useAuth();
  const { closeLink } = useDeviceLinkActions();
  const { status, sharedTaskAvailable } = useDeviceLinkSharedTaskState(deviceId);
  useFocusEffect(useCallback(() => {
    const peer = deviceId ? parseSharedTaskPeer(deviceId) : null;
    if (!appActive || !deviceId || peer?.role !== 'host' || revokedDevicesStore.has(deviceId)) return;
    void api.retryHost?.(peer.sharedTaskId);
  }, [api, appActive, deviceId, sessionId]));
  useFocusEffect(useCallback(() => {
    const peer = deviceId ? parseSharedTaskPeer(deviceId) : null;
    if (!appActive || status !== 'online' || sharedTaskAvailable !== true
        || !deviceId || peer?.role !== 'host' || revokedDevicesStore.has(deviceId)) return;
    const owner = getMobileAuthOwner();
    return watchSharedTaskAccess({
      sharedTaskId: peer.sharedTaskId, sessionId,
      read: () => api.get(peer.sharedTaskId),
      isCurrent: () => isMobileAuthOwnerCurrent(owner),
      onRevoked: () => {
        markDeviceAccessRevoked(deviceId);
        closeLink(deviceId);
      },
    });
  }, [accountGeneration, api, appActive, closeLink, deviceId, sessionId, sharedTaskAvailable, status]));
}
