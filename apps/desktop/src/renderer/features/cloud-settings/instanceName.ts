import type { TFunction } from 'i18next';
import { deviceDisplayName } from '@/lib/deviceName';

export function cloudInstanceName(t: TFunction, instance: { name: string | null }): string {
  return instance.name ?? t('cloudSettings.onboarding.defaultNameSole');
}

const DEVICE_NAME_MARKER = /^__cindy_cloud_device_name__:\d+$/u;

export function cloudBaseName(
  t: TFunction,
  deviceId: string,
  listedName: string | null | undefined,
  instance: { name: string | null } | undefined,
): string {
  const listed = listedName?.trim();
  if (listed && listed !== deviceId && !DEVICE_NAME_MARKER.test(listed)) return listed;
  return instance ? cloudInstanceName(t, instance) : t('cloudSettings.onboarding.defaultNameSole');
}

export function cloudDisplayName(
  deviceId: string,
  baseName: string,
  devices: readonly { deviceId: string; name?: string | null }[],
): string {
  return deviceDisplayName(deviceId, baseName, devices);
}

export const byShownName = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
