import { common as esCommon } from "./locales/es";
import { common as frCommon } from "./locales/fr";
import { common as deCommon } from "./locales/de";
import { common as ptPTCommon } from "./locales/pt-PT";
import { common as ptBRCommon } from "./locales/pt-BR";
import { common as idCommon } from "./locales/id";
import { common as lzhCommon } from "./locales/zh-Hant-x-lzh";
import { common as lzhHansCommon } from "./locales/zh-Hans-x-lzh";
import i18n, { type Resource } from "i18next";
import { initReactI18next } from "react-i18next";
import { BRAND_NAME } from "@cindy/maker-shared/branding";

import { common as enCommon } from "./locales/en";
import { common as zhCNCommon } from "./locales/zh-CN";
import { common as zhTWCommon } from "./locales/zh-TW";
import { common as jaCommon } from "./locales/ja";
import { common as koCommon } from "./locales/ko";
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  requiredLocalesFor,
  type SupportedLocale,
} from "./locale";
import { detectSystemLocale } from "./systemLocale";

export {
  DEFAULT_LOCALE,
  isLocalePreference,
  isSupportedLocale,
  requiredLocalesFor,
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

const MAX_LABELS = 4000;
const MAX_LABEL_VALUE_CHARS = 200;
const labels = new Map<string, string>();
let labelsLanguage: string | undefined;
let labelsResolvedLanguage: string | undefined;

function clearLabels(): void {
  labels.clear();
}
i18n.store.on("added", clearLabels);
i18n.store.on("removed", clearLabels);

function labelId(scope: string, key: unknown, options: unknown): string | null {
  if (typeof key !== "string") return null;
  let id = `${scope}\u0000${key}`;
  if (options === undefined) return id;
  if (options === null || typeof options !== "object" || Array.isArray(options)) return null;
  for (const name of Object.keys(options)) {
    const value = (options as Record<string, unknown>)[name];
    if (typeof value === "string") {
      if (value.length > MAX_LABEL_VALUE_CHARS) return null;
      id += `\u0000${name}\u0000s${value.length}:${value}`;
    } else if (value == null || typeof value === "number" || typeof value === "boolean") {
      id += `\u0000${name}\u0000${String(value)}`;
    } else {
      return null;
    }
  }
  return id;
}

function cachedLabel(id: string | null, translate: () => unknown): unknown {
  if (id === null) return translate();
  if (labelsLanguage !== i18n.language || labelsResolvedLanguage !== i18n.resolvedLanguage) {
    labels.clear();
    labelsLanguage = i18n.language;
    labelsResolvedLanguage = i18n.resolvedLanguage;
  }
  const known = labels.get(id);
  if (known !== undefined) return known;
  const label = translate();
  if (typeof label === "string") {
    if (labels.size >= MAX_LABELS) labels.clear();
    labels.set(id, label);
  }
  return label;
}

const originalGetFixedT = i18n.getFixedT.bind(i18n) as unknown as (...args: unknown[]) => (...params: unknown[]) => unknown;
i18n.getFixedT = (((lng: string | readonly string[] | null, ns?: unknown, keyPrefix?: unknown) => {
  ensureLocaleResources(lng);
  const fixedT = originalGetFixedT(lng, ns, keyPrefix);
  const scope = `fixed:${JSON.stringify([lng, ns, keyPrefix])}`;
  return Object.assign((...args: unknown[]) => cachedLabel(
    args.length <= 2 && typeof keyPrefix !== "function" ? labelId(scope, args[0], args[1]) : null,
    () => fixedT(...args),
  ), fixedT);
}) as unknown) as typeof i18n.getFixedT;

const originalT = i18n.t.bind(i18n) as unknown as (...params: unknown[]) => unknown;
i18n.t = (((...args: unknown[]) => cachedLabel(args.length <= 2 ? labelId("", args[0], args[1]) : null, () => {
  const options = typeof args[1] === "string" ? args[2] : args[1];
  if (options && typeof options === "object" && "lng" in options) {
    const lng = (options as { lng?: string }).lng;
    if (lng) ensureLocaleResources(lng);
  }
  return originalT(...args);
})) as unknown) as typeof i18n.t;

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
