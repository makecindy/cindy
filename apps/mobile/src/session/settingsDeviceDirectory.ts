import { useEffect, useState, useSyncExternalStore } from 'react';
import type { DeviceView } from '@cindy/device-link';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { useAuth } from '@/auth/AuthContext';
import { DEVICE_LINK_API_BASE_URL } from '@/config/env';
import {
  getCachedDeviceDirectory,
  getDeviceDirectorySnapshot,
  putCachedDeviceDirectory,
  subscribeDeviceDirectory,
} from '@/device-link/deviceDirectoryCache';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import {
  collectMobileVoiceDictionaryHosts,
  patchMobileVoiceDictionaryHosts,
  type MobileVoiceDictionaryHost,
} from '@/session/mobileVoiceDictionaryView';

export const SETTINGS_DEVICE_TIMEOUT_MS = 12_000;

let publishedSelfDeviceName: { key: string; name: string } | null = null;
let selfDeviceNameWrites = 0;
const selfDeviceNameListeners = new Set<() => void>();

export function selfDeviceNameKey(accountGeneration: number, deviceId: string): string {
  return `${accountGeneration}:${deviceId}`;
}

function publish(value: { key: string; name: string } | null): void {
  publishedSelfDeviceName = value;
  selfDeviceNameListeners.forEach((listener) => listener());
}

export function publishSavedSelfDeviceName(key: string, name: string | null): void {
  selfDeviceNameWrites += 1;
  publish(name ? { key, name } : null);
}

function subscribeSelfDeviceName(listener: () => void): () => void {
  selfDeviceNameListeners.add(listener);
  return () => selfDeviceNameListeners.delete(listener);
}

function usePublishedSelfDeviceName(key: string | null): string | null {
  const published = useSyncExternalStore(subscribeSelfDeviceName, () => publishedSelfDeviceName);
  return key && published?.key === key ? published.name : null;
}

export function useSettingsDeviceDirectory(): {
  desktopDevices: readonly MobileVoiceDictionaryHost[];
  selfDeviceName: string | null;
  loadFailure: { retrying: boolean } | null;
  retry: () => void;
} {
  const auth = useAuth();
  const { lastPresenceBatch, lastPresenceSnapshot } = useDeviceLink();
  const cachedDirectory = useSyncExternalStore(
    subscribeDeviceDirectory,
    getDeviceDirectorySnapshot,
    getDeviceDirectorySnapshot,
  );
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const [desktopDevices, setDesktopDevices] = useState<readonly MobileVoiceDictionaryHost[]>(() =>
    auth.isAuthenticated && cachedDirectory ? collectMobileVoiceDictionaryHosts([...cachedDirectory]) : [],
  );
  const selfKey = auth.isAuthenticated && auth.deviceId ? selfDeviceNameKey(auth.accountGeneration, auth.deviceId) : null;
  const [failure, setFailure] = useState<{ key: string; retrying: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const publishedName = usePublishedSelfDeviceName(selfKey);
  const cachedSelfName =
    auth.isAuthenticated && auth.deviceId && cachedDirectory
      ? cachedDirectory.find((device) => device.deviceId === auth.deviceId)?.name?.trim() || null
      : null;

  useEffect(() => subscribeMobileAuthOwner(() => {
    if (publishedSelfDeviceName) publish(null);
  }), []);

  useEffect(() => subscribeSelfHostedRelayRoute(() => {
    if (publishedSelfDeviceName) publish(null);
  }), []);

  useEffect(() => {
    if (!auth.isAuthenticated || !auth.deviceId) {
      if (publishedSelfDeviceName) publish(null);
      setDesktopDevices([]);
      return;
    }

    const seeded = getCachedDeviceDirectory();
    if (seeded) {
      setDesktopDevices(collectMobileVoiceDictionaryHosts([...seeded]));
    }
    const selfDeviceId = auth.deviceId;
    const key = selfDeviceNameKey(auth.accountGeneration, selfDeviceId);
    const writesAtStart = selfDeviceNameWrites;
    const owner = getMobileAuthOwner();
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    let cancelled = false;
    void auth.apiFetch<{ devices: DeviceView[] }>('/api/device-link/devices', {
      baseUrl: DEVICE_LINK_API_BASE_URL,
      timeoutMs: SETTINGS_DEVICE_TIMEOUT_MS,
    })
      .then((res) => {
        if (
          cancelled
          || !isMobileAuthOwnerCurrent(owner)
          || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration
        ) return;
        putCachedDeviceDirectory(owner, capturedRelayGeneration, res.devices);
        const self = res.devices.find((device) => device.deviceId === selfDeviceId);
        if (selfDeviceNameWrites === writesAtStart) publish(self?.name?.trim() ? { key, name: self.name.trim() } : null);
        setDesktopDevices(collectMobileVoiceDictionaryHosts(res.devices));
        setFailure(null);
      })
      .catch(() => {
        if (
          cancelled
          || !isMobileAuthOwnerCurrent(owner)
          || getSelfHostedRelayRouteGeneration() !== capturedRelayGeneration
        ) return;
        setFailure({ key, retrying: false });
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.isAuthenticated, auth.deviceId, auth.accountGeneration, auth.apiFetch, relayGeneration, attempt]);

  useEffect(() => {
    const snapshots = lastPresenceBatch?.length
      ? lastPresenceBatch
      : lastPresenceSnapshot
        ? [lastPresenceSnapshot]
        : null;
    if (!snapshots) return;
    setDesktopDevices((current) =>
      snapshots.reduce((next, snap) => patchMobileVoiceDictionaryHosts(next, snap), current),
    );
  }, [lastPresenceBatch, lastPresenceSnapshot]);

  const loadFailure = failure?.key === selfKey ? failure : null;
  const retry = () => {
    setFailure((current) => current && { ...current, retrying: true });
    setAttempt((current) => current + 1);
  };
  return { desktopDevices, selfDeviceName: publishedName ?? cachedSelfName, loadFailure, retry };
}
