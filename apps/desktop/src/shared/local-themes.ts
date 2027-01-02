import type { ImageVisibleBounds } from './imageVisibleBounds';
import { parseAppearanceDefinition, type AppearanceDefinition } from './appearanceDefinition';
import { isThemeColorValue } from './themeColorValue';
import { parseThemeDecorations, type ThemeDecorations } from './themeDecorations';

export const LOCAL_THEME_SUFFIX = '-local';
export const LOCAL_THEME_ID_MAX_LENGTH = 256;

export function isLocalThemeId(id: string): boolean {
  return id.endsWith(LOCAL_THEME_SUFFIX);
}

export interface LocalThemeBrandConfig {
  icon?: string;
  logo?: string;
}

export interface LocalThemeBrandBounds {
  icon?: ImageVisibleBounds;
  logo?: ImageVisibleBounds;
}

export interface LocalThemeBrandRevisions {
  icon?: string;
  logo?: string;
}

export interface LocalThemeWire {
  id: string;
  name: string;
  type: 'light' | 'dark';
  family?: string;
  colors: Record<string, string>;
  packageSha256?: string;
  appearance?: AppearanceDefinition;
  decorations?: ThemeDecorations;
  brand?: LocalThemeBrandConfig;
  brandBounds?: LocalThemeBrandBounds;
  brandRevisions?: LocalThemeBrandRevisions;
}

export interface LocalThemeDiagnostic {
  file: string;
  error: string;
}

export interface LocalThemesPayload {
  success: true;
  themes: LocalThemeWire[];
  diagnostics: LocalThemeDiagnostic[];
}

export interface LocalThemesErrorPayload {
  success: false;
  error: string;
  themes: [];
  diagnostics: [];
}

export type LocalThemesResult = LocalThemesPayload | LocalThemesErrorPayload;

export interface LocalThemeWriteRequest {
  baseId: string;
  theme: {
    id: string;
    name: string;
    type: 'light' | 'dark';
    family?: string;
    brand?: {
      icon: string;
      logo: string;
    };
    colors: Record<string, string>;
  };
}

export type LocalThemeWriteResult =
  | { success: true; path: string; finalId: string }
  | { success: false; error: string };

export type LocalThemeOpenDirResult =
  | { success: true; path: string }
  | { success: false; error: string };

export type LocalThemeRemoveErrorCode =
  | 'THEME_REMOVE_INVALID'
  | 'THEME_REMOVE_NOT_FOUND'
  | 'THEME_REMOVE_BUSY'
  | 'THEME_REMOVE_FAILED';

export type LocalThemeRemoveResult =
  | { success: true; id: string; packageRemoved: boolean }
  | { success: false; code: LocalThemeRemoveErrorCode };

export interface LocalThemeDocument {
  id: string;
  name: string;
  type: 'light' | 'dark';
  family?: string;
  colors: Record<string, string>;
  ignoredColors?: string[];
  brand?: LocalThemeBrandConfig;
  appearance?: AppearanceDefinition;
  decorations?: ThemeDecorations;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid '${field}': expected non-empty string.`);
  }
  return value;
}

function asOptionalPath(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseBrand(value: unknown): LocalThemeBrandConfig | undefined {
  if (!isRecord(value)) return undefined;
  const icon = asOptionalPath(value.icon);
  const logo = asOptionalPath(value.logo);
  return icon || logo
    ? { ...(icon ? { icon } : {}), ...(logo ? { logo } : {}) }
    : undefined;
}

export function parseLocalThemeDocument(raw: unknown, packageDocument = false): LocalThemeDocument {
  if (!isRecord(raw)) {
    throw new Error('Invalid theme JSON: expected object.');
  }

  const id = asNonEmptyString(raw.id, 'id');
  const name = asNonEmptyString(raw.name, 'name');
  if (raw.type !== 'light' && raw.type !== 'dark') {
    throw new Error("Invalid 'type': expected 'light' or 'dark'.");
  }
  if (!isRecord(raw.colors)) {
    throw new Error("Invalid 'colors': expected object.");
  }

  const colors: Record<string, string> = {};
  const ignoredColors: string[] = [];
  for (const [key, value] of Object.entries(raw.colors)) {
    if (typeof value !== 'string') {
      throw new Error(`Invalid color '${key}': expected string value.`);
    }
    if (isThemeColorValue(value)) colors[key] = value;
    else ignoredColors.push(key);
  }

  const brand = parseBrand(raw.brand);
  const appearance = !packageDocument || raw.appearance === undefined ? undefined : parseAppearanceDefinition(raw.appearance);
  if (appearance === null) throw new Error("Invalid 'appearance': expected a supported appearance definition.");
  const decorations = !packageDocument || raw.decorations === undefined ? undefined : parseThemeDecorations(raw.decorations);
  const family = typeof raw.family === 'string' && raw.family.trim().length > 0
    ? raw.family.trim()
    : undefined;
  return {
    id,
    name,
    type: raw.type,
    ...(family ? { family } : {}),
    colors,
    ...(ignoredColors.length ? { ignoredColors } : {}),
    ...(brand ? { brand } : {}),
    ...(appearance ? { appearance } : {}),
    ...(decorations ? { decorations } : {}),
  };
}
