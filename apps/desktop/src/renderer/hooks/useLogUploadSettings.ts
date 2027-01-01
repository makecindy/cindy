import { useCallback, useEffect, useState } from 'react';

import {
  AUTO_DIAGNOSTICS_DEFAULT_SOURCES,
  type AutoDiagnosticsDefaultSource,
} from '../../shared/logUpload';

export interface LogUploadSettingsState {
  targetConfigured: boolean;
  privacyConsentAccepted: boolean;
  crashSettingsReadable: boolean;
  crashAutoUploadEnabled: boolean;
  crashAutoUploadCustomized: boolean;
  autoDiagnosticsDefaultEnabled: boolean;
  autoDiagnosticsDefaultSource: AutoDiagnosticsDefaultSource;
  manualUploadAvailable: boolean;
  manualUploadConsentRequired: boolean;
  loading: boolean;
}

const INITIAL: LogUploadSettingsState = {
  targetConfigured: false,
  privacyConsentAccepted: false,
  crashSettingsReadable: false,
  crashAutoUploadEnabled: false,
  crashAutoUploadCustomized: false,
  autoDiagnosticsDefaultEnabled: false,
  autoDiagnosticsDefaultSource: 'stable',
  manualUploadAvailable: false,
  manualUploadConsentRequired: false,
  loading: true,
};

function normalizeDefaultSource(value: unknown): AutoDiagnosticsDefaultSource {
  return (AUTO_DIAGNOSTICS_DEFAULT_SOURCES as readonly unknown[]).includes(value)
    ? (value as AutoDiagnosticsDefaultSource)
    : 'stable';
}

function normalize(payload: LogUploadSettingsPayload): LogUploadSettingsState {
  return {
    targetConfigured: payload.targetConfigured === true,
    privacyConsentAccepted: payload.privacyConsentAccepted === true,
    crashSettingsReadable: payload.crashSettingsReadable !== false,
    crashAutoUploadEnabled: payload.crashAutoUploadEnabled === true,
    crashAutoUploadCustomized: payload.crashAutoUploadCustomized === true,
    autoDiagnosticsDefaultEnabled: payload.autoDiagnosticsDefaultEnabled === true,
    autoDiagnosticsDefaultSource: normalizeDefaultSource(payload.autoDiagnosticsDefaultSource),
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
