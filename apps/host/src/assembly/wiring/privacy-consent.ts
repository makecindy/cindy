import type { SharedWiringServices } from './services.js';
import { createConsentWriter } from '../../agent/wave4/privacyConsentCore.js';

export type PrivacyConsentServices = Pick<SharedWiringServices, 'profileDir' | 'taskWriteAdmission' | 'admission'>;

export function wirePrivacyConsent(services: PrivacyConsentServices) {
  return { privacyConsent: createConsentWriter(services) };
}
