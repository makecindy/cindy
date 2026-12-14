export interface AnalyticsSettingsPayload {
  privacyConsentAccepted: boolean;
  analyticsEnabled: boolean;
  analyticsEnabledCustomized: boolean;
  allowed: boolean;
  legalTermsUpdateRequired: boolean;
}

export const ANALYTICS_SETTINGS_CHANGE_CHANNEL = 'analytics:settings-change';
