import { useCallback, useEffect, useState } from 'react';
import { AppState } from 'react-native';
import type { TFunction } from 'i18next';
import {
  readVoiceKeyboardStatusSnapshot,
  subscribeVoiceKeyboardState,
  type VoiceKeyboardStatusSnapshot,
} from './voiceKeyboardController';

const ARMED_REFRESH_INTERVAL_MS = 30_000;

export function formatVoiceKeyboardEntryStatus(
  status: VoiceKeyboardStatusSnapshot,
  t: TFunction,
): string {
  if (status.systemEnabled === true && status.armed) {
    return t('settings.voiceKeyboard.statusReady');
  }
  if (status.systemEnabled === true) {
    return t('settings.voiceKeyboard.statusAdded');
  }
  if (status.systemEnabled === false) {
    return t('settings.voiceKeyboard.statusSetup');
  }
  return status.armed ? t('settings.voiceKeyboard.statusReady') : '';
}

export function useVoiceKeyboardStatus(active = true): {
  status: VoiceKeyboardStatusSnapshot;
  refresh: () => void;
} {
  const [status, setStatus] = useState<VoiceKeyboardStatusSnapshot>(() =>
    readVoiceKeyboardStatusSnapshot(),
  );

  const refresh = useCallback(() => {
    setStatus(readVoiceKeyboardStatusSnapshot());
  }, []);

  useEffect(() => {
    if (!active) return;
    const next = readVoiceKeyboardStatusSnapshot();
    setStatus(next);
    if (!next.available) return;

    const unsubscribe = subscribeVoiceKeyboardState(() => {
      setStatus(readVoiceKeyboardStatusSnapshot());
    });
    const appStateSub = AppState?.addEventListener?.('change', (state) => {
      if (state === 'active') {
        setStatus(readVoiceKeyboardStatusSnapshot());
      }
    });

    return () => {
      unsubscribe();
      appStateSub?.remove();
    };
  }, [active]);

  useEffect(() => {
    if (!active || !status.available || !status.armed) return;
    const timer = setInterval(() => {
      if (!AppState || AppState.currentState === 'active') {
        setStatus(readVoiceKeyboardStatusSnapshot());
      }
    }, ARMED_REFRESH_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [active, status.available, status.armed]);

  return { status, refresh };
}
