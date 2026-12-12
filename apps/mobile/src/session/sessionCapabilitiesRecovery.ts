import { useEffect, useRef, useState } from 'react';
import { evictAgentCapabilitiesForDevice } from './agentCapabilitiesCache';

export interface SessionCapabilitiesRecoverySnapshot {
  deviceId: string;
  connectionEpoch: number;
  devicePresenceEpoch: number;
  online: boolean;
  targetAvailable: boolean;
  pickerOpen: boolean;
  hasCapabilities: boolean;
  capabilitiesLoading: boolean;
}

export function shouldRefreshSessionCapabilities(
  previous: SessionCapabilitiesRecoverySnapshot | null,
  current: SessionCapabilitiesRecoverySnapshot,
): boolean {
  if (!current.deviceId || !previous || previous.deviceId !== current.deviceId) return false;
  if (!current.online || !current.targetAvailable) return false;
  if (
    previous.connectionEpoch !== current.connectionEpoch
    || previous.devicePresenceEpoch !== current.devicePresenceEpoch
    || !previous.online
    || !previous.targetAvailable
  ) {
    return true;
  }
  return !previous.pickerOpen && current.pickerOpen && !current.hasCapabilities && !current.capabilitiesLoading;
}

export interface UseSessionCapabilitiesRefreshNonceOptions extends SessionCapabilitiesRecoverySnapshot {
  secondaryDeviceId?: string | null;
  onAgentsChanged?: (listener: (deviceId: string) => void) => () => void;
}

export function useSessionCapabilitiesRefreshNonce({
  deviceId,
  secondaryDeviceId,
  connectionEpoch,
  devicePresenceEpoch,
  online,
  targetAvailable,
  pickerOpen,
  hasCapabilities,
  capabilitiesLoading,
  onAgentsChanged,
}: UseSessionCapabilitiesRefreshNonceOptions): number {
  const [nonce, setNonce] = useState(0);
  const previousRef = useRef<SessionCapabilitiesRecoverySnapshot | null>(null);

  useEffect(() => {
    if (!deviceId) {
      previousRef.current = null;
      return;
    }
    const current: SessionCapabilitiesRecoverySnapshot = {
      deviceId,
      connectionEpoch,
      devicePresenceEpoch,
      online,
      targetAvailable,
      pickerOpen,
      hasCapabilities,
      capabilitiesLoading,
    };
    const previous = previousRef.current;
    previousRef.current = current;
    if (shouldRefreshSessionCapabilities(previous, current)) {
      setNonce((value) => value + 1);
    }
  }, [
    capabilitiesLoading,
    connectionEpoch,
    deviceId,
    devicePresenceEpoch,
    hasCapabilities,
    online,
    pickerOpen,
    targetAvailable,
  ]);

  useEffect(() => {
    if (!deviceId || !onAgentsChanged) return;
    return onAgentsChanged((changedDeviceId) => {
      if (changedDeviceId !== deviceId && changedDeviceId !== secondaryDeviceId) return;
      evictAgentCapabilitiesForDevice(changedDeviceId);
      setNonce((value) => value + 1);
    });
  }, [deviceId, onAgentsChanged, secondaryDeviceId]);

  return nonce;
}
