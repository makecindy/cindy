import { useSyncExternalStore } from 'react';

export type DisplayDensity = 'minimal' | 'standard' | 'detailed';

const DENSITY_STORAGE_KEY = 'chat.displayDensity';
const LEGACY_ANSWERS_ONLY_KEY = 'chat.answersOnly';
const CHANGE_EVENT = 'cindy-chat-display-density-changed';

let fallback: DisplayDensity | undefined;

function readStored(): DisplayDensity {
  try {
    // Migrate the legacy answers-only boolean: on → minimal. The legacy key
    // wins while present so the first read after upgrading keeps the old choice.
    if (window.localStorage.getItem(LEGACY_ANSWERS_ONLY_KEY) === 'true') return 'minimal';
    const stored = window.localStorage.getItem(DENSITY_STORAGE_KEY);
    if (stored === 'minimal' || stored === 'standard' || stored === 'detailed') return stored;
    return 'standard';
  } catch {
    return 'standard';
  }
}

function getSnapshot(): DisplayDensity {
  if (fallback !== undefined) return fallback;
  return readStored();
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== DENSITY_STORAGE_KEY && event.key !== LEGACY_ANSWERS_ONLY_KEY && event.key !== null) return;
    fallback = undefined;
    notify();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGE_EVENT, notify);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGE_EVENT, notify);
  };
}

export function setDisplayDensity(density: DisplayDensity) {
  try {
    window.localStorage.setItem(DENSITY_STORAGE_KEY, density);
    window.localStorage.removeItem(LEGACY_ANSWERS_ONLY_KEY);
    fallback = undefined;
  } catch {
    fallback = density;
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useDisplayDensity(): DisplayDensity {
  return useSyncExternalStore(subscribe, getSnapshot, () => 'standard');
}

// Backwards-compatible boolean view: answers-only maps to the minimal density.
export function setAnswersOnly(enabled: boolean) {
  setDisplayDensity(enabled ? 'minimal' : 'standard');
}

export function useAnswersOnly(): boolean {
  return useDisplayDensity() === 'minimal';
}
