import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';

import { isLinuxX11Session } from '../linuxX11Session.js';
import type { PortableOverrideSettings } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { formatAppShortcutCombo, type AppShortcutId, type AppShortcutOverrides } from '../../shared/appShortcuts.js';
import {
  AppShortcutStore,
  APP_SHORTCUTS_FILE_NAME,
  type AppShortcutOverrideRejection,
} from './AppShortcutStore.js';

const linuxX11 = isLinuxX11Session();

let storeSingleton: AppShortcutStore | null = null;
let ipcRegistered = false;
let globalFailures: AppShortcutId[] = [];

export function setGlobalShortcutRegistrationFailures(ids: readonly AppShortcutId[]): void {
  const next = [...new Set(ids)].sort();
  if (next.length === globalFailures.length && next.every((id, i) => id === globalFailures[i])) {
    return;
  }
  globalFailures = next;
  broadcastAppShortcutsChanged(getAppShortcutStore().getOverrides());
}

let recordingActive = false;
const recordingListeners = new Set<(active: boolean) => void>();

export function isAppShortcutRecordingActive(): boolean {
  return recordingActive;
}

export function subscribeAppShortcutRecording(listener: (active: boolean) => void): () => void {
  recordingListeners.add(listener);
  return () => recordingListeners.delete(listener);
}

function setRecordingActive(active: boolean): void {
  if (recordingActive === active) return;
  recordingActive = active;
  recordingListeners.forEach((listener) => listener(active));
}

export function getAppShortcutStore(): AppShortcutStore {
  if (!storeSingleton) {
    storeSingleton = new AppShortcutStore({
      getFilePath: () => path.join(app.getPath('userData'), APP_SHORTCUTS_FILE_NAME),
      platform: process.platform,
      linuxX11,
      onChanged: broadcastAppShortcutsChanged,
    });
  }
  return storeSingleton;
}

export const appShortcutsPortableSettings: PortableOverrideSettings = {
  readCustomized: () => getAppShortcutStore().portableSettings().readCustomized(),
  applyPatch: (select) => getAppShortcutStore().portableSettings().applyPatch(select),
};

export function registerAppShortcutIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  const store = getAppShortcutStore();

  ipcMain.on('app-shortcuts:get', (event) => {
    event.returnValue = {
      overrides: store.getOverrides(),
      platform: process.platform,
      linuxX11,
      globalFailures: [...globalFailures],
    };
  });

  ipcMain.handle('app-shortcuts:set-override', (_event, id: unknown, combo: unknown) => {
    runStoreMutation(() => store.setOverride(id, combo), id);
    return { overrides: store.getOverrides() };
  });

  ipcMain.handle('app-shortcuts:clear-override', (_event, id: unknown) => {
    runStoreMutation(() => store.clearOverride(id));
    return { overrides: store.getOverrides() };
  });

  ipcMain.handle('app-shortcuts:reset-all', () => {
    runStoreMutation(() => store.resetAll());
    return { overrides: store.getOverrides() };
  });

  ipcMain.on('app-shortcuts:set-recording', (event, active: unknown) => {
    setRecordingActive(active === true);
    if (active === true && !recordingResetHooked.has(event.sender)) {
      recordingResetHooked.add(event.sender);
      const reset = () => setRecordingActive(false);
      event.sender.once('destroyed', reset);
      event.sender.once('render-process-gone', reset);
    }
  });
}

function runStoreMutation(mutation: () => AppShortcutOverrideRejection | null, id?: unknown): void {
  let rejection: AppShortcutOverrideRejection | null;
  try {
    rejection = mutation();
  } catch (error) {
    throwIpcError(
      'APP_SHORTCUTS_WRITE_FAILED',
      `failed to save app shortcut overrides: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!rejection) return;
  if (typeof rejection === 'object') {
    throwIpcError('APP_SHORTCUT_UNAVAILABLE', formatAppShortcutCombo(rejection.unavailable, process.platform));
  }
  throwIpcError('INVALID_PARAMS', rejectionMessage(rejection, id));
}

const recordingResetHooked = new WeakSet<Electron.WebContents>();

function rejectionMessage(rejection: Extract<AppShortcutOverrideRejection, string>, id: unknown): string {
  switch (rejection) {
    case 'unknown-id':
      return `unknown app shortcut id: ${String(id)}`;
    case 'not-rebindable':
      return `app shortcut is not rebindable: ${String(id)}`;
    case 'platform-unavailable':
      return `app shortcut not available on this platform: ${String(id)}`;
    case 'invalid-combo':
      return 'invalid shortcut combo';
    case 'not-bindable':
      return 'shortcut combo not bindable (bare keys limited to F1-F24 / Shift+non-printable)';
    case 'system-reserved':
      return 'shortcut combo is reserved by the operating system';
    case 'menu-inexpressible':
      return 'shortcut combo cannot be expressed as a menu accelerator on macOS';
    case 'global-unusable':
      return 'shortcut combo cannot be used as a system-wide shortcut';
    case 'conflict':
      return 'shortcut combo conflicts with another shortcut in an overlapping scope';
  }
}

function broadcastAppShortcutsChanged(overrides: AppShortcutOverrides): void {
  BrowserWindow.getAllWindows().forEach((window) => {
    if (window.isDestroyed()) return;
    window.webContents.send('app-shortcuts:changed', {
      overrides,
      globalFailures: [...globalFailures],
    });
  });
}
