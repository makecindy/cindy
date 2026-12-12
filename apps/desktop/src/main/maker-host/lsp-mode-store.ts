import { app } from 'electron';
import { createLspPreferences } from '../stage5LocalPreferencesCore.js';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile, portableOverrideSettings } from './override-settings-file.js';
import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';

const log = desktopMakerLogger.child('lsp-mode-store');

export interface LspModeSettings {
  enabled: boolean;
}

const DEFAULTS: LspModeSettings = {
  enabled: false,
};

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'lsp-mode-settings.json');
}

function normalize(raw: unknown): LspModeSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled,
  };
}

const preferences = createLspPreferences(settingsFilePath, log);
export function readLspModeSettings(): LspModeSettings {
  return preferences.read(() => {});
}

export function writeLspModeEnabled(enabled: boolean, check = () => {}): void {
  preferences.write(enabled, check);
}

export function inspectLspModeSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize, savedSource: 'unknown',
    validate: (raw) => validateOptionalSettingsFields(raw, { enabled: isSettingBoolean }),
  });
}
const cloudStore = createOverrideSettingsFile<LspModeSettings>({
  filePath: settingsFilePath, defaults: DEFAULTS, normalize, log, label: 'lsp-mode',
  preserveUnreadableFile: true,
  validateOverrides: raw => validateOptionalSettingsFields(raw, { enabled: isSettingBoolean }),
});
cloudStore.onChanged(preferences.invalidate);
export function getLspSettingsStore() { return cloudStore; }

export const lspModePortableSettings = portableOverrideSettings(cloudStore);
