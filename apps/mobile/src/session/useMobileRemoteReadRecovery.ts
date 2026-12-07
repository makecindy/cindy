import { useEffect } from 'react';
import { AppState } from 'react-native';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import {
  getMobilePendingRemoteReadDevices,
  replayMobilePendingRemoteReadsForDevice,
  subscribeMobileRemoteReadsQueued,
} from './remoteReadReplay';
import { invalidateScheduleIndexForDevice, loadSharedSessionScheduleIndex } from './scheduleIndex';

export function useMobileRemoteReadRecovery(
  invoke: Parameters<typeof replayMobilePendingRemoteReadsForDevice>[0]['invoke'],
  getReadyGeneration: (deviceId: string) => string | undefined,
  connectionVersion: string,
): void {
  useEffect(() => {
    let disposed = false;
    const recover = (deviceId: string) => {
      const generation = getReadyGeneration(deviceId);
      if (disposed || generation === undefined || AppState.currentState !== 'active') return;
      const isStillCurrent = () => !disposed && AppState.currentState === 'active'
        && getReadyGeneration(deviceId) === generation;
      void replayMobilePendingRemoteReadsForDevice({
        deviceId,
        invoke: (target, channel, args, options) => invoke(target, channel, args, {
          ...options,
          preSend: () => {
            if (!isStillCurrent()) throw new Error('OWNER_CHANGED');
            options?.preSend?.();
          },
        }),
        isStillCurrent,
        reconcileActivity: true,
        loadScheduleIndex: loadSharedSessionScheduleIndex,
        onScheduleRunConfirmed: (target, scheduleId) => {
          remoteScheduleEventStore.apply(target, { type: 'read', scheduleId });
        },
        onScheduleReadProgressed: invalidateScheduleIndexForDevice,
      });
    };
    const recoverPending = () => {
      for (const deviceId of getMobilePendingRemoteReadDevices()) recover(deviceId);
    };
    const removeQueuedListener = subscribeMobileRemoteReadsQueued(recover);
    const appSubscription = AppState.addEventListener('change', state => {
      if (state === 'active') recoverPending();
    });
    recoverPending();
    return () => {
      disposed = true;
      removeQueuedListener();
      appSubscription.remove();
    };
  }, [connectionVersion, getReadyGeneration, invoke]);
}
