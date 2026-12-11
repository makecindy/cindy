import esCommon from "./locales/es";
import frCommon from "./locales/fr";
import deCommon from "./locales/de";
import ptPTCommon from "./locales/pt-PT";
import ptBRCommon from "./locales/pt-BR";
import idCommon from "./locales/id";
import lzhCommon from "./locales/zh-Hant-x-lzh";
import lzhHansCommon from "./locales/zh-Hans-x-lzh";
import i18n, { type Resource } from "i18next";
import { initReactI18next } from "react-i18next";
import { BRAND_NAME } from "@cindy/maker-shared/branding";

import enCommon from "./locales/en";
import zhCNCommon from "./locales/zh-CN";
import zhTWCommon from "./locales/zh-TW";
import jaCommon from "./locales/ja";
import koCommon from "./locales/ko";
import {
  CLASSICAL_LOCALE_BASE,
  DEFAULT_LOCALE,
  isClassicalLocale,
  isSupportedLocale,
  type SupportedLocale,
} from "./locale";
import { detectSystemLocale } from "./systemLocale";

export {
  DEFAULT_LOCALE,
  isLocalePreference,
  isSupportedLocale,
  resolveSystemLocale,
  SUPPORTED_LOCALES,
} from "./locale";
export type { LocalePreference, SupportedLocale } from "./locale";
export { detectSystemLocale } from "./systemLocale";

type LocaleResource = Record<string, unknown>;

function loadLocaleResource(locale: SupportedLocale): LocaleResource {
  switch (locale) {
    case "en":
      return enCommon;
    case "zh-CN":
      return zhCNCommon;
    case "zh-TW":
      return zhTWCommon;
    case "ja":
      return jaCommon;
    case "ko":
      return koCommon;
    case "es":
      return esCommon;
    case "fr":
      return frCommon;
    case "de":
      return deCommon;
    case "pt-PT":
      return ptPTCommon;
    case "pt-BR":
      return ptBRCommon;
    case "id":
      return idCommon;
    case "zh-Hant-x-lzh":
      return lzhCommon;
    case "zh-Hans-x-lzh":
      return lzhHansCommon;
  }
}

export function requiredLocalesFor(locale: SupportedLocale): SupportedLocale[] {
  const locales: SupportedLocale[] = [locale];
  if (isClassicalLocale(locale)) {
    const base = CLASSICAL_LOCALE_BASE[locale];
    if (!locales.includes(base)) locales.push(base);
  }
  if (!locales.includes(DEFAULT_LOCALE)) locales.push(DEFAULT_LOCALE);
  return locales;
}

function buildInitialResources(initialLocale: SupportedLocale): Resource {
  const resources: Resource = {};
  for (const locale of requiredLocalesFor(initialLocale)) {
    resources[locale] = { common: loadLocaleResource(locale) };
  }
  return resources;
}

function ensureSingleLocale(locale: string): void {
  if (!isSupportedLocale(locale)) return;
  for (const target of requiredLocalesFor(locale)) {
    if (!i18n.hasResourceBundle(target, "common")) {
      i18n.addResourceBundle(target, "common", loadLocaleResource(target), true, false);
    }
  }
}

export function ensureLocaleResources(
  locale: string | readonly string[] | null | undefined,
): void {
  if (!locale) return;
  if (typeof locale === "string") {
    ensureSingleLocale(locale);
    return;
  }
  for (const item of locale) {
    ensureSingleLocale(item);
  }
}

const initialLocale = detectSystemLocale();

void i18n.use(initReactI18next).init({
  resources: buildInitialResources(initialLocale),
  lng: initialLocale,
  fallbackLng: {
    "zh-Hant-x-lzh": ["zh-TW", DEFAULT_LOCALE],
    "zh-Hans-x-lzh": ["zh-CN", DEFAULT_LOCALE],
    default: [DEFAULT_LOCALE],
  },
  defaultNS: "common",
  ns: ["common"],
  interpolation: {
    escapeValue: false,
    defaultVariables: { appName: BRAND_NAME },
  },
  parseMissingKeyHandler(key: string, defaultValue?: string) {
    if (
      key.startsWith('session.remoteError.') ||
      key.startsWith('deviceLink.remoteError.') ||
      key.startsWith('apiErrors.')
    ) {
      const lng = i18n.resolvedLanguage || i18n.language;
      const fallback =
        i18n.getResource(lng, 'common', 'session.tail.replyFailed') ??
        i18n.getResource('en', 'common', 'session.tail.replyFailed');
      if (typeof fallback === 'string' && key !== 'session.tail.replyFailed') return fallback;
    }
    return defaultValue ?? key;
  },
  returnNull: false,
});

const originalChangeLanguage = i18n.changeLanguage.bind(i18n);
i18n.changeLanguage = ((lng, callback) => {
  ensureLocaleResources(lng);
  return originalChangeLanguage(lng, callback);
}) as typeof i18n.changeLanguage;

const originalGetFixedT = i18n.getFixedT.bind(i18n);
i18n.getFixedT = ((lng: string | readonly string[] | null, ns?: unknown, keyPrefix?: unknown) => {
  ensureLocaleResources(lng);
  return (originalGetFixedT as (...args: unknown[]) => ReturnType<typeof i18n.getFixedT>)(
    lng,
    ns,
    keyPrefix,
  );
}) as typeof i18n.getFixedT;

const originalT = i18n.t.bind(i18n) as unknown as (...params: unknown[]) => unknown;
i18n.t = (((...args: unknown[]) => {
  const options = typeof args[1] === "string" ? args[2] : args[1];
  if (options && typeof options === "object" && "lng" in options) {
    const lng = (options as { lng?: string }).lng;
    if (lng) ensureLocaleResources(lng);
  }
  return originalT(...args);
}) as unknown) as typeof i18n.t;

const originalExists = i18n.exists.bind(i18n);
i18n.exists = ((key: unknown, options?: unknown) => {
  if (options && typeof options === "object" && "lng" in options) {
    const lng = (options as { lng?: string }).lng;
    if (lng) ensureLocaleResources(lng);
  }
  return (originalExists as (...params: unknown[]) => boolean)(key, options);
}) as typeof i18n.exists;

export { i18n };
export default i18n;
