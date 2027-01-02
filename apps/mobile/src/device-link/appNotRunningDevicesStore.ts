import { useSyncExternalStore } from 'react';
import { DeviceLinkError, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { appNotRunningTarget } from '@cindy/maker-shared/device-link-contract';
import { createAppNotRunningDevices } from '@/device-link/appNotRunningDevices';

export const appNotRunningDevicesStore = createAppNotRunningDevices();

function isAppReplyError(error: unknown): boolean {
  if (error instanceof DeviceLinkError) return error.code === 'MEDIA_FETCH_FAILED' || error.code.startsWith('VOICE_');
  return !(error instanceof Error && error.message.includes('GITHUB_READ_UNSUPPORTED'));
}

export function unwrapAppReply<T>(deviceId: string, channel: string, unwrap: () => T): T {
  let value: T;
  try {
    value = unwrap();
  } catch (error) {
    if (appNotRunningTarget(error) === 'peer') appNotRunningDevicesStore.noteNotRunning(deviceId);
    else if (channel !== REMOTE_DESKTOP_CHANNEL && isAppReplyError(error)) appNotRunningDevicesStore.clear(deviceId);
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
