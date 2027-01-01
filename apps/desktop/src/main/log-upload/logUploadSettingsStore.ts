import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';

import { app } from 'electron';
import path from 'node:path';
import { resolveAttachedServiceProfile } from '../attachedClientDataCore.js';

import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

import { inspectSettingsFile } from '../maker-host/settings-inspection.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import {
  readAutoDiagnosticsDefault,
  resolveEffectiveAutoDiagnostics,
  type AutoDiagnosticsDefault,
} from './autoDiagnosticsDefault';

const log = desktopMakerLogger.child('log-upload-settings');
const MAX_SETTINGS_BYTES = 64 * 1024;

export function inspectLogUploadSettings(displayDefault?: AutoDiagnosticsDefault) {
  const result = inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => {
      if (classifyProbe(JSON.stringify(raw)) !== 'valid') throw new Error('Invalid setting');
    },
  });
  if (result.status !== 'ready') return result;
  const customized = result.sources.crashAutoUploadEnabled === 'override';
  let channelDefault: AutoDiagnosticsDefault;
  try {
    channelDefault = customized ? { enabled: false, source: 'stable' } : displayDefault ?? readAutoDiagnosticsDefault();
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
    const bytes = readBoundedFileNoFollowSync(settingsFilePath(), MAX_SETTINGS_BYTES);
    return bytes === null ? 'invalid' : classifyProbe(bytes.toString('utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'invalid';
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
  store.invalidateIfChanged();
  return store.read();
}

export function isCrashAutoUploadEnabled(
  channelDefault: AutoDiagnosticsDefault | (() => AutoDiagnosticsDefault) = readAutoDiagnosticsDefault,
): boolean {
  probeRecordOnce();
  store.invalidateIfChanged();
  const state = store.readState();
  const customized = state.customizedKeys.includes('crashAutoUploadEnabled');
  if (customized) return state.value.crashAutoUploadEnabled;
  return resolveEffectiveAutoDiagnostics({
    customized,
    storedEnabled: state.value.crashAutoUploadEnabled,
    channelDefault: typeof channelDefault === 'function' ? channelDefault() : channelDefault,
  });
}

export function isCrashAutoUploadCustomized(): boolean {
  probeRecordOnce();
  store.invalidateIfChanged();
  return store.readState().customizedKeys.includes('crashAutoUploadEnabled');
}

export function setCrashAutoUploadEnabled(enabled: boolean): LogUploadSettings {
  probeRecordOnce();
  store.writePatch({ crashAutoUploadEnabled: enabled }, { preserveDefaults: true });
  recordProbe = store.readState().isCustomized ? 'valid' : 'none';
  return store.read();
}

export function clearCrashAutoUploadOverride(): LogUploadSettings {
  probeRecordOnce();
  store.writePatch({ crashAutoUploadEnabled: DEFAULTS.crashAutoUploadEnabled });
  recordProbe = store.readState().isCustomized ? 'valid' : 'none';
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
