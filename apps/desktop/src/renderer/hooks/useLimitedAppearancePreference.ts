import { useSyncExternalStore } from 'react';
import { CAT_SKIN_STORAGE_KEY, readCatSkin, writeCatSkin, type CatSkin } from '../components/xmas/catSkin';

export type LimitedAppearanceEffect = 'christmas';

export type LimitedAppearanceTheme = LimitedAppearanceEffect | null;

export type LimitedAppearancePreference = 'off' | LimitedAppearanceEffect;

const SEASONS: readonly { id: LimitedAppearanceEffect; from: number; to: number }[] = [
  { id: 'christmas', from: 1201, to: 1231 },
];

const STORAGE_KEY = 'appearance.limitedAppearancePreference';
const MASCOT_KEY = 'appearance.limitedAppearanceMascot';
const DEFAULT_PREFERENCE: LimitedAppearancePreference = 'christmas';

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

export function resolveSeasonalLimitedAppearance(now: Date = new Date()): LimitedAppearanceTheme {
  const day = (now.getMonth() + 1) * 100 + now.getDate();
  const season = SEASONS.find(({ from, to }) => (from <= to ? day >= from && day <= to : day >= from || day <= to));
  return season?.id ?? null;
}

let preference: LimitedAppearancePreference | null = null;
let mascot: boolean | null = null;
let catSkin: CatSkin | null = null;
let seasonal: LimitedAppearanceTheme = null;
let midnightTimer: number | undefined;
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

export function getLimitedAppearanceCatSkin(): CatSkin | null {
  if (catSkin === null) catSkin = readCatSkin();
  return catSkin;
}

export function setLimitedAppearanceCatSkin(next: CatSkin | null): boolean {
  catSkin = next;
  const saved = writeCatSkin(next);
  emit();
  return saved;
}

function getSeasonal(): LimitedAppearanceTheme {
  return listeners.size ? seasonal : resolveSeasonalLimitedAppearance();
}

export function getActiveLimitedAppearance(): LimitedAppearanceTheme {
  const current = getSeasonal();
  return current !== null && getLimitedAppearancePreference() === current ? current : null;
}

function refreshSeason(): void {
  const now = new Date();
  const next = resolveSeasonalLimitedAppearance(now);
  window.clearTimeout(midnightTimer);
  midnightTimer = window.setTimeout(
    refreshSeason,
    Math.max(1000, new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1).getTime() - now.getTime()),
  );
  if (next === seasonal) return;
  seasonal = next;
  emit();
}

function onStorage(event: StorageEvent): void {
  if (event.key === null) {
    preference = parsePreference(null);
    mascot = true;
    catSkin = null;
  } else if (event.key === STORAGE_KEY) preference = parsePreference(event.newValue);
  else if (event.key === MASCOT_KEY) mascot = event.newValue !== 'off';
  else if (event.key === CAT_SKIN_STORAGE_KEY) catSkin = readCatSkin();
  else return;
  emit();
}

function onVisibility(): void {
  if (!document.hidden) refreshSeason();
}

function stopWatching(): void {
  window.clearTimeout(midnightTimer);
  window.removeEventListener('storage', onStorage);
  document.removeEventListener('visibilitychange', onVisibility);
}

export function subscribeLimitedAppearance(listener: () => void): () => void {
  if (!listeners.size) {
    preference = readPreference();
    mascot = readMascot();
    catSkin = readCatSkin();
    seasonal = resolveSeasonalLimitedAppearance();
    refreshSeason();
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisibility);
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

export function useLimitedAppearanceCatSkin() {
  const skin = useSyncExternalStore(subscribeLimitedAppearance, getLimitedAppearanceCatSkin);
  return { skin, setSkin: setLimitedAppearanceCatSkin };
}

export function useSeasonalLimitedAppearance(): LimitedAppearanceTheme {
  return useSyncExternalStore(subscribeLimitedAppearance, getSeasonal);
}

export function useActiveLimitedAppearance(): LimitedAppearanceTheme {
  return useSyncExternalStore(subscribeLimitedAppearance, getActiveLimitedAppearance);
}

export function _resetLimitedAppearancePreferenceForTests(): void {
  preference = null;
  mascot = null;
  catSkin = null;
  listeners.clear();
  stopWatching();
}
