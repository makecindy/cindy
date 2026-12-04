import {
  normalizeCustomWallpaperUrl,
  SELECTABLE_WALLPAPER_IDS,
  type WallpaperId,
} from './appearanceSettings';

export type AwayGuardFailure = 'permission' | 'unavailable';

/** Picker presets reuse the application wallpaper assets (docs/product-rules/privacy-screen.md). */
export const PRIVACY_SCREEN_WALLPAPERS: readonly WallpaperId[] = SELECTABLE_WALLPAPER_IDS.filter(
  (id) => id !== 'none' && id !== 'custom',
);

/** The cover artwork; `default` keeps the bundled Cindy illustration. */
export type PrivacyScreenImage =
  | { kind: 'default' }
  | { kind: 'wallpaper'; id: WallpaperId }
  | { kind: 'custom' };

export function isPrivacyScreenWallpaper(value: unknown): value is WallpaperId {
  return typeof value === 'string' && PRIVACY_SCREEN_WALLPAPERS.includes(value as WallpaperId);
}

/** Persisted form; selection is a plain string so the settings file stays simple. */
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

/** Cover media is a still WebP in the client wallpaper scope, never a video. */
export function normalizePrivacyScreenImageUrl(value: unknown): string {
  const url = normalizeCustomWallpaperUrl(value);
  return url.endsWith('.webp') ? url : '';
}

/** Settings → General → While away. Local app renderer only. */
export interface AwayGuardState {
  /** The local platform has a supported privacy screen backend. */
  available: boolean;
  enabled: boolean;
  /** Seconds of absence before the cover; null follows the system display-sleep time. */
  delaySeconds: AwayGuardDelaySeconds | null;
  /** Accessibility access of the input helper that turns local input into the lock. */
  permission: 'granted' | 'missing' | 'unknown';
  /** Local settings only. Distinguishes installed copies with the same display name. */
  permissionAppPath?: string;
  backgroundFailure?: AwayGuardFailure;
  /** Chosen cover artwork; local settings only. */
  image: PrivacyScreenImage;
  /** Last imported image, kept so the custom option stays selectable. */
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
/** "Try it": cover the displays shortly so the owner can check the lock and unlock path. */
export const AWAY_GUARD_PREVIEW_CHANNEL = 'away-guard:preview';
/** Lets the hand that clicked "Try it" leave the mouse before physical input means "lock". */
export const AWAY_GUARD_PREVIEW_DELAY_MS = 3_000;

export type AwayGuardPreviewResult = { ok: true } | { ok: false; reason: AwayGuardFailure | 'checkFailed' };
