import { useCallback, useEffect, useState } from 'react';

export const PROMPT_RECOMMENDATION_KEY = 'prompt-recommendation-enabled';

let memoryValue: boolean | null = null;

const listeners = new Set<() => void>();
const lifecycleListeners = new Set<(enabled: boolean) => void>();

function notifyPreferenceChanged(enabled: boolean): void {
  listeners.forEach((fn) => fn());
  lifecycleListeners.forEach((fn) => fn(enabled));
}

function readFromStorage(): boolean {
  try {
    return localStorage.getItem(PROMPT_RECOMMENDATION_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function getPromptRecommendationPreference(): boolean {
  if (memoryValue !== null) return memoryValue;
  memoryValue = readFromStorage();
  return memoryValue;
}

export function syncPromptRecommendationPreferenceFromStorageValue(
  storageValue: string | null,
): boolean {
  memoryValue = storageValue !== 'false';
  notifyPreferenceChanged(memoryValue);
  return memoryValue;
}

export function usePromptRecommendationPreference(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setState] = useState<boolean>(getPromptRecommendationPreference);

  const setEnabled = useCallback((next: boolean) => {
    memoryValue = next;
    setState(next);
    try {
      localStorage.setItem(PROMPT_RECOMMENDATION_KEY, next ? 'true' : 'false');
    } catch {
    }
    notifyPreferenceChanged(next);
  }, []);

  useEffect(() => {
    const sync = () => setState(getPromptRecommendationPreference());
    if (listeners.size === 0) {
      memoryValue = readFromStorage();
      setState(memoryValue);
    }
    listeners.add(sync);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PROMPT_RECOMMENDATION_KEY) return;
      syncPromptRecommendationPreferenceFromStorageValue(event.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return { enabled, setEnabled };
}

export function subscribePromptRecommendationPreference(
  listener: (enabled: boolean) => void,
): () => void {
  lifecycleListeners.add(listener);
  return () => lifecycleListeners.delete(listener);
}

export function _resetPromptRecommendationPreferenceForTests(): void {
  memoryValue = null;
  listeners.clear();
  lifecycleListeners.clear();
}
