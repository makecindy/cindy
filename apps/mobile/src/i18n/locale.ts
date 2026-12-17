
export const SUPPORTED_LOCALES = ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR", "id", "it", "zh-Hant-x-lzh", "zh-Hans-x-lzh"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export const CLASSICAL_LOCALE_BASE = {
  "zh-Hant-x-lzh": "zh-TW",
  "zh-Hans-x-lzh": "zh-CN",
} as const satisfies Partial<Record<SupportedLocale, SupportedLocale>>;
export type ClassicalLocale = keyof typeof CLASSICAL_LOCALE_BASE;

export function isClassicalLocale(locale: string | null | undefined): locale is ClassicalLocale {
  return typeof locale === "string" && Object.prototype.hasOwnProperty.call(CLASSICAL_LOCALE_BASE, locale);
}

export function modernLocaleOf(locale: SupportedLocale): SupportedLocale {
  return isClassicalLocale(locale) ? CLASSICAL_LOCALE_BASE[locale] : locale;
}

export type LocalePreference = SupportedLocale | "system";

export const DEFAULT_LOCALE: SupportedLocale = "en";

export function requiredLocalesFor(locale: SupportedLocale): SupportedLocale[] {
  const locales: SupportedLocale[] = [locale];
  if (isClassicalLocale(locale)) {
    const base = CLASSICAL_LOCALE_BASE[locale];
    if (!locales.includes(base)) locales.push(base);
  }
  if (!locales.includes(DEFAULT_LOCALE)) locales.push(DEFAULT_LOCALE);
  return locales;
}

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return (
    typeof value === "string" &&
    (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === "system" || isSupportedLocale(value);
}

export function resolveSystemLocale(
  languageTag: string | null | undefined,
): SupportedLocale {
  const tag = languageTag?.trim().toLowerCase().replace(/_/g, "-") ?? "";
  const exact = SUPPORTED_LOCALES.find((locale) => locale.toLowerCase() === tag);
  if (exact) return exact;
  const language = tag.split("-")[0];
  if (tag.startsWith("zh")) {
    if (tag.includes("hans")) return "zh-CN";
    if (tag.includes("hant") || /(?:-|^)(?:tw|hk|mo)(?:-|$)/.test(tag))
      return "zh-TW";
    return "zh-CN";
  }
  if (language === "pt") {
    const parts = tag.split("-");
    const region = parts[/^[a-z]{4}$/.test(parts[1] ?? "") ? 2 : 1];
    return region === "br" ? "pt-BR" : "pt-PT";
  }
  if (isSupportedLocale(language)) return language;
  return DEFAULT_LOCALE;
}
