import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  REMOTE_DESKTOP_CHANNEL,
  taskLiveScreens,
  type RemoteDesktopCapabilities,
  type RemoteLiveScreen,
} from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';

const REFRESH_MS = 15_000;
const REFOCUS_MS = 3_000;
const NONE: RemoteLiveScreen[] = [];

export interface TaskLiveScreens {
  screens: RemoteLiveScreen[];
  loaded: boolean;
}
const UNKNOWN: TaskLiveScreens = { screens: NONE, loaded: false };

export function useTaskLiveScreens(
  deviceId: string | null | undefined,
  sessionId: string | null | undefined,
): TaskLiveScreens {
  const devices = useDeviceLinkDeviceList();
  const revoked = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  const unresponsive = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    unresponsiveDevicesStore.getSnapshot,
  );
  const device = deviceId ? devices?.find((entry) => entry.deviceId === deviceId) : undefined;
  const reachable =
    !!device &&
    !device.isSelf &&
    !isMobilePlatform(device.platform) &&
    device.online &&
    device.controlEnabled &&
    device.remoteControlEnabled &&
    device.remoteDesktopEnabled !== false &&
    !revoked.has(device.deviceId) &&
    !unresponsive.has(device.deviceId);
  const key = reachable && deviceId && sessionId ? `${deviceId}:${sessionId}` : '';
  const [state, setState] = useState<{ key: string; value: TaskLiveScreens }>({
    key: '',
    value: UNKNOWN,
  });
  useEffect(() => {
    if (!key || !deviceId || !sessionId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    let readAt = 0;
    let supported: boolean | null = null;
    const publish = (screens: RemoteLiveScreen[], loaded = true) => {
      if (cancelled) return;
      setState((current) =>
        current.key === key &&
        current.value.loaded === loaded &&
        JSON.stringify(current.value.screens) === JSON.stringify(screens)
          ? current
          : { key, value: { screens, loaded } },
      );
    };
    const invoke = (op: 'capabilities' | 'screens') =>
      window.electronAPI.deviceLink.invoke(deviceId, REMOTE_DESKTOP_CHANNEL, [{ op }]);
    const inFront = () => !document.hidden && document.hasFocus();
    const refresh = async () => {
      clearTimeout(timer);
      if (cancelled || busy || !inFront()) return;
      busy = true;
      readAt = Date.now();
      try {
        if (supported === null) {
          const caps = (await invoke('capabilities')) as RemoteDesktopCapabilities | null;
          supported = caps?.version === 1 && caps.enabled && caps.liveScreens === true;
        }
        if (!supported) {
          publish(NONE);
          return;
        }
        publish(taskLiveScreens(await invoke('screens'), sessionId));
      } catch {
        supported = null;
        publish(NONE, false);
      } finally {
        busy = false;
        if (!cancelled) timer = setTimeout(() => void refresh(), REFRESH_MS);
      }
    };
    const returned = () => {
      if (cancelled || busy || !inFront()) return;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), Math.max(0, readAt + REFOCUS_MS - Date.now()));
    };
    document.addEventListener('visibilitychange', returned);
    window.addEventListener('focus', returned);
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', returned);
      window.removeEventListener('focus', returned);
    };
  }, [key, deviceId, sessionId]);
  return key && state.key === key ? state.value : UNKNOWN;
}
