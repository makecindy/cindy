import { contextBridge, ipcRenderer } from 'electron';

import { createAppearanceSnapshotBridge } from './appearanceSnapshot';
import type { LocalThemesResult } from '../shared/local-themes';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from '../shared/locale';
import {
  RENDERER_ERROR_REPORT_CHANNEL,
  type RendererErrorReportInput,
} from '../shared/rendererErrorReport';

function readPreferredSystemLocale(): string {
  try {
    const value: unknown = ipcRenderer.sendSync('app-locale:get-preferred-system-locale-sync');
    return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)
      ? value
      : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function exposeScreenshotPageElectronApi(): void {
  contextBridge.exposeInMainWorld('electronAPI', {
    platform: process.platform,
    preferredSystemLocale: readPreferredSystemLocale(),
    logToMain: (
      level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
      scope: string,
      msg: string,
    ): void => ipcRenderer.send('renderer:log', level, scope, msg),
    reportRendererError: (payload: RendererErrorReportInput): void =>
      ipcRenderer.send(RENDERER_ERROR_REPORT_CHANNEL, payload),
    appearanceSettings: createAppearanceSnapshotBridge(),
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
    authHasPersistedSessionHintSync: (): boolean =>
      ipcRenderer.sendSync('auth:has-persisted-session-hint-sync') === true,
  });
}

export function onPayload<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
