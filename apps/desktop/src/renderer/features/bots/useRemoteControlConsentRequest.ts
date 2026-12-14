import { useCallback, useEffect, useRef, useState } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { retryDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { refreshCompanionCloud } from './companionCloudStore';
import { retryRemoteBotRoster } from './useRemoteBots';

export type RemoteControlConsentStatus =
  | 'idle'
  | 'pending'
  | 'enabled'
  | 'declined'
  | 'expired'
  | 'busy'
  | 'unavailable'
  | 'failed';

const STATUS_KEYS: Record<Exclude<RemoteControlConsentStatus, 'idle'>, string> = {
  pending: 'bots.cloud.remoteControlConsent.waiting',
  enabled: 'bots.cloud.remoteControlConsent.enabled',
  declined: 'bots.cloud.remoteControlConsent.declined',
  expired: 'bots.cloud.remoteControlConsent.expired',
  busy: 'bots.cloud.remoteControlConsent.busy',
  unavailable: 'bots.cloud.remoteControlConsent.unavailable',
  failed: 'bots.cloud.remoteControlConsent.failed',
};

export function remoteControlConsentMessageKey(status: RemoteControlConsentStatus): string | null {
  return status === 'idle' ? null : STATUS_KEYS[status];
}

export function canRequestRemoteControlConsent(): boolean {
  return typeof window !== 'undefined'
    && typeof window.electronAPI?.deviceLink?.requestRemoteControlConsent === 'function';
}

export function useRemoteControlConsentRequest(deviceId: string) {
  const [status, setStatus] = useState<RemoteControlConsentStatus>('idle');
  const inFlight = useRef(false);
  const alive = useRef(true);
  const activeDevice = useRef(deviceId);
  activeDevice.current = deviceId;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    setStatus('idle');
    inFlight.current = false;
  }, [deviceId]);

  const request = useCallback(async (purpose: string) => {
    const fn = window.electronAPI?.deviceLink?.requestRemoteControlConsent;
    if (typeof fn !== 'function' || inFlight.current || !deviceId) return;
    inFlight.current = true;
    setStatus('pending');
    const owner = getDataOwnerGeneration();
    const targetDevice = deviceId;
    const isCurrent = () => alive.current
      && activeDevice.current === targetDevice
      && isDataOwnerGenerationCurrent(owner);
    try {
      const result = await fn(targetDevice, purpose);
      if (!isCurrent()) return;
      const next: RemoteControlConsentStatus = result === 'no_response' ? 'expired' : result;
      setStatus(next);
      if (next === 'enabled') {
        retryDeviceLinkDeviceList();
        retryRemoteBotRoster(targetDevice);
        refreshCompanionCloud();
      }
    } catch {
      if (isCurrent()) setStatus('failed');
    } finally {
      if (activeDevice.current === targetDevice) inFlight.current = false;
    }
  }, [deviceId]);

  const clear = useCallback(() => {
    if (!inFlight.current) setStatus('idle');
  }, []);

  return {
    supported: canRequestRemoteControlConsent(),
    status,
    pending: status === 'pending',
    messageKey: remoteControlConsentMessageKey(status),
    request,
    clear,
  };
}
