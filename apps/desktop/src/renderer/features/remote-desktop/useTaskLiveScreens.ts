import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { taskLiveScreens, type RemoteLiveScreen } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import {
  getRemoteDesktopProbeHub,
  remoteDesktopProbeFingerprint,
  RETRYABLE_PROBE_REASONS,
} from './remoteDesktopProbeCache';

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
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const fingerprint = reachable && device ? remoteDesktopProbeFingerprint(device) : '';
  const key = reachable && deviceId && sessionId ? `${deviceId}:${sessionId}` : '';
  const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  const hub = useMemo(() => getRemoteDesktopProbeHub(api), [api, owner]);
  const [state, setState] = useState<{ key: string; value: TaskLiveScreens }>({
    key: '',
    value: UNKNOWN,
  });
  useEffect(() => {
    if (!key || !deviceId || !sessionId || !hub) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    let readAt = 0;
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
    const inFront = () => !document.hidden && document.hasFocus();
    const refresh = async (maxScreensAgeMs = 0) => {
      clearTimeout(timer);
      if (cancelled || busy || !inFront()) return;
      busy = true;
      let nextDelayMs = REFRESH_MS;
      try {
        const cachedCaps = hub.getCachedCapabilities(deviceId);
        const shouldForceCaps =
          cachedCaps !== null &&
          cachedCaps.fingerprint === fingerprint &&
          cachedCaps.capabilities === null &&
          cachedCaps.reason !== null &&
          RETRYABLE_PROBE_REASONS.has(cachedCaps.reason);
        const entry = await hub.probeCapabilities(deviceId, fingerprint, {
          force: shouldForceCaps,
        });
        if (cancelled) return;
        const caps = entry.capabilities;
        if (caps === null) {
          readAt = Date.now();
          publish(NONE, false);
          return;
        }
        const supported = caps.version === 1 && caps.enabled && caps.liveScreens === true;
        if (!supported) {
          readAt = Date.now();
          publish(NONE);
          return;
        }
        const cachedScreens =
          maxScreensAgeMs > 0 ? hub.getCachedScreens(deviceId, maxScreensAgeMs) : null;
        if (cachedScreens) {
          readAt = cachedScreens.fetchedAt;
          publish(taskLiveScreens(cachedScreens.raw, sessionId));
          nextDelayMs = Math.max(0, REFRESH_MS - (Date.now() - cachedScreens.fetchedAt));
          return;
        }
        readAt = Date.now();
        publish(taskLiveScreens(await hub.readScreens(deviceId), sessionId));
      } catch {
        hub.invalidateScreens(deviceId);
        publish(NONE, false);
      } finally {
        busy = false;
        if (!cancelled) timer = setTimeout(() => void refresh(0), nextDelayMs);
      }
    };
    const returned = () => {
      if (cancelled || busy || !inFront()) return;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(REFOCUS_MS), Math.max(0, readAt + REFOCUS_MS - Date.now()));
    };
    let lastEpoch = hub.getResetEpoch(deviceId);
    const offHub = hub.subscribe(() => {
      const nextEpoch = hub.getResetEpoch(deviceId);
      if (nextEpoch === lastEpoch) return;
      lastEpoch = nextEpoch;
      if (!cancelled && !busy && inFront()) {
        clearTimeout(timer);
        void refresh(0);
      }
    });
    document.addEventListener('visibilitychange', returned);
    window.addEventListener('focus', returned);
    void refresh(REFRESH_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      offHub();
      document.removeEventListener('visibilitychange', returned);
      window.removeEventListener('focus', returned);
    };
  }, [key, deviceId, sessionId, fingerprint, hub]);
  return key && state.key === key ? state.value : UNKNOWN;
}
