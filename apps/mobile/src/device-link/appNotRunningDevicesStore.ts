import { useSyncExternalStore } from 'react';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { createAppNotRunningDevices } from '@cindy/maker-shared/app-not-running-devices';
import { isPeerAppNotRunningError } from '@cindy/maker-shared/device-link-contract';

export const appNotRunningDevicesStore = createAppNotRunningDevices();

export function unwrapAppReply<T>(deviceId: string, channel: string, unwrap: () => T): T {
  let value: T;
  try {
    value = unwrap();
  } catch (error) {
    if (isPeerAppNotRunningError(error)) appNotRunningDevicesStore.noteNotRunning(deviceId);
    throw error;
  }
  if (channel !== REMOTE_DESKTOP_CHANNEL) appNotRunningDevicesStore.clear(deviceId);
  return value;
}

export function useAppNotRunningDevices(): ReadonlySet<string> {
  return useSyncExternalStore(
    appNotRunningDevicesStore.subscribe,
    appNotRunningDevicesStore.getSnapshot,
    appNotRunningDevicesStore.getSnapshot,
  );
}
