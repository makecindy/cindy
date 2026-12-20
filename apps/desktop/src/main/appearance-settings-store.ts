import { wallpaperPlaylist } from './wallpaper-playlist-store.js';
import { isPlaylistBuiltin } from '../shared/wallpaperPlaylist.js';
import { app } from 'electron';
import path from 'node:path';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { isHostClientMode } from './host-client-mode.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { readCustomWallpaperUrl, customWallpaperStore, configureAppearanceWallpaperReferences } from './custom-wallpaper-settings.js';
import { AppearanceService } from './appearance/service.js';
import { resolveThemeAppearance, readThemeFont } from './appearance/themes.js';
import { isPluginFontResource } from '../shared/pluginAppearance.js';
import { recycleAppearanceWallpapers } from './custom-wallpaper.js';

import {
  DEFAULT_APPEARANCE_SETTINGS,
  normalizeAppearanceSettings,
  type AppearanceOverrides,
  type AppearanceSettings,
} from '../shared/appearanceSettings.js';
import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

const log = desktopMakerLogger.child('appearance-settings-store');

function settingsFilePath(): string {
  return path.join(resolveBusinessUserDataDir(app.getPath('userData')), 'appearance-settings.json');
}

const store = createOverrideSettingsFile<AppearanceSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULT_APPEARANCE_SETTINGS,
  normalize: normalizeAppearanceSettings,
  mergeOverrides: ({ patch, next, defaults, overrides }) => {
    const result = { ...overrides };
    for (const key of Object.keys(patch) as Array<keyof AppearanceSettings>) {
      if (appearanceService.hasThemeDefaults()
        ? patch[key] === undefined || patch[key] === null
        : JSON.stringify(next[key]) === JSON.stringify(defaults[key])) delete result[key];
      else result[key] = next[key];
    }
    return result;
  },
  log,
  label: 'appearance',
  maxBytes: 16 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  logReadErrorDetails: false,
  assertWritable: () => { if (isHostClientMode()) throwIpcError('PRECONDITION_FAILED', 'Host owns appearance settings'); },
});

export function invalidateAppearanceStoresForHost(): void {
  store.invalidateIfChanged();
  customWallpaperStore.invalidateIfChanged();
  wallpaperPlaylist.invalidateIfChanged();
}

export const appearanceService = new AppearanceService({ store, resolveTheme: resolveThemeAppearance,
  wallpaper: () => ({ url: readCustomWallpaperUrl(), fallbackUrl: customWallpaperStore.read().fallbackUrl }),
  playlistSelection: () => {
    if (isHostClientMode()) wallpaperPlaylist.invalidateIfChanged();
    const { current } = wallpaperPlaylist.read();
    if (!current) return undefined;
    return isPlaylistBuiltin(current) ? { wallpaperId: current } : { wallpaperId: 'custom', customWallpaperUrl: current };
  },
  stopPlaylist: async () => {
    if (wallpaperPlaylist.read().current) {
      await wallpaperPlaylist.updateAtomic(({ value }) => value.current ? { current: null, trigger: 'manual' } : null);
    }
  },
  cleanupMedia: () => (isHostClientMode() ? Promise.resolve() : recycleAppearanceWallpapers()),
});
configureAppearanceWallpaperReferences(() => appearanceService.referencedWallpapers());
export const inspectAppearanceSettings = store.inspect;
export const onAppearanceSettingsChanged = store.onChanged;

export function readAppearanceSettings(): AppearanceSettings {
  if (isHostClientMode()) invalidateAppearanceStoresForHost();
  return appearanceService.read();
}

export function readAppearanceSettingsState(): OverrideSettingsState<AppearanceSettings> {
  if (isHostClientMode()) invalidateAppearanceStoresForHost();
  return appearanceService.readState();
}

export async function writeAppearanceSettingsPatch(
  patch: AppearanceOverrides,
): Promise<AppearanceSettings> {
  return appearanceService.patch(patch);
}

export async function updateAppearanceSettingsAtomic(
  updater: (current: AppearanceSettings, overrides: AppearanceOverrides) => AppearanceOverrides,
): Promise<AppearanceSettings> {
  return appearanceService.update(updater);
}

export async function resetAppearanceSettings(): Promise<AppearanceSettings> {
  return appearanceService.reset();
}

export function readSelectedThemeFont(role: string) {
  if (!['uiFont', 'codeFont', 'bodyFont', 'terminalFont'].includes(role)) throw new Error('INVALID_PARAMS');
  const resource = readAppearanceSettings()[`${role}Resource` as 'uiFontResource'];
  return resource && !isPluginFontResource(resource) ? readThemeFont(resource) : null;
}

export const __testing = {
  normalize: normalizeAppearanceSettings,
  settingsFilePath,
};

const portableAppearance = portableOverrideSettings(store, {
  omitKeys: ['customWallpaperUrl', 'customWallpaperFallbackUrl', 'uiFontResource', 'codeFontResource', 'bodyFontResource', 'terminalFontResource'],
  optionalKeys: ['wallpaperBlur', 'wallpaperVisibility', 'desktopVisibility'],
  filter: (values) => {
    if (values.wallpaperId !== 'custom') return values;
    const rest = { ...values };
    delete rest.wallpaperId;
    return rest;
  },
});

export const appearancePortableSettings = {
  ...portableAppearance,
  readCustomized() {
    const values = portableAppearance.readCustomized(), current = store.read();
    if (current.uiFontResource && values.uiFamily === current.uiFontResource.family) delete values.uiFamily;
    if (current.codeFontResource && values.codeFamily === current.codeFontResource.family) delete values.codeFamily;
    const bodyFont = values.bodyFont as AppearanceSettings['bodyFont'];
    if (current.bodyFontResource && bodyFont?.family === current.bodyFontResource.family) {
      const { family: _family, ...traits } = bodyFont;
      if (Object.keys(traits).length) values.bodyFont = traits;
      else delete values.bodyFont;
    }
    return values;
  },
};
