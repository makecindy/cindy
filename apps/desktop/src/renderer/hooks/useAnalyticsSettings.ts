import { useCallback, useEffect, useState } from 'react';

export interface AnalyticsSettingsState {
  privacyConsentAccepted: boolean;
  analyticsEnabled: boolean;
  analyticsEnabledCustomized: boolean;
  allowed: boolean;
  legalTermsUpdateRequired: boolean;
  loading: boolean;
}

const INITIAL: AnalyticsSettingsState = {
  privacyConsentAccepted: false,
  analyticsEnabled: true,
  analyticsEnabledCustomized: false,
  allowed: false,
  legalTermsUpdateRequired: false,
  loading: true,
};

function normalize(payload: AnalyticsSettingsPayload): AnalyticsSettingsState {
  return {
    privacyConsentAccepted: payload.privacyConsentAccepted === true,
    analyticsEnabled: payload.analyticsEnabled === true,
    analyticsEnabledCustomized: payload.analyticsEnabledCustomized === true,
    allowed: payload.allowed === true,
    legalTermsUpdateRequired: payload.legalTermsUpdateRequired === true,
    loading: false,
  };
}

export function useAnalyticsSettings(): {
  state: AnalyticsSettingsState;
  setAnalyticsEnabled: (enabled: boolean) => Promise<void>;
  resetAnalyticsEnabled: () => Promise<void>;
  acceptLegalTermsUpdate: () => Promise<void>;
} {
  const [state, setState] = useState<AnalyticsSettingsState>(INITIAL);

  useEffect(() => {
    let cancelled = false;
    let sawBroadcast = false;
    void window.electronAPI
      .getAnalyticsSettings()
      .then((payload) => {
        if (cancelled || sawBroadcast) return;
        setState(normalize(payload));
      })
      .catch(() => {
        if (!cancelled && !sawBroadcast) {
          setState((current) => ({ ...current, loading: false }));
        }
      });
    const unsubscribe = window.electronAPI.onAnalyticsSettingsChange((payload) => {
      if (cancelled) return;
      sawBroadcast = true;
      setState(normalize(payload));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const setAnalyticsEnabled = useCallback(async (enabled: boolean) => {
    const payload = await window.electronAPI.setAnalyticsEnabled(enabled);
    setState(normalize(payload));
  }, []);

  const resetAnalyticsEnabled = useCallback(async () => {
    const payload = await window.electronAPI.resetAnalyticsEnabled();
    setState(normalize(payload));
  }, []);

  const acceptLegalTermsUpdate = useCallback(async () => {
    const payload = await window.electronAPI.acceptLegalTermsUpdate();
    setState(normalize(payload));
  }, []);

  return { state, setAnalyticsEnabled, resetAnalyticsEnabled, acceptLegalTermsUpdate };
}
