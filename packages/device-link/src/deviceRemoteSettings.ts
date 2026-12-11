export const DEVICE_REMOTE_SETTINGS_CHANNEL = 'device-link:remote-settings:v1';
export const DEVICE_REMOTE_SETTINGS_VERSION = 1;
export const DEVICE_REMOTE_SETTINGS_TIMEOUT_MS = 30_000;

export type DeviceRemoteSettingsRequest =
  | { op: 'open' }
  | { op: 'command'; command: unknown };

export interface DeviceRemoteSettingsOpenReply {
  version: number;
  runtimeId: string;
  ownerGeneration: number;
  domains: string[];
  managementV1: boolean;
  resourceCpuCores?: number;
  runtimeKind?: 'desktop' | 'host';
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function parseDeviceRemoteSettingsRequest(
  value: unknown,
): DeviceRemoteSettingsRequest | null {
  const root = record(value);
  if (!root) return null;
  if (root.op === 'open') return { op: 'open' };
  if (root.op === 'command' && record(root.command)) {
    return { op: 'command', command: root.command };
  }
  return null;
}

export function parseDeviceRemoteSettingsOpenReply(
  value: unknown,
): DeviceRemoteSettingsOpenReply | null {
  const root = record(value);
  if (!root) return null;
  if (typeof root.runtimeId !== 'string' || !root.runtimeId.trim()) return null;
  if (
    typeof root.ownerGeneration !== 'number'
    || !Number.isInteger(root.ownerGeneration)
    || root.ownerGeneration < 0
  ) {
    return null;
  }
  if (!Array.isArray(root.domains) || !root.domains.every((d) => typeof d === 'string' && d.trim().length > 0)) {
    return null;
  }
  const runtimeKind =
    root.runtimeKind === 'desktop' || root.runtimeKind === 'host'
      ? root.runtimeKind
      : undefined;
  return {
    version: typeof root.version === 'number' ? root.version : DEVICE_REMOTE_SETTINGS_VERSION,
    runtimeId: root.runtimeId.trim(),
    ownerGeneration: root.ownerGeneration,
    domains: root.domains,
    managementV1: root.managementV1 === true,
    ...(typeof root.resourceCpuCores === 'number'
    && Number.isInteger(root.resourceCpuCores)
    && root.resourceCpuCores > 0
      ? { resourceCpuCores: root.resourceCpuCores }
      : {}),
    ...(runtimeKind ? { runtimeKind } : {}),
  };
}
