import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';

import { app } from 'electron';
import path from 'node:path';
import { resolveAttachedServiceProfile } from '../attachedClientDataCore.js';

import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import {
  readAutoDiagnosticsDefault,
  resolveEffectiveAutoDiagnostics,
  type AutoDiagnosticsDefault,
} from './autoDiagnosticsDefault';

const log = desktopMakerLogger.child('log-upload-settings');
const MAX_SETTINGS_BYTES = 64 * 1024;

export function inspectLogUploadSettings(displayDefault?: AutoDiagnosticsDefault) {
  const result = inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    maxBytes: MAX_SETTINGS_BYTES,
    validate: (raw) => {
      if (Object.keys(raw).length === 0) throw new Error('Invalid setting');
      validateOptionalSettingsFields(raw, { crashAutoUploadEnabled: isSettingBoolean });
    },
  });
  if (result.status !== 'ready') return result;
  const customized = result.sources.crashAutoUploadEnabled === 'override';
  let channelDefault: AutoDiagnosticsDefault;
  try {
    channelDefault = displayDefault ?? (customized ? { enabled: false, source: 'stable' } : readAutoDiagnosticsDefault());
  } catch {
    return { status: 'unreadable' as const };
  }
  const crashAutoUploadEnabled = resolveEffectiveAutoDiagnostics({
    customized,
    storedEnabled: result.value.crashAutoUploadEnabled,
    channelDefault,
  });
  return { ...result, value: { ...result.value, crashAutoUploadEnabled } };
}

export interface LogUploadSettings {
  crashAutoUploadEnabled: boolean;
}

const DEFAULTS: LogUploadSettings = {
  crashAutoUploadEnabled: false,
};

function settingsFilePath(): string {
  return path.join(resolveAttachedServiceProfile(app.getPath('userData')), 'log-upload-settings.json');
}

function normalize(raw: unknown): LogUploadSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    crashAutoUploadEnabled:
      typeof r.crashAutoUploadEnabled === 'boolean'
        ? r.crashAutoUploadEnabled
        : DEFAULTS.crashAutoUploadEnabled,
  };
}

const store = createOverrideSettingsFile<LogUploadSettings>({
  preserveUnreadableFile: 'until-write',
  maxBytes: MAX_SETTINGS_BYTES,
  validateOverrides: raw => validateAdditionalSettingsOverrides('diagnostics', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'log-upload',
});

export function isCrashAutoUploadEnabled(): boolean {
  const settings = inspectLogUploadSettings();
  if (settings.status !== 'ready') throw new Error('log-upload settings are unreadable');
  return settings.value.crashAutoUploadEnabled;
}

export function setCrashAutoUploadEnabled(enabled: boolean): LogUploadSettings {
  store.writePatch({ crashAutoUploadEnabled: enabled }, { preserveDefaults: true });
  return store.read();
}

export function clearCrashAutoUploadOverride(): LogUploadSettings {
  store.writePatch({ crashAutoUploadEnabled: DEFAULTS.crashAutoUploadEnabled });
  return store.read();
}

export function getLogUploadSettingsStore() { return store; }
