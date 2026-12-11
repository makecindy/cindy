import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { DeviceNameSource } from '@cindy/maker-shared/device-list';
import { isSharedTaskPeer, type DeviceLinkStatus, type DeviceView } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { useRemoteDeviceDirectory, useRemoteDeviceIdentity } from '@/session/remoteSessionStore';
import { loadDeviceIdentityCache } from './deviceIdentityStore';
import {
  peekRemoteResourceSnapshot,
  readRemoteResourceSnapshot,
  remoteResourceCacheRevision,
  subscribeRemoteResourceCache,
} from './remoteResourceCache';
import { deviceDisplayName, knownMobileDeviceName, mergeDeviceNameSources } from './deviceName';

function extractResourceSnapshotDevices(userId: string): DeviceNameSource[] {
  const snapshot = peekRemoteResourceSnapshot(userId);
  if (!snapshot) return [];
  const sources: DeviceNameSource[] = [];
  for (const cloudHome of Object.values(snapshot.cloudHomes ?? {})) {
    for (const [id, name] of cloudHome.deviceNames) {
      sources.push({ deviceId: id, name });
    }
  }
  for (const collection of snapshot.home) {
    for (const target of collection.targets) {
      sources.push({ deviceId: target.deviceId, name: target.deviceName });
    }
  }
  for (const rows of Object.values(snapshot.items)) {
    for (const row of rows) {
      sources.push({ deviceId: row.host.deviceId, name: row.host.deviceName });
    }
  }
  return sources;
}

export function useResolvedDeviceName(options: {
  deviceId: string;
  routeDeviceName?: string | null;
  sessionDeviceName?: string | null;
  readDeviceList?: (options?: { fresh?: boolean }) => Promise<{ devices: readonly DeviceView[] }>;
  status?: DeviceLinkStatus;
  connectionEpoch?: number;
}): {
  deviceName: string;
  knownDeviceName: string | undefined;
  knownDevices: readonly DeviceNameSource[];
} {
  const { deviceId, routeDeviceName, sessionDeviceName, readDeviceList, status, connectionEpoch } = options;
  const { user, accountGeneration } = useAuth();
  const userId = user?.id ?? '';
  const directorySnapshot = useRemoteDeviceDirectory();
  const identityDevices = useRemoteDeviceIdentity();
  const resourceCacheRevision = useSyncExternalStore(
    subscribeRemoteResourceCache,
    remoteResourceCacheRevision,
    remoteResourceCacheRevision,
  );
  const [cachedIdentityState, setCachedIdentityState] = useState<{
    generation: number;
    devices: readonly DeviceNameSource[];
  }>({ generation: accountGeneration, devices: [] });
  const [discoveredState, setDiscoveredState] = useState<{
    generation: number;
    devices: readonly DeviceNameSource[];
  }>({ generation: accountGeneration, devices: [] });

  const cachedIdentityDevices = cachedIdentityState.generation === accountGeneration
    ? cachedIdentityState.devices
    : [];
  const discoveredDevices = discoveredState.generation === accountGeneration
    ? discoveredState.devices
    : [];

  const cachedResourceDevices = useMemo(
    () => (userId ? extractResourceSnapshotDevices(userId) : []),
    [resourceCacheRevision, userId],
  );

  const knownDevices = useMemo(
    () => mergeDeviceNameSources(
      directorySnapshot?.devices,
      identityDevices,
      discoveredDevices,
      cachedResourceDevices,
      cachedIdentityDevices,
      sessionDeviceName && deviceId ? [{ deviceId, name: sessionDeviceName }] : null,
      routeDeviceName && deviceId ? [{ deviceId, name: routeDeviceName }] : null,
    ),
    [
      cachedIdentityDevices,
      cachedResourceDevices,
      deviceId,
      directorySnapshot?.devices,
      discoveredDevices,
      identityDevices,
      routeDeviceName,
      sessionDeviceName,
    ],
  );

  const knownDeviceName = knownMobileDeviceName(deviceId, undefined, knownDevices);
  const hasKnownName = Boolean(knownDeviceName);
  const sharedPeer = Boolean(deviceId && isSharedTaskPeer(deviceId));

  useEffect(() => {
    if (!deviceId || sharedPeer || hasKnownName) return;
    let active = true;
    void loadDeviceIdentityCache().then((cache) => {
      if (!active) return;
      const entries = Object.entries(cache.names).map(([id, name]) => ({ deviceId: id, name }));
      if (entries.length === 0) return;
      setCachedIdentityState({ generation: accountGeneration, devices: entries });
    }).catch(() => undefined);
    if (userId) {
      void readRemoteResourceSnapshot(userId).catch(() => undefined);
    }
    return () => { active = false; };
  }, [accountGeneration, deviceId, hasKnownName, sharedPeer, userId]);

  useEffect(() => {
    if (!deviceId || sharedPeer || hasKnownName || !readDeviceList || status !== 'online') return;
    let active = true;
    void readDeviceList().then((response) => {
      if (!active) return;
      const entries = response.devices.map((device) => ({ deviceId: device.deviceId, name: device.name }));
      setDiscoveredState({ generation: accountGeneration, devices: entries });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [accountGeneration, connectionEpoch, deviceId, hasKnownName, readDeviceList, sharedPeer, status]);

  const deviceName = knownDeviceName ?? deviceDisplayName(deviceId, undefined, knownDevices);
  return { deviceName, knownDeviceName, knownDevices };
}
