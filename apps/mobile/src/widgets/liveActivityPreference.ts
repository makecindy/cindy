import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cindy.mobile.live-activity.v1';
const DEFAULT_ENABLED = true;

export interface LiveActivityPreference {
  ready: boolean;
  enabled: boolean;
}

const initial: LiveActivityPreference = { ready: false, enabled: DEFAULT_ENABLED };
let snapshot = initial;
let loaded: Promise<void> | undefined;
let revision = 0;
let writes = Promise.resolve();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());

export function subscribeLiveActivityPreference(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getLiveActivityPreference(): LiveActivityPreference {
  return snapshot;
}

export function loadLiveActivityPreference(): Promise<void> {
  if (!loaded) {
    const startedAt = revision;
    loaded = AsyncStorage.getItem(STORAGE_KEY).then(raw => {
      if (startedAt !== revision) return;
      snapshot = { ready: true, enabled: raw === '0' ? false : DEFAULT_ENABLED };
      notify();
    }).catch(() => {
      if (startedAt === revision) loaded = undefined;
    });
  }
  return loaded;
}

export function saveLiveActivityPreference(enabled: boolean): Promise<void> {
  revision += 1;
  loaded ??= Promise.resolve();
  snapshot = { ready: true, enabled };
  notify();
  const write = writes.catch(() => undefined).then(() => AsyncStorage.setItem(STORAGE_KEY, enabled ? '1' : '0'));
  writes = write;
  return write;
}

export function useLiveActivityPreference(): LiveActivityPreference {
  useEffect(() => { void loadLiveActivityPreference(); }, []);
  return useSyncExternalStore(subscribeLiveActivityPreference, getLiveActivityPreference, getLiveActivityPreference);
}

export function useLiveActivityPreferenceSave() {
  const [saveFailed, setSaveFailed] = useState(false);
  const attempt = useRef(0);
  useEffect(() => () => { ++attempt.current; }, []);

  function save(enabled: boolean): void {
    const current = ++attempt.current;
    setSaveFailed(false);
    void saveLiveActivityPreference(enabled).catch(() => {
      if (attempt.current === current) setSaveFailed(true);
    });
  }

  return { saveFailed, save };
}

export function resetLiveActivityPreferenceForTests(): void {
  snapshot = initial;
  loaded = undefined;
  revision = 0;
  writes = Promise.resolve();
  listeners.clear();
}
