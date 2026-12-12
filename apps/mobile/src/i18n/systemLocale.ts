import { getLocales } from 'expo-localization';

import { resolveSystemLocale, type SupportedLocale } from './locale';

export function detectSystemLocale(): SupportedLocale {
  return resolveSystemLocale(getLocales()[0]?.languageTag);
}
