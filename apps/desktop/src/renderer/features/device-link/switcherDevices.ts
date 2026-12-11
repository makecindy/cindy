import { deviceDisplayName } from '@/lib/deviceName';

import type { RemoteDeviceSummary } from './remoteProjectsStore';
import { isSharedTaskPeer } from '@cindy/device-link';
import { compareDevicesByName, isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';

export type DeviceConnectionStatus = 'connected' | 'connecting' | 'rejected';

export interface SwitcherDevice {
  deviceId: string;
  name: string;
  status: DeviceConnectionStatus;
  online: boolean;
}

export interface BuildSwitcherDevicesInput {
  fullList: readonly DeviceLinkDeviceView[] | null;
  registeredDeviceIds?: ReadonlySet<string> | null;
  syncedDevices: readonly RemoteDeviceSummary[];
  revoked: ReadonlySet<string>;
}

export function buildSwitcherDevices({
  fullList,
  registeredDeviceIds = fullList && new Set(fullList.map(device => device.deviceId)),
  syncedDevices,
  revoked,
}: BuildSwitcherDevicesInput): SwitcherDevice[] {
  const list = fullList ?? [];
  const nameById = new Map<string, string>();
  const selfIds = new Set<string>();
  const controllerOnlyIds = new Set<string>();
  const onlineControllable = new Set<string>();
  const presenceOnline = new Set<string>();
  for (const d of list) {
    nameById.set(d.deviceId, d.name);
    if (d.isSelf) {
      selfIds.add(d.deviceId);
      continue;
    }
    if (!isCindyApp(d.app) || isMobilePlatform(d.platform)) {
      controllerOnlyIds.add(d.deviceId);
      continue;
    }
    if (d.online) presenceOnline.add(d.deviceId);
    if (d.online && d.remoteControlEnabled && d.controlEnabled) onlineControllable.add(d.deviceId);
  }

  const cached = new Map<string, RemoteDeviceSummary>();
  for (const s of syncedDevices) {
    cached.set(s.deviceId, s);
    if (s.deviceName) nameById.set(s.deviceId, s.deviceName);
    else if (!nameById.has(s.deviceId)) nameById.set(s.deviceId, s.deviceName);
  }

  const candidates = new Set<string>([...cached.keys(), ...revoked, ...onlineControllable]);
  for (const id of selfIds) candidates.delete(id);
  for (const id of controllerOnlyIds) candidates.delete(id);

  if (registeredDeviceIds) {
    for (const id of candidates) {
      if (!registeredDeviceIds.has(id)) candidates.delete(id);
    }
  }

  const nameSources = [...candidates].map((deviceId) => ({ deviceId, name: nameById.get(deviceId) }));
  const devices: SwitcherDevice[] = [];
  for (const deviceId of candidates) {
    if (isSharedTaskPeer(deviceId)) continue;
    const cachedDevice = cached.get(deviceId);
    let status: DeviceConnectionStatus = 'connecting';
    if (revoked.has(deviceId)) {
      status = 'rejected';
    } else if (cachedDevice && cachedDevice.connected !== false) {
      status = 'connected';
    }
    devices.push({
      deviceId,
      name: deviceDisplayName(deviceId, nameById.get(deviceId), nameSources),
      status,
      online: presenceOnline.has(deviceId) || cachedDevice?.connected === true,
    });
  }

  devices.sort(compareDevicesByName);
  return devices;
}

export function selectableDeviceIds(devices: readonly SwitcherDevice[]): string[] {
  return devices.filter((d) => d.status !== 'rejected').map((d) => d.deviceId);
}
