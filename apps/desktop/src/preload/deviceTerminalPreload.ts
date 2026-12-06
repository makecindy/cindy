/** Device terminal window: window chrome, appearance and this window's own SSH session only. */

import { contextBridge, ipcRenderer } from 'electron';

import type { AppearanceSettings } from '../shared/appearanceSettings';
import { DEVICE_TERMINAL, type DeviceTerminalApi } from '../shared/deviceTerminal';
import type { LocalThemesResult } from '../shared/local-themes';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from '../shared/locale';

function onPayload<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

function readPreferredSystemLocale(): SupportedLocale {
  try {
    const value = ipcRenderer.sendSync('app-locale:get-preferred-system-locale-sync');
    return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)
      ? (value as SupportedLocale)
      : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

const appearanceSettings = ipcRenderer.sendSync(
  'appearance-settings:get-sync',
) as AppearanceSettings | null;

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  preferredSystemLocale: readPreferredSystemLocale(),
  windowMinimize: (): void => ipcRenderer.send('window-minimize'),
  windowMaximize: (): void => ipcRenderer.send('window-maximize'),
  windowClose: (): void => ipcRenderer.send('window-close'),
  logToMain: (
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    scope: string,
    msg: string,
  ): void => ipcRenderer.send('renderer:log', level, scope, msg),
  // Links printed in the terminal; main only opens http(s).
  openExternal: (url: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('shell:open-external', url),
  appearanceSettings: {
    getSync: (): AppearanceSettings | null => appearanceSettings,
    onChanged: (cb: (settings: AppearanceSettings) => void): (() => void) =>
      onPayload('appearance-settings:changed', cb),
  },
  localThemes: {
    listSync: (): LocalThemesResult => {
      try {
        return ipcRenderer.sendSync('local-themes:list-sync') as LocalThemesResult;
      } catch (error) {
        return { success: false, error: String(error), themes: [], diagnostics: [] };
      }
    },
    onChanged: (cb: (payload: LocalThemesResult) => void): (() => void) =>
      onPayload('local-themes:changed', cb),
  },
  appShortcuts: {
    getState: (): { overrides: Record<string, unknown>; platform: string } =>
      ipcRenderer.sendSync('app-shortcuts:get'),
    onChanged: (cb: (payload: { overrides?: Record<string, unknown> }) => void): (() => void) =>
      onPayload('app-shortcuts:changed', cb),
  },
  theme: {
    applyVibrancy: (familyId: string, isDark: boolean): void => {
      ipcRenderer.send('theme:apply-vibrancy', { familyId, isDark });
    },
  },
  // macOS 原生全屏时红绿灯会隐藏；标题栏据此撤销左侧让位。
  onFullscreenChange: (cb: (isFullscreen: boolean) => void): (() => void) =>
    onPayload('fullscreen-change', cb),
  getFullscreenState: (): Promise<boolean> => ipcRenderer.invoke('get-fullscreen-state'),
  // 独立 renderer 的 localStorage 是空的；没有这条线索时首启亮色门会把暗色主题锁成浅色。
  authHasPersistedSessionHintSync: (): boolean =>
    ipcRenderer.sendSync('auth:has-persisted-session-hint-sync') === true,
  deviceTerminal: {
    state: () => ipcRenderer.invoke(DEVICE_TERMINAL.STATE),
    rendererReady: () => ipcRenderer.invoke(DEVICE_TERMINAL.READY),
    presentationReady: () => ipcRenderer.invoke(DEVICE_TERMINAL.PRESENTED),
    start: (generation, cols, rows) => ipcRenderer.invoke(DEVICE_TERMINAL.START, generation, cols, rows),
    write: (generation, data) => ipcRenderer.send(DEVICE_TERMINAL.WRITE, generation, data),
    resize: (generation, cols, rows) => ipcRenderer.send(DEVICE_TERMINAL.RESIZE, generation, cols, rows),
    onActive: (cb) => onPayload(DEVICE_TERMINAL.ACTIVE, cb),
    onLocale: (cb) => onPayload(DEVICE_TERMINAL.LOCALE, cb),
    onData: (cb) => onPayload(DEVICE_TERMINAL.DATA, cb),
    onExit: (cb) => onPayload(DEVICE_TERMINAL.EXIT, cb),
  } satisfies DeviceTerminalApi,
});
