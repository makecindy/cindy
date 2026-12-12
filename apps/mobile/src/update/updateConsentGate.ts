import {
  getAnalyticsConsentState,
  hydrateAnalyticsConsent,
  subscribeAnalyticsConsent,
} from '@/analytics/analyticsConsentStore';

export async function hydratePrivacyConsent(): Promise<boolean> {
  await hydrateAnalyticsConsent();
  return getAnalyticsConsentState().consent;
}

export function hasPrivacyConsent(): boolean {
  return getAnalyticsConsentState().consent;
}

export function subscribePrivacyConsent(listener: () => void): () => void {
  return subscribeAnalyticsConsent(listener);
}
