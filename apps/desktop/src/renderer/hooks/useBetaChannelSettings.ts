import { useCallback, useEffect, useState } from 'react';

export interface BetaChannelSettingsState {
  enableBeta: boolean;
  isCustomized: boolean;
  loading: boolean;
}

interface BetaChannelSettingsPayload {
  enableBeta: boolean;
  isCustomized?: boolean;
}

const INITIAL: BetaChannelSettingsState = {
  enableBeta: false,
  isCustomized: false,
  loading: true,
};

function normalize(payload: BetaChannelSettingsPayload): BetaChannelSettingsState {
  return {
    enableBeta: payload.enableBeta === true,
    isCustomized: payload.isCustomized === true,
    loading: false,
  };
}

type StateSubscriber = (payload: BetaChannelSettingsPayload) => void;

const stateSubscribers = new Set<StateSubscriber>();

function publishState(payload: BetaChannelSettingsPayload): void {
  for (const subscriber of stateSubscribers) {
    subscriber(payload);
  }
}

export function useBetaChannelSettings(): {
  state: BetaChannelSettingsState;
  setEnableBeta: (enabled: boolean) => Promise<void>;
  reset: () => Promise<void>;
} {
  const [state, setState] = useState<BetaChannelSettingsState>(INITIAL);

  useEffect(() => {
    let cancelled = false;
    let latestSeq = 0;
    const applyPayload = (payload: BetaChannelSettingsPayload) => {
      if (cancelled) return;
      latestSeq += 1;
      setState(normalize(payload));
    };
    stateSubscribers.add(applyPayload);
    void window.electronAPI
      .getUpdateChannelSettings()
      .then((payload) => {
        if (cancelled || latestSeq !== 0) return;
        setState(normalize(payload));
      })
      .catch(() => {
        if (cancelled || latestSeq !== 0) return;
        setState((current) => ({ ...current, loading: false }));
      });
    const unsubscribe = window.electronAPI.onUpdateChannelSettings(applyPayload);
    return () => {
      cancelled = true;
      stateSubscribers.delete(applyPayload);
      unsubscribe();
    };
  }, []);

  const setEnableBeta = useCallback(async (enabled: boolean) => {
    const payload = await window.electronAPI.setUpdateChannelSettings({
      enableBeta: enabled,
    });
    publishState(payload);
  }, []);

  const reset = useCallback(async () => {
    const payload = await window.electronAPI.resetUpdateChannelSettings();
    publishState(payload);
  }, []);

  return { state, setEnableBeta, reset };
}
