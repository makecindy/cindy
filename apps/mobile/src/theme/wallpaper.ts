import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { ThemeMode } from './tokens';
import type { ImagePickerAsset } from 'expo-image-picker';

export function supportsAppWallpaper(platform: string) {
  return platform === 'ios' || platform === 'android';
}

export function supportsCompanionWallpaper(platform: string) {
  return platform === 'ios';
}

// The focal point keeps the subject in view as a full-width landscape scene
// is cropped for a portrait phone viewport.
export const wallpaperSources = {
  'cindy-whisper': {
    focus: 0.67,
    image: () => require('../../assets/wallpapers/cindy-whisper.jpg'),
    video: () => require('../../assets/wallpapers/cindy-whisper.mp4'),
    tile: () => require('../../assets/wallpapers/cindy-whisper-tile.jpg'),
  },
  'cindy-night-glance': {
    focus: 0.32,
    image: () => require('../../assets/wallpapers/cindy-night-glance.jpg'),
    video: () => require('../../assets/wallpapers/cindy-night-glance.mp4'),
    tile: () => require('../../assets/wallpapers/cindy-night-glance-tile.jpg'),
  },
  'cindy-scarlet-stroll': {
    focus: 0.6,
    image: () => require('../../assets/wallpapers/cindy-scarlet-stroll.jpg'),
    video: () => require('../../assets/wallpapers/cindy-scarlet-stroll.mp4'),
    tile: () => require('../../assets/wallpapers/cindy-scarlet-stroll-tile.jpg'),
  },
  'cindy-neon': {
    focus: 0.52,
    image: () => require('../../assets/wallpapers/cindy-neon.jpg'),
    video: () => require('../../assets/wallpapers/cindy-neon.mp4'),
    tile: () => require('../../assets/wallpapers/cindy-neon-tile.jpg'),
  },
  'cindy-prism': {
    focus: 0.59,
    image: () => require('../../assets/wallpapers/cindy-prism.jpg'),
    video: () => require('../../assets/wallpapers/cindy-prism.mp4'),
    tile: () => require('../../assets/wallpapers/cindy-prism-tile.jpg'),
  },
};

export type SceneId = keyof typeof wallpaperSources;
export type WallpaperId = 'none' | 'custom' | SceneId;
export type CustomWallpaperFile = {
  id: string; width: number; height: number; video: 'mp4' | 'mov' | 'm4v' | null;
};
export type CustomWallpaper = CustomWallpaperFile & { imageUri: string; videoUri: string | null };
export type WallpaperAppearance = {
  visibility: number | null;
  blur: number;
};
export const defaultWallpaperAppearance: WallpaperAppearance = { visibility: null, blur: 0 };

export function wallpaperVisibility(visibility: number | null, mode: ThemeMode) {
  return visibility ?? (mode === 'dark' ? 16 : 22);
}

export type WallpaperChoice = { appearance?: WallpaperAppearance; selected: WallpaperId; dynamic: boolean; custom: CustomWallpaper | null };
/**
 * Per-buddy wallpaper entry persisted locally on this phone.
 * `selected === null` means the buddy follows the app wallpaper (while still
 * optionally retaining an imported custom photo/video until explicitly removed).
 */
export type CompanionWallpaperEntry = {
  selected: WallpaperId | null;
  dynamic: boolean;
  custom: CustomWallpaper | null;
};
export type CompanionWallpaperMap = Record<string, CompanionWallpaperEntry>;

export const MAX_COMPANION_WALLPAPER_ENTRIES = 256;
const COMPANION_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidCompanionWallpaperKey(key: unknown): key is string {
  return typeof key === 'string' && COMPANION_KEY_PATTERN.test(key) && !FORBIDDEN_KEYS.has(key);
}

/**
 * Stable device-local wallpaper key for a buddy (matches Desktop's key semantics):
 * - Cloud buddies use `botId` so moving the buddy to another computer keeps its wallpaper.
 * - Non-cloud buddies on a desktop host use `remote:<deviceId>:<botId>` so built-in
 *   `cindy-default` on different computers never collide.
 */
export function companionWallpaperKey(
  botId: string,
  deviceId?: string | null,
  isCloudCompanion?: boolean,
): string | null {
  if (!botId) return null;
  const candidate = deviceId && !isCloudCompanion ? `remote:${deviceId}:${botId}` : botId;
  return isValidCompanionWallpaperKey(candidate) ? candidate : null;
}

export const defaultWallpaper: WallpaperChoice = { selected: 'none', dynamic: false, custom: null };
export const defaultCompanionWallpaperEntry: CompanionWallpaperEntry = {
  selected: null,
  dynamic: false,
  custom: null,
};

export function hasCompanionWallpaperOverride(entry?: CompanionWallpaperEntry | null): boolean {
  if (!entry || entry.selected === null) return false;
  if (entry.selected === 'custom' && !entry.custom) return false;
  return true;
}

export function resolveEffectiveWallpaperChoice(
  appChoice: WallpaperChoice,
  entry?: CompanionWallpaperEntry | null,
): WallpaperChoice {
  if (!hasCompanionWallpaperOverride(entry)) return appChoice;
  const selected = entry!.selected!;
  if (selected === 'custom') {
    return {
      selected: 'custom',
      dynamic: !!entry!.custom?.video && entry!.dynamic,
      custom: entry!.custom,
    };
  }
  if (selected === 'none') {
    return { selected: 'none', dynamic: false, custom: entry!.custom };
  }
  return { selected, dynamic: entry!.dynamic, custom: entry!.custom };
}

export interface WallpaperContextValue extends WallpaperChoice {
  setAppearance: (change: Partial<WallpaperAppearance>) => Promise<void>;
  select: (id: WallpaperId, dynamic?: boolean) => Promise<void>;
  importCustom: (asset: ImagePickerAsset) => Promise<void>;
  removeCustom: () => Promise<void>;
}

const noopAsync = async (): Promise<void> => undefined;

const defaultContextValue: WallpaperContextValue = {
  ...defaultWallpaper,
  setAppearance: noopAsync,
  select: noopAsync,
  importCustom: noopAsync,
  removeCustom: noopAsync,
};

/** Effective wallpaper for the active window/screen (buddy override when inside a buddy, otherwise app wallpaper). */
export const WallpaperContext = createContext<WallpaperContextValue>(defaultContextValue);
/** App-wide global wallpaper (used by App Settings and the standalone Home screen). */
export const AppWallpaperContext = createContext<WallpaperContextValue>(defaultContextValue);

export interface CompanionWallpaperStateValue {
  appChoice: WallpaperChoice;
  companions: CompanionWallpaperMap;
  activeCompanionKey: string | null;
}

export interface CompanionWallpaperActionsValue {
  pushActiveCompanion: (token: symbol, key: string) => void;
  removeActiveCompanion: (token: symbol) => void;
  selectCompanion: (key: string, id: WallpaperId, dynamic?: boolean) => Promise<void>;
  followAppCompanion: (key: string) => Promise<void>;
  importCompanionCustom: (key: string, asset: ImagePickerAsset) => Promise<void>;
  removeCompanionCustom: (key: string) => Promise<void>;
  clearCompanion: (key: string) => Promise<void>;
}

export const CompanionWallpaperStateContext = createContext<CompanionWallpaperStateValue>({
  appChoice: defaultWallpaper,
  companions: {},
  activeCompanionKey: null,
});

export const CompanionWallpaperActionsContext = createContext<CompanionWallpaperActionsValue>({
  pushActiveCompanion: () => undefined,
  removeActiveCompanion: () => undefined,
  selectCompanion: noopAsync,
  followAppCompanion: noopAsync,
  importCompanionCustom: noopAsync,
  removeCompanionCustom: noopAsync,
  clearCompanion: noopAsync,
});

export type WallpaperScope = 'app' | 'effective';
export const useWallpaper = (scope: WallpaperScope = 'effective') =>
  useContext(scope === 'app' ? AppWallpaperContext : WallpaperContext);
export const useAppWallpaper = () => useContext(AppWallpaperContext);

/** Summary for Buddy Settings home row (safe to call outside WallpaperProvider). */
export function useCompanionWallpaperSummary(companionKey: string | null): {
  customized: boolean;
  selected: WallpaperId | null;
} {
  const { companions } = useContext(CompanionWallpaperStateContext);
  const entry = companionKey ? companions[companionKey] : undefined;
  const customized = hasCompanionWallpaperOverride(entry);
  return { customized, selected: customized ? entry!.selected : null };
}

/** Controller for editing a specific buddy's independent wallpaper. */
export function useCompanionWallpaper(companionKey: string | null) {
  const { appChoice, companions } = useContext(CompanionWallpaperStateContext);
  const actions = useContext(CompanionWallpaperActionsContext);
  const entry = companionKey ? (companions[companionKey] ?? defaultCompanionWallpaperEntry) : defaultCompanionWallpaperEntry;
  const isFollowingApp = !hasCompanionWallpaperOverride(entry);
  const effectiveChoice = useMemo(
    () => resolveEffectiveWallpaperChoice(appChoice, entry),
    [appChoice, entry],
  );
  const select = useCallback(
    (id: WallpaperId, dynamic?: boolean) =>
      companionKey ? actions.selectCompanion(companionKey, id, dynamic) : Promise.resolve(),
    [actions, companionKey],
  );
  const followApp = useCallback(
    () => (companionKey ? actions.followAppCompanion(companionKey) : Promise.resolve()),
    [actions, companionKey],
  );
  const importCustom = useCallback(
    (asset: ImagePickerAsset) =>
      companionKey ? actions.importCompanionCustom(companionKey, asset) : Promise.resolve(),
    [actions, companionKey],
  );
  const removeCustom = useCallback(
    () => (companionKey ? actions.removeCompanionCustom(companionKey) : Promise.resolve()),
    [actions, companionKey],
  );
  return useMemo(
    () => ({
      isFollowingApp,
      appChoice,
      selected: entry.selected,
      dynamic: entry.dynamic,
      custom: entry.custom,
      effectiveChoice,
      select,
      followApp,
      importCustom,
      removeCustom,
    }),
    [isFollowingApp, appChoice, entry.selected, entry.dynamic, entry.custom, effectiveChoice, select, followApp, importCustom, removeCustom],
  );
}

/** Bind a buddy's wallpaper while the calling component is mounted (non-router contexts / tests). */
export function useBindCompanionWallpaper(companionKey: string | null): void {
  const { pushActiveCompanion, removeActiveCompanion } = useContext(CompanionWallpaperActionsContext);
  const tokenRef = useRef<symbol | null>(null);
  useEffect(() => {
    if (!companionKey) return;
    const token = Symbol(companionKey);
    tokenRef.current = token;
    pushActiveCompanion(token, companionKey);
    return () => {
      removeActiveCompanion(token);
      if (tokenRef.current === token) tokenRef.current = null;
    };
  }, [companionKey, pushActiveCompanion, removeActiveCompanion]);
}

export function useClearCompanionWallpaper(): (companionKey: string | null) => Promise<void> {
  const { clearCompanion } = useContext(CompanionWallpaperActionsContext);
  return useCallback(
    (companionKey: string | null) =>
      companionKey ? clearCompanion(companionKey) : Promise.resolve(),
    [clearCompanion],
  );
}

// Bound the artwork contribution behind text without dimming the open canvas.
// Chip surfaces have less contrast headroom than the main reading surface.
function textSurfaceFill(surface: string, visible: number, maxArtwork: number, minimumAlpha: number) {
  const alpha = Math.max(minimumAlpha, visible > maxArtwork ? Math.ceil(255 * (1 - maxArtwork / visible)) : 0);
  return surface + alpha.toString(16).padStart(2, '0').toUpperCase();
}

export function wallpaperReadingFill(surface: string, mode: ThemeMode, appearance?: WallpaperAppearance) {
  return textSurfaceFill(surface, wallpaperVisibility(appearance?.visibility ?? null, mode), 6, 0);
}

export function wallpaperReadingSurface(selected: WallpaperId, surface: string, mode: ThemeMode, appearance?: WallpaperAppearance) {
  return selected === 'none' || appearance?.visibility === 0
    ? undefined : { backgroundColor: wallpaperReadingFill(surface, mode, appearance) };
}

export function wallpaperRaisedFill(surface: string, mode: ThemeMode, appearance?: WallpaperAppearance) {
  return textSurfaceFill(surface, wallpaperVisibility(appearance?.visibility ?? null, mode), 1, mode === 'dark' ? 0xA3 : 0xB8);
}
