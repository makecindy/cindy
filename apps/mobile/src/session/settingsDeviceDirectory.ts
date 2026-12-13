import { useEffect, useState, useSyncExternalStore } from 'react';
import type { DeviceView } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { DEVICE_LINK_API_BASE_URL } from '@/config/env';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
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
} {
  const auth = useAuth();
  const { lastPresenceBatch, lastPresenceSnapshot } = useDeviceLink();
  const [desktopDevices, setDesktopDevices] = useState<readonly MobileVoiceDictionaryHost[]>([]);
  const selfKey = auth.isAuthenticated && auth.deviceId ? selfDeviceNameKey(auth.accountGeneration, auth.deviceId) : null;
  const publishedName = usePublishedSelfDeviceName(selfKey);

  useEffect(() => {
    if (!auth.isAuthenticated || !auth.deviceId) {
      if (publishedSelfDeviceName) publish(null);
      setDesktopDevices([]);
      return;
    }

    const selfDeviceId = auth.deviceId;
    const key = selfDeviceNameKey(auth.accountGeneration, selfDeviceId);
    const writesAtStart = selfDeviceNameWrites;
    let cancelled = false;
    void auth.apiFetch<{ devices: DeviceView[] }>('/api/device-link/devices', {
      baseUrl: DEVICE_LINK_API_BASE_URL,
      timeoutMs: SETTINGS_DEVICE_TIMEOUT_MS,
    })
      .then((res) => {
        if (cancelled) return;
        const self = res.devices.find((device) => device.deviceId === selfDeviceId);
        if (selfDeviceNameWrites === writesAtStart) publish(self?.name?.trim() ? { key, name: self.name.trim() } : null);
        setDesktopDevices(collectMobileVoiceDictionaryHosts(res.devices));
      })
      .catch(() => {
        if (cancelled) return;
      });

    return () => {
      cancelled = true;
    };
  }, [auth]);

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

  return { desktopDevices, selfDeviceName: publishedName };
}
