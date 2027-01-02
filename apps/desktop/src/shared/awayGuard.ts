export type AwayGuardFailure = 'permission' | 'unavailable' | 'lockerUnavailable';

export interface AwayGuardState {
  available: boolean;
  enabled: boolean;
  delaySeconds: AwayGuardDelaySeconds | null;
  appearance: AwayGuardAppearance;
  permission: 'granted' | 'missing' | 'unknown';
  permissionAppPath?: string;
  backgroundFailure?: AwayGuardFailure;
  customImageDataUrl?: string;
}

export const AWAY_GUARD_DELAY_OPTIONS = [30, 60, 120, 300] as const;
export type AwayGuardDelaySeconds = (typeof AWAY_GUARD_DELAY_OPTIONS)[number];
export function isAwayGuardDelaySeconds(value: unknown): value is AwayGuardDelaySeconds {
  return (AWAY_GUARD_DELAY_OPTIONS as readonly unknown[]).includes(value);
}

export const AWAY_GUARD_APPEARANCE_OPTIONS = ['default', 'black', 'custom'] as const;
export type AwayGuardAppearance = (typeof AWAY_GUARD_APPEARANCE_OPTIONS)[number];
export function isAwayGuardAppearance(value: unknown): value is AwayGuardAppearance {
  return (AWAY_GUARD_APPEARANCE_OPTIONS as readonly unknown[]).includes(value);
}

export const AWAY_GUARD_CUSTOM_IMAGE_FILE = 'cover.webp';
export function isAwayGuardCustomImageFileName(
  value: unknown,
): value is typeof AWAY_GUARD_CUSTOM_IMAGE_FILE {
  return value === AWAY_GUARD_CUSTOM_IMAGE_FILE;
}

export interface AwayGuardCover {
  appearance: AwayGuardAppearance;
  customImageDataUrl: string | null;
}

export const AWAY_GUARD_GET_STATE_CHANNEL = 'away-guard:get-state';
export const AWAY_GUARD_SET_APPEARANCE_CHANNEL = 'away-guard:set-appearance';
export const AWAY_GUARD_SET_DELAY_CHANNEL = 'away-guard:set-delay';
export const AWAY_GUARD_SET_ENABLED_CHANNEL = 'away-guard:set-enabled';
export const AWAY_GUARD_PREVIEW_CHANNEL = 'away-guard:preview';
export const AWAY_GUARD_CHOOSE_CUSTOM_IMAGE_CHANNEL = 'away-guard:choose-custom-image';
export const AWAY_GUARD_CLEAR_CUSTOM_IMAGE_CHANNEL = 'away-guard:clear-custom-image';

export type AwayGuardPreviewResult = { ok: true } | { ok: false; reason: AwayGuardFailure | 'checkFailed' };

export function isAwayGuardSupportedPlatform(platform: string, osRelease: string): boolean {
  return platform === 'darwin' && Number(osRelease.split('.')[0]) >= 23;
}
