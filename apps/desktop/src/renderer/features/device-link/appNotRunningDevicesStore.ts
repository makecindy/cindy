import { useSyncExternalStore } from 'react';
import { createAppNotRunningDevices } from '@cindy/maker-shared/app-not-running-devices';

export const appNotRunningDevicesStore = createAppNotRunningDevices();

export function useAppNotRunningDevices(): ReadonlySet<string> {
  return useSyncExternalStore(
    appNotRunningDevicesStore.subscribe,
    appNotRunningDevicesStore.getSnapshot,
    appNotRunningDevicesStore.getSnapshot,
  );
}
