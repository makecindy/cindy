export const COMPANION_CLOUD_CAPS_CHANNEL = 'maker:companion-cloud:caps';
export const COMPANION_CLOUD_VERSION = 5;
export const COMPANION_CLOUD_SKILL_SOURCE_VERSION = 5;
export const COMPANION_CLOUD_LEGACY_SKILL_MAX_BODY_BYTES = 64 * 1024;
export const COMPANION_CLOUD_RECEIVE_VERSION = 1;
export const COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION = 2;
export const COMPANION_CLOUD_STORE_READ_VERSION = 3;
export const COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION = 4;

export const COMPANION_LIVE_CHANNEL = 'maker:companion-live:read';
export const COMPANION_LIVE_VERSION = 1;

export const COMPANION_CLOUD_TARGETS_CHANNEL = 'maker:companion-cloud:targets';
export const COMPANION_CLOUD_HAND_OVER_CHANNEL = 'maker:companion-cloud:hand-over';
export const COMPANION_CLOUD_HAND_OVER_TIMEOUT_MS = 7 * 60_000;

export const COMPANION_CLOUD_MERGE_CHANNEL = 'maker:companion-cloud:merge';
export const COMPANION_CLOUD_MERGE_LEDGER_CHANNEL = 'maker:companion-cloud:merge-ledger:v1';
export const COMPANION_CLOUD_MERGE_TIMEOUT_MS = 10 * 60_000;

export const COMPANION_CLOUD_FLUSH_CHANNEL = 'maker:companion-cloud:flush';

export interface CompanionCloudCaps {
  companionCloud: number;
  companionCloudReceive?: number;
  companionCloudMergeLedger?: 1;
}

export interface CompanionCloudRemoteTarget {
  deviceId: string;
  name: string;
  online: boolean;
  outdated?: boolean;
  projectAutomationNotice?: true;
}

export interface CompanionOversizedSkill {
  slug: string;
  bodyBytes: number;
}

export type CompanionCloudRemoteActionResult =
  | { ok: true }
  | { ok: false; code: string; homeDeviceId?: string | null; oversizedSkill?: CompanionOversizedSkill; handOverFailure?: 'HOME_NOT_READY' };

export function companionCloudCapsVersion(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const version = (value as { companionCloud?: unknown }).companionCloud;
  return typeof version === 'number' && Number.isFinite(version) ? version : 0;
}

export function companionCloudReceiveVersion(value: unknown): number {
  const legacy = companionCloudCapsVersion(value);
  if (!value || typeof value !== 'object') return legacy;
  const version = (value as { companionCloudReceive?: unknown }).companionCloudReceive;
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : legacy;
}

export function isCompanionCloudCaps(value: unknown): value is CompanionCloudCaps {
  return companionCloudCapsVersion(value) >= COMPANION_CLOUD_RECEIVE_VERSION;
}

export function supportsCompanionCloudMergeLedger(value: unknown): boolean {
  return companionCloudCapsVersion(value) >= COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION
    && (value as { companionCloudMergeLedger?: unknown }).companionCloudMergeLedger === 1;
}

export function parseCompanionCloudRemoteTargets(value: unknown): CompanionCloudRemoteTarget[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const { deviceId, name, online, outdated, projectAutomationNotice } = item as Record<string, unknown>;
    if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 200) return [];
    return [{ deviceId, name: typeof name === 'string' ? name.slice(0, 200) : '', online: online === true,
      ...(outdated === true ? { outdated: true } : {}),
      ...(projectAutomationNotice === true ? { projectAutomationNotice: true as const } : {}) }];
  });
}

export function parseCompanionCloudRemoteActionResult(value: unknown): CompanionCloudRemoteActionResult {
  if (!value || typeof value !== 'object') return { ok: false, code: 'FAILED' };
  const record = value as Record<string, unknown>;
  if (record.ok === true) return { ok: true };
  const code = typeof record.code === 'string' && /^[A-Z_]{1,40}$/.test(record.code) ? record.code : 'FAILED';
  const homeDeviceId = typeof record.homeDeviceId === 'string' ? record.homeDeviceId : record.homeDeviceId === null ? null : undefined;
  const failure = { ok: false as const, code, ...(homeDeviceId !== undefined ? { homeDeviceId } : {}) };
  if (record.ok === false && record.code === 'FAILED' && record.handOverFailure === 'HOME_NOT_READY') {
    return { ...failure, handOverFailure: 'HOME_NOT_READY' };
  }
  if (code === 'SKILL_TARGET_OUTDATED' && record.oversizedSkill && typeof record.oversizedSkill === 'object') {
    const { slug, bodyBytes } = record.oversizedSkill as Record<string, unknown>;
    if (typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)
      && typeof bodyBytes === 'number' && Number.isSafeInteger(bodyBytes) && bodyBytes > COMPANION_CLOUD_LEGACY_SKILL_MAX_BODY_BYTES) {
      return { ...failure, oversizedSkill: { slug, bodyBytes } };
    }
  }
  return failure;
}
