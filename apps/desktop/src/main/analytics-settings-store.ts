import {
  ANALYTICS_DEV_REPORTING_ENV, analyticsConsentGranted, applyAnalyticsSetting, createAnalyticsPreferenceStore, DEFAULTS,
  isAnalyticsReportingBuild, MAX_SETTINGS_BYTES, normalize, type AnalyticsSettings,
} from './analyticsPreferenceStoreCore.js';
export type { AnalyticsSettings } from './analyticsPreferenceStoreCore.js';

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { resolveAttachedServiceProfile } from './attachedClientDataCore.js';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

import { inspectSettingsFile } from './maker-host/settings-inspection.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const log = desktopMakerLogger.child('analytics-settings-store');

export function inspectAnalyticsSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize, maxBytes: MAX_SETTINGS_BYTES,
    validate: (raw) => {
      if (classifyAnalyticsContent(JSON.stringify(raw)) !== 'valid') throw new Error('Invalid setting');
    },
  });
}

function settingsFilePath(): string {
  return path.join(resolveAttachedServiceProfile(app.getPath('userData')), 'analytics-settings.json');
}

const store = createAnalyticsPreferenceStore(settingsFilePath, log);

type RecordProbe = 'none' | 'valid' | 'invalid';
let recordProbe: RecordProbe | null = null;
let lastRefreshInvalid = false;

const BOOLEAN_FIELDS = [
  'privacyConsentAccepted',
  'analyticsEnabled',
  'legacyConsentMigrationClosed',
] as const;

function parseAnalyticsRecord(fileContent: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContent);
  } catch {
    return null;
  }
  return analyticsRecord(parsed);
}

function analyticsRecord(raw: unknown): Readonly<Record<string, unknown>> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return null;
  for (const field of BOOLEAN_FIELDS) {
    if (field in obj && typeof obj[field] !== 'boolean') return null;
  }
  return obj;
}

function classifyAnalyticsContent(fileContent: string | null): RecordProbe {
  if (fileContent === null) return 'none';
  return parseAnalyticsRecord(fileContent) ? 'valid' : 'invalid';
}

export async function readAnalyticsConsentFromDisk(): Promise<boolean | null> {
  try {
    const content = await fs.promises.readFile(settingsFilePath(), 'utf-8');
    if (recordProbe === 'invalid') return null;
    const record = parseAnalyticsRecord(content);
    return record ? record.privacyConsentAccepted === true : null;
  } catch (error) {
    if (recordProbe === 'invalid') return null;
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : null;
  }
}

function probeSettingsFileNow(): RecordProbe {
  try {
    const bytes = readBoundedFileNoFollowSync(settingsFilePath(), MAX_SETTINGS_BYTES);
    return bytes === null ? 'invalid' : classifyAnalyticsContent(bytes.toString('utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'invalid';
  }
}

function probeRecordOnce(): RecordProbe {
  if (recordProbe !== null) return recordProbe;
  const probed = probeSettingsFileNow();
  recordProbe = probed;
  if (probed !== 'none') {
    log.info('analytics settings record probed', { probe: probed });
  }
  return probed;
}

function refreshProbeAfterWrite(): void {
  recordProbe = store.readState().isCustomized ? 'valid' : 'none';
  lastRefreshInvalid = false;
}

export function isAnalyticsConsentRecordReadable(): boolean {
  if (probeRecordOnce() === 'invalid') return false;
  return probeSettingsFileNow() !== 'invalid';
}

export function readAnalyticsSettings(): AnalyticsSettings {
  probeRecordOnce();
  return store.read();
}

export function refreshAnalyticsSettingsFromDisk(): void {
  probeRecordOnce();
  lastRefreshInvalid = probeSettingsFileNow() === 'invalid';
  store.invalidateIfChanged();
}

export function acknowledgeConsent(): void {
  store.invalidateIfChanged();
  recordProbe = probeSettingsFileNow();
  lastRefreshInvalid = recordProbe === 'invalid';
  if (recordProbe !== 'valid' || !store.read().privacyConsentAccepted) throw new Error('Consent receipt unavailable');
}

export function readAnalyticsSettingsState(): OverrideSettingsState<AnalyticsSettings> {
  probeRecordOnce();
  return store.readState();
}

const DEV_REPORTING_ENV = ANALYTICS_DEV_REPORTING_ENV;

let buildGateLogged = false;

export function isReportingBuild(): boolean {
  if (app.isPackaged === true) return true;
  const devOptIn = isAnalyticsReportingBuild(false, process.env);
  if (!buildGateLogged) {
    buildGateLogged = true;
    log.info('analytics build gate evaluated', { packaged: false, devOptIn });
  }
  return devOptIn;
}

export function isAnalyticsAllowed(): boolean {
  if (probeRecordOnce() === 'invalid' || lastRefreshInvalid) return false;
  if (!isReportingBuild()) return false;
  return analyticsConsentGranted(store.read());
}

export function isAnalyticsAllowedInMemory(): boolean {
  if (recordProbe !== 'valid' || lastRefreshInvalid || !isReportingBuild()) return false;
  const record = analyticsRecord(store.readCachedOverrides());
  return record?.privacyConsentAccepted === true && (record.analyticsEnabled ?? DEFAULTS.analyticsEnabled) === true;
}

export function readCompanyTokenReportingPreference(): boolean | null {
  if (!isReportingBuild()) return false;
  const settings = inspectAnalyticsSettings();
  return settings.status === 'ready' ? settings.value.analyticsEnabled : null;
}

export function acceptPrivacyConsent(): AnalyticsSettings {
  refreshAnalyticsSettingsFromDisk();
  const current = store.read();
  if (current.privacyConsentAccepted) return current;
  const patch = isAnalyticsConsentRecordReadable()
    ? { privacyConsentAccepted: true }
    : { privacyConsentAccepted: true, analyticsEnabled: false };
  store.writePatch(patch);
  refreshProbeAfterWrite();
  log.info('privacy consent accepted');
  return store.read();
}

export function setAnalyticsEnabled(analyticsEnabled: boolean): AnalyticsSettings {
  probeRecordOnce();
  store.writePatch({ analyticsEnabled }, { preserveDefaults: true });
  refreshProbeAfterWrite();
  log.info('analytics setting written', { analyticsEnabled });
  return store.read();
}

export function migrateExistingLoginAsConsented(isSignedIn: boolean): boolean {
  if (!isSignedIn) return false;
  if (probeRecordOnce() !== 'none' || probeSettingsFileNow() !== 'none') return false;
  const state = store.readState();
  if (state.isCustomized) return false;
  if (state.value.legacyConsentMigrationClosed) return false;
  store.writePatch({ privacyConsentAccepted: true });
  refreshProbeAfterWrite();
  log.info('existing signed-in user migrated as consented');
  return true;
}

export function closeLegacyConsentMigration(): boolean {
  if (!isAnalyticsConsentRecordReadable()) return false;
  store.invalidateIfChanged();
  const current = store.read();
  if (current.legacyConsentMigrationClosed) return false;
  store.writePatch({ legacyConsentMigrationClosed: true });
  refreshProbeAfterWrite();
  log.info('legacy consent migration window closed for this machine');
  return true;
}

export function isAnalyticsEnabledCustomized(): boolean {
  probeRecordOnce();
  return store.readState().customizedKeys.includes('analyticsEnabled');
}

export function clearAnalyticsEnabledOverride(): AnalyticsSettings {
  probeRecordOnce();
  store.writePatch({ analyticsEnabled: DEFAULTS.analyticsEnabled });
  refreshProbeAfterWrite();
  log.info('analytics enabled override cleared');
  return store.read();
}

export function resetAnalyticsSettings(): AnalyticsSettings {
  const value = store.reset();
  recordProbe = 'none';
  lastRefreshInvalid = false;
  return value;
}

export const __testing = {
  normalize,
  DEFAULTS,
  isReportingBuild,
  DEV_REPORTING_ENV,
  classifyAnalyticsContent,
  resetProbe(): void {
    recordProbe = null;
    lastRefreshInvalid = false;
  },
  probe: () => recordProbe,
};

export function getAnalyticsSettingsStore() { return store; }

export async function applyHandedOffSetting(action: 'accept' | 'reset' | 'enable' | 'disable', check: () => void) {
  await applyAnalyticsSetting(store, isAnalyticsConsentRecordReadable, action, check);
  refreshProbeAfterWrite();
}
