import { useCallback, useEffect, useRef, useState } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { retryDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import type { RemoteControlConsentResult } from '../../../shared/deviceLinkIpc';
import { refreshCompanionCloud } from './companionCloudStore';
import { retryRemoteBotRoster } from './useRemoteBots';

export type RemoteControlConsentUiStatus = 'idle' | 'pending' | RemoteControlConsentResult;

export function remoteControlConsentFeedbackKey(status: RemoteControlConsentUiStatus): string | null {
  switch (status) {
    case 'pending':
      return 'bots.cloud.requestRemoteControlPending';
    case 'enabled':
      return 'bots.cloud.requestRemoteControlEnabled';
    case 'declined':
      return 'bots.cloud.requestRemoteControlDeclined';
    case 'expired':
      return 'bots.cloud.requestRemoteControlExpired';
    case 'busy':
      return 'bots.cloud.requestRemoteControlBusy';
    case 'no_response':
      return 'bots.cloud.requestRemoteControlNoResponse';
    case 'unavailable':
    case 'failed':
      return 'bots.cloud.requestRemoteControlUnavailable';
    default:
      return null;
  }
}

export function useRemoteControlConsent(options: {
  deviceId: string;
  purpose: string;
  onEnabled?: () => void;
}) {
  const { deviceId, purpose, onEnabled } = options;
  const [status, setStatus] = useState<RemoteControlConsentUiStatus>('idle');
  const inFlight = useRef(false);
  const alive = useRef(true);
  const onEnabledRef = useRef(onEnabled);
  onEnabledRef.current = onEnabled;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    setStatus('idle');
    inFlight.current = false;
  }, [deviceId]);

  const available = typeof window !== 'undefined'
    && typeof window.electronAPI?.deviceLink?.requestRemoteControlConsent === 'function';

  const request = useCallback(async () => {
    const fn = window.electronAPI?.deviceLink?.requestRemoteControlConsent;
    if (!fn || !deviceId || inFlight.current) return;
    inFlight.current = true;
    setStatus('pending');
    const owner = getDataOwnerGeneration();
    try {
      const result = await fn(deviceId, purpose);
      if (!alive.current || !isDataOwnerGenerationCurrent(owner)) return;
      setStatus(result);
      if (result === 'enabled') {
        retryDeviceLinkDeviceList();
        retryRemoteBotRoster(deviceId);
        refreshCompanionCloud();
        onEnabledRef.current?.();
      }
    } catch {
      if (alive.current && isDataOwnerGenerationCurrent(owner)) {
        setStatus('failed');
      }
    } finally {
      inFlight.current = false;
    }
  }, [deviceId, purpose]);

  return {
    available,
    status,
    pending: status === 'pending',
    feedbackKey: remoteControlConsentFeedbackKey(status),
    request,
  };
}
