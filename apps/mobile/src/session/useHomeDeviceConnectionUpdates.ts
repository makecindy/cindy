import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { onSessionsSubscriptionOutcome } from '@/device-link/sessionsSubscriptionOutcome';
import { applySessionsSubscriptionOutcome, updateHomeDeviceConnectionState, type HomeDeviceConnectionState } from './homeDeviceSync';

export function useHomeDeviceConnectionUpdates(
  setStates: Dispatch<SetStateAction<Record<string, HomeDeviceConnectionState>>>,
  syncTargetDeviceIds: RefObject<ReadonlySet<string>>,
): (deviceId: string, state: HomeDeviceConnectionState) => void {
  useEffect(() => onSessionsSubscriptionOutcome((deviceId, outcome) => {
    if (!syncTargetDeviceIds.current.has(deviceId)) return;
    setStates((current) => applySessionsSubscriptionOutcome(current, deviceId, outcome));
  }), [setStates, syncTargetDeviceIds]);

  return useCallback((deviceId, state) => {
    setStates((current) => updateHomeDeviceConnectionState(current, deviceId, state));
  }, [setStates]);
}
