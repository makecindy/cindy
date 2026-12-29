import { parseCompanionWallpaperPatch, wallpaperRequests } from './companionWallpaperCommandsCore.js';
import { onceWebContentsEvent, onWebContentsEvent } from './webContentsEventHubCore.js';
import { app, BrowserWindow, ipcMain } from 'electron';
import { extractIpcError } from '../shared/ipcError.js';

import {
  APPEARANCE_LIMITS,
  WALLPAPER_IDS,
  WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL,
  clampAppearanceWallpaperOverlay,
  clampAppearanceWallpaperVisibility,
  clampAppearanceWallpaperBlur,
  clampAppearanceCodeSize,
  clampAppearanceTerminalSize,
  clampAppearanceUiSize,
  clampAppearanceWindowZoom,
  isAppIcon,
  normalizeAppearanceSettings,
  type AppearanceOverrides,
  type AppearanceSettings,
  type WallpaperId,
} from '../shared/appearanceSettings.js';
import {
  isTrustedAppearanceSettingsReadEvent,
  isTrustedAppearanceSettingsReadWindow,
} from './appearance-settings-reader.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { isHostClientMode } from './host-client-mode.js';
import { isAppContentWindow } from './windowFocusClassifier.js';
import { refreshMacSidebarGeometry } from './macosDesktopBlur.js';
import {
  readAppearanceSettings,
  readAppearanceSettingsState,
  resetAppearanceSettings,
  updateAppearanceSettingsAtomic,
  writeAppearanceSettingsPatch,
  appearanceService,
  readSelectedThemeFont,
} from './appearance-settings-store.js';
import {
  COMPANION_WALLPAPERS_CHANGED_CHANNEL,
  isValidCompanionWallpaperKey,
  type CompanionWallpaperMap,
} from '../shared/companionWallpapers.js';
import {
  patchCompanionWallpaper,
  readCompanionWallpapers,
  resetCompanionWallpaper,
} from './companion-wallpaper-settings.js';
import {
  importCompanionCustomWallpaper,
  advanceAutomaticWallpaper,
  changeWallpaperPlaylist,
  importCustomWallpaper,
  removeCompanionCustomWallpaper,
  deleteCompanionWallpaper,
  removeCustomWallpaper,
} from './custom-wallpaper.js';
import type { PlaylistAction } from '../shared/wallpaperPlaylist.js';
import { wallpaperPlaylist } from './wallpaper-playlist-store.js';
import { createLogger } from './logger.js';
import { parseThemeSelection } from '../shared/appearanceDefinition.js';
import { APPEARANCE_RESET_FIELDS, appearanceResetPatch } from './appearance/definition.js';
import { restoreDockAfterClose } from './appPresence.js';
import { applyDockIcon } from './app-icon.js';
import { pluginAppearanceRevision } from './cindy-brain/pluginAppearanceRevision.js';
import { LOCAL_THEME_SUFFIX } from '../shared/local-themes.js';

export { writeAppearanceSettingsPatch } from './appearance-settings-store.js';

export const APPEARANCE_SETTINGS_CHANGED_CHANNEL = 'appearance-settings:changed';

export interface WindowZoomUpdateOptions {
  checkCaller?: () => void;
  checkDelivery?: () => void;
}

type AttachedWindowZoomHandler = (
  delta: number | null,
  options?: WindowZoomUpdateOptions,
) => Promise<AppearanceSettings>;

type AttachedAppearancePushGate = (
  rawValue: unknown,
  deliver: (settings: AppearanceSettings) => void,
) => void;

let registered = false;
let attachedWindowZoomHandler: AttachedWindowZoomHandler | null = null;
let attachedAppearancePushGate: AttachedAppearancePushGate | null = null;

export function setAttachedWindowZoomHandler(handler: AttachedWindowZoomHandler | null): void {
  attachedWindowZoomHandler = handler;
}

export function setAttachedAppearancePushGate(gate: AttachedAppearancePushGate | null): void {
  attachedAppearancePushGate = gate;
}

const wallpaperDocuments = new WeakMap<Electron.WebContents, object>();
function wallpaperRequest(event: Electron.IpcMainInvokeEvent) {
  const frame = event.senderFrame;
  const sender = event.sender;
  if (sender && typeof sender.on === 'function' && !wallpaperDocuments.has(sender)) {
    wallpaperDocuments.set(sender, {});
    const revoke = () => wallpaperDocuments.set(sender, {});
    onWebContentsEvent(sender, 'did-start-navigation', (details, _url, sameDocument, mainFrame) => {
      if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? sameDocument)) revoke();
    });
    onWebContentsEvent(sender, 'render-process-gone', revoke);
    onceWebContentsEvent(sender, 'destroyed', revoke);
  }
  const original = wallpaperDocuments.get(sender);
  return () => {
    assertTrustedAppRendererEvent(event);
    if (event.senderFrame !== frame || original !== wallpaperDocuments.get(sender))
      throwIpcError('PERMISSION_DENIED', 'Wallpaper request expired');
  };
}

export function registerAppearanceSettingsIpc(): void {
  if (registered) return;
  registered = true;
  app.on('browser-window-focus', function restoreFocusedWindowZoom(_event, win) {
    restoreWindowZoom(win);
  });

  ipcMain.on('appearance-settings:get-sync', (event) => {
    event.returnValue = isTrustedAppearanceSettingsReadEvent(event)
      ? appearanceForWindow(readAppearanceSettings(), BrowserWindow.fromWebContents(event.sender))
      : null;
  });

  ipcMain.handle('appearance-settings:get', (event) => {
    assertTrustedAppRendererEvent(event);
    const state = readAppearanceSettingsState();
    broadcast(state.value);
    return state;
  });

  ipcMain.handle('appearance-settings:plugin-font', async (event, role: unknown) => {
    if (!isTrustedAppearanceSettingsReadEvent(event) || typeof role !== 'string') throwIpcError('INVALID_PARAMS', 'Appearance font reader required');
    const themeFont = await readSelectedThemeFont(role);
    if (themeFont) return themeFont;
    const { readSelectedPluginFont } = await import('./mcp-apps/appearance.js');
    return readSelectedPluginFont(role);
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    const state = wallpaperPlaylist.read();
    if (state.trigger !== 'interval' || state.entries.length < 2 || !state.current) return;
    timer = setTimeout(() => advance('interval'), state.minutes * 60_000);
    timer.unref();
  };
  const advance = (trigger: 'interval' | 'startup') => {
    void advanceAutomaticWallpaper(trigger).catch(() => {
      createLogger('wallpaper-playlist').warn('Automatic wallpaper change failed');
      schedule();
    });
  };
  const attached = isHostClientMode();
  wallpaperPlaylist.onChanged(() => {
    if (!attached) schedule();
    broadcast(readAppearanceSettings());
    for (const win of BrowserWindow.getAllWindows()) {
      if (isAppContentWindow(win) && isTrustedAppearanceSettingsReadWindow(win))
        win.webContents.send('appearance-settings:wallpaper-playlist-changed');
    }
  });
  if (!attached) {
    if (wallpaperPlaylist.read().trigger === 'startup') advance('startup');
    else schedule();
  }

  ipcMain.handle('appearance-settings:wallpaper-playlist', async (event, action: PlaylistAction) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await changeWallpaperPlaylist(action, BrowserWindow.fromWebContents(event.sender) ?? undefined);
    } catch {
      throwIpcError('INVALID_PARAMS', 'Unable to update wallpaper playlist');
    }
  });

  ipcMain.handle('appearance-settings:ensure-wallpaper-video', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    const check = wallpaperRequest(event);
    const { ensureWallpaperVideo } = await import('./wallpaper-video.js');
    const result = await ensureWallpaperVideo(id, (progress) => {
      event.senderFrame?.send(WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL, progress);
    }, check);
    return result;
  });

  ipcMain.handle('appearance-settings:ensure-wallpaper-image', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    const check = wallpaperRequest(event);
    const { ensureWallpaperImage } = await import('./wallpaper-video.js');
    return ensureWallpaperImage(id, (progress) => {
      event.senderFrame?.send(WALLPAPER_DOWNLOAD_PROGRESS_CHANNEL, progress);
    }, check);
  });

  ipcMain.handle('appearance-settings:import-wallpaper', async (event) => {
    assertTrustedAppRendererEvent(event);
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (!parent) throwIpcError('INVALID_PARAMS', 'Wallpaper picker requires an application window');
    try {
      if (!(await importCustomWallpaper(parent))) return null;
      const settings = readAppearanceSettings();
      broadcast(settings);
      return settings;
    } catch (error) {
      throwIpcError(
        extractIpcError(error)?.code === 'INVALID_PARAMS' ? 'INVALID_PARAMS' : 'INTERNAL',
        'Unable to import wallpaper image',
      );
    }
  });

  ipcMain.handle('appearance-settings:remove-wallpaper', async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      const check = wallpaperRequest(event);
      await removeCustomWallpaper(check, async () => {
        if (!wallpaperPlaylist.read().current && readAppearanceSettings().wallpaperId === 'custom') {
          await updateAppearanceSettingsAtomic(() => {
            check();
            return wallpaperPlaylist.read().current ? {} : { wallpaperId: 'none' };
          });
        }
      });
      check();
      const settings = readAppearanceSettings();
      broadcast(settings);
      return settings;
    } catch {
      throwIpcError('INTERNAL', 'Unable to remove wallpaper image');
    }
  });

  ipcMain.handle('appearance-settings:set-patch', async (event, rawPatch: unknown) => {
    assertTrustedAppRendererEvent(event);
    return updateAppearanceFromSettings(rawPatch);
  });

  ipcMain.handle('appearance-settings:reset', async (event) => {
    assertTrustedAppRendererEvent(event);
    return resetAppearanceFromSettings();
  });

  ipcMain.handle('appearance-settings:select-theme', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const selection = raw === null ? null : parseThemeSelection(raw);
    if (raw !== null && (!selection || !selection.familyId.endsWith(LOCAL_THEME_SUFFIX)))
      throwIpcError('INVALID_PARAMS', 'Invalid theme package selection');
    try {
      const settings = await appearanceService.select(selection);
      publishAppearanceFromOwner(settings);
      return settings;
    } catch { throwIpcError('INTERNAL', 'Unable to prepare theme package'); }
  });
  ipcMain.handle('appearance-settings:reset-fields', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!Array.isArray(raw) || !raw.length || raw.length > APPEARANCE_RESET_FIELDS.length ||
        raw.some(field => !APPEARANCE_RESET_FIELDS.includes(field))) throwIpcError('INVALID_PARAMS', 'Invalid appearance reset');
    const settings = await writeAppearanceSettingsPatch(appearanceResetPatch(raw));
    publishAppearanceFromOwner(settings);
    return settings;
  });

  ipcMain.on('companion-wallpapers:get-sync', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    event.returnValue =
      isTrustedAppearanceSettingsReadEvent(event) && isAppContentWindow(win)
        ? readCompanionWallpapers()
        : {};
  });

  ipcMain.handle('companion-wallpapers:get', (event) => {
    assertTrustedAppRendererEvent(event);
    return readCompanionWallpapers();
  });

  function companionCommand(action: 'set-patch' | 'reset' | 'remove-wallpaper' | 'delete-entry') {
    return async (event: Electron.IpcMainInvokeEvent, key: unknown, raw?: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (!isValidCompanionWallpaperKey(key)) throwIpcError('INVALID_PARAMS', 'Invalid buddy wallpaper key');
      const check = wallpaperRequest(event);
      const map = await wallpaperRequests.run(check, () => {
        if (action === 'set-patch') return patchCompanionWallpaper(key, parseCompanionWallpaperPatch(raw));
        if (action === 'reset') return resetCompanionWallpaper(key);
        if (action === 'remove-wallpaper') return removeCompanionCustomWallpaper(key);
        return deleteCompanionWallpaper(key);
      });
      check();
      broadcastCompanionWallpapers(map);
      return action === 'delete-entry' ? undefined : map;
    };
  }
  ipcMain.handle('companion-wallpapers:set-patch', companionCommand('set-patch'));
  ipcMain.handle('companion-wallpapers:reset', companionCommand('reset'));
  ipcMain.handle('companion-wallpapers:remove-wallpaper', companionCommand('remove-wallpaper'));
  ipcMain.handle('companion-wallpapers:delete-entry', companionCommand('delete-entry'));

  ipcMain.handle('companion-wallpapers:import-wallpaper', async (event, key: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!isValidCompanionWallpaperKey(key)) {
      throwIpcError('INVALID_PARAMS', 'Invalid buddy wallpaper key');
    }
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (!parent) throwIpcError('INVALID_PARAMS', 'Wallpaper picker requires an application window');
    try {
      const map = await importCompanionCustomWallpaper(parent, key);
      if (!map) return null;
      broadcastCompanionWallpapers(map);
      return map;
    } catch (error) {
      throwIpcError(
        extractIpcError(error)?.code === 'INVALID_PARAMS' ? 'INVALID_PARAMS' : 'INTERNAL',
        'Unable to import wallpaper image',
      );
    }
  });


}

export function applyAppearanceToWindow(
  win: BrowserWindow,
  settings: Pick<AppearanceSettings, 'windowZoom'> = readAppearanceSettings(),
): void {
  if (win.isDestroyed() || win.webContents.isDestroyed() || !isAppContentWindow(win)) return;
  win.webContents.setZoomFactor(settings.windowZoom);
  if (process.platform === 'darwin') refreshMacSidebarGeometry(win);
}

export function applyAppearanceToWindows(settings = readAppearanceSettings()): void {
  for (const win of BrowserWindow.getAllWindows()) {
    applyAppearanceToWindow(win, settings);
  }
}

export function restoreWindowZoom(win: BrowserWindow): void {
  if (!isAppContentWindow(win) || win.webContents.isDestroyed()) return;
  const settings = readAppearanceSettings();
  if (Math.abs(win.webContents.getZoomFactor() - settings.windowZoom) > 0.000001) {
    applyAppearanceToWindow(win, settings);
  }
}

export function installWindowZoomRestoration(win: BrowserWindow): void {
  win.webContents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (!isMainFrame || win.isDestroyed() || win.webContents.isDestroyed()) return;
    restoreWindowZoom(win);
  });
}

export function getPersistedWindowZoom(): number {
  return readAppearanceSettings().windowZoom;
}

export async function updatePersistedWindowZoom(
  delta: number | null,
  options?: WindowZoomUpdateOptions,
): Promise<AppearanceSettings> {
  if (delta !== null && (typeof delta !== 'number' || !Number.isFinite(delta))) {
    throwIpcError('INVALID_PARAMS', 'windowZoom delta must be a finite number or null');
  }
  if (isHostClientMode()) {
    if (!attachedWindowZoomHandler) {
      throwIpcError('PRECONDITION_FAILED', 'Host window zoom delegate is unavailable');
    }
    return attachedWindowZoomHandler(delta, options);
  }
  options?.checkCaller?.();
  const settings = await updateAppearanceSettingsAtomic((current) => ({
    windowZoom: clampAppearanceWindowZoom(delta === null ? 1 : current.windowZoom + delta),
  }));
  options?.checkDelivery?.();
  applyAppearanceToWindows(settings);
  broadcast(settings);
  return settings;
}

function appearanceForWindow(
  settings: AppearanceSettings,
  win: BrowserWindow | null,
): AppearanceSettings {
  if (isAppContentWindow(win)) return settings;
  const { customWallpaperUrl: _privateUrl, customWallpaperFallbackUrl: _fallback, singleWallpaperUrlDuringPlaylist: _single, ...publicSettings } = settings;
  void _privateUrl; void _fallback; void _single;
  return {
    ...publicSettings,
    wallpaperId: settings.wallpaperId === 'custom' ? 'none' : settings.wallpaperId,
  };
}

function broadcast(settings: AppearanceSettings, check?: () => void): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppearanceSettingsReadWindow(win)) continue;
    check?.();
    try {
      win.webContents.send(APPEARANCE_SETTINGS_CHANGED_CHANNEL, appearanceForWindow(settings, win));
    } catch {
    }
  }
}

function parsePatch(rawPatch: unknown): AppearanceOverrides {
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    throwIpcError('INVALID_PARAMS', 'appearance patch must be an object');
  }
  const raw = rawPatch as Record<string, unknown>;
  const allowed = new Set([
    'uiFamily',
    'codeFamily',
    'uiSize',
    'codeSize',
    'terminalFamily',
    'terminalSize',
    'windowZoom',
    'wallpaperId',
    'wallpaperOverlay',
    'wallpaperVisibility',
    'desktopVisibility',
    'wallpaperBlur',
    'wallpaperMotion',
    'hideDockOnClose',
    'appIcon',
    'density',
    'motion',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throwIpcError('INVALID_PARAMS', `unknown appearance field: ${key}`);
  }
  const patch: AppearanceOverrides = {};
  if ('uiFamily' in raw) { patch.uiFamily = parseFamily(raw.uiFamily, 'uiFamily'); patch.uiFontResource = undefined; }
  if ('codeFamily' in raw) { patch.codeFamily = parseFamily(raw.codeFamily, 'codeFamily'); patch.codeFontResource = undefined; }
  if ('terminalFamily' in raw) {
    patch.terminalFamily = parseFamily(raw.terminalFamily, 'terminalFamily');
    patch.terminalFontResource = undefined;
  }
  for (const [key, min, max] of [['density', 0.75, 1.25], ['motion', 0, 2]] as const) {
    if (key in raw) patch[key] = parseNumber(raw[key], key, value => Math.min(max, Math.max(min, value)), { min, max });
  }
  if ('uiSize' in raw)
    patch.uiSize = parseNumber(
      raw.uiSize,
      'uiSize',
      clampAppearanceUiSize,
      APPEARANCE_LIMITS.uiSize,
    );
  if ('codeSize' in raw)
    patch.codeSize = parseNumber(
      raw.codeSize,
      'codeSize',
      clampAppearanceCodeSize,
      APPEARANCE_LIMITS.codeSize,
    );
  if ('terminalSize' in raw)
    patch.terminalSize = parseNumber(
      raw.terminalSize,
      'terminalSize',
      clampAppearanceTerminalSize,
      APPEARANCE_LIMITS.terminalSize,
    );
  if ('windowZoom' in raw) {
    patch.windowZoom = parseNumber(
      raw.windowZoom,
      'windowZoom',
      clampAppearanceWindowZoom,
      APPEARANCE_LIMITS.windowZoom,
    );
  }
  if ('wallpaperId' in raw) {
    if (
      typeof raw.wallpaperId !== 'string' ||
      !(WALLPAPER_IDS as readonly string[]).includes(raw.wallpaperId)
    ) {
      throwIpcError('INVALID_PARAMS', 'wallpaperId is not supported');
    }
    patch.wallpaperId = raw.wallpaperId as WallpaperId;
  }
  if ('wallpaperOverlay' in raw) {
    patch.wallpaperOverlay = parseNumber(
      raw.wallpaperOverlay,
      'wallpaperOverlay',
      clampAppearanceWallpaperOverlay,
      APPEARANCE_LIMITS.wallpaperOverlay,
    );
  }
  if ('wallpaperMotion' in raw) {
    if (raw.wallpaperMotion !== 'static' && raw.wallpaperMotion !== 'dynamic') {
      throwIpcError('INVALID_PARAMS', 'wallpaperMotion is not supported');
    }
    patch.wallpaperMotion = raw.wallpaperMotion;
  }
  if ('wallpaperVisibility' in raw) {
    patch.wallpaperVisibility =
      raw.wallpaperVisibility === null
        ? null
        : parseNumber(
            raw.wallpaperVisibility,
            'wallpaperVisibility',
            clampAppearanceWallpaperVisibility,
            APPEARANCE_LIMITS.wallpaperVisibility,
          );
  }
  if ('desktopVisibility' in raw) {
    patch.desktopVisibility =
      raw.desktopVisibility === null
        ? null
        : parseNumber(
            raw.desktopVisibility,
            'desktopVisibility',
            clampAppearanceWallpaperVisibility,
            APPEARANCE_LIMITS.wallpaperVisibility,
          );
  }
  if ('wallpaperBlur' in raw) {
    patch.wallpaperBlur =
      raw.wallpaperBlur === null
        ? null
        : parseNumber(
            raw.wallpaperBlur,
            'wallpaperBlur',
            clampAppearanceWallpaperBlur,
            APPEARANCE_LIMITS.wallpaperBlur,
          );
  }
  if ('hideDockOnClose' in raw) {
    if (typeof raw.hideDockOnClose !== 'boolean') throwIpcError('INVALID_PARAMS', 'hideDockOnClose must be boolean');
    patch.hideDockOnClose = raw.hideDockOnClose;
  }
  if ('appIcon' in raw) {
    if (!isAppIcon(raw.appIcon)) throwIpcError('INVALID_PARAMS', 'appIcon is not supported');
    patch.appIcon = raw.appIcon;
  }
  return patch;
}

function parseFamily(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length > 256) {
    throwIpcError('INVALID_PARAMS', `${name} must be a string up to 256 characters`);
  }
  return value.trim();
}

function parseNumber(
  value: unknown,
  name: string,
  clamp: (value: number) => number,
  limits: { min: number; max: number },
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throwIpcError('INVALID_PARAMS', `${name} must be a finite number`);
  }
  if (value < limits.min || value > limits.max) {
    return clamp(value);
  }
  return clamp(value);
}

export function broadcastCompanionWallpapers(map: CompanionWallpaperMap): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!isAppContentWindow(win) || win.isDestroyed() || win.webContents.isDestroyed()) continue;
    try {
      win.webContents.send(COMPANION_WALLPAPERS_CHANGED_CHANNEL, map);
    } catch {
    }
  }
}

export const __testing = { parsePatch, parseCompanionWallpaperPatch };

export function publishAppearanceFromOwner(settings: AppearanceSettings, check?: () => void): void {
  check?.();
  applyAppearanceToWindows(settings);
  if (!settings.hideDockOnClose) restoreDockAfterClose();
  applyDockIcon(settings);
  broadcast(settings, check);
}

export function publishHostAppearanceChanged(rawValue: unknown): void {
  if (attachedAppearancePushGate) {
    attachedAppearancePushGate(rawValue, (settings) => publishAppearanceFromOwner(settings));
    return;
  }
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) return;
  publishAppearanceFromOwner(normalizeAppearanceSettings(rawValue));
}

export function refreshAppearanceTheme(check?: () => void): Promise<AppearanceSettings> | undefined {
  const preparation = appearanceService.refresh();
  if (!preparation) return undefined;
  const previous = pluginAppearanceRevision(readAppearanceSettings());
  return preparation.then(settings => {
    if (pluginAppearanceRevision(settings) !== previous) publishAppearanceFromOwner(settings, check);
    return settings;
  });
}

export async function updateAppearanceFromSettings(rawPatch: unknown, options?: { ifRevision?: unknown; assertCurrent?(): void }) {
  const patch = parsePatch(rawPatch);
  const settings = options ? await updateAppearanceSettingsAtomic(() => {
    options.assertCurrent?.();
    if (options.ifRevision !== undefined) {
      if (typeof options.ifRevision !== 'string' || !/^[a-f0-9]{64}$/.test(options.ifRevision)) throw new Error('MCP_APP_INVALID_REQUEST');
      if (options.ifRevision !== pluginAppearanceRevision(readAppearanceSettings())) throw new Error('MCP_APP_APPEARANCE_CHANGED');
    }
    return patch;
  }) : await writeAppearanceSettingsPatch(patch);
  publishAppearanceFromOwner(settings);
  return settings;
}
export async function resetAppearanceFromSettings() {
  const settings = await resetAppearanceSettings();
  publishAppearanceFromOwner(settings);
  return settings;
}
