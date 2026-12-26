import { realpathSync } from 'node:fs';
import { WALLPAPER_IMAGE_MAX_BYTES, WALLPAPER_VIDEO_MAX_BYTES } from '@cindy/maker-shared/host-ipc-registry';
import {
  DEFAULT_APPEARANCE_SETTINGS,
  normalizeAppearanceSettings,
  normalizeCustomWallpaperUrl,
  type AppearanceSettings,
} from '../shared/appearanceSettings.js';
import { APPEARANCE_RESET_FIELDS } from './appearance/definition.js';
import { sniffMediaMime } from './cindy-media/sniffMediaMime.js';
import { throwIpcError } from './utils/ipcValidate.js';

export type WallpaperMediaMimeType = 'image/webp' | 'video/mp4';
export interface WallpaperMediaPayload { readonly data: string; readonly mimeType: WallpaperMediaMimeType }
export interface HostThemeSelectionPayload {
  readonly defaults?: Partial<AppearanceSettings>;
  readonly wallpaper?: WallpaperMediaPayload;
  readonly fallbackWallpaper?: { readonly data: string; readonly mimeType: 'image/webp' };
}

const SYNTHETIC_KEYS = new Set([
  'customWallpaperUrl', 'customWallpaperFallbackUrl', 'customizedKeys', 'singleWallpaperUrlDuringPlaylist',
]);
const THEME_DEFAULT_KEYS = new Set([
  'density', 'motion', 'uiFamily', 'codeFamily', 'terminalFamily', 'uiSize', 'codeSize', 'terminalSize',
  'wallpaperId', 'wallpaperOverlay', 'wallpaperVisibility', 'desktopVisibility', 'wallpaperBlur', 'wallpaperMotion',
  'uiFontResource', 'codeFontResource', 'bodyFontResource', 'terminalFontResource',
  'uiFontTraits', 'codeFontTraits', 'bodyFont', 'reading', 'contentStyle', 'themeColors',
]);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function encodeWallpaperMediaPayload(input: { buffer: Buffer; mimeType: WallpaperMediaMimeType }): WallpaperMediaPayload {
  return { data: input.buffer.toString('base64'), mimeType: input.mimeType };
}

export function decodeWallpaperMediaPayload(
  raw: unknown,
  options?: { imageOnly?: boolean },
): { buffer: Buffer; mimeType: WallpaperMediaMimeType } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid wallpaper media payload');
  const { data, mimeType } = raw as { data?: unknown; mimeType?: unknown };
  if (mimeType !== 'image/webp' && (options?.imageOnly || mimeType !== 'video/mp4')) {
    throwIpcError('INVALID_PARAMS', 'Unsupported wallpaper media type');
  }
  const maxBytes = mimeType === 'video/mp4' ? WALLPAPER_VIDEO_MAX_BYTES : WALLPAPER_IMAGE_MAX_BYTES;
  const maxChars = 4 * Math.ceil(maxBytes / 3);
  if (typeof data !== 'string' || !data.length || data.length > maxChars || data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
    throwIpcError('INVALID_PARAMS', 'Invalid wallpaper media encoding');
  }
  const buffer = Buffer.from(data, 'base64');
  if (!buffer.length || buffer.length > maxBytes) throwIpcError('INVALID_PARAMS', 'Wallpaper media size out of range');
  if (sniffMediaMime(buffer) !== mimeType) throwIpcError('INVALID_PARAMS', 'Wallpaper media content does not match type');
  return { buffer, mimeType };
}

export function parseAppearanceResetFields(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > APPEARANCE_RESET_FIELDS.length
    || raw.some(field => typeof field !== 'string' || !APPEARANCE_RESET_FIELDS.includes(field))) {
    throwIpcError('INVALID_PARAMS', 'Invalid appearance reset');
  }
  return raw as string[];
}

export function sanitizeThemeAppearanceDefaults(
  raw: unknown,
  options?: { allowCustomWallpaperId?: boolean },
): Partial<AppearanceSettings> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid theme defaults');
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (SYNTHETIC_KEYS.has(key)) continue;
    if (!THEME_DEFAULT_KEYS.has(key)) throwIpcError('INVALID_PARAMS', 'Unsupported theme appearance field');
    if (key === 'wallpaperId' && value === 'custom' && !options?.allowCustomWallpaperId) continue;
    picked[key] = value;
  }
  if (!Object.keys(picked).length) return {};
  const normalized = normalizeAppearanceSettings({ ...DEFAULT_APPEARANCE_SETTINGS, ...picked });
  const result: Partial<AppearanceSettings> = {};
  for (const key of Object.keys(picked) as Array<keyof AppearanceSettings>) {
    if (normalized[key] !== undefined) Object.assign(result, { [key]: normalized[key] });
  }
  return result;
}

export function stripSyntheticAppearanceKeys(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!SYNTHETIC_KEYS.has(key) && value !== undefined) clean[key] = value;
  }
  return clean;
}

export function isFullAppearanceResetPatch(patch: Record<string, unknown>): boolean {
  return (Object.keys(DEFAULT_APPEARANCE_SETTINGS) as Array<keyof AppearanceSettings>).every(
    key => Object.hasOwn(patch, key) && JSON.stringify(patch[key]) === JSON.stringify(DEFAULT_APPEARANCE_SETTINGS[key]),
  );
}

export function mergeAppearanceOverrides(
  currentOverrides: Record<string, unknown>,
  patch: Record<string, unknown>,
  hasThemeDefaults: boolean,
): { overrides: Record<string, unknown>; isFullReset: boolean } {
  if (isFullAppearanceResetPatch(patch)) return { overrides: {}, isFullReset: true };
  const cleanCurrent = stripSyntheticAppearanceKeys(currentOverrides);
  const mergedInput: Record<string, unknown> = { ...DEFAULT_APPEARANCE_SETTINGS, ...cleanCurrent };
  for (const [key, value] of Object.entries(patch)) {
    if (SYNTHETIC_KEYS.has(key)) continue;
    if (value === undefined) delete mergedInput[key];
    else mergedInput[key] = value;
  }
  const next = normalizeAppearanceSettings(mergedInput);
  const result: Record<string, unknown> = { ...cleanCurrent };
  for (const key of Object.keys(patch) as Array<keyof AppearanceSettings>) {
    if (SYNTHETIC_KEYS.has(key)) continue;
    const rawValue = patch[key];
    if (rawValue === undefined || rawValue === null || next[key] === undefined) delete result[key];
    else if (!hasThemeDefaults && key !== 'wallpaperId'
      && JSON.stringify(next[key]) === JSON.stringify(DEFAULT_APPEARANCE_SETTINGS[key])) delete result[key];
    else result[key] = next[key];
  }
  return { overrides: result, isFullReset: false };
}

export function composeAppearanceSnapshot(
  rawOverrides: Record<string, unknown>,
  customMedia: { url: string; fallbackUrl?: string },
  themeDefaults?: Partial<AppearanceSettings>,
): AppearanceSettings {
  const clean = stripSyntheticAppearanceKeys(rawOverrides);
  const mediaUrl = normalizeCustomWallpaperUrl(customMedia.url);
  const mediaFallback = normalizeCustomWallpaperUrl(customMedia.fallbackUrl);
  if (!themeDefaults || !Object.keys(themeDefaults).length) {
    const value = normalizeAppearanceSettings(clean);
    return {
      ...value,
      customWallpaperUrl: mediaUrl,
      ...(mediaFallback ? { customWallpaperFallbackUrl: mediaFallback } : {}),
      wallpaperId: value.wallpaperId === 'custom' && !mediaUrl ? 'none' : value.wallpaperId,
    };
  }
  const defaults = normalizeAppearanceSettings({ ...DEFAULT_APPEARANCE_SETTINGS, ...themeDefaults });
  const rawValue = normalizeAppearanceSettings({ ...DEFAULT_APPEARANCE_SETTINGS, ...clean });
  const customizedKeys = Object.keys(clean);
  const overrides = Object.fromEntries(
    customizedKeys.filter(key => rawValue[key as keyof AppearanceSettings] !== undefined)
      .map(key => [key, rawValue[key as keyof AppearanceSettings]]),
  );
  const value = normalizeAppearanceSettings({ ...defaults, ...overrides });
  for (const key of ['bodyFont', 'reading', 'contentStyle', 'uiFontTraits', 'codeFontTraits'] as const) {
    if (defaults[key] && value[key]) Object.assign(value, { [key]: { ...defaults[key], ...value[key] } });
  }
  for (const prefix of ['ui', 'code', 'terminal'] as const) {
    const resourceKey = `${prefix}FontResource` as 'uiFontResource';
    if (customizedKeys.includes(`${prefix}Family`) && !customizedKeys.includes(resourceKey)) delete value[resourceKey];
  }
  if (rawValue.bodyFont?.family !== undefined && customizedKeys.includes('bodyFont') && !customizedKeys.includes('bodyFontResource')) {
    delete value.bodyFontResource;
  }
  const themeWallpaper = !customizedKeys.includes('wallpaperId') && defaults.customWallpaperUrl;
  value.customWallpaperUrl = themeWallpaper ? defaults.customWallpaperUrl : mediaUrl;
  const fallback = themeWallpaper ? defaults.customWallpaperFallbackUrl : mediaFallback;
  if (fallback) value.customWallpaperFallbackUrl = fallback;
  else delete value.customWallpaperFallbackUrl;
  if (value.wallpaperId === 'custom' && !value.customWallpaperUrl) value.wallpaperId = 'none';
  value.customizedKeys = customizedKeys;
  return value;
}

const hostThemeProjections = new Map<string, Partial<AppearanceSettings>>();
const canonicalProfileKey = (dir: string) => { try { return realpathSync.native(dir); } catch { return dir; } };

export function setHostThemeAppearanceProjection(profileDir: string, defaults: Partial<AppearanceSettings> | undefined): void {
  const key = canonicalProfileKey(profileDir);
  if (!defaults || !Object.keys(defaults).length) hostThemeProjections.delete(key);
  else hostThemeProjections.set(key, structuredClone(defaults));
}

export function getHostThemeAppearanceProjection(profileDir: string): Partial<AppearanceSettings> | undefined {
  return hostThemeProjections.get(canonicalProfileKey(profileDir));
}

export function getHostThemeWallpaperUrls(profileDir: string): string[] {
  const p = getHostThemeAppearanceProjection(profileDir);
  return p ? [p.customWallpaperUrl, p.customWallpaperFallbackUrl].map(url => normalizeCustomWallpaperUrl(url)).filter(Boolean) : [];
}
