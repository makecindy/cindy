import { app } from 'electron';
import path from 'node:path';
import { parseAutoUpdateWindow, type AutoUpdateWindow } from '@cindy/device-link';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './maker-host/settings-inspection.js';

const log = desktopMakerLogger.child('auto-update-settings-store');

function isSettingAutoUpdateWindow(value: unknown): boolean {
  return value === null || parseAutoUpdateWindow(value) !== null;
}

export function inspectAutoUpdateSettings() {
  return inspectSettingsFile({
    filePath: settingsFilePath,
    defaults: DEFAULTS,
    normalize,
    validate: (raw) =>
      validateOptionalSettingsFields(raw, {
        autoRelaunchOnIdle: isSettingBoolean,
        autoUpdateWindow: isSettingAutoUpdateWindow,
      }),
  });
}

export interface AutoUpdateSettings {
  autoRelaunchOnIdle: boolean;
  autoUpdateWindow: AutoUpdateWindow | null;
}

const DEFAULTS: AutoUpdateSettings = {
  autoRelaunchOnIdle: false,
  autoUpdateWindow: null,
};

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'auto-update-settings.json');
}

function normalize(raw: unknown): AutoUpdateSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  const autoUpdateWindow =
    r.autoUpdateWindow === null
      ? null
      : parseAutoUpdateWindow(r.autoUpdateWindow) ?? DEFAULTS.autoUpdateWindow;
  return {
    autoRelaunchOnIdle:
      typeof r.autoRelaunchOnIdle === 'boolean'
        ? r.autoRelaunchOnIdle
        : DEFAULTS.autoRelaunchOnIdle,
    autoUpdateWindow,
  };
}

const store = createOverrideSettingsFile<AutoUpdateSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'auto-update',
});

export function readAutoUpdateSettings(): AutoUpdateSettings {
  return store.read();
}

export function readAutoUpdateSettingsState(): OverrideSettingsState<AutoUpdateSettings> {
  return store.readState();
}

export function writeAutoUpdateSettings(patch: Partial<AutoUpdateSettings>): void {
  store.writePatch(patch);
  log.info('auto-update setting written', patch);
}

export function writeAutoRelaunchOnIdle(autoRelaunchOnIdle: boolean): void {
  writeAutoUpdateSettings({ autoRelaunchOnIdle });
}

export function resetAutoUpdateSettings(): AutoUpdateSettings {
  return store.reset();
}

export const __testing = { normalize };

export const autoUpdatePortableSettings = portableOverrideSettings(store);
