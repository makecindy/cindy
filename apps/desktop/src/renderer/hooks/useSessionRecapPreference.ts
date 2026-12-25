import { useCallback, useEffect, useState } from 'react';

export const SESSION_RECAP_STORAGE_KEY = 'chat.sessionRecap.enabled';
const DEFAULT_ENABLED = true;
const STORED_DISABLED = 'false';

function parseStored(raw: string | null): { value: boolean; customized: boolean } {
  if (raw === 'true') return { value: true, customized: true };
  if (raw === STORED_DISABLED) return { value: false, customized: true };
  return { value: DEFAULT_ENABLED, customized: false };
}

let memoryValue: boolean | null = null;
let memoryCustomized: boolean | null = null;

function readPreference(): { value: boolean; customized: boolean } {
  if (memoryValue !== null && memoryCustomized !== null) {
    return { value: memoryValue, customized: memoryCustomized };
  }
  try {
    const parsed = parseStored(localStorage.getItem(SESSION_RECAP_STORAGE_KEY));
    memoryValue = parsed.value;
    memoryCustomized = parsed.customized;
    return parsed;
  } catch {
    return { value: DEFAULT_ENABLED, customized: false };
  }
}

const listeners = new Set<() => void>();

export function useSessionRecapPreference(): {
  enabled: boolean;
  isCustomized: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [preference, setPreference] = useState(readPreference);

  const setEnabled = useCallback((next: boolean) => {
    memoryValue = next;
    memoryCustomized = next !== DEFAULT_ENABLED;
    setPreference({ value: next, customized: memoryCustomized });
    try {
      if (next === DEFAULT_ENABLED) {
        localStorage.removeItem(SESSION_RECAP_STORAGE_KEY);
      } else {
        localStorage.setItem(SESSION_RECAP_STORAGE_KEY, STORED_DISABLED);
      }
    } catch {
    }
    listeners.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    const sync = () => setPreference(readPreference());
    listeners.add(sync);
    const onStorage = (e: StorageEvent) => {
      if (e.key !== SESSION_RECAP_STORAGE_KEY) return;
      const next = parseStored(e.newValue);
      memoryValue = next.value;
      memoryCustomized = next.customized;
      sync();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    enabled: preference.value,
    isCustomized: preference.customized,
    setEnabled,
  };
}

export function _resetSessionRecapPreferenceForTests(): void {
  memoryValue = null;
  memoryCustomized = null;
  listeners.clear();
}
