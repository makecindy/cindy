import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

import { inspectSettingsFile } from '../maker-host/settings-inspection.js';

const log = desktopMakerLogger.child('log-upload-settings');

export function inspectLogUploadSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => {
      if (classifyProbe(JSON.stringify(raw)) !== 'valid') throw new Error('Invalid setting');
    },
  });
}

export interface LogUploadSettings {
  crashAutoUploadEnabled: boolean;
}

const DEFAULTS: LogUploadSettings = {
  crashAutoUploadEnabled: false,
};

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'log-upload-settings.json');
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
  validateOverrides: raw => validateAdditionalSettingsOverrides('diagnostics', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'log-upload',
});

type RecordProbe = 'none' | 'valid' | 'invalid';
let recordProbe: RecordProbe | null = null;

function classifyProbe(fileContent: string | null): RecordProbe {
  if (fileContent === null) return 'none';
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContent);
  } catch {
    return 'invalid';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'invalid';
  const obj = parsed as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return 'invalid';
  if ('crashAutoUploadEnabled' in obj && typeof obj.crashAutoUploadEnabled !== 'boolean') {
    return 'invalid';
  }
  return 'valid';
}

function probeSettingsFile(): RecordProbe {
  try {
    const file = settingsFilePath();
    if (!fs.existsSync(file)) return 'none';
    return classifyProbe(fs.readFileSync(file, 'utf-8'));
  } catch {
    return 'invalid';
  }
}

function probeRecordOnce(): RecordProbe {
  if (recordProbe !== null) return recordProbe;
  recordProbe = probeSettingsFile();
  if (recordProbe !== 'none') {
    log.info('log-upload settings record probed', { probe: recordProbe });
  }
  return recordProbe;
}

export function refreshLogUploadSettingsFromDisk(): void {
  probeRecordOnce();
  store.invalidateIfChanged();
}

export function isLogUploadSettingsReadable(): boolean {
  if (recordProbe === 'invalid') return false;
  return probeSettingsFile() !== 'invalid';
}

export function readLogUploadSettings(): LogUploadSettings {
  probeRecordOnce();
  return store.read();
}

export function isCrashAutoUploadEnabled(): boolean {
  probeRecordOnce();
  return store.read().crashAutoUploadEnabled;
}

export function isCrashAutoUploadCustomized(): boolean {
  probeRecordOnce();
  return store.readState().customizedKeys.includes('crashAutoUploadEnabled');
}

export function setCrashAutoUploadEnabled(enabled: boolean): LogUploadSettings {
  probeRecordOnce();
  store.writePatch({ crashAutoUploadEnabled: enabled }, { preserveDefaults: true });
  recordProbe = 'valid';
  return store.read();
}

export function clearCrashAutoUploadOverride(): LogUploadSettings {
  probeRecordOnce();
  store.writePatch({ crashAutoUploadEnabled: DEFAULTS.crashAutoUploadEnabled });
  recordProbe = 'valid';
  return store.read();
}

export const __testing = {
  DEFAULTS,
  normalize,
  settingsFilePath,
  classifyProbe,
  resetProbe: (): void => {
    recordProbe = null;
  },
};

export function getLogUploadSettingsStore() { return store; }
