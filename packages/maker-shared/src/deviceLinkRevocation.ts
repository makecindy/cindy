export type DeviceLinkRevocationTarget =
  | readonly ['owner']
  | readonly ['device', string]
  | readonly ['share', string]
  | readonly ['share-peer', string, string];

export type DeviceLinkSettingTarget = Extract<DeviceLinkRevocationTarget, readonly ['owner'] | readonly ['device', string] | readonly ['share', string]>;
export type DeviceLinkReadTarget = Extract<DeviceLinkRevocationTarget, readonly ['device', string] | readonly ['share-peer', string, string]>;

export interface DeviceLinkRevocationScope {
  readonly ownerId: string;
  readonly profileKey: string;
}

export type DeviceLinkCommittedSettings =
  | {
    readonly status: 'ready';
    readonly ownerId: string;
    readonly profileKey: string;
    readonly disabledControlDeviceIds: readonly string[];
  }
  | { readonly status: 'unavailable' };

export type DeviceLinkRevocationUnknownReason = 'settings-unavailable' | 'owner-changed' | 'profile-changed' | 'evidence-unavailable';

export type DeviceLinkRevocationCapture =
  | { readonly state: 'closed'; readonly target: DeviceLinkReadTarget; readonly closedBy: DeviceLinkSettingTarget }
  | { readonly state: 'unknown'; readonly target: DeviceLinkReadTarget; readonly reason: DeviceLinkRevocationUnknownReason }
  | { readonly state: 'current'; readonly target: DeviceLinkReadTarget; readonly stamp: string };

export class DeviceLinkRevocationError extends Error {
  constructor(readonly capture: DeviceLinkRevocationCapture) {
    super(capture.state === 'closed' ? 'DEVICE_LINK_TARGET_CLOSED' : 'DEVICE_LINK_REVOCATION_UNKNOWN');
    this.name = 'DeviceLinkRevocationError';
  }
}

const SHARE_SETTING_PREFIX = 'share:';
const MAX_ID_LENGTH = 256;

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && value.trim() === value;
}

function requireId(value: unknown): string {
  if (!validId(value)) throw new TypeError('Invalid Device Link revocation target');
  return value;
}

export function deviceLinkRevocationKey(target: DeviceLinkRevocationTarget): string {
  return JSON.stringify(target);
}

export function normalizeControlSettingTarget(
  raw: unknown,
  verify: { readonly device: (deviceId: string) => boolean; readonly share: (shareId: string) => boolean },
): readonly ['device', string] | readonly ['share', string] | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.startsWith(SHARE_SETTING_PREFIX)) {
    const shareId = value.slice(SHARE_SETTING_PREFIX.length);
    return validId(shareId) && verify.share(shareId) ? ['share', shareId] : null;
  }
  return validId(value) && verify.device(value) ? ['device', value] : null;
}

export function shareHostRevocationTarget(peer: { readonly shareId: string; readonly hostDeviceId: string }): readonly ['share-peer', string, string] {
  return ['share-peer', requireId(peer.shareId), requireId(peer.hostDeviceId)];
}

function controlSettingId(target: readonly ['device', string] | readonly ['share', string]): string {
  return target[0] === 'device' ? requireId(target[1]) : SHARE_SETTING_PREFIX + requireId(target[1]);
}

export function closeControlSettingTarget(
  settings: { readonly disabledControlDeviceIds: readonly string[]; readonly revocationCounts?: Readonly<Record<string, number>> },
  target: DeviceLinkSettingTarget,
): { readonly control: { readonly disabledControlDeviceIds: readonly string[] } | null; readonly count: { readonly key: string; readonly value: number } } {
  const key = deviceLinkRevocationKey(target);
  const previous = settings.revocationCounts?.[key];
  const value = (Number.isSafeInteger(previous) && previous! > 0 ? previous! : 0) + 1;
  if (target[0] === 'owner') return { control: null, count: { key, value } };
  const id = controlSettingId(target);
  const disabled = settings.disabledControlDeviceIds;
  return { control: { disabledControlDeviceIds: disabled.includes(id) ? [...disabled] : [...disabled, id] }, count: { key, value } };
}

export function recordAuthenticatedSharePeerClose(
  closeEpochs: ReadonlyMap<string, number>,
  peer: { readonly shareId: string; readonly hostDeviceId: string },
  reason: string,
): ReadonlyMap<string, number> {
  const key = deviceLinkRevocationKey(shareHostRevocationTarget(peer));
  if (reason === 'transport-timeout') return closeEpochs;
  const next = new Map(closeEpochs);
  next.set(key, (closeEpochs.get(key) ?? 0) + 1);
  return next;
}

function closedBy(target: DeviceLinkReadTarget, disabled: readonly string[]): DeviceLinkSettingTarget | null {
  if (target[0] === 'device') return disabled.includes(target[1]) ? ['device', target[1]] : null;
  if (disabled.includes(target[2])) return ['device', target[2]];
  return disabled.includes(SHARE_SETTING_PREFIX + target[1]) ? ['share', target[1]] : null;
}

export function captureRevocation(
  target: DeviceLinkReadTarget,
  settings: DeviceLinkCommittedSettings,
  scope: DeviceLinkRevocationScope,
): DeviceLinkRevocationCapture {
  if (target[0] === 'device') requireId(target[1]);
  else shareHostRevocationTarget({ shareId: target[1], hostDeviceId: target[2] });
  if (settings.status !== 'ready') return { state: 'unknown', target, reason: 'settings-unavailable' };
  if (settings.ownerId !== scope.ownerId) return { state: 'unknown', target, reason: 'owner-changed' };
  if (settings.profileKey !== scope.profileKey) return { state: 'unknown', target, reason: 'profile-changed' };
  const closed = closedBy(target, settings.disabledControlDeviceIds);
  if (closed) return { state: 'closed', target, closedBy: closed };
  return { state: 'unknown', target, reason: 'evidence-unavailable' };
}

export function assertRevocationCurrent(
  capture: DeviceLinkRevocationCapture,
  settings: DeviceLinkCommittedSettings,
  scope: DeviceLinkRevocationScope,
): void {
  const fresh = captureRevocation(capture.target, settings, scope);
  if (capture.state !== 'current') throw new DeviceLinkRevocationError(fresh.state === 'closed' ? fresh : capture);
  if (fresh.state !== 'current' || fresh.stamp !== capture.stamp) throw new DeviceLinkRevocationError(fresh);
}
