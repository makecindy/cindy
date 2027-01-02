import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'bots.chat.showReplyTarget';

let memoryValue: boolean | null = null;
const listeners = new Set<() => void>();

export function getBotReplyTargetEnabled(): boolean {
  if (memoryValue !== null) return memoryValue;
  try {
    memoryValue = localStorage.getItem(STORAGE_KEY) === 'true';
    return memoryValue;
  } catch {
    return false;
  }
}

export function setBotReplyTargetEnabled(next: boolean): void {
  memoryValue = next;
  try {
    if (next) localStorage.setItem(STORAGE_KEY, 'true');
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
  }
  listeners.forEach((listener) => listener());
}

export function useBotReplyTargetPreference(): { enabled: boolean; setEnabled: (next: boolean) => void } {
  const [enabled, setLocal] = useState(getBotReplyTargetEnabled);

  const setEnabled = useCallback((next: boolean) => {
    setLocal(next);
    setBotReplyTargetEnabled(next);
  }, []);

  useEffect(() => {
    const sync = () => setLocal(getBotReplyTargetEnabled());
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== STORAGE_KEY) return;
      memoryValue = null;
      sync();
    };
    listeners.add(sync);
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return { enabled, setEnabled };
}
