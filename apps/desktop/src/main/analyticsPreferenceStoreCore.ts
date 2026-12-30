import { validateAdditionalSettingsOverrides } from '../shared/settingsEditableCatalog.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';

export const MAX_SETTINGS_BYTES = 64 * 1024;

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
