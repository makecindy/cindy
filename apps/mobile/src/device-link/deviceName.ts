import { deviceDisplayName as displayName, type DeviceNameSource } from '@cindy/maker-shared/device-list';
// The app initializes this singleton; plain name consumers must not load React bindings.
import i18n from 'i18next';
import enDevices from '@/i18n/locales/en/devices.json';
import { SUPPORTED_LOCALES } from '@/i18n/locale';

export const MAX_DEVICE_NAME_LENGTH = 64;

export function deviceDisplayName(deviceId: string, name?: string | null, devices: readonly DeviceNameSource[] = []): string {
  const unnamed = i18n.isInitialized
    ? i18n.t('devices.cloudCompanion.unknownDevice', { defaultValue: enDevices.cloudCompanion.unknownDevice })
    : enDevices.cloudCompanion.unknownDevice;
  return displayName(deviceId, name, unnamed, devices);
}

/** Use a real computer name in guidance. The picker can display an unnamed placeholder. */
export function knownMobileDeviceName(deviceId: string, name?: string | null): string | undefined {
  const label = name?.trim();
  if (!label || label === deviceId || label === enDevices.cloudCompanion.unknownDevice) return undefined;
  // Older recovered drafts can have saved the unnamed label in another language.
  if (i18n.isInitialized && SUPPORTED_LOCALES.some(locale =>
    label === i18n.getResource(locale, 'common', 'devices.cloudCompanion.unknownDevice'))) return undefined;
  return label;
}
