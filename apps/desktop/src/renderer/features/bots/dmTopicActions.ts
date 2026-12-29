import { useCallback } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useTranslation } from 'react-i18next';

import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { setDmTopicPinned } from './dmTopicPin';

const log = createLogger('dmTopicActions');

export function useTopicWriteBlocked(deviceId?: string): boolean {
  const devices = useRemoteDevices();
  if (!deviceId) return false;
  return isSharedTaskPeer(deviceId)
    || devices.some((device) => device.deviceId === deviceId && !device.connected);
}

export function useDmTopicPinWriter(deviceId?: string): (sessionId: string, pinned: boolean) => void {
  const { t } = useTranslation();
  const writeBlocked = useTopicWriteBlocked(deviceId);
  return useCallback((sessionId, pinned) => {
    if (writeBlocked) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    void setDmTopicPinned({ sessionId, deviceId, pinned }).catch((error) => {
      log.error('[topic pin]', error);
      toast.error(t('ccAgent.sidebar.pinFailed'));
    });
  }, [deviceId, t, writeBlocked]);
}
