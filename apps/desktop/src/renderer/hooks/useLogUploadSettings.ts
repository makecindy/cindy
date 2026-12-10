import { useCallback, useEffect, useState } from 'react';

export interface LogUploadSettingsState {
  targetConfigured: boolean;
  privacyConsentAccepted: boolean;
  crashAutoUploadEnabled: boolean;
  crashAutoUploadCustomized: boolean;
  manualUploadAvailable: boolean;
  manualUploadConsentRequired: boolean;
  loading: boolean;
}

const INITIAL: LogUploadSettingsState = {
  targetConfigured: false,
  privacyConsentAccepted: false,
  crashAutoUploadEnabled: false,
  crashAutoUploadCustomized: false,
  manualUploadAvailable: false,
  manualUploadConsentRequired: false,
  loading: true,
};

function normalize(payload: LogUploadSettingsPayload): LogUploadSettingsState {
  return {
    targetConfigured: payload.targetConfigured === true,
    privacyConsentAccepted: payload.privacyConsentAccepted === true,
    crashAutoUploadEnabled: payload.crashAutoUploadEnabled === true,
    crashAutoUploadCustomized: payload.crashAutoUploadCustomized === true,
    manualUploadAvailable: payload.manualUploadAvailable === true,
    manualUploadConsentRequired: payload.manualUploadConsentRequired === true,
    loading: false,
  };
}

export function useLogUploadSettings(): {
  state: LogUploadSettingsState;
  setCrashAutoUpload: (enabled: boolean) => Promise<void>;
  resetCrashAutoUpload: () => Promise<void>;
  acceptManualConsent: (policyVersion: string) => Promise<void>;
} {
  const [state, setState] = useState<LogUploadSettingsState>(INITIAL);

  useEffect(() => {
    let cancelled = false;
    let sawBroadcast = false;
    void window.electronAPI
      .getLogUploadSettings()
      .then((payload) => {
        if (cancelled || sawBroadcast) return;
        setState(normalize(payload));
      })
      .catch(() => {
        if (!cancelled && !sawBroadcast) {
          setState((current) => ({ ...current, loading: false }));
        }
      });
    const unsubscribe = window.electronAPI.onLogUploadSettingsChange((payload) => {
      if (cancelled) return;
      sawBroadcast = true;
      setState(normalize(payload));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const setCrashAutoUpload = useCallback(async (enabled: boolean) => {
    const payload = await window.electronAPI.setLogUploadCrashAuto(enabled);
    setState(normalize(payload));
  }, []);

  const resetCrashAutoUpload = useCallback(async () => {
    const payload = await window.electronAPI.resetLogUploadCrashAuto();
    setState(normalize(payload));
  }, []);

  const acceptManualConsent = useCallback(async (policyVersion: string) => {
    const payload = await window.electronAPI.acceptManualLogUploadConsent(policyVersion);
    setState(normalize(payload));
  }, []);

  return { state, setCrashAutoUpload, resetCrashAutoUpload, acceptManualConsent };
}
