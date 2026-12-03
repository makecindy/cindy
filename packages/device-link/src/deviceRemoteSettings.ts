/**
 * Remote device settings over Device Link (same-account devices):
 * allows one computer on the same account to read and update Cindy settings
 * (general, personalization, models/providers, IM bots, built-in tools,
 * computer use, storage, about) on another online controllable computer
 * (Mac, Windows, Linux desktop, headless Host, or cloud host) without opening
 * remote desktop and without depending on CIS.
 *
 * Security & compatibility:
 * - Same-account computers only: shared-task guests and provider-share guests
 *   are rejected by the target's dispatch with CHANNEL_NOT_ALLOWED.
 * - Requires target `remoteControlEnabled === true` and controller not revoked.
 * - Reuses the host-settings domain/revision/operationId journal and
 *   session-scoped management ticket engine; never opens arbitrary IPC.
 * - Uses existing Device Link invoke/invoke-result frames; official and
 *   self-hosted relays forward transparently with no relay changes needed.
 * - Older targets without this channel return CHANNEL_NOT_ALLOWED; controllers
 *   gracefully degrade to already-supported tabs (schedules, plugins/skills).
 */
export const DEVICE_REMOTE_SETTINGS_CHANNEL = 'device-link:remote-settings:v1';
export const DEVICE_REMOTE_SETTINGS_VERSION = 1;
/** Reading multiple domains or executing an interactive management action. */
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
