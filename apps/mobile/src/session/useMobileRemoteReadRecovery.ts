import { useEffect } from 'react';
import { AppState } from 'react-native';
import {
  getMobilePendingRemoteReadDevices,
  publishMobileReplayedScheduleReads,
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
        loadScheduleIndex: (target, maker, canStart) =>
          loadSharedSessionScheduleIndex(target, maker, canStart, { includeHistory: true, coalesceEvents: false }),
        onScheduleReadProgressed: target => {
          invalidateScheduleIndexForDevice(target);
          publishMobileReplayedScheduleReads(target);
        },
      });
    };
    const recoverPending = () => {
      for (const deviceId of getMobilePendingRemoteReadDevices()) recover(deviceId);
    };
    const removeQueuedListener = subscribeMobileRemoteReadsQueued(recover);
    recoverPending();
    return () => {
      disposed = true;
      removeQueuedListener();
    };
  }, [connectionVersion, getReadyGeneration, invoke]);
}
