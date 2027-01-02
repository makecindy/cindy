import type { SharedWiringServices } from './services.js';
import { createConsentWriter } from '../../agent/wave4/privacyConsentCore.js';

export type PrivacyConsentServices = Pick<SharedWiringServices, 'profileDir' | 'taskWriteAdmission' | 'admission'> & {
  readonly onAnalyticsPreferenceChanged?: (personalAnalyticsAllowed: boolean, explicitEnabled?: boolean) => void;
};

export function wirePrivacyConsent(services: PrivacyConsentServices) {
  return { privacyConsent: createConsentWriter(services) };
}
