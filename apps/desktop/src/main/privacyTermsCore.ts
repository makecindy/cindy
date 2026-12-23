import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';

export interface LegalTermsConsent {
  acceptedVersion: string | null;
}

const DEFAULTS: LegalTermsConsent = { acceptedVersion: null };

export function createTermsStore(settingsFilePath: () => string, log: Parameters<typeof createOverrideSettingsFile>[0]['log']) {
  return createOverrideSettingsFile<LegalTermsConsent>({
    filePath: settingsFilePath,
    defaults: DEFAULTS,
    normalize: (raw) => {
      if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
      const value = (raw as Record<string, unknown>).acceptedVersion;
      return {
        acceptedVersion: typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : null,
      };
    },
    log,
    label: 'legal-terms',
    maxBytes: 4096,
    preserveUnreadableFile: true,
  });
}
