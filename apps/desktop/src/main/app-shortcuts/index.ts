import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import { BrowserWindow, ipcMain } from 'electron';
import { getUserDataDir } from '../userDataPath.js';
import path from 'node:path';
import { release } from 'node:os';

import { isLinuxX11Session } from '../linuxX11Session.js';
import type { PortableOverrideSettings } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { t } from '../i18n.desktop.js';
import { formatAppShortcutCombo, voiceInputShortcutToAppShortcutCombo, type AppShortcutId, type AppShortcutOverrides } from '../../shared/appShortcuts.js';
import {
  resolveWaylandVoicePreferredTrigger,
  type WaylandGlobalShortcutsConfigureResult,
} from '../../shared/waylandGlobalShortcuts.js';
import {
  waylandGlobalShortcutsService,
  type WaylandPortalShortcutSpec,
} from '../linux-wayland-shortcuts/WaylandGlobalShortcutsService.js';
import { voiceInputDataStore } from '../voice-input/VoiceInputDataStore.js';
import {
  AppShortcutStore,
  APP_SHORTCUTS_FILE_NAME,
  type AppShortcutOverrideRejection,
} from './AppShortcutStore.js';

const linuxX11 = isLinuxX11Session();

let storeSingleton: AppShortcutStore | null = null;
let ipcRegistered = false;
let globalFailures: AppShortcutId[] = [];
const globalFailuresBySource = new Map<string, readonly AppShortcutId[]>();

export function setGlobalShortcutRegistrationFailures(
  ids: readonly AppShortcutId[],
  source = 'region-screenshot',
): void {
  globalFailuresBySource.set(source, ids);
  const next = [...new Set([...globalFailuresBySource.values()].flat())].sort();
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
      getFilePath: () => path.join(getUserDataDir(), APP_SHORTCUTS_FILE_NAME),
      getVoiceShortcut: () => {
        const shortcut = voiceInputDataStore.getShortcut();
        return shortcut && voiceInputShortcutToAppShortcutCombo(shortcut);
      },
      platform: process.platform,
      linuxX11,
      osRelease: release(),
      onChanged: broadcastAppShortcutsChanged,
    });
  }
  return storeSingleton;
}

export const appShortcutsPortableSettings: PortableOverrideSettings = {
  readCustomized: () => getAppShortcutStore().portableSettings().readCustomized(),
  applyPatch: (...args) => getAppShortcutStore().portableSettings().applyPatch(...args),
};

export function registerAppShortcutIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  const store = getAppShortcutStore();
  waylandGlobalShortcutsService.subscribeStatus(() => {
    broadcastAppShortcutsChanged(store.getOverrides());
  });

  ipcMain.on('app-shortcuts:get', (event) => {
    event.returnValue = {
      overrides: store.getOverrides(),
      platform: process.platform,
      linuxX11,
      globalFailures: [...globalFailures],
      waylandGlobalShortcuts: waylandGlobalShortcutsService.getStatus(),
    };
  });

  ipcMain.handle(
    'app-shortcuts:configure-wayland-global',
    async (event): Promise<WaylandGlobalShortcutsConfigureResult> => {
      assertTrustedAppRendererEvent(event);
      const voiceShortcut = voiceInputDataStore.getSnapshot().settings.shortcut;
      const specs: WaylandPortalShortcutSpec[] = [
        {
          id: 'voice-input',
          description: t('settings.voiceInput.title'),
          preferredTrigger: resolveWaylandVoicePreferredTrigger(voiceShortcut),
        },
      ];
      return waylandGlobalShortcutsService.configureShortcuts(specs);
    },
  );

  ipcMain.handle('app-shortcuts:set-override', async (_event, id: unknown, combo: unknown) => {
    await runStoreMutation(() => store.editLocked(() => store.setOverride(id, combo)), id);
    return { overrides: store.getOverrides() };
  });

  ipcMain.handle('app-shortcuts:clear-override', async (_event, id: unknown) => {
    await runStoreMutation(() => store.editLocked(() => store.clearOverride(id)));
    return { overrides: store.getOverrides() };
  });

  ipcMain.handle('app-shortcuts:reset-all', async () => {
    await runStoreMutation(() => store.editLocked(() => store.resetAll()));
    return { overrides: store.getOverrides() };
  });

  ipcMain.on('app-shortcuts:set-recording', (event, active: unknown) => {
    setRecordingActive(active === true);
    if (active === true && !recordingResetHooked.has(event.sender)) {
      recordingResetHooked.add(event.sender);
      const reset = () => setRecordingActive(false);
      onceWebContentsEvent(event.sender, 'destroyed', reset);
      onceWebContentsEvent(event.sender, 'render-process-gone', reset);
    }
  });
}

async function runStoreMutation(mutation: () => Promise<AppShortcutOverrideRejection | null>, id?: unknown): Promise<void> {
  let rejection: AppShortcutOverrideRejection | null;
  try {
    rejection = await mutation();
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
  const waylandGlobalShortcuts = waylandGlobalShortcutsService.getStatus();
  BrowserWindow.getAllWindows().forEach((window) => {
    if (window.isDestroyed()) return;
    window.webContents.send('app-shortcuts:changed', {
      overrides,
      globalFailures: [...globalFailures],
      waylandGlobalShortcuts,
    });
  });
}
