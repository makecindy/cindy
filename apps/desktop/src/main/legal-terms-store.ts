import { acceptLegalTerms } from './stage5LocalPreferencesCore.js';
import { app } from 'electron';
import path from 'node:path';
import { resolveAttachedServiceProfile } from './attachedClientDataCore.js';
import { recoveryFailure } from './handoverFailureCore.js';

import { LEGAL_TERMS_VERSION } from '../shared/legalTermsVersion';
import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import { createTermsStore } from './privacyTermsCore.js';
export type { LegalTermsConsent } from './privacyTermsCore.js';

const log = desktopMakerLogger.child('legal-terms-store');

function settingsFilePath(): string {
  return path.join(resolveAttachedServiceProfile(app.getPath('userData')), 'legal-terms-consent.json');
}

const store = createTermsStore(settingsFilePath, log);

let acceptedThisSession: string | null = null;

export function acknowledgeCurrentTerms(): void {
  acceptedThisSession = LEGAL_TERMS_VERSION;
}

export function readLegalTermsConsentStatus(): 'current' | 'outdated' | 'unknown' {
  settingsFilePath();
  if (acceptedThisSession === LEGAL_TERMS_VERSION) return 'current';
  store.invalidateIfChanged();
  const { acceptedVersion } = store.read();
  if (store.isUnreadable()) return 'unknown';
  return acceptedVersion === LEGAL_TERMS_VERSION ? 'current' : 'outdated';
}

export function acceptCurrentLegalTerms(check = () => {}): void {
  const target = settingsFilePath();
  const verifyTarget = () => {
    check();
    if (settingsFilePath() !== target) throw recoveryFailure('DIRECTORY');
  };
  acceptLegalTerms(LEGAL_TERMS_VERSION, {
    acceptSession: version => { acceptedThisSession = version; },
    alreadySaved: () => {
      store.invalidateIfChanged();
      return !store.isUnreadable() && store.read().acceptedVersion === LEGAL_TERMS_VERSION;
    },
    save: acceptedVersion => store.writePatch({ acceptedVersion }, undefined, verifyTarget),
    saved: () => log.info('legal terms accepted', { version: LEGAL_TERMS_VERSION }),
    persistFailed: error => {
      if (error instanceof Error && error.name === 'AdmissionError') throw error;
      log.warn('persist legal terms consent failed; treating as accepted for this session', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  }, verifyTarget);
}

export const __testing = {
  resetSession(): void {
    acceptedThisSession = null;
  },
};
