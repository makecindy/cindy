import { APP_ICONS, isAppIcon, type AppIcon } from '@cindy/maker-shared/app-icons';
import { DEFAULT_FONT_SIZES } from './generated/appearance-tokens';
import { normalizePluginAppearanceSettings, type PluginAppearanceSettingsFields } from './pluginAppearance';
import type { AppearanceFontResource } from './pluginAppearance';
import type { DownloadProgress } from './downloadProgress';

export interface AppearanceOverrides extends PluginAppearanceSettingsFields {
  density?: number;
  motion?: number;
  terminalFontResource?: AppearanceFontResource;
  uiFamily?: string;
  codeFamily?: string;
  uiSize?: number;
  codeSize?: number;
  terminalFamily?: string;
  terminalSize?: number;
  windowZoom?: number;
  wallpaperId?: WallpaperId;
  wallpaperOverlay?: number;
  wallpaperVisibility?: number | null;
  desktopVisibility?: number | null;
  wallpaperBlur?: number | null;
  wallpaperMotion?: WallpaperMotion;
  wallpaperParallaxIntensity?: number | null;
  appIcon?: AppIcon;
}

export { APP_ICONS, isAppIcon, type AppIcon };

export type WallpaperMotion = 'static' | 'dynamic' | 'parallax';

export const WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL =
  'appearance-settings:wallpaper-download-progress';

export interface WallpaperDownloadProgress {
  wallpaperId: WallpaperId;
  kind: 'image' | 'video' | 'parallax';
  loaded: number;
  total: number;
  download?: DownloadProgress;
}

export interface AppearanceSettings extends PluginAppearanceSettingsFields {
  customizedKeys?: readonly string[];
  singleWallpaperUrlDuringPlaylist?: string;
  density: number;
  motion: number;
  terminalFontResource?: AppearanceFontResource;
  uiFamily: string;
  codeFamily: string;
  uiSize: number;
  codeSize: number;
  terminalFamily: string;
  terminalSize: number;
  windowZoom: number;
  wallpaperId: WallpaperId;
  wallpaperOverlay: number;
  wallpaperVisibility?: number | null;
  desktopVisibility?: number | null;
  wallpaperBlur?: number | null;
  wallpaperMotion: WallpaperMotion;
  wallpaperParallaxIntensity?: number | null;
  appIcon: AppIcon;
  customWallpaperUrl?: string;
  customWallpaperFallbackUrl?: string;
}

export const DEFAULT_TERMINAL_FONT_FAMILY =
  '"SF Mono", Menlo, Monaco, "Cascadia Code", "Courier New", monospace';

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = {
  density: 1,
  motion: 1,
  uiFamily: '',
  codeFamily: '',
  uiSize: DEFAULT_FONT_SIZES.uiSize,
  codeSize: DEFAULT_FONT_SIZES.codeSize,
  terminalFamily: '',
  terminalSize: 13,
  windowZoom: 1,
  wallpaperId: 'none',
  wallpaperOverlay: 0.2,
  wallpaperMotion: 'static',
  appIcon: 'default',
  customWallpaperUrl: '',
};

export const APPEARANCE_LIMITS = {
  uiSize: { min: 12, max: 24 },
  codeSize: { min: 10, max: 24 },
  terminalSize: { min: 10, max: 24 },
  windowZoom: { min: 0.5, max: 3, step: 0.1 },
  wallpaperOverlay: { min: 0, max: 1, step: 0.05 },
  wallpaperVisibility: { min: 0, max: 1, step: 0.01 },
  wallpaperBlur: { min: 0, max: 20, step: 1 },
  wallpaperParallaxIntensity: { min: 0, max: 2, step: 0.05 },
} as const;

export const SELECTABLE_WALLPAPER_IDS = [
  'none',
  'cindy-whisper',
  'cindy-night-glance',
  'cindy-scarlet-stroll',
  'cindy-neon',
  'cindy-prism',
  'night-launch',
  'silent-orbits',
  'dune-dawn',
  'planet-dawn',
  'indigo-folds',
  'dune-sphere',
  'ocean-clouds',
  'rose-quartz',
  'custom',
] as const;

export const RETIRED_WALLPAPER_IDS = ['cindy-window', 'cindy-studio', 'cindy-dream'] as const;
export const WALLPAPER_IDS = [...SELECTABLE_WALLPAPER_IDS, ...RETIRED_WALLPAPER_IDS] as const;
export type WallpaperId = (typeof WALLPAPER_IDS)[number];

export function normalizeCustomWallpaperUrl(value: unknown): string {
  return typeof value === 'string' &&
    /^cindy-media:\/\/client-wallpaper\/[0-9a-f]{64}\.(webp|mp4|json)$/.test(value)
    ? value
    : '';
}

export function isCustomWallpaperVideo(value: unknown): boolean {
  return normalizeCustomWallpaperUrl(value).endsWith('.mp4');
}

export function isCustomWallpaperParallax(value: unknown): boolean {
  return normalizeCustomWallpaperUrl(value).endsWith('.json');
}

export function isCustomWallpaperAnimated(value: unknown): boolean {
  return isCustomWallpaperVideo(value) || isCustomWallpaperParallax(value);
}

export function getWallpaperVeil(overlay: number, isDark: boolean): number {
  const strength = clampAppearanceWallpaperOverlay(overlay);
  const base = isDark ? 65 : 55;
  if (strength <= 0.6) return base + strength * 40;
  const previousMax = base + 24;
  return previousMax + ((strength - 0.6) / 0.4) * (100 - previousMax);
}

export function clampAppearanceWallpaperVisibility(value: number): number {
  return Number.isFinite(value) ? roundDecimal(Math.min(1, Math.max(0, value)), 2) : 0;
}

export function clampAppearanceWallpaperBlur(value: number): number {
  return clampInteger(
    value,
    APPEARANCE_LIMITS.wallpaperBlur.min,
    APPEARANCE_LIMITS.wallpaperBlur.max,
    0,
  );
}

export function clampAppearanceWallpaperParallaxIntensity(
  value: number,
  fallback = 1,
): number {
  if (!Number.isFinite(value)) return fallback;
  const step = APPEARANCE_LIMITS.wallpaperParallaxIntensity.step;
  const stepped = Math.round(value / step) * step;
  return roundDecimal(
    Math.min(
      APPEARANCE_LIMITS.wallpaperParallaxIntensity.max,
      Math.max(APPEARANCE_LIMITS.wallpaperParallaxIntensity.min, stepped),
    ),
    2,
  );
}

export function normalizeWallpaperMotion(value: unknown): WallpaperMotion {
  return value === 'dynamic' || value === 'parallax' ? value : 'static';
}

export function getWallpaperVisibility(
  settings: Pick<AppearanceSettings, 'wallpaperOverlay' | 'wallpaperVisibility'>,
  isDark: boolean,
): number {
  return typeof settings.wallpaperVisibility === 'number' &&
    Number.isFinite(settings.wallpaperVisibility)
    ? clampAppearanceWallpaperVisibility(settings.wallpaperVisibility)
    : (100 - getWallpaperVeil(settings.wallpaperOverlay, isDark)) / 100;
}

export function getBackgroundVisibility(
  settings: Pick<AppearanceSettings, 'wallpaperId' | 'wallpaperOverlay' | 'wallpaperVisibility' | 'desktopVisibility'>,
  isDark: boolean,
): number {
  return settings.wallpaperId === 'none'
    ? clampAppearanceWallpaperVisibility(settings.desktopVisibility ?? 0)
    : getWallpaperVisibility(settings, isDark);
}

export function clampAppearanceWallpaperOverlay(
  value: number,
  fallback = DEFAULT_APPEARANCE_SETTINGS.wallpaperOverlay,
): number {
  if (!Number.isFinite(value)) return fallback;
  const stepped =
    Math.round(value / APPEARANCE_LIMITS.wallpaperOverlay.step) *
    APPEARANCE_LIMITS.wallpaperOverlay.step;
  return roundDecimal(
    Math.min(
      APPEARANCE_LIMITS.wallpaperOverlay.max,
      Math.max(APPEARANCE_LIMITS.wallpaperOverlay.min, stepped),
    ),
    2,
  );
}

const MAX_APPEARANCE_FONT_FAMILY_LENGTH = 256;

export function isValidAppearanceSetting(key: string, value: unknown): value is string | number | null {
  if (key === 'appIcon') return isAppIcon(value);
  if (key === 'desktopVisibility') {
    return value === null || (typeof value === 'number' && Number.isFinite(value)
      && value >= APPEARANCE_LIMITS.wallpaperVisibility.min && value <= APPEARANCE_LIMITS.wallpaperVisibility.max);
  }
  if (key === 'uiFamily' || key === 'codeFamily' || key === 'terminalFamily') {
    return typeof value === 'string' && value.length <= MAX_APPEARANCE_FONT_FAMILY_LENGTH
      // eslint-disable-next-line no-control-regex
      && !/[\x00-\x1f]/.test(value);
  }
  if (key === 'wallpaperId') return (WALLPAPER_IDS as readonly unknown[]).includes(value);
  if (key === 'wallpaperMotion') return value === 'static' || value === 'dynamic' || value === 'parallax';
  if (
    key === 'wallpaperOverlay' ||
    key === 'wallpaperVisibility' ||
    key === 'wallpaperBlur' ||
    key === 'wallpaperParallaxIntensity'
  ) {
    const limits = APPEARANCE_LIMITS[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= limits.min && value <= limits.max;
  }
  if (key !== 'uiSize' && key !== 'codeSize' && key !== 'terminalSize' && key !== 'windowZoom') return false;
  const limits = APPEARANCE_LIMITS[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= limits.min && value <= limits.max
    && (key === 'windowZoom' || Number.isInteger(value));
}

export function clampAppearanceUiSize(
  value: number,
  fallback = DEFAULT_APPEARANCE_SETTINGS.uiSize,
): number {
  return clampInteger(value, APPEARANCE_LIMITS.uiSize.min, APPEARANCE_LIMITS.uiSize.max, fallback);
}

export function clampAppearanceCodeSize(
  value: number,
  fallback = DEFAULT_APPEARANCE_SETTINGS.codeSize,
): number {
  return clampInteger(
    value,
    APPEARANCE_LIMITS.codeSize.min,
    APPEARANCE_LIMITS.codeSize.max,
    fallback,
  );
}

export function clampAppearanceTerminalSize(
  value: number,
  fallback = DEFAULT_APPEARANCE_SETTINGS.terminalSize,
): number {
  return clampInteger(
    value,
    APPEARANCE_LIMITS.terminalSize.min,
    APPEARANCE_LIMITS.terminalSize.max,
    fallback,
  );
}

export function clampAppearanceWindowZoom(
  value: number,
  fallback = DEFAULT_APPEARANCE_SETTINGS.windowZoom,
): number {
  if (!Number.isFinite(value)) return fallback;
  const stepped =
    Math.round(value / APPEARANCE_LIMITS.windowZoom.step) * APPEARANCE_LIMITS.windowZoom.step;
  return roundDecimal(
    Math.min(APPEARANCE_LIMITS.windowZoom.max, Math.max(APPEARANCE_LIMITS.windowZoom.min, stepped)),
    2,
  );
}

export function normalizeAppearanceSettings(raw: unknown): AppearanceSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_APPEARANCE_SETTINGS };
  }
  const value = raw as Record<string, unknown>;
  return {
    ...normalizePluginAppearanceSettings(value),
    ...(typeof value.singleWallpaperUrlDuringPlaylist === 'string' ? { singleWallpaperUrlDuringPlaylist: normalizeCustomWallpaperUrl(value.singleWallpaperUrlDuringPlaylist) } : {}),
    ...(Array.isArray(value.customizedKeys) && value.customizedKeys.length <= 128 && value.customizedKeys.every(key => typeof key === 'string')
      ? { customizedKeys: value.customizedKeys as string[] } : {}),
    density: typeof value.density === 'number' && Number.isFinite(value.density) ? Math.min(1.25, Math.max(0.75, value.density)) : 1,
    motion: typeof value.motion === 'number' && Number.isFinite(value.motion) ? Math.min(2, Math.max(0, value.motion)) : 1,
    ...(value.terminalFontResource ? { terminalFontResource: normalizePluginAppearanceSettings({ codeFontResource: value.terminalFontResource }).codeFontResource } : {}),
    ...(normalizeCustomWallpaperUrl(value.customWallpaperFallbackUrl) ? { customWallpaperFallbackUrl: normalizeCustomWallpaperUrl(value.customWallpaperFallbackUrl) } : {}),
    uiFamily: normalizeFamily(value.uiFamily),
    codeFamily: normalizeFamily(value.codeFamily),
    terminalFamily: normalizeFamily(value.terminalFamily),
    uiSize:
      typeof value.uiSize === 'number'
        ? clampAppearanceUiSize(value.uiSize)
        : DEFAULT_APPEARANCE_SETTINGS.uiSize,
    codeSize:
      typeof value.codeSize === 'number'
        ? clampAppearanceCodeSize(value.codeSize)
        : DEFAULT_APPEARANCE_SETTINGS.codeSize,
    terminalSize:
      typeof value.terminalSize === 'number'
        ? clampAppearanceTerminalSize(value.terminalSize)
        : DEFAULT_APPEARANCE_SETTINGS.terminalSize,
    windowZoom:
      typeof value.windowZoom === 'number'
        ? clampAppearanceWindowZoom(value.windowZoom)
        : DEFAULT_APPEARANCE_SETTINGS.windowZoom,
    wallpaperId: normalizeWallpaperId(value.wallpaperId),
    wallpaperOverlay:
      typeof value.wallpaperOverlay === 'number'
        ? clampAppearanceWallpaperOverlay(value.wallpaperOverlay)
        : DEFAULT_APPEARANCE_SETTINGS.wallpaperOverlay,
    wallpaperMotion: normalizeWallpaperMotion(value.wallpaperMotion),
    appIcon: isAppIcon(value.appIcon) ? value.appIcon : DEFAULT_APPEARANCE_SETTINGS.appIcon,
    ...(typeof value.wallpaperBlur === 'number' && Number.isFinite(value.wallpaperBlur)
      ? { wallpaperBlur: clampAppearanceWallpaperBlur(value.wallpaperBlur) }
      : {}),
    ...(typeof value.wallpaperParallaxIntensity === 'number' &&
    Number.isFinite(value.wallpaperParallaxIntensity)
      ? {
          wallpaperParallaxIntensity: clampAppearanceWallpaperParallaxIntensity(
            value.wallpaperParallaxIntensity,
          ),
        }
      : {}),
    ...(typeof value.wallpaperVisibility === 'number' && Number.isFinite(value.wallpaperVisibility)
      ? { wallpaperVisibility: clampAppearanceWallpaperVisibility(value.wallpaperVisibility) }
      : {}),
    ...(typeof value.desktopVisibility === 'number' && Number.isFinite(value.desktopVisibility)
      ? { desktopVisibility: clampAppearanceWallpaperVisibility(value.desktopVisibility) }
      : {}),
    customWallpaperUrl: normalizeCustomWallpaperUrl(value.customWallpaperUrl),
  };
}

function normalizeWallpaperId(value: unknown): WallpaperId {
  return typeof value === 'string' && (WALLPAPER_IDS as readonly string[]).includes(value)
    ? (value as WallpaperId)
    : (DEFAULT_APPEARANCE_SETTINGS.wallpaperId as WallpaperId);
}

function normalizeFamily(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, MAX_APPEARANCE_FONT_FAMILY_LENGTH) : '';
}

function clampInteger(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function roundDecimal(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}
