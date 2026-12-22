import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useAppSettingsRevision } from '@/hooks/useAppSettingsRevision';
import { createLogger } from '@/lib/logger';
import {
  TRANSLATION_RELAY_SETTINGS_SECTION,
  type TranslationRelaySettingsPatch,
  type TranslationRelaySettingsState,
} from '../../shared/translationRelaySettings';

const log = createLogger('useTranslationRelaySettings');
const SETTINGS_READ_RETRIES = 2;
const SETTINGS_READ_RETRY_MS = 500;

export function useTranslationRelaySettings() {
  const settingsRevision = useAppSettingsRevision(TRANSLATION_RELAY_SETTINGS_SECTION);
  const dataOwner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [settings, setSettings] = useState<TranslationRelaySettingsState | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);

  useEffect(() => {
    const api = window.electronAPI?.maker;
    if (!api?.translationRelaySettingsGet) return;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = (attempt: number) => {
      void api
        .translationRelaySettingsGet()
        .then((next) => {
          if (!disposed) setSettings(next);
        })
        .catch((error) => {
          log.warn('translationRelaySettingsGet failed', error);
          if (!disposed && attempt < SETTINGS_READ_RETRIES) {
            retry = setTimeout(() => load(attempt + 1), SETTINGS_READ_RETRY_MS * (attempt + 1));
          }
        });
    };
    load(0);
    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
    };
  }, [settingsRevision, dataOwner]);

  const update = useCallback(
    async (patch: TranslationRelaySettingsPatch): Promise<boolean> => {
      const api = window.electronAPI?.maker;
      if (!api?.translationRelaySettingsSet || pendingRef.current) return false;
      pendingRef.current = true;
      setPending(true);
      const owner = getDataOwnerGeneration();
      try {
        const next = await api.translationRelaySettingsSet(patch);
        if (!isDataOwnerGenerationCurrent(owner)) return false;
        setSettings(next);
        return true;
      } catch (error) {
        if (!isDataOwnerGenerationCurrent(owner)) return false;
        log.warn('translationRelaySettingsSet failed', error);
        return false;
      } finally {
        pendingRef.current = false;
        setPending(false);
      }
    },
    [],
  );

  return { settings, pending, update };
}
