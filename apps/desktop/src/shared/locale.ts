export const SUPPORTED_LOCALES = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'pt-PT', 'pt-BR', 'id', 'zh-Hant-x-lzh', 'zh-Hans-x-lzh'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export const CLASSICAL_LOCALE_BASE = {
  'zh-Hant-x-lzh': 'zh-TW',
  'zh-Hans-x-lzh': 'zh-CN',
} as const satisfies Partial<Record<SupportedLocale, SupportedLocale>>;
export type ClassicalLocale = keyof typeof CLASSICAL_LOCALE_BASE;

export function isClassicalLocale(locale: string | null | undefined): locale is ClassicalLocale {
  return typeof locale === 'string' && Object.prototype.hasOwnProperty.call(CLASSICAL_LOCALE_BASE, locale);
}

export function modernLocaleOf(locale: SupportedLocale): SupportedLocale {
  return isClassicalLocale(locale) ? CLASSICAL_LOCALE_BASE[locale] : locale;
}

export type LocalePreference = SupportedLocale | 'system';

export const LOCALE_STORAGE_KEY = 'language';

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || (typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value));
}

export const DEFAULT_LOCALE: SupportedLocale = 'en';

function normalizeLocaleTag(raw: string | undefined | null): string | null {
  const value = raw?.trim();
  if (!value || /[\r\n\u2028\u2029]/u.test(value)) return null;
  const tag = value.replace(/_/g, '-').split('.', 1)[0];
  if (!tag) return null;

  try {
    return new Intl.Locale(tag).toString();
  } catch {
    return null;
  }
}

function getLanguageCode(raw: string | undefined | null): string | null {
  const tag = normalizeLocaleTag(raw);
  if (!tag) return null;

  try {
    return new Intl.Locale(tag).language.toLowerCase();
  } catch {
    return null;
  }
}

const LOCALE_BY_TAG = new Map<string, SupportedLocale>();
const UNIQUE_LOCALE_BY_LANGUAGE = new Map<string, SupportedLocale>();
const localeCountByLanguage = new Map<string, number>();

for (const locale of SUPPORTED_LOCALES) {
  const tag = normalizeLocaleTag(locale);
  const language = getLanguageCode(locale);
  if (tag) LOCALE_BY_TAG.set(tag.toLowerCase(), locale);
  if (language) {
    localeCountByLanguage.set(language, (localeCountByLanguage.get(language) ?? 0) + 1);
  }
}

for (const locale of SUPPORTED_LOCALES) {
  const language = getLanguageCode(locale);
  if (language && localeCountByLanguage.get(language) === 1) {
    UNIQUE_LOCALE_BY_LANGUAGE.set(language, locale);
  }
}

function matchSupportedLocale(raw: string | undefined | null): SupportedLocale | null {
  const tag = normalizeLocaleTag(raw);
  if (tag) {
    const exact = LOCALE_BY_TAG.get(tag.toLowerCase());
    if (exact) return exact;
  }

  const language = getLanguageCode(raw);
  if (language === 'pt') {
    const tag = normalizeLocaleTag(raw);
    return tag && new Intl.Locale(tag).region === 'BR' ? 'pt-BR' : 'pt-PT';
  }
  return language ? (UNIQUE_LOCALE_BY_LANGUAGE.get(language) ?? null) : null;
}

function matchSystemLocale(raw: string | undefined | null): SupportedLocale | null {
  const normalized = normalizeLocaleTag(raw);
  const language = getLanguageCode(raw);
  const exact = normalized ? LOCALE_BY_TAG.get(normalized.toLowerCase()) : undefined;
  if (exact) return exact;
  if (language === 'zh') {
    const intlLocale = normalized ? new Intl.Locale(normalized) : null;
    const script = intlLocale?.script?.toLowerCase() ?? '';
    const region = intlLocale?.region?.toLowerCase() ?? '';
    if (script === 'hans') return 'zh-CN';
    if (script === 'hant') return 'zh-TW';
    if (['cn', 'sg'].includes(region)) return 'zh-CN';
    if (['tw', 'hk', 'mo'].includes(region)) return 'zh-TW';
    return 'zh-CN';
  }
  return matchSupportedLocale(raw);
}

export function matchSystemLocaleTag(raw: string | undefined | null): SupportedLocale | null {
  return matchSystemLocale(raw);
}

export function resolveSystemLocale(raw: string | undefined | null): SupportedLocale {
  return matchSystemLocale(raw) ?? DEFAULT_LOCALE;
}

export function resolvePreferredSystemLocale(
  rawLocales: readonly (string | undefined | null)[],
): SupportedLocale {
  for (const raw of rawLocales) {
    const locale = matchSystemLocale(raw);
    if (locale) return locale;
  }
  return DEFAULT_LOCALE;
}
