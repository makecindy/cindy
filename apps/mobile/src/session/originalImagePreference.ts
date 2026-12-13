import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cindy.mobile.send-original-images.v1';
const DEFAULT_ENABLED = false;

export interface SendOriginalImagesPreference {
  ready: boolean;
  enabled: boolean;
}

const initial: SendOriginalImagesPreference = { ready: false, enabled: DEFAULT_ENABLED };
let state: SendOriginalImagesPreference = initial;
let persistedEnabled = DEFAULT_ENABLED;
let hasPersistedWrite = false;
let loaded: Promise<boolean> | undefined;
let revision = 0;
let writes = Promise.resolve();
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

export function subscribeSendOriginalImagesPreference(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSendOriginalImagesPreference(): boolean {
  return state.enabled;
}

export function isSendOriginalImagesPreferenceReady(): boolean {
  return state.ready;
}

export function getSendOriginalImagesPreferenceSnapshot(): SendOriginalImagesPreference {
  return state;
}

export function loadSendOriginalImagesPreference(): Promise<boolean> {
  if (!loaded) {
    const startedAt = revision;
    loaded = AsyncStorage.getItem(STORAGE_KEY)
      .then((raw) => {
        const diskEnabled = raw === '1';
        if (!hasPersistedWrite) persistedEnabled = diskEnabled;
        if (startedAt !== revision) return state.enabled;
        state = { ready: true, enabled: diskEnabled };
        notify();
        return state.enabled;
      })
      .catch(() => {
        if (startedAt === revision) {
          loaded = undefined;
          if (!state.ready) {
            state = { ready: true, enabled: state.enabled };
            notify();
          }
        }
        return state.enabled;
      });
  }
  return loaded;
}

export function saveSendOriginalImagesPreference(enabled: boolean): Promise<void> {
  revision += 1;
  const writeRevision = revision;
  state = { ready: true, enabled };
  loaded = Promise.resolve(enabled);
  notify();
  const write = writes
    .catch(() => undefined)
    .then(async () => {
      await AsyncStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
      persistedEnabled = enabled;
      hasPersistedWrite = true;
    })
    .catch((error) => {
      if (writeRevision === revision) {
        state = { ready: true, enabled: persistedEnabled };
        loaded = Promise.resolve(persistedEnabled);
        notify();
      }
      throw error;
    });
  writes = write.catch(() => undefined);
  return write;
}

export function useSendOriginalImagesPreference(): {
  ready: boolean;
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
} {
  useEffect(() => {
    void loadSendOriginalImagesPreference();
  }, []);
  const { ready, enabled } = useSyncExternalStore(
    subscribeSendOriginalImagesPreference,
    getSendOriginalImagesPreferenceSnapshot,
    getSendOriginalImagesPreferenceSnapshot,
  );
  const setEnabled = useCallback((next: boolean) => {
    void saveSendOriginalImagesPreference(next).catch(() => undefined);
  }, []);
  return { ready, enabled, setEnabled };
}

export function resetSendOriginalImagesPreferenceForTests(): void {
  state = initial;
  persistedEnabled = DEFAULT_ENABLED;
  hasPersistedWrite = false;
  loaded = undefined;
  revision = 0;
  writes = Promise.resolve();
  listeners.clear();
}
