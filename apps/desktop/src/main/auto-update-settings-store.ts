/**
 * auto-update-settings-store —— application update auto-apply settings.
 *
 * File: <userData>/auto-update-settings.json
 *
 * Defaults:
 *  - autoRelaunchOnIdle: false
 *
 * The app may still check and download updates automatically. This setting only
 * controls whether a downloaded update can be applied by relaunching the app
 * after the machine has been idle and no tasks are running.
 */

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

/** 只读偏好，不检查、下载、应用更新，也不探测系统空闲状态。 */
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
  /** Optional local-time window when idle auto-relaunch is allowed; `null` means anytime while idle. */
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

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
export const autoUpdatePortableSettings = portableOverrideSettings(store);
