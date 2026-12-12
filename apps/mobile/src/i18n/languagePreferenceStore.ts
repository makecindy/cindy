import AsyncStorage from '@react-native-async-storage/async-storage';

import { isSupportedLocale, type LocalePreference } from './locale';

const STORAGE_KEY = 'xdt-maker.mobile.language-preference.v1';

export async function readLanguagePreference(): Promise<LocalePreference> {
  const raw = await AsyncStorage.getItem(STORAGE_KEY).catch(() => null);
  return isSupportedLocale(raw) ? raw : 'system';
}

export async function saveLanguagePreference(
  preference: LocalePreference,
): Promise<void> {
  if (preference === 'system') {
    await AsyncStorage.removeItem(STORAGE_KEY).catch(() => undefined);
    return;
  }
  await AsyncStorage.setItem(STORAGE_KEY, preference).catch(() => undefined);
}

export const __testing = {
  storageKey: STORAGE_KEY,
};
