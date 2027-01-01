import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';

import { app } from 'electron';
import fs from 'node:fs';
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

export function inspectLogUploadSettings() {
  const result = inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => {
      if (classifyProbe(JSON.stringify(raw)) !== 'valid') throw new Error('Invalid setting');
    },
  });
  if (result.status !== 'ready') return result;
  const customized = result.sources.crashAutoUploadEnabled === 'override';
  let channelDefault: AutoDiagnosticsDefault;
  try {
    channelDefault = customized ? { enabled: false, source: 'stable' } : readAutoDiagnosticsDefault();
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

type RecordProbe = 'none' | 'valid' | 'invalid' | 'unavailable';
type ProbeResult = { probe: RecordProbe; enabled?: boolean };
let recordProbe: RecordProbe | null = null;
store.onChanged(() => { recordProbe = null; });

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

function probeSettingsFile(): ProbeResult {
  const file = settingsFilePath();
  let seen = recordProbe === 'valid';
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { probe: 'none' };
    seen = true;
    const bytes = readBoundedFileNoFollowSync(file, MAX_SETTINGS_BYTES);
    if (bytes === null) return probeUnreadFile(file, seen);
    const content = bytes.toString('utf8');
    const probe = classifyProbe(content);
    if (probe !== 'valid') return { probe };
    return { probe, enabled: (JSON.parse(content) as Partial<LogUploadSettings>).crashAutoUploadEnabled };
  } catch {
    return probeUnreadFile(file, seen);
  }
}

function probeUnreadFile(file: string, seen: boolean): ProbeResult {
  try {
    const entry = fs.lstatSync(file);
    return { probe: entry.isFile() && entry.size <= MAX_SETTINGS_BYTES ? 'unavailable' : 'invalid' };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { probe: missing && !seen ? 'none' : 'unavailable' };
  }
}

function readRecord(): { enabled?: boolean } | null {
  if (recordProbe === 'invalid') return null;
  const { probe, enabled } = probeSettingsFile();
  if (probe === 'none' && recordProbe === 'unavailable') return null;
  const next = probe === 'invalid' && recordProbe !== null ? 'unavailable' : probe;
  if (next !== recordProbe && next !== 'none') {
    log.info('log-upload settings record probed', { probe: next });
  }
  recordProbe = next;
  return probe === 'none' || probe === 'valid' ? { enabled } : null;
}

export function refreshLogUploadSettingsFromDisk(): void {
  store.invalidateIfChanged();
}

export function readLogUploadSettings(): LogUploadSettings {
  store.invalidateIfChanged();
  return store.read();
}

export function isCrashAutoUploadEnabled(
  channelDefault: AutoDiagnosticsDefault | (() => AutoDiagnosticsDefault) = readAutoDiagnosticsDefault,
): boolean {
  const record = readRecord();
  if (!record) throw new Error('log-upload settings record is present but unreadable');
  return resolveRecordEnabled(record, channelDefault);
}

export function readCrashAutoUploadDisplayState(
  channelDefault: AutoDiagnosticsDefault,
): { enabled: boolean; customized: boolean } {
  const record = readRecord();
  if (!record) return { enabled: false, customized: false };
  return { enabled: resolveRecordEnabled(record, channelDefault), customized: record.enabled !== undefined };
}

function resolveRecordEnabled(
  record: { enabled?: boolean },
  channelDefault: AutoDiagnosticsDefault | (() => AutoDiagnosticsDefault),
): boolean {
  if (record.enabled !== undefined) return record.enabled;
  return resolveEffectiveAutoDiagnostics({
    customized: false,
    storedEnabled: DEFAULTS.crashAutoUploadEnabled,
    channelDefault: typeof channelDefault === 'function' ? channelDefault() : channelDefault,
  });
}

function writeProbed(write: () => void): void {
  if (recordProbe === null) readRecord();
  try {
    write();
  } catch (error) {
    readRecord();
    throw error;
  }
}

export function setCrashAutoUploadEnabled(enabled: boolean): LogUploadSettings {
  writeProbed(() => store.writePatch({ crashAutoUploadEnabled: enabled }, { preserveDefaults: true }));
  recordProbe = store.readState().isCustomized ? 'valid' : 'none';
  return store.read();
}

export function clearCrashAutoUploadOverride(): LogUploadSettings {
  writeProbed(() => store.writePatch({ crashAutoUploadEnabled: DEFAULTS.crashAutoUploadEnabled }));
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
