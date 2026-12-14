import { isSharedTaskPeer, type DeviceView } from '@cindy/device-link';
import { deviceAccessState, isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';
import { deviceMirrorCleanupDisposition } from '@/device-link/presenceDevices';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import type { HomeDeviceRosterState } from './homeDeviceRosterPublisher';
import { scheduleHomeListSnapshotPersist, type CachedHomeListState } from './mobileHomeListCache';
import { hydrateRemoteProjectAliases } from './remoteProjectAliases';
import { remoteSessionStore } from './remoteSessionStore';

function eligibleDevices(devices: readonly DeviceView[]) {
  const revoked = revokedDevicesStore.getSnapshot();
  return devices.filter(device => !device.isSelf && isCindyApp(device.app) && !isMobilePlatform(device.platform)
    && deviceMirrorCleanupDisposition(deviceAccessState(device, revoked)) !== 'hard');
}

export function restoreHomeListBeforeSync(
  userId: string,
  snapshot: CachedHomeListState,
  roster: HomeDeviceRosterState,
  onTime: boolean,
  accessEpoch: number | null | undefined,
  retainUntilSync?: (snapshot: CachedHomeListState) => void,
): boolean {
  if (accessEpoch === null || (roster === 'cleared' && accessEpoch === undefined)) return false;
  if (roster === 'cleared' && !onTime) {
    retainUntilSync?.(snapshot);
    return false;
  }
  for (const device of snapshot.devices) {
    if (revokedDevicesStore.has(device.deviceId)) continue;
    if (device.projectAliases) hydrateRemoteProjectAliases(userId, device.deviceId, device.projectAliases);
    remoteSessionStore.hydrateDeviceSessionsIfEmpty(device.deviceId, device.deviceName, device.sessions);
  }
  return true;
}

export function reconcileHomeListSeeds(accountDirectory: readonly DeviceView[], currentDevices: readonly DeviceView[]): void {
  const listed = new Set(eligibleDevices(accountDirectory).map(device => device.deviceId));
  const masked = new Set(currentDevices
    .filter(device => !isSharedTaskPeer(device.deviceId) && !listed.has(device.deviceId))
    .map(device => device.deviceId));
  if (masked.size > 0) remoteSessionStore.discardCachedDeviceSessions(id => masked.has(id));
}

export function restoreHomeListAfterSync(
  userId: string,
  snapshot: CachedHomeListState,
  accountDirectory: readonly DeviceView[],
  currentDevices: readonly DeviceView[],
): void {
  if (!snapshot.devices.length || !accountDirectory.length) return;
  const listed = new Set(eligibleDevices(accountDirectory).map(device => device.deviceId));
  const available = new Map(eligibleDevices(currentDevices)
    .filter(device => listed.has(device.deviceId))
    .map(device => [device.deviceId, device.name]));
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
