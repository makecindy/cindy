export type AwayGuardFailure = 'permission' | 'unavailable';

export interface AwayGuardState {
  available: boolean;
  enabled: boolean;
  delaySeconds: AwayGuardDelaySeconds | null;
  permission: 'granted' | 'missing' | 'unknown';
  permissionAppPath?: string;
  backgroundFailure?: AwayGuardFailure;
}

export const AWAY_GUARD_DELAY_OPTIONS = [30, 60, 120, 300] as const;
export type AwayGuardDelaySeconds = (typeof AWAY_GUARD_DELAY_OPTIONS)[number];
export function isAwayGuardDelaySeconds(value: unknown): value is AwayGuardDelaySeconds {
  return (AWAY_GUARD_DELAY_OPTIONS as readonly unknown[]).includes(value);
}

export const AWAY_GUARD_GET_STATE_CHANNEL = 'away-guard:get-state';
export const AWAY_GUARD_SET_DELAY_CHANNEL = 'away-guard:set-delay';
export const AWAY_GUARD_SET_ENABLED_CHANNEL = 'away-guard:set-enabled';
export const AWAY_GUARD_PREVIEW_CHANNEL = 'away-guard:preview';
export const AWAY_GUARD_ACTIVATE_CHANNEL = 'away-guard:activate';
export const AWAY_GUARD_PREVIEW_DELAY_MS = 3_000;
export const AWAY_GUARD_ACTIVATE_DELAY_MS = AWAY_GUARD_PREVIEW_DELAY_MS;

export type AwayGuardPreviewResult = { ok: true } | { ok: false; reason: AwayGuardFailure | 'checkFailed' };
export type AwayGuardActivateResult = AwayGuardPreviewResult;

export function isAwayGuardManualSupportedPlatform(
  platform: string | undefined,
  osRelease: string | undefined,
): boolean {
  if (platform !== 'darwin' || !osRelease) return false;
  const major = Number.parseInt(osRelease.split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major >= 23;
}
