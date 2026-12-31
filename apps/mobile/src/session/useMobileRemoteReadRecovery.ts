import { useEffect } from 'react';
import { getEffectiveAppState } from '@/platform/appForegroundState';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import {
  getMobilePendingRemoteReadDevices,
  publishMobileReplayedScheduleReads,
  replayMobilePendingRemoteReadsForDevice,
  subscribeMobileRemoteReadsQueued,
} from './remoteReadReplay';
import { invalidateScheduleIndexForDevice, loadSharedSessionScheduleIndex } from './scheduleIndex';
import { getPendingHostGroupReadDevices, replayPendingHostGroupReads, subscribePendingHostGroupReads } from './pendingHostGroupReads';

export function useMobileRemoteReadRecovery(
  invoke: Parameters<typeof replayMobilePendingRemoteReadsForDevice>[0]['invoke'],
  getReadyGeneration: (deviceId: string) => string | undefined,
  connectionVersion: string,
  openLink: (deviceId: string) => Promise<unknown>,
): void {
  useEffect(() => {
    let disposed = false;
    const recover = (deviceId: string) => {
      const generation = getReadyGeneration(deviceId);
      if (disposed || generation === undefined || getEffectiveAppState() !== 'active') return;
      const isStillCurrent = () => !disposed && getEffectiveAppState() === 'active'
        && getReadyGeneration(deviceId) === generation;
      void replayPendingHostGroupReads(deviceId, invoke, isStillCurrent, openLink);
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
      for (const deviceId of new Set([...getMobilePendingRemoteReadDevices(), ...getPendingHostGroupReadDevices()])) recover(deviceId);
    };
    const removeQueuedListener = subscribeMobileRemoteReadsQueued(recover);
    const removeGroupQueuedListener = subscribePendingHostGroupReads(recover);
    let prevUnresponsive = unresponsiveDevicesStore.getSnapshot();
    const removeUnresponsiveListener = unresponsiveDevicesStore.subscribe(() => {
      const next = unresponsiveDevicesStore.getSnapshot();
      const recovered: string[] = [];
      for (const deviceId of prevUnresponsive) {
        if (!next.has(deviceId)) recovered.push(deviceId);
      }
      prevUnresponsive = next;
      for (const deviceId of recovered) recover(deviceId);
    });
    recoverPending();
    return () => {
      disposed = true;
      removeQueuedListener();
      removeGroupQueuedListener();
      removeUnresponsiveListener();
    };
  }, [connectionVersion, getReadyGeneration, invoke, openLink]);
}
