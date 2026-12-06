import {
  DEFAULT_APPEARANCE_SETTINGS,
  WALLPAPER_IDS,
  clampAppearanceWallpaperBlur,
  clampAppearanceWallpaperOverlay,
  clampAppearanceWallpaperVisibility,
  normalizeCustomWallpaperUrl,
  type WallpaperId,
  type WallpaperMotion,
} from './appearanceSettings';

export const COMPANION_WALLPAPERS_CHANGED_CHANNEL = 'companion-wallpapers:changed';

/** Upper bound on persisted per-companion wallpaper entries on this device. */
export const MAX_COMPANION_WALLPAPER_ENTRIES = 256;

const COMPANION_KEY_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CompanionWallpaperSettings {
  /** Present when this companion overrides the app wallpaper; absent means follow app wallpaper. */
  wallpaperId?: WallpaperId;
  wallpaperOverlay?: number;
  /** null removes an explicit visibility override (uses theme-derived default). */
  wallpaperVisibility?: number | null;
  /** Explicit desktop transparency when wallpaperId is 'none'; absent/null means opaque. */
  desktopVisibility?: number | null;
  /** Blur radius in CSS pixels; null removes the override (default: off). */
  wallpaperBlur?: number | null;
  wallpaperMotion?: WallpaperMotion;
  /** Read-only, host-owned client-wallpaper media URL; never accepted from renderer patch. */
  customWallpaperUrl?: string;
}

export interface CompanionWallpaperPatch {
  /** null clears the companion override so it follows the app wallpaper again. */
  wallpaperId?: WallpaperId | null;
  wallpaperOverlay?: number;
  wallpaperVisibility?: number | null;
  desktopVisibility?: number | null;
  wallpaperBlur?: number | null;
  wallpaperMotion?: WallpaperMotion;
}

export type CompanionWallpaperMap = Record<string, CompanionWallpaperSettings>;

export interface ResolvedWallpaperState {
  customizedKeys?: readonly string[];
  motion?: number;
  wallpaperId: WallpaperId;
  wallpaperOverlay: number;
  wallpaperVisibility?: number | null;
  desktopVisibility?: number | null;
  wallpaperBlur?: number | null;
  wallpaperMotion: WallpaperMotion;
  customWallpaperUrl?: string;
  customWallpaperFallbackUrl?: string;
}

export function isValidCompanionWallpaperKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    COMPANION_KEY_RE.test(value) &&
    !FORBIDDEN_KEYS.has(value)
  );
}

export function hasCompanionWallpaperOverride(
  entry?: CompanionWallpaperSettings | null,
): boolean {
  if (!entry?.wallpaperId) return false;
  if (entry.wallpaperId === 'custom' && !normalizeCustomWallpaperUrl(entry.customWallpaperUrl)) {
    return false;
  }
  return true;
}

export function normalizeCompanionWallpaperEntry(raw: unknown): CompanionWallpaperSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const customWallpaperUrl = normalizeCustomWallpaperUrl(value.customWallpaperUrl);
  const rawId =
    typeof value.wallpaperId === 'string' && (WALLPAPER_IDS as readonly string[]).includes(value.wallpaperId)
      ? (value.wallpaperId as WallpaperId)
      : undefined;
  const wallpaperId = rawId === 'custom' && !customWallpaperUrl ? undefined : rawId;

  if (!wallpaperId && !customWallpaperUrl) return null;

  const entry: CompanionWallpaperSettings = {};
  if (wallpaperId) {
    entry.wallpaperId = wallpaperId;
    entry.wallpaperOverlay =
      typeof value.wallpaperOverlay === 'number'
        ? clampAppearanceWallpaperOverlay(value.wallpaperOverlay)
        : DEFAULT_APPEARANCE_SETTINGS.wallpaperOverlay;
    entry.wallpaperMotion = value.wallpaperMotion === 'dynamic' ? 'dynamic' : 'static';
    if (typeof value.wallpaperVisibility === 'number' && Number.isFinite(value.wallpaperVisibility)) {
      entry.wallpaperVisibility = clampAppearanceWallpaperVisibility(value.wallpaperVisibility);
    }
    if (typeof value.desktopVisibility === 'number' && Number.isFinite(value.desktopVisibility)) {
      entry.desktopVisibility = clampAppearanceWallpaperVisibility(value.desktopVisibility);
    }
    if (typeof value.wallpaperBlur === 'number' && Number.isFinite(value.wallpaperBlur)) {
      entry.wallpaperBlur = clampAppearanceWallpaperBlur(value.wallpaperBlur);
    }
  }
  if (customWallpaperUrl) {
    entry.customWallpaperUrl = customWallpaperUrl;
  }
  return entry;
}

export function normalizeCompanionWallpapers(raw: unknown): CompanionWallpaperMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: CompanionWallpaperMap = {};
  let count = 0;
  for (const [key, entryRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidCompanionWallpaperKey(key)) continue;
    const normalized = normalizeCompanionWallpaperEntry(entryRaw);
    if (!normalized) continue;
    result[key] = normalized;
    count += 1;
    if (count >= MAX_COMPANION_WALLPAPER_ENTRIES) break;
  }
  return result;
}

/** Merge a patch into an existing companion entry, preserving host-owned custom media. */
export function applyCompanionWallpaperPatch(
  existing: CompanionWallpaperSettings | undefined,
  patch: CompanionWallpaperPatch,
): CompanionWallpaperSettings | null {
  const next: Record<string, unknown> = existing ? { ...existing } : {};
  if ('wallpaperId' in patch) {
    if (patch.wallpaperId === null || patch.wallpaperId === undefined) {
      delete next.wallpaperId;
      delete next.wallpaperOverlay;
      delete next.wallpaperVisibility;
      delete next.desktopVisibility;
      delete next.wallpaperBlur;
      delete next.wallpaperMotion;
    } else {
      next.wallpaperId = patch.wallpaperId;
    }
  }
  if ('wallpaperOverlay' in patch && patch.wallpaperOverlay !== undefined) {
    next.wallpaperOverlay = patch.wallpaperOverlay;
  }
  if ('wallpaperVisibility' in patch) {
    if (patch.wallpaperVisibility === null || patch.wallpaperVisibility === undefined) {
      delete next.wallpaperVisibility;
    } else {
      next.wallpaperVisibility = patch.wallpaperVisibility;
    }
  }
  if ('desktopVisibility' in patch) {
    if (patch.desktopVisibility === null || patch.desktopVisibility === undefined) {
      delete next.desktopVisibility;
    } else {
      next.desktopVisibility = patch.desktopVisibility;
    }
  }
  if ('wallpaperBlur' in patch) {
    if (patch.wallpaperBlur === null || patch.wallpaperBlur === undefined) {
      delete next.wallpaperBlur;
    } else {
      next.wallpaperBlur = patch.wallpaperBlur;
    }
  }
  if ('wallpaperMotion' in patch && patch.wallpaperMotion !== undefined) {
    next.wallpaperMotion = patch.wallpaperMotion;
  }
  return normalizeCompanionWallpaperEntry(next);
}

/**
 * Resolve the active wallpaper rendered behind the whole window.
 * When the active companion has an explicit override, it replaces the app's
 * wallpaper fields while preserving app-level motion reduction (`motion`).
 */
export function resolveEffectiveWallpaper(
  app: ResolvedWallpaperState,
  companion?: CompanionWallpaperSettings | null,
): ResolvedWallpaperState {
  if (!hasCompanionWallpaperOverride(companion)) return app;
  const entry = companion!;
  const customWallpaperUrl = normalizeCustomWallpaperUrl(entry.customWallpaperUrl);
  const wallpaperId: WallpaperId =
    entry.wallpaperId === 'custom' && !customWallpaperUrl
      ? 'none'
      : entry.wallpaperId!;
  return {
    ...(app.motion !== undefined && app.motion !== 1 ? { motion: app.motion } : {}),
    wallpaperId,
    wallpaperOverlay: entry.wallpaperOverlay ?? DEFAULT_APPEARANCE_SETTINGS.wallpaperOverlay,
    wallpaperVisibility: entry.wallpaperVisibility ?? null,
    desktopVisibility: entry.desktopVisibility ?? null,
    wallpaperBlur: entry.wallpaperBlur ?? null,
    wallpaperMotion: entry.wallpaperMotion ?? DEFAULT_APPEARANCE_SETTINGS.wallpaperMotion,
    customWallpaperUrl,
  };
}
