import { app } from 'electron';
import path from 'node:path';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { parseAutoUpdateWindow, type AutoUpdateWindow } from '@cindy/device-link';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './maker-host/settings-inspection.js';
import { parseScheduledRelaunch, type ScheduledRelaunchSetting } from '../shared/scheduledRelaunch.js';

const log = desktopMakerLogger.child('auto-update-settings-store');

function isSettingAutoUpdateWindow(value: unknown): boolean {
  return value === null || parseAutoUpdateWindow(value) !== null;
}

function isSettingScheduledRelaunch(value: unknown): boolean {
  return value === null || parseScheduledRelaunch(value) !== null;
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
        scheduledRelaunch: isSettingScheduledRelaunch,
      }),
  });
}

export interface AutoUpdateSettings {
  autoRelaunchOnIdle: boolean;
  autoUpdateWindow: AutoUpdateWindow | null;
  scheduledRelaunch: ScheduledRelaunchSetting | null;
}

const DEFAULTS: AutoUpdateSettings = {
  autoRelaunchOnIdle: false,
  autoUpdateWindow: null,
  scheduledRelaunch: null,
};

export const SCHEDULED_RELAUNCH_SETTING_KEY = 'scheduledRelaunch' satisfies keyof AutoUpdateSettings;
const IDLE_AUTO_UPDATE_KEYS: readonly string[] = ['autoRelaunchOnIdle', 'autoUpdateWindow'] satisfies Array<keyof AutoUpdateSettings>;

function settingsFilePath(): string {
  return path.join(resolveBusinessUserDataDir(app.getPath('userData')), 'auto-update-settings.json');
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
    scheduledRelaunch: parseScheduledRelaunch(r.scheduledRelaunch),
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

export function isIdleAutoUpdateCustomized(state: OverrideSettingsState<AutoUpdateSettings>): boolean {
  return state.customizedKeys.some((key) => IDLE_AUTO_UPDATE_KEYS.includes(key));
}

export function resetIdleAutoUpdateSettings(): void {
  writeAutoUpdateSettings({
    autoRelaunchOnIdle: DEFAULTS.autoRelaunchOnIdle,
    autoUpdateWindow: DEFAULTS.autoUpdateWindow,
  });
}

export const __testing = { normalize };

export const autoUpdatePortableSettings = portableOverrideSettings(store, {
  omitKeys: [SCHEDULED_RELAUNCH_SETTING_KEY],
});
