import { acceptLegalTerms } from './stage5LocalPreferencesCore.js';
import { app } from 'electron';
import path from 'node:path';
import { resolveAttachedServiceProfile } from './attachedClientDataCore.js';
import { recoveryFailure } from './handoverFailureCore.js';

import { LEGAL_TERMS_VERSION } from '../shared/legalTermsVersion';
import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';

const log = desktopMakerLogger.child('legal-terms-store');

export interface LegalTermsConsent {
  acceptedVersion: string | null;
}

const DEFAULTS: LegalTermsConsent = { acceptedVersion: null };

function settingsFilePath(): string {
  return path.join(resolveAttachedServiceProfile(app.getPath('userData')), 'legal-terms-consent.json');
}

const store = createOverrideSettingsFile<LegalTermsConsent>({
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

let acceptedThisSession: string | null = null;

export function readLegalTermsConsentStatus(): 'current' | 'outdated' | 'unknown' {
  settingsFilePath();
  if (acceptedThisSession === LEGAL_TERMS_VERSION) return 'current';
  store.invalidateIfChanged();
  const { acceptedVersion } = store.read();
  if (store.isUnreadable()) return 'unknown';
  return acceptedVersion === LEGAL_TERMS_VERSION ? 'current' : 'outdated';
}

export function hasSavedLegalTerms(version: string) {
  store.invalidateIfChanged();
  const value = store.read();
  return !store.isUnreadable() && value.acceptedVersion === version;
}

export function acceptCurrentLegalTerms(check = () => {}): void {
  saveCurrentLegalTerms(check);
}

export function saveCurrentLegalTerms(check: () => void): boolean {
  let persisted = true;
  const target = settingsFilePath();
  const verifyTarget = () => {
    check();
    if (settingsFilePath() !== target) throw recoveryFailure('DIRECTORY');
  };
  acceptLegalTerms(LEGAL_TERMS_VERSION, {
    acceptSession: version => { acceptedThisSession = version; },
    alreadySaved: () => hasSavedLegalTerms(LEGAL_TERMS_VERSION),
    save: acceptedVersion => store.writePatch({ acceptedVersion }, undefined, verifyTarget),
    saved: () => log.info('legal terms accepted', { version: LEGAL_TERMS_VERSION }),
    persistFailed: error => {
      persisted = false;
      if (error instanceof Error && error.name === 'AdmissionError') throw error;
      log.warn('persist legal terms consent failed; treating as accepted for this session', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  }, verifyTarget);
  return persisted;
}

export const __testing = {
  resetSession(): void {
    acceptedThisSession = null;
  },
};
