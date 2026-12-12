import { useCallback, useEffect, useState } from 'react';

export type StreamFadePreference = 'on' | 'off';

const STORAGE_KEY = 'chat.streamFadePreference';
const DEFAULT_PREFERENCE: StreamFadePreference = 'on';

function parsePreference(raw: string | null): StreamFadePreference | null {
  return raw === 'on' || raw === 'off' ? raw : null;
}

function clearDefaultOverride(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
  }
}

let memoryValue: StreamFadePreference | null = null;

export function getStreamFadePreference(): StreamFadePreference {
  if (memoryValue !== null) return memoryValue;
  try {
    const parsed = parsePreference(localStorage.getItem(STORAGE_KEY));
    if (parsed === DEFAULT_PREFERENCE) {
      clearDefaultOverride();
      return (memoryValue = DEFAULT_PREFERENCE);
    }
    if (parsed) return (memoryValue = parsed);
  } catch {
  }
  return DEFAULT_PREFERENCE;
}

const listeners = new Set<() => void>();
let storageSubscribed = false;

function notifyListeners(): void {
  listeners.forEach((fn) => fn());
}

function onStorage(e: StorageEvent): void {
  if (e.key !== STORAGE_KEY) return;
  const parsed = parsePreference(e.newValue);
  if (parsed === DEFAULT_PREFERENCE) clearDefaultOverride();
  memoryValue = parsed ?? DEFAULT_PREFERENCE;
  notifyListeners();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageSubscribed) {
    window.addEventListener('storage', onStorage);
    storageSubscribed = true;
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && storageSubscribed) {
      window.removeEventListener('storage', onStorage);
      storageSubscribed = false;
    }
  };
}

export function useStreamFadeEnabled(): boolean {
  const [enabled, setEnabled] = useState(() => getStreamFadePreference() === 'on');
  useEffect(() => {
    const sync = () => setEnabled(getStreamFadePreference() === 'on');
    return subscribe(sync);
  }, []);
  return enabled;
}

export function useStreamFadePreference(): {
  preference: StreamFadePreference;
  isCustomized: boolean;
  setPreference: (next: StreamFadePreference) => void;
} {
  const [preference, setState] = useState<StreamFadePreference>(getStreamFadePreference);

  const setPreference = useCallback((next: StreamFadePreference) => {
    memoryValue = next;
    setState(next);
    try {
      if (next === DEFAULT_PREFERENCE) {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, next);
      }
    } catch {
    }
    notifyListeners();
  }, []);

  useEffect(() => {
    const sync = () => setState(getStreamFadePreference());
    return subscribe(sync);
  }, []);

  return { preference, isCustomized: preference !== DEFAULT_PREFERENCE, setPreference };
}

export function _resetStreamFadePreferenceForTests(): void {
  memoryValue = null;
  listeners.clear();
  if (storageSubscribed) {
    window.removeEventListener('storage', onStorage);
    storageSubscribed = false;
  }
}
