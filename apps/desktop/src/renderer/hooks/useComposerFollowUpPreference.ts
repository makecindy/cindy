import { useCallback, useEffect, useState } from 'react';

export type ComposerFollowUpBehavior = 'auto' | 'queue' | 'steer';

export const COMPOSER_FOLLOW_UP_STORAGE_KEY = 'chat.followUpBehavior';
export const DEFAULT_COMPOSER_FOLLOW_UP: ComposerFollowUpBehavior = 'queue';

function parseBehavior(raw: string | null): ComposerFollowUpBehavior | null {
  return raw === 'steer' || raw === 'queue' || raw === 'auto' ? raw : null;
}

let memoryValue: ComposerFollowUpBehavior | null = null;
const listeners = new Set<() => void>();

export function getComposerFollowUpBehavior(): ComposerFollowUpBehavior {
  if (memoryValue !== null) return memoryValue;
  try {
    const parsed = parseBehavior(localStorage.getItem(COMPOSER_FOLLOW_UP_STORAGE_KEY));
    if (parsed) return (memoryValue = parsed);
  } catch {
  }
  return DEFAULT_COMPOSER_FOLLOW_UP;
}

export function useComposerFollowUpPreference(): {
  preference: ComposerFollowUpBehavior;
  isCustomized: boolean;
  setPreference: (next: ComposerFollowUpBehavior) => void;
} {
  const [preference, setState] = useState<ComposerFollowUpBehavior>(getComposerFollowUpBehavior);

  const setPreference = useCallback((next: ComposerFollowUpBehavior) => {
    memoryValue = next;
    setState(next);
    try {
      if (next === DEFAULT_COMPOSER_FOLLOW_UP) {
        localStorage.removeItem(COMPOSER_FOLLOW_UP_STORAGE_KEY);
      } else {
        localStorage.setItem(COMPOSER_FOLLOW_UP_STORAGE_KEY, next);
      }
    } catch {
    }
    listeners.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    const sync = () => setState(getComposerFollowUpBehavior());
    listeners.add(sync);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== COMPOSER_FOLLOW_UP_STORAGE_KEY) return;
      memoryValue = parseBehavior(event.newValue) ?? DEFAULT_COMPOSER_FOLLOW_UP;
      listeners.forEach((fn) => fn());
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return {
    preference,
    isCustomized: preference !== DEFAULT_COMPOSER_FOLLOW_UP,
    setPreference,
  };
}

export function _resetComposerFollowUpPreferenceForTests(): void {
  memoryValue = null;
  listeners.clear();
}
