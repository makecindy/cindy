import { acceptLegalTerms } from './stage5LocalPreferencesCore.js';
import { app } from 'electron';
import path from 'node:path';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';

import { LEGAL_TERMS_VERSION } from '../shared/legalTermsVersion';
import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';

const log = desktopMakerLogger.child('legal-terms-store');

export interface LegalTermsConsent {
  acceptedVersion: string | null;
}

const DEFAULTS: LegalTermsConsent = { acceptedVersion: null };

const store = createOverrideSettingsFile<LegalTermsConsent>({
  filePath: () => path.join(resolveBusinessUserDataDir(app.getPath('userData')), 'legal-terms-consent.json'),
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

let acceptedThisSession: string | null = null;

export function readLegalTermsConsentStatus(): 'current' | 'outdated' | 'unknown' {
  if (acceptedThisSession === LEGAL_TERMS_VERSION) return 'current';
  const { acceptedVersion } = store.read();
  if (store.isUnreadable()) return 'unknown';
  return acceptedVersion === LEGAL_TERMS_VERSION ? 'current' : 'outdated';
}

export function acceptCurrentLegalTerms(check = () => {}): void {
  acceptLegalTerms(LEGAL_TERMS_VERSION, {
    acceptSession: version => { acceptedThisSession = version; },
    alreadySaved: () => !store.isUnreadable() && store.read().acceptedVersion === LEGAL_TERMS_VERSION,
    save: acceptedVersion => store.writePatch({ acceptedVersion }),
    saved: () => log.info('legal terms accepted', { version: LEGAL_TERMS_VERSION }),
    persistFailed: error => log.warn('persist legal terms consent failed; treating as accepted for this session', {
      error: error instanceof Error ? error.message : String(error),
    }),
  }, check);
}

export const __testing = {
  resetSession(): void {
    acceptedThisSession = null;
  },
};
