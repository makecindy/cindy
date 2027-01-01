import { useSyncExternalStore } from 'react';
import { DeviceLinkError, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { createAppNotRunningDevices } from '@cindy/maker-shared/app-not-running-devices';
import { appNotRunningTarget } from '@cindy/maker-shared/device-link-contract';

export const appNotRunningDevicesStore = createAppNotRunningDevices();

export function unwrapAppReply<T>(deviceId: string, channel: string, unwrap: () => T): T {
  let value: T;
  try {
    value = unwrap();
  } catch (error) {
    if (appNotRunningTarget(error) === 'peer') appNotRunningDevicesStore.noteNotRunning(deviceId);
    else if (channel !== REMOTE_DESKTOP_CHANNEL && !(error instanceof DeviceLinkError)) appNotRunningDevicesStore.clear(deviceId);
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
