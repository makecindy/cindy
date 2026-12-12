import AsyncStorage from '@react-native-async-storage/async-storage';

import type { ThemeMode } from './tokens';

export type ThemePreference = 'system' | ThemeMode;

export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'light', 'dark'];

const STORAGE_KEY = 'cindy.mobile.theme-preference.v1';

function isThemeOverride(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark';
}

export function resolveThemeMode(
  preference: ThemePreference,
  systemScheme: string | null | undefined,
): ThemeMode {
  if (preference !== 'system') return preference;
  return systemScheme === 'dark' ? 'dark' : 'light';
}

export async function readThemePreference(): Promise<ThemePreference> {
  const raw = await AsyncStorage.getItem(STORAGE_KEY).catch(() => null);
  return isThemeOverride(raw) ? raw : 'system';
}

export async function saveThemePreference(preference: ThemePreference): Promise<void> {
  if (preference === 'system') {
    await AsyncStorage.removeItem(STORAGE_KEY);
    return;
  }
  await AsyncStorage.setItem(STORAGE_KEY, preference);
}

export const __testing = {
  storageKey: STORAGE_KEY,
};
