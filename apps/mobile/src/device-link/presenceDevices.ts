import type { DeviceView, PresenceSnapshot } from '@cindy/device-link';
import type { DeviceAccessState } from '@cindy/maker-shared/device-list';
import { isControllableDevice } from '@cindy/maker-shared/device-list';

export interface PresenceDevicePatchResult {
  devices: readonly DeviceView[];
  device: DeviceView | null;
  changed: boolean;
  becameControllable: boolean;
}

export type DeviceMirrorCleanupDisposition = 'keep' | 'soft' | 'hard';

export function deviceMirrorCleanupDisposition(
  state: DeviceAccessState,
): DeviceMirrorCleanupDisposition {
  if (state === 'offline') return 'soft';
  if (state === 'remote_disabled' || state === 'access_revoked') return 'hard';
  return 'keep';
}

export function patchDeviceViewsWithPresence(
  devices: readonly DeviceView[],
  snapshot: PresenceSnapshot,
  selfDeviceId: string | null | undefined,
): PresenceDevicePatchResult {
  const index = devices.findIndex((device) => device.deviceId === snapshot.deviceId);
  const previous = index >= 0 ? devices[index] : null;
  const next = deviceViewFromPresence(snapshot, selfDeviceId, previous);

  if (!previous && next.isSelf) {
    return { devices, device: next, changed: false, becameControllable: false };
  }

  const wasControllable = previous ? isControllableDevice(previous) : false;
  const becameControllable = !wasControllable && isControllableDevice(next);

  if (previous && shallowDeviceViewEqual(previous, next)) {
    return { devices, device: previous, changed: false, becameControllable };
  }

  const patched = [...devices];
  if (index >= 0) patched[index] = next;
  else patched.push(next);

  return { devices: patched, device: next, changed: true, becameControllable };
}

export interface PresenceFreshnessTracker {
  epoch: number;
  epochByDevice: Map<string, number>;
}

export function createPresenceFreshnessTracker(): PresenceFreshnessTracker {
  return { epoch: 0, epochByDevice: new Map() };
}

export function markPresenceFresh(tracker: PresenceFreshnessTracker, deviceId: string): void {
  tracker.epoch += 1;
  tracker.epochByDevice.set(deviceId, tracker.epoch);
}

export function collectFreshPresenceDeviceIds(
  tracker: PresenceFreshnessTracker,
  sinceEpoch: number,
): Set<string> {
  const fresh = new Set<string>();
  for (const [deviceId, epoch] of tracker.epochByDevice) {
    if (epoch > sinceEpoch) fresh.add(deviceId);
  }
  return fresh;
}

export function mergeDeviceViewsWithFreshPresence(
  serverDevices: readonly DeviceView[],
  currentDevices: readonly DeviceView[],
  freshPresenceDeviceIds: ReadonlySet<string>,
): DeviceView[] {
  if (freshPresenceDeviceIds.size === 0) return [...serverDevices];
  const currentById = new Map(currentDevices.map((device) => [device.deviceId, device]));
  const merged = serverDevices.map((device) =>
    freshPresenceDeviceIds.has(device.deviceId)
      ? currentById.get(device.deviceId) ?? device
      : device);
  const serverIds = new Set(serverDevices.map((device) => device.deviceId));
  for (const device of currentDevices) {
    if (!serverIds.has(device.deviceId) && freshPresenceDeviceIds.has(device.deviceId)) {
      merged.push(device);
    }
  }
  return merged;
}

export function mergeDeviceViewsForStaleDirectory(
  serverDevices: readonly DeviceView[],
  currentDevices: readonly DeviceView[],
): DeviceView[] {
  return mergeDeviceViewsWithFreshPresence(
    serverDevices,
    currentDevices,
    new Set(currentDevices.map(device => device.deviceId)),
  );
}

function deviceViewFromPresence(
  snapshot: PresenceSnapshot,
  selfDeviceId: string | null | undefined,
  previous: DeviceView | null,
): DeviceView {
  return {
    deviceId: snapshot.deviceId,
    name: snapshot.deviceName || previous?.name || 'unknown',
    selfName: snapshot.selfName ?? previous?.selfName ?? null,
    deviceInfo: snapshot.deviceInfo ?? previous?.deviceInfo ?? null,
    platform: snapshot.platform || previous?.platform || null,
    app: snapshot.app ?? previous?.app,
    appVersion: snapshot.appVersion || previous?.appVersion || null,
    lastSeenAt: new Date(snapshot.lastSeenAt).toISOString(),
    online: snapshot.online,
    busy: snapshot.online && snapshot.busy,
    remoteControlEnabled: snapshot.online && snapshot.remoteControlEnabled,
    ...(snapshot.online && typeof snapshot.remoteDesktopEnabled === 'boolean'
      ? { remoteDesktopEnabled: snapshot.remoteDesktopEnabled }
      : {}),
    isSelf: previous?.isSelf ?? (selfDeviceId ? snapshot.deviceId === selfDeviceId : false),
  };
}

function shallowDeviceViewEqual(a: DeviceView, b: DeviceView): boolean {
  return a.deviceId === b.deviceId
    && a.name === b.name
    && (a.selfName ?? null) === (b.selfName ?? null)
    && deviceInfoEqual(a.deviceInfo, b.deviceInfo)
    && a.platform === b.platform
    && a.app === b.app
    && a.appVersion === b.appVersion
    && a.lastSeenAt === b.lastSeenAt
    && a.online === b.online
    && a.busy === b.busy
    && a.remoteControlEnabled === b.remoteControlEnabled
    && a.remoteDesktopEnabled === b.remoteDesktopEnabled
    && a.isSelf === b.isSelf;
}

function deviceInfoEqual(
  a: DeviceView['deviceInfo'] | undefined,
  b: DeviceView['deviceInfo'] | undefined,
): boolean {
  return (a?.cpuLabel ?? null) === (b?.cpuLabel ?? null)
    && (a?.memoryGb ?? null) === (b?.memoryGb ?? null)
    && (a?.osVersion ?? null) === (b?.osVersion ?? null)
    && (a?.modelLabel ?? null) === (b?.modelLabel ?? null);
}

export function presenceSnapshotMateriallyEqual(
  a: PresenceSnapshot,
  b: PresenceSnapshot,
): boolean {
  if (
    a.deviceId !== b.deviceId
    || a.online !== b.online
    || a.remoteControlEnabled !== b.remoteControlEnabled
    || a.remoteDesktopEnabled !== b.remoteDesktopEnabled
    || a.busy !== b.busy
    || a.deviceName !== b.deviceName
    || (a.selfName ?? null) !== (b.selfName ?? null)
    || a.platform !== b.platform
    || a.app !== b.app
    || a.appVersion !== b.appVersion
    || !deviceInfoEqual(a.deviceInfo, b.deviceInfo)
  ) {
    return false;
  }
  return a.online || a.lastSeenAt === b.lastSeenAt;
}
