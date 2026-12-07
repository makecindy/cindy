import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cindy.mobile.live-activity.v1';
// Existing installs keep showing task progress until the user turns it off.
const DEFAULT_ENABLED = true;

export interface LiveActivityPreference {
  /** False until this phone's saved choice has been read. */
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

/** Reads the saved choice once; a failed read stays unready and is retried on the next call. */
export function loadLiveActivityPreference(): Promise<void> {
  if (!loaded) {
    const startedAt = revision;
    loaded = AsyncStorage.getItem(STORAGE_KEY).then(raw => {
      if (startedAt !== revision) return;
      snapshot = { ready: true, enabled: raw === '0' ? false : DEFAULT_ENABLED };
      notify();
    }).catch(() => {
      // Showing activities after an unreadable opt-out would ignore the user's choice.
      if (startedAt === revision) loaded = undefined;
    });
  }
  return loaded;
}

/**
 * Phone-local choice for the Lock Screen and Dynamic Island task activity. It is
 * separate from notifications, as on iOS itself. The choice applies to this process
 * at once; a failed write is reported by the caller and kept until restart.
 */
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

/** Test-only reset of the module-level cache. */
export function resetLiveActivityPreferenceForTests(): void {
  snapshot = initial;
  loaded = undefined;
  revision = 0;
  writes = Promise.resolve();
  listeners.clear();
}
