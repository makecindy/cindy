import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cindy.mobile.send-original-images.v1';
const DEFAULT_ENABLED = false;

let snapshot = DEFAULT_ENABLED;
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
  return snapshot;
}

export function loadSendOriginalImagesPreference(): Promise<boolean> {
  if (!loaded) {
    const startedAt = revision;
    loaded = AsyncStorage.getItem(STORAGE_KEY)
      .then((raw) => {
        if (startedAt !== revision) return snapshot;
        snapshot = raw === '1';
        notify();
        return snapshot;
      })
      .catch(() => {
        if (startedAt === revision) loaded = undefined;
        return snapshot;
      });
  }
  return loaded;
}

export function saveSendOriginalImagesPreference(enabled: boolean): Promise<void> {
  revision += 1;
  snapshot = enabled;
  loaded = Promise.resolve(enabled);
  notify();
  const write = writes
    .catch(() => undefined)
    .then(() => AsyncStorage.setItem(STORAGE_KEY, enabled ? '1' : '0'));
  writes = write;
  return write;
}

export function useSendOriginalImagesPreference(): {
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
} {
  useEffect(() => {
    void loadSendOriginalImagesPreference();
  }, []);
  const enabled = useSyncExternalStore(
    subscribeSendOriginalImagesPreference,
    getSendOriginalImagesPreference,
    getSendOriginalImagesPreference,
  );
  const setEnabled = useCallback((next: boolean) => {
    void saveSendOriginalImagesPreference(next);
  }, []);
  return { enabled, setEnabled };
}

export function resetSendOriginalImagesPreferenceForTests(): void {
  snapshot = DEFAULT_ENABLED;
  loaded = undefined;
  revision = 0;
  writes = Promise.resolve();
  listeners.clear();
}
