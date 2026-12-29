import { validateOptionalSettingsFields } from './maker-host/settings-inspection.js';
import { inspectSettingsJson } from './maker-host/inspect-settings-json.js';

import { ANDROID_DEFAULTS as DEFAULTS, normalizeAndroidSettings as normalize, normalizeNullableString, type AndroidAutomationSettings } from './savedSettingsProjections.js';
import { app } from 'electron';
import path from 'node:path';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

const log = desktopMakerLogger.child('android-automation-settings-store');

export type { AndroidAutomationSettings } from './savedSettingsProjections.js';

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'android-automation-settings.json');
}

const store = createOverrideSettingsFile<AndroidAutomationSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'android-automation',
});

export function inspectAndroidAutomationSettings(root: string) {
  return inspectSettingsJson(path.join(root, 'android-automation-settings.json'), raw => {
    const nullableString = (value: unknown) => value === null || typeof value === 'string';
    validateOptionalSettingsFields(raw, { defaultDeviceSerial: nullableString, adbPathOverride: nullableString });
    return normalize(raw);
  });
}

export function readAndroidAutomationSettings(): AndroidAutomationSettings {
  return store.read();
}

export function readAndroidAutomationSettingsState(): OverrideSettingsState<AndroidAutomationSettings> {
  return store.readState();
}

export function writeAndroidDefaultDeviceSerial(serial: string | null): AndroidAutomationSettings {
  store.writePatch({ defaultDeviceSerial: normalizeNullableString(serial) });
  return store.read();
}

export function writeAndroidAdbPathOverride(adbPath: string | null): AndroidAutomationSettings {
  store.writePatch({ adbPathOverride: normalizeNullableString(adbPath) });
  return store.read();
}

export function resetAndroidAutomationSettings(): AndroidAutomationSettings {
  return store.reset();
}

export const __testing = { normalize, DEFAULTS };

export function updateAndroidSetting(field: keyof AndroidAutomationSettings, value: string | null, assertWritable: () => void) {
  return store.updateAtomic(() => ({ [field]: normalizeNullableString(value) }), { assertWritable });
}
