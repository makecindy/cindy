import { currentDeviceIconAccountKey, forgetDeviceCustomIcon } from '@/features/remote-device/deviceIconStore';
import { remoteProjectsStore } from './remoteProjectsStore';
import { revokedDevicesStore } from './revokedDevicesStore';
import { removeDeviceLinkDevice, renameDeviceLinkDevice } from './useDeviceLinkDeviceList';

export async function renameLinkedDevice(deviceId: string, name: string | null): Promise<string> {
  const result = await window.electronAPI.deviceLink.renameDevice(deviceId, name);
  remoteProjectsStore.renameDevice(deviceId, result.name);
  renameDeviceLinkDevice(deviceId, result.name);
  return result.name;
}

export async function deleteLinkedDevice(deviceId: string): Promise<boolean> {
  const accountKey = currentDeviceIconAccountKey();
  const result = await window.electronAPI.deviceLink.deleteDevice(deviceId);
  if (!result.deleted || result.deviceId !== deviceId) return false;
  remoteProjectsStore.removeDevice(deviceId);
  removeDeviceLinkDevice(deviceId);
  revokedDevicesStore.clearRevoked(deviceId);
  forgetDeviceCustomIcon(deviceId, accountKey);
  return true;
}
