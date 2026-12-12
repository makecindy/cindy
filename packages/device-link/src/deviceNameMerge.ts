import type { DeviceView } from './protocol.js';

export const AGENT_NET_DEVICE_NAME_MAX_LENGTH = 64;

export function normalizeAgentNetReportedName(value: unknown, fallback = 'Cindy Host', maxLength = AGENT_NET_DEVICE_NAME_MAX_LENGTH): string {
  const clean = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() : '';
  const source = clean || fallback;
  if (source.length <= maxLength) return source;
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  if (!segmenter) {
    let result = '';
    for (const codePoint of source) {
      if (result.length + codePoint.length > maxLength) break;
      result += codePoint;
    }
    return result.trim() || fallback;
  }
  let result = '';
  for (const { segment } of segmenter.segment(source)) {
    if (result.length + segment.length > maxLength) break;
    result += segment;
  }
  return result.trim() || fallback;
}

function trimmedName(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlaceholderName(value: string): boolean {
  const lower = value.toLowerCase();
  return lower === 'unknown' || lower === 'no';
}

export function normalizeAgentNetBackfillName(name: string): string | null {
  const value = trimmedName(name);
  if (!value || isPlaceholderName(value)) return null;
  const clamped = value.slice(0, AGENT_NET_DEVICE_NAME_MAX_LENGTH).trim();
  return clamped && !isPlaceholderName(clamped) ? clamped : null;
}

export function preservedLegacyCustomName(
  legacy: Pick<DeviceView, 'name' | 'selfName'> | undefined,
  encrypted: Pick<DeviceView, 'name' | 'selfName'>,
): string | null {
  if (!legacy) return null;
  const legacyName = trimmedName(legacy.name);
  if (!legacyName || isPlaceholderName(legacyName)) return null;

  const encryptedName = trimmedName(encrypted.name);
  const encryptedSelf = trimmedName(encrypted.selfName);

  if (encryptedName && encryptedSelf && encryptedName !== encryptedSelf) {
    return null;
  }

  const legacySelf = trimmedName(legacy.selfName);
  if (legacySelf) {
    if (legacyName === legacySelf) return null;
    if (!encryptedName || encryptedSelf || encryptedName === legacySelf) {
      return legacyName;
    }
    return null;
  }

  if (
    Object.prototype.hasOwnProperty.call(legacy, 'selfName') &&
    legacy.selfName === null &&
    encryptedSelf &&
    (!encryptedName || encryptedName === encryptedSelf) &&
    legacyName !== encryptedSelf
  ) {
    return legacyName;
  }

  return null;
}

export interface MergedAgentNetDeviceRow {
  device: DeviceView;
  backfilledCustomName: string | null;
}

export function mergeAgentNetDeviceRow(
  legacy: DeviceView | undefined,
  encrypted: DeviceView,
): MergedAgentNetDeviceRow {
  const preserved = preservedLegacyCustomName(legacy, encrypted);
  if (!encrypted.online && legacy?.online) {
    const device = encrypted.app !== undefined ? { ...legacy, app: encrypted.app } : legacy;
    return { device, backfilledCustomName: preserved };
  }
  const mergedSelfName = encrypted.selfName ?? legacy?.selfName ?? null;
  const remoteDesktopEnabled =
    typeof encrypted.remoteDesktopEnabled === 'boolean'
      ? encrypted.remoteDesktopEnabled
      : encrypted.online && legacy?.online && typeof legacy.remoteDesktopEnabled === 'boolean'
        ? legacy.remoteDesktopEnabled
        : undefined;
  const { remoteDesktopEnabled: _legacyDesktop, ...legacyBase } = legacy ?? {};
  const { remoteDesktopEnabled: _encryptedDesktop, ...encryptedBase } = encrypted;
  const device: DeviceView = {
    ...legacyBase,
    ...encryptedBase,
    ...(preserved ? { name: preserved } : {}),
    ...(mergedSelfName !== null || encrypted.selfName !== undefined || legacy?.selfName !== undefined
      ? { selfName: mergedSelfName }
      : {}),
    ...(remoteDesktopEnabled !== undefined ? { remoteDesktopEnabled } : {}),
    deviceInfo: legacy?.deviceInfo ?? encrypted.deviceInfo,
  };
  return { device, backfilledCustomName: preserved };
}
