import { deviceDisplayName as displayName, type DeviceNameSource } from '@cindy/maker-shared/device-list';
import i18n from 'i18next';
import enDevices from '@/i18n/locales/en/devices.json';
import { SUPPORTED_LOCALES } from '@/i18n/locale';

export const MAX_DEVICE_NAME_LENGTH = 64;

export function normalizeDeviceDisplayName(name: string): string | null {
  const trimmed = name.trim();
  const normalized = trimmed.toLowerCase();
  return !normalized || normalized === 'unknown' || normalized === 'no' ? null : trimmed;
}

const LEGACY_UNKNOWN_DEVICE_LABELS = new Set([
  'another computer',
  'ein anderer computer',
  'otra computadora',
  'un autre ordinateur',
  'komputer lain',
  '別のパソコン',
  '다른 컴퓨터',
  'outro computador',
  '另一台电脑',
  '另一台電腦',
  '另一机',
  '另一機',
]);

const CURRENT_UNKNOWN_DEVICE_LABELS = new Set([
  enDevices.cloudCompanion.unknownDevice.trim().toLowerCase(),
  'unbenannter computer',
  'computadora sin nombre',
  'ordinateur sans nom',
  'komputer tanpa nama',
  '名称未設定のパソコン',
  '이름 없는 컴퓨터',
  'computador sem nome',
  '未命名电脑',
  '未命名電腦',
  '未名之机',
  '未名之機',
]);

function unnamedDeviceLabel(): string {
  return i18n.isInitialized
    ? i18n.t('devices.cloudCompanion.unknownDevice', { defaultValue: enDevices.cloudCompanion.unknownDevice })
    : enDevices.cloudCompanion.unknownDevice;
}

function isUnknownDevicePlaceholder(label: string): boolean {
  const base = normalizeDeviceDisplayName(label.replace(/\s+\(\d+\)$/, ''))?.toLowerCase();
  if (!base) return true;
  if (LEGACY_UNKNOWN_DEVICE_LABELS.has(base) || CURRENT_UNKNOWN_DEVICE_LABELS.has(base)) return true;
  if (!i18n.isInitialized) return false;
  return SUPPORTED_LOCALES.some((locale) => {
    const resource = i18n.getResource(locale, 'common', 'devices.cloudCompanion.unknownDevice');
    return typeof resource === 'string' && resource.trim().toLowerCase() === base;
  });
}

function knownLabel(deviceId: string, name?: string | null): string | undefined {
  const label = name?.trim();
  if (!label || label === deviceId || isUnknownDevicePlaceholder(label)) return undefined;
  return label;
}

export function mergeDeviceNameSources(
  ...lists: readonly (readonly DeviceNameSource[] | null | undefined)[]
): DeviceNameSource[] {
  const byId = new Map<string, string>();
  for (const list of lists) {
    if (!list) continue;
    for (const entry of list) {
      const id = entry.deviceId?.trim();
      if (!id) continue;
      const existing = byId.get(id);
      if (existing) continue;
      const label = knownLabel(id, entry.name) ?? '';
      if (label || !byId.has(id)) byId.set(id, label);
    }
  }
  return [...byId.entries()].map(([deviceId, name]) => ({ deviceId, name }));
}

export function deviceDisplayName(
  deviceId: string,
  name?: string | null,
  devices: readonly DeviceNameSource[] = [],
): string {
  const sanitizedDevices = mergeDeviceNameSources(devices);
  const direct = knownLabel(deviceId, name);
  return displayName(deviceId, direct, unnamedDeviceLabel(), sanitizedDevices);
}

export function knownMobileDeviceName(
  deviceId: string,
  name?: string | null,
  devices: readonly DeviceNameSource[] = [],
): string | undefined {
  const sanitizedDevices = mergeDeviceNameSources(devices);
  const direct = knownLabel(deviceId, name);
  const fromDevices = sanitizedDevices.find((device) => device.deviceId === deviceId)?.name;
  const resolved = direct ?? (fromDevices || undefined);
  if (!resolved) return undefined;
  return displayName(deviceId, resolved, unnamedDeviceLabel(), sanitizedDevices);
}
