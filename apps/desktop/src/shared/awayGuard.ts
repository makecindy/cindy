import {
  normalizeCustomWallpaperUrl,
  SELECTABLE_WALLPAPER_IDS,
  type WallpaperId,
} from './appearanceSettings';

export type AwayGuardFailure = 'permission' | 'unavailable';

export const PRIVACY_SCREEN_WALLPAPERS: readonly WallpaperId[] = SELECTABLE_WALLPAPER_IDS.filter(
  (id) => id !== 'none' && id !== 'custom',
);

export type PrivacyScreenImage =
  | { kind: 'default' }
  | { kind: 'wallpaper'; id: WallpaperId }
  | { kind: 'custom' };

export function isPrivacyScreenWallpaper(value: unknown): value is WallpaperId {
  return typeof value === 'string' && PRIVACY_SCREEN_WALLPAPERS.includes(value as WallpaperId);
}

export function parsePrivacyScreenImage(value: unknown): PrivacyScreenImage {
  if (value === 'custom') return { kind: 'custom' };
  if (typeof value === 'string' && value.startsWith('wallpaper:')) {
    const id = value.slice('wallpaper:'.length);
    if (isPrivacyScreenWallpaper(id)) return { kind: 'wallpaper', id };
  }
  return { kind: 'default' };
}

export function formatPrivacyScreenImage(image: PrivacyScreenImage): string {
  return image.kind === 'wallpaper' ? `wallpaper:${image.id}` : image.kind;
}

export function normalizePrivacyScreenImageUrl(value: unknown): string {
  const url = normalizeCustomWallpaperUrl(value);
  return url.endsWith('.webp') ? url : '';
}

export interface AwayGuardState {
  available: boolean;
  enabled: boolean;
  delaySeconds: AwayGuardDelaySeconds | null;
  permission: 'granted' | 'missing' | 'unknown';
  permissionAppPath?: string;
  backgroundFailure?: AwayGuardFailure;
  image: PrivacyScreenImage;
  customImageUrl?: string;
}

export const AWAY_GUARD_DELAY_OPTIONS = [30, 60, 120, 300] as const;
export type AwayGuardDelaySeconds = (typeof AWAY_GUARD_DELAY_OPTIONS)[number];
export function isAwayGuardDelaySeconds(value: unknown): value is AwayGuardDelaySeconds {
  return (AWAY_GUARD_DELAY_OPTIONS as readonly unknown[]).includes(value);
}

export const AWAY_GUARD_GET_STATE_CHANNEL = 'away-guard:get-state';
export const AWAY_GUARD_SET_DELAY_CHANNEL = 'away-guard:set-delay';
export const AWAY_GUARD_SET_ENABLED_CHANNEL = 'away-guard:set-enabled';
export const AWAY_GUARD_SET_IMAGE_CHANNEL = 'away-guard:set-image';
export const AWAY_GUARD_IMPORT_IMAGE_CHANNEL = 'away-guard:import-image';
export const AWAY_GUARD_PREVIEW_CHANNEL = 'away-guard:preview';

export type AwayGuardPreviewResult = { ok: true } | { ok: false; reason: AwayGuardFailure | 'checkFailed' };

export function isAwayGuardSupportedPlatform(platform: string, osRelease: string): boolean {
  return platform === 'darwin' && Number(osRelease.split('.')[0]) >= 23;
}
