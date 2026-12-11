import { useCallback, useEffect, useState } from 'react';

export type LimitedAppearancePreference = 'on' | 'off';

export type LimitedAppearanceTheme = 'christmas' | null;

interface SeasonalWindow {
  id: Exclude<LimitedAppearanceTheme, null>;
  startMonth: number;
  startDay: number;
  endMonth: number;
  endDay: number;
}

const SEASONAL_WINDOWS: readonly SeasonalWindow[] = [
  { id: 'christmas', startMonth: 12, startDay: 1, endMonth: 12, endDay: 31 },
];

const STORAGE_KEY = 'appearance.limitedAppearancePreference';
const DEFAULT_PREFERENCE: LimitedAppearancePreference = 'on';

function parsePreference(raw: string | null): LimitedAppearancePreference | null {
  return raw === 'on' || raw === 'off' ? raw : null;
}

function clearDefaultOverride(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
  }
}

let memoryValue: LimitedAppearancePreference | null = null;

export function getLimitedAppearancePreference(): LimitedAppearancePreference {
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

export function subscribeLimitedAppearancePreference(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageSubscribed && typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    storageSubscribed = true;
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && storageSubscribed && typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage);
      storageSubscribed = false;
    }
  };
}

export function setLimitedAppearancePreference(next: LimitedAppearancePreference): void {
  memoryValue = next;
  try {
    if (next === DEFAULT_PREFERENCE) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, next);
    }
  } catch {
  }
  notifyListeners();
}

export function resolveSeasonalLimitedAppearance(now: Date = new Date()): LimitedAppearanceTheme {
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const code = month * 100 + day;
  for (const win of SEASONAL_WINDOWS) {
    const start = win.startMonth * 100 + win.startDay;
    const end = win.endMonth * 100 + win.endDay;
    if (start <= end ? code >= start && code <= end : code >= start || code <= end) {
      return win.id;
    }
  }
  return null;
}

function msUntilNextLocalMidnight(now: Date): number {
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
  return Math.max(1000, nextMidnight.getTime() - now.getTime());
}

export function useLimitedAppearancePreference(): {
  preference: LimitedAppearancePreference;
  enabled: boolean;
  setPreference: (next: LimitedAppearancePreference) => void;
  isCustomized: boolean;
} {
  const [preference, setState] = useState<LimitedAppearancePreference>(
    getLimitedAppearancePreference,
  );

  useEffect(() => {
    const sync = () => setState(getLimitedAppearancePreference());
    return subscribeLimitedAppearancePreference(sync);
  }, []);

  const setPreference = useCallback((next: LimitedAppearancePreference) => {
    setLimitedAppearancePreference(next);
  }, []);

  return {
    preference,
    enabled: preference === 'on',
    setPreference,
    isCustomized: preference !== DEFAULT_PREFERENCE,
  };
}

export function useActiveLimitedAppearance(): LimitedAppearanceTheme {
  const { enabled } = useLimitedAppearancePreference();
  const [seasonal, setSeasonal] = useState<LimitedAppearanceTheme>(() =>
    resolveSeasonalLimitedAppearance(),
  );

  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    const refresh = () => {
      setSeasonal(resolveSeasonalLimitedAppearance());
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(refresh, msUntilNextLocalMidnight(new Date()));
    };
    const onVisibility = () => {
      if (!document.hidden) refresh();
    };
    refresh();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled]);

  return enabled ? seasonal : null;
}

export function _resetLimitedAppearancePreferenceForTests(): void {
  memoryValue = null;
  listeners.clear();
  if (storageSubscribed && typeof window !== 'undefined') {
    window.removeEventListener('storage', onStorage);
    storageSubscribed = false;
  }
}
