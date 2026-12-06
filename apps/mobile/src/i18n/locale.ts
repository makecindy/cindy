/**
 * 移动端 locale 常量与解析纯函数(与 desktop shared/locale.ts 保持一致)。
 *
 * 本模块保持零依赖(不 import expo / RN):偏好存储及其测试直接消费,
 * 读系统语言的 detectSystemLocale 在 systemLocale.ts。
 * 解析规则与 loginMessages.resolveLoginLocale 保持一致:zh-Hans/CN/SG → zh-CN，
 * zh-Hant/TW/HK/MO → zh-TW；葡语按地区选择，其它已支持语言按 language 子标签匹配。
 * 刻意用字符串前缀而非 Intl.Locale——Hermes 的 Intl 子集在各版本间能力不齐,
 * 前缀匹配对当前支持的语言足够且行为可预期。
 */

/** UI 支持的具体语言。 */
export const SUPPORTED_LOCALES = ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR", "id", "it", "zh-Hant-x-lzh", "zh-Hans-x-lzh"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** 文言等古典版本:只能手动选择;日期格式、服务端 locale 与内容语言按其现代底本(与 desktop 一致)。 */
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

/** 用户偏好:'system' = 跟随系统语言,由本模块在运行时解析。 */
export type LocalePreference = SupportedLocale | "system";

/** 缺 key / 无法解析系统语言时的回退语言(与 desktop 一致)。 */
export const DEFAULT_LOCALE: SupportedLocale = "en";

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return (
    typeof value === "string" &&
    (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === "system" || isSupportedLocale(value);
}

/** BCP 47 languageTag → 支持的 locale。大小写不敏感,null/undefined 兜底 en。 */
export function resolveSystemLocale(
  languageTag: string | null | undefined,
): SupportedLocale {
  const tag = languageTag?.trim().toLowerCase().replace(/_/g, "-") ?? "";
  // An app locale passed back through here keeps its identity, so the classical
  // editions (zh-Hant-x-lzh / zh-Hans-x-lzh) do not fold into zh-TW / zh-CN.
  // OS language tags never carry these private-use subtags.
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
    // The optional script subtag precedes the region; extension values cannot
    // select a different regional catalog (pt-PT-u-rg-brzzzz stays pt-PT).
    const parts = tag.split("-");
    const region = parts[/^[a-z]{4}$/.test(parts[1] ?? "") ? 2 : 1];
    return region === "br" ? "pt-BR" : "pt-PT";
  }
  if (isSupportedLocale(language)) return language;
  return DEFAULT_LOCALE;
}
