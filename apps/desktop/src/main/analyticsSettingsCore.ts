import type { AnalyticsSettingsPayload } from '../shared/analyticsSettings.js';

export type AnalyticsAction = 'accept' | 'reset' | boolean;

export function createAnalyticsSettingsWriter(ports: {
  persist(write: () => void, context: string): void;
  revoke(): void;
  set(enabled: boolean): void;
  reset(): void;
  acceptPrivacy(): void;
  acceptTerms(): void;
  apply(enabled?: boolean): void;
  read(): AnalyticsSettingsPayload;
}) {
  return (action: AnalyticsAction): AnalyticsSettingsPayload => {
    if (typeof action === 'boolean') {
      if (!action) ports.persist(ports.revoke, 'clear token reporting grants failed');
      ports.persist(() => ports.set(action), 'write analytics setting failed');
    } else if (action === 'reset') {
      ports.persist(ports.reset, 'clear analytics enabled override failed');
    } else {
      ports.persist(ports.acceptPrivacy, 'record privacy consent failed');
      ports.persist(ports.acceptTerms, 'record legal terms consent failed');
    }
    ports.apply(typeof action === 'boolean' ? action : undefined);
    return ports.read();
  };
}

export function projectAnalyticsSettings(value: Pick<AnalyticsSettingsPayload, 'privacyConsentAccepted' | 'analyticsEnabled'>,
  customized: boolean, allowed: boolean, terms: () => string, warn: (error: unknown) => void): AnalyticsSettingsPayload {
  let legalTermsUpdateRequired = false;
  if (value.privacyConsentAccepted) {
    try {
      legalTermsUpdateRequired = terms() === 'outdated';
    } catch (error) {
      if (error instanceof Error && error.name === 'AdmissionError') throw error;
      warn(error);
    }
  }
  return {
    privacyConsentAccepted: value.privacyConsentAccepted,
    analyticsEnabled: value.analyticsEnabled,
    analyticsEnabledCustomized: customized,
    allowed,
    legalTermsUpdateRequired,
  };
}
