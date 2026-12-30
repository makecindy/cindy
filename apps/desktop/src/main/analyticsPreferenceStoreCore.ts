import { validateAdditionalSettingsOverrides } from '../shared/settingsEditableCatalog.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { inspectSettingsFile } from './maker-host/settings-inspection.js';

export const MAX_SETTINGS_BYTES = 64 * 1024;
const ANALYTICS_BOOLEAN_FIELDS = [
  'privacyConsentAccepted',
  'analyticsEnabled',
  'legacyConsentMigrationClosed',
] as const;

export function isValidAnalyticsSettingsObject(raw: unknown): raw is Readonly<Record<string, unknown>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return false;
  for (const field of ANALYTICS_BOOLEAN_FIELDS) {
    if (field in obj && typeof obj[field] !== 'boolean') return false;
  }
  return true;
}

export function inspectAnalyticsSettingsFile(filePath: () => string) {
  return inspectSettingsFile({
    filePath,
    defaults: DEFAULTS,
    normalize,
    maxBytes: MAX_SETTINGS_BYTES,
    validate: (raw) => {
      if (!isValidAnalyticsSettingsObject(raw)) throw new Error('Invalid setting');
    },
  });
}

export function readCompanyTokenReportingPreferenceFromFile(
  filePath: () => string,
  reportingBuild: () => boolean,
): boolean | null {
  if (!reportingBuild()) return false;
  const settings = inspectAnalyticsSettingsFile(filePath);
  return settings.status === 'ready' ? settings.value.analyticsEnabled : null;
}

export interface AnalyticsSettings {
  privacyConsentAccepted: boolean;
  analyticsEnabled: boolean;
  legacyConsentMigrationClosed: boolean;
}

export const DEFAULTS: AnalyticsSettings = {
  privacyConsentAccepted: false,
  analyticsEnabled: true,
  legacyConsentMigrationClosed: false,
};

export function normalize(raw: unknown): AnalyticsSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    privacyConsentAccepted:
      typeof r.privacyConsentAccepted === 'boolean'
        ? r.privacyConsentAccepted
        : DEFAULTS.privacyConsentAccepted,
    analyticsEnabled:
      typeof r.analyticsEnabled === 'boolean' ? r.analyticsEnabled : DEFAULTS.analyticsEnabled,
    legacyConsentMigrationClosed:
      typeof r.legacyConsentMigrationClosed === 'boolean'
        ? r.legacyConsentMigrationClosed
        : DEFAULTS.legacyConsentMigrationClosed,
  };
}

export const ANALYTICS_DEV_REPORTING_ENV = 'XDT_TAPDB_DEV';

export function isAnalyticsReportingBuild(packaged: boolean, env: Readonly<Record<string, string | undefined>>): boolean {
  return packaged === true || env[ANALYTICS_DEV_REPORTING_ENV] === '1';
}

export function analyticsConsentGranted(settings: Pick<AnalyticsSettings, 'privacyConsentAccepted' | 'analyticsEnabled'>): boolean {
  return settings.privacyConsentAccepted === true && settings.analyticsEnabled === true;
}

export function createAnalyticsPreferenceStore(settingsFilePath: () => string, log: Parameters<typeof createOverrideSettingsFile>[0]['log']) {
  return createOverrideSettingsFile<AnalyticsSettings>({
    preserveUnreadableFile: 'until-write',
    maxBytes: MAX_SETTINGS_BYTES,
    logReadErrorDetails: false,
    validateOverrides: raw => validateAdditionalSettingsOverrides('privacy', raw),
    filePath: settingsFilePath,
    defaults: DEFAULTS,
    normalize,
    log,
    label: 'analytics',
  });
}

export async function applyAnalyticsSetting(store: ReturnType<typeof createAnalyticsPreferenceStore>, readable: () => boolean,
  action: 'accept' | 'reset' | 'enable' | 'disable', check: () => void) {
  await store.updateAtomic(current => {
    check();
    if (action !== 'accept') return { analyticsEnabled: action === 'reset' ? DEFAULTS.analyticsEnabled : action === 'enable' };
    if (current.value.privacyConsentAccepted) return null;
    return readable() ? { privacyConsentAccepted: true }
      : { privacyConsentAccepted: true, analyticsEnabled: false };
  }, { preserveDefaults: action !== 'reset', assertWritable: check });
}
