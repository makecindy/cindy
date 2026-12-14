import type { DeviceView } from '@cindy/device-link';
import { deviceAccessState, toDeviceListItems } from '@cindy/maker-shared/device-list';
import { deviceMirrorCleanupDisposition } from '@/device-link/presenceDevices';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { scheduleHomeListSnapshotPersist, type CachedHomeListState } from './mobileHomeListCache';
import { hydrateRemoteProjectAliases } from './remoteProjectAliases';
import type { HomeDeviceRosterState } from './homeDeviceRosterPublisher';
import { remoteSessionStore } from './remoteSessionStore';

export function homeListRestoreMode(
  roster: HomeDeviceRosterState,
  lastSyncedAt: number | null,
): 'seed' | 'defer' | 'restore' | 'discard' {
  if (lastSyncedAt !== null) return roster === 'complete' ? 'restore' : 'discard';
  if (roster === 'cleared') return 'defer';
  return roster === 'none' ? 'seed' : 'discard';
}

export function intersectHomeCacheDirectory(
  previous: readonly DeviceView[] | null,
  current: readonly DeviceView[],
): readonly DeviceView[] {
  if (previous?.length === 0) return previous;
  const allowed = previous && new Set(previous.map(device => device.deviceId));
  const revoked = revokedDevicesStore.getSnapshot();
  return current.filter(device => (!allowed || allowed.has(device.deviceId))
    && deviceMirrorCleanupDisposition(deviceAccessState(device, revoked)) !== 'hard');
}

export function restoreHomeListAfterSync(
  userId: string,
  snapshot: CachedHomeListState,
  accountDirectory: readonly DeviceView[],
  currentDevices: readonly DeviceView[],
): void {
  if (!snapshot.devices.length || !accountDirectory.length) return;
  const revoked = revokedDevicesStore.getSnapshot();
  const now = Date.now();
  const eligible = (devices: readonly DeviceView[]) => toDeviceListItems(devices, now, revoked)
    .filter(row => deviceMirrorCleanupDisposition(row.state) !== 'hard');
  const listed = new Set(eligible(accountDirectory).map(row => row.device.deviceId));
  const available = new Map(eligible(currentDevices)
    .filter(row => listed.has(row.device.deviceId))
    .map(row => [row.device.deviceId, row.device.name]));
  let restored = false;
  for (const device of snapshot.devices) {
    const name = available.get(device.deviceId);
    if (name === undefined) continue;
    const missing = device.sessions.filter(session => !remoteSessionStore.getSessionDeviceId(session.id));
    if (!remoteSessionStore.hydrateDeviceSessionsIfEmpty(device.deviceId, name, missing)) continue;
    restored = true;
    if (device.projectAliases) hydrateRemoteProjectAliases(userId, device.deviceId, device.projectAliases);
  }
  if (restored) scheduleHomeListSnapshotPersist(userId, () => remoteSessionStore.getSessions());
}
