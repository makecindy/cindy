import { useSyncExternalStore } from 'react';

export type LimitedAppearanceEffect = 'christmas';

export type LimitedAppearanceTheme = LimitedAppearanceEffect | null;

export type LimitedAppearancePreference = 'off' | LimitedAppearanceEffect;

const STORAGE_KEY = 'appearance.limitedAppearancePreference';
const MASCOT_KEY = 'appearance.limitedAppearanceMascot';
const DEFAULT_PREFERENCE: LimitedAppearancePreference = 'off';

function parsePreference(raw: string | null): LimitedAppearancePreference {
  return raw === 'off' || raw === 'christmas' ? raw : DEFAULT_PREFERENCE;
}

function readPreference(): LimitedAppearancePreference {
  try {
    return parsePreference(localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_PREFERENCE;
  }
}

function readMascot(): boolean {
  try {
    return localStorage.getItem(MASCOT_KEY) !== 'off';
  } catch {
    return true;
  }
}

let preference: LimitedAppearancePreference | null = null;
let mascot: boolean | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

export function getLimitedAppearancePreference(): LimitedAppearancePreference {
  preference ??= readPreference();
  return preference;
}

function persist(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function setLimitedAppearancePreference(next: LimitedAppearancePreference): void {
  preference = next;
  persist(STORAGE_KEY, next === DEFAULT_PREFERENCE ? null : next);
  emit();
}

export function getLimitedAppearanceMascot(): boolean {
  mascot ??= readMascot();
  return mascot;
}

export function setLimitedAppearanceMascot(next: boolean): void {
  mascot = next;
  persist(MASCOT_KEY, next ? null : 'off');
  emit();
}

export function getActiveLimitedAppearance(): LimitedAppearanceTheme {
  return getLimitedAppearancePreference() === 'christmas' ? 'christmas' : null;
}

function onStorage(event: StorageEvent): void {
  if (event.key === null) {
    preference = parsePreference(null);
    mascot = true;
  } else if (event.key === STORAGE_KEY) preference = parsePreference(event.newValue);
  else if (event.key === MASCOT_KEY) mascot = event.newValue !== 'off';
  else return;
  emit();
}

function stopWatching(): void {
  window.removeEventListener('storage', onStorage);
}

export function subscribeLimitedAppearance(listener: () => void): () => void {
  if (!listeners.size) {
    preference = readPreference();
    mascot = readMascot();
    window.addEventListener('storage', onStorage);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) stopWatching();
  };
}

export function useLimitedAppearancePreference() {
  const current = useSyncExternalStore(subscribeLimitedAppearance, getLimitedAppearancePreference);
  return { preference: current, setPreference: setLimitedAppearancePreference };
}

export function useLimitedAppearanceMascot() {
  const shown = useSyncExternalStore(subscribeLimitedAppearance, getLimitedAppearanceMascot);
  return { shown, setShown: setLimitedAppearanceMascot };
}

export function useActiveLimitedAppearance(): LimitedAppearanceTheme {
  return useSyncExternalStore(subscribeLimitedAppearance, getActiveLimitedAppearance);
}

export function _resetLimitedAppearancePreferenceForTests(): void {
  preference = null;
  mascot = null;
  listeners.clear();
  stopWatching();
}
