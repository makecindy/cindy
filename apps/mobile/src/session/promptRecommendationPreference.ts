import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cindy.mobile.prompt-recommendation.v1';
const DEFAULT_ENABLED = true;
const initial = { ready: false, enabled: false, customized: false };
let snapshot = initial;
let loaded: Promise<void> | undefined;
let revision = 0;
let writes = Promise.resolve();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const getSnapshot = () => snapshot;

function load(): Promise<void> {
  if (!loaded) {
    const startedAt = revision;
    loaded = AsyncStorage.getItem(STORAGE_KEY).then(raw => {
      if (startedAt !== revision) return;
      const override = raw === 'true' ? true : raw === 'false' ? false : null;
      snapshot = { ready: true, enabled: override ?? DEFAULT_ENABLED, customized: override !== null };
      notify();
    }).catch(() => {
      if (startedAt === revision) {
        snapshot = { ...initial, ready: true };
        loaded = undefined;
        notify();
      }
    });
  }
  return loaded;
}

export function savePromptRecommendationPreference(enabled: boolean | null): Promise<void> {
  const writeRevision = ++revision;
  loaded ??= Promise.resolve();
  snapshot = { ready: true, enabled: enabled ?? DEFAULT_ENABLED, customized: enabled !== null || snapshot.customized };
  notify();
  const write = writes.catch(() => undefined).then(async () => {
    if (enabled === null) {
      await AsyncStorage.removeItem(STORAGE_KEY);
      if (writeRevision === revision) {
        snapshot = { ...snapshot, customized: false };
        notify();
      }
    } else {
      await AsyncStorage.setItem(STORAGE_KEY, String(enabled));
    }
  });
  writes = write;
  return write;
}

export function usePromptRecommendationPreference() {
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => { void load(); }, []);
  return value;
}

export const __testing = {
  storageKey: STORAGE_KEY,
  reset() {
    snapshot = initial;
    loaded = undefined;
    revision = 0;
    writes = Promise.resolve();
    listeners.clear();
  },
};
