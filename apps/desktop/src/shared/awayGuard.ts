export type AwayGuardFailure = 'permission' | 'unavailable';

export interface AwayGuardState {
  available: boolean;
  enabled: boolean;
  delaySeconds: AwayGuardDelaySeconds | null;
  appearance: AwayGuardAppearance;
  permission: 'granted' | 'missing' | 'unknown';
  permissionAppPath?: string;
  backgroundFailure?: AwayGuardFailure;
}

export const AWAY_GUARD_DELAY_OPTIONS = [30, 60, 120, 300] as const;
export type AwayGuardDelaySeconds = (typeof AWAY_GUARD_DELAY_OPTIONS)[number];
export function isAwayGuardDelaySeconds(value: unknown): value is AwayGuardDelaySeconds {
  return (AWAY_GUARD_DELAY_OPTIONS as readonly unknown[]).includes(value);
}

export const AWAY_GUARD_APPEARANCE_OPTIONS = ['default', 'black'] as const;
export type AwayGuardAppearance = (typeof AWAY_GUARD_APPEARANCE_OPTIONS)[number];
export function isAwayGuardAppearance(value: unknown): value is AwayGuardAppearance {
  return (AWAY_GUARD_APPEARANCE_OPTIONS as readonly unknown[]).includes(value);
}

export const AWAY_GUARD_GET_STATE_CHANNEL = 'away-guard:get-state';
export const AWAY_GUARD_SET_APPEARANCE_CHANNEL = 'away-guard:set-appearance';
export const AWAY_GUARD_SET_DELAY_CHANNEL = 'away-guard:set-delay';
export const AWAY_GUARD_SET_ENABLED_CHANNEL = 'away-guard:set-enabled';
export const AWAY_GUARD_PREVIEW_CHANNEL = 'away-guard:preview';
export const AWAY_GUARD_ACTIVATE_CHANNEL = 'away-guard:activate';
export const AWAY_GUARD_ACTIVATE_DELAY_MS = 3_000;

export type AwayGuardPreviewResult = { ok: true } | { ok: false; reason: AwayGuardFailure | 'checkFailed' };
export type AwayGuardActivateResult = AwayGuardPreviewResult;

export function isAwayGuardSupportedPlatform(
  platform: string | undefined,
  osRelease: string | undefined,
): boolean {
  if (platform !== 'darwin' || !osRelease) return false;
  return Number(osRelease.split('.')[0]) >= 23;
}
