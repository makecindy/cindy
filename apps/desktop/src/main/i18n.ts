import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import {
  defaultClassicalReplyStyleFor,
  type ClassicalReplyStyleId,
} from '@cindy/maker-shared/classical-reply';

import {
  DEFAULT_LOCALE,
  isLocalePreference,
  resolvePreferredSystemLocale,
  SUPPORTED_LOCALES,
  type LocalePreference,
  type SupportedLocale,
} from '../shared/locale.js';
import {
  setForwardedRequestCopyTable,
  type ForwardedRequestCopy,
  type ForwardedRequestCopyTable,
} from '../shared/forwardedRequest.js';

import { withCloudStringsForLocale } from './cloudStrings.js';
import enCommon from '../renderer/i18n/locales/en/common.json';
import crossLocaleStrings from '../renderer/i18n/crossLocaleStrings.generated.json';

type LocaleBundle = Record<string, unknown>;

const enBundle: LocaleBundle = withCloudStringsForLocale('en', enCommon as LocaleBundle);
const loadedBundles = new Map<SupportedLocale, LocaleBundle>([['en', enBundle]]);

function resolveCurrentDir(): string {
  if (typeof __dirname === 'string' && __dirname.length > 0) return __dirname;
  return path.dirname(fileURLToPath(import.meta.url));
}

function loadLocaleBundleFromDisk(locale: SupportedLocale): LocaleBundle {
  const dir = resolveCurrentDir();
  const candidates = [
    path.join(dir, 'i18n-locales', `${locale}.json.gz`),
    path.join(dir, 'i18n-locales', `${locale}.json`),
    path.resolve(dir, '../renderer/i18n/locales', locale, 'common.json'),
  ];
  for (const candidate of candidates) {
    try {
      const raw = candidate.endsWith('.gz')
        ? gunzipSync(fs.readFileSync(candidate)).toString('utf8')
        : fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as LocaleBundle;
      if (parsed && typeof parsed === 'object') {
        return withCloudStringsForLocale(locale, parsed);
      }
    } catch {
    }
  }
  return {};
}

function getLocaleBundle(locale: SupportedLocale): LocaleBundle {
  const cached = loadedBundles.get(locale);
  if (cached) return cached;
  const loaded = loadLocaleBundleFromDisk(locale);
  loadedBundles.set(locale, loaded);
  return loaded;
}

const crossLocaleTable: Partial<Record<string, Record<string, string>>> = crossLocaleStrings;

function forwardedRequestCopyOf(locale: SupportedLocale): ForwardedRequestCopy {
  const entries = crossLocaleTable[locale];
  const read = (key: keyof ForwardedRequestCopy): string => {
    const value = entries?.[`forwardedRequest.${key}`];
    if (typeof value !== 'string') {
      throw new Error(`forwardedRequest.${key} missing in ${locale}`);
    }
    return value;
  };
  return {
    sourcePresent: read('sourcePresent'),
    sourceMissing: read('sourceMissing'),
    userPrefix: read('userPrefix'),
    agentPrefix: read('agentPrefix'),
  };
}

export const forwardedRequestCopyTable: ForwardedRequestCopyTable = Object.fromEntries(
  SUPPORTED_LOCALES.map(locale => [locale, forwardedRequestCopyOf(locale)]),
) as ForwardedRequestCopyTable;

setForwardedRequestCopyTable(forwardedRequestCopyTable);

const FALLBACK_CHAIN: Record<SupportedLocale, readonly SupportedLocale[]> = {
  es: ['es', 'en'],
  fr: ['fr', 'en'],
  de: ['de', 'en'],
  'pt-PT': ['pt-PT', 'en'],
  'pt-BR': ['pt-BR', 'en'],
  id: ['id', 'en'],
  'zh-Hant-x-lzh': ['zh-Hant-x-lzh', 'zh-TW', 'en'],
  'zh-Hans-x-lzh': ['zh-Hans-x-lzh', 'zh-CN', 'en'],
  'zh-CN': ['zh-CN', 'en'],
  'zh-TW': ['zh-TW', 'zh-CN', 'en'],
  en: ['en'],
  ja: ['ja', 'en'],
  ko: ['ko', 'en'],
};

const DISPLAY_LANGUAGE_FILE = 'display-language.json';
const DISPLAY_LANGUAGE_MAX_BYTES = 1024;

export interface DisplayLanguageApp {
  getPreferredSystemLanguages?: () => string[];
  getLocale?: () => string;
}

export interface ResolveDisplayLanguagesOptions {
  profileDirs?: readonly (string | null | undefined)[];
  app?: DisplayLanguageApp | null;
}

function readSavedDisplayLanguage(profileDir: string): LocalePreference | null {
  let fd: number | undefined;
  try {
    const filePath = path.join(profileDir, DISPLAY_LANGUAGE_FILE);
    const linkStat = fs.lstatSync(filePath, { bigint: true });
    if (!linkStat.isFile() || linkStat.size <= 0n || linkStat.size > BigInt(DISPLAY_LANGUAGE_MAX_BYTES)) {
      return null;
    }
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size <= 0n || stat.size > BigInt(DISPLAY_LANGUAGE_MAX_BYTES)) {
      return null;
    }
    const size = Number(stat.size);
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    const raw = buffer.subarray(0, offset).toString('utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as unknown;
    const language = parsed && typeof parsed === 'object' && 'language' in parsed
      ? (parsed as { language?: unknown }).language
      : null;
    return isLocalePreference(language) ? language : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}

export function resolveDisplayLanguages(options: ResolveDisplayLanguagesOptions = {}): string[] {
  const seen = new Set<string>();
  for (const dir of options.profileDirs ?? []) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const saved = readSavedDisplayLanguage(dir);
    if (saved === 'system') break;
    if (saved) return [saved];
  }
  const activeApp = options.app ?? null;
  const preferred: string[] = [];
  try {
    for (const lang of activeApp?.getPreferredSystemLanguages?.() ?? []) {
      if (typeof lang === 'string' && lang.trim()) preferred.push(lang);
    }
  } catch {
  }
  if (preferred.length) return preferred;
  try {
    const locale = activeApp?.getLocale?.();
    if (typeof locale === 'string' && locale.trim()) return [locale];
  } catch {
  }
  if (!activeApp) {
    try {
      const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
      if (intlLocale) return [intlLocale];
    } catch {
    }
  }
  return [];
}

export function createMainI18n(resolveSystemLanguages: () => string[]) {
  let cachedLocale: SupportedLocale | null = null;

  function resolveOsLocale(): SupportedLocale {
    let languages: string[] = [];
    try {
      languages = resolveSystemLanguages();
    } catch {
    }
    return languages.length ? resolvePreferredSystemLocale(languages) : DEFAULT_LOCALE;
  }

  function getMainLocale(): SupportedLocale {
    if (cachedLocale) return cachedLocale;
    cachedLocale = resolveOsLocale();
    return cachedLocale;
  }

  function setMainLocale(locale: SupportedLocale): void {
    cachedLocale = locale;
  }

  let classicalStyle: ClassicalReplyStyleId | null = null;

  function setMainClassicalStyle(style: ClassicalReplyStyleId): void {
    classicalStyle = style;
  }

  function getMainClassicalStyle(): ClassicalReplyStyleId {
    return classicalStyle ?? defaultClassicalReplyStyleFor(getMainLocale());
  }

  function getResolvedMainLocale(): SupportedLocale {
    return getMainLocale();
  }

  function lookup(bundle: Record<string, unknown>, key: string): string | null {
    let cur: unknown = bundle;
    for (const part of key.split('.')) {
      if (typeof cur !== 'object' || cur === null) return null;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === 'string' ? cur : null;
  }

  function t(key: string, locale?: SupportedLocale): string {
    const loc = locale ?? getMainLocale();
    let raw: string | null = null;
    for (const chainLocale of FALLBACK_CHAIN[loc]) {
      raw = lookup(getLocaleBundle(chainLocale), key);
      if (raw !== null) break;
    }
    raw ??= lookup(getLocaleBundle(DEFAULT_LOCALE), key) ?? key;
    return raw.replaceAll('{{appName}}', BRAND_NAME);
  }

  function tCount(key: string, count: number, locale?: SupportedLocale): string {
    const loc = locale ?? getMainLocale();
    let category = 'other';
    try {
      category = new Intl.PluralRules(loc).select(count);
    } catch {
    }
    const raw =
      rawMainString(`${key}_${category}`, loc) ?? rawMainString(`${key}_other`, loc) ?? key;
    return raw.replaceAll('{{count}}', String(count));
  }

  function lookupWithFallbackForTest(
    bundles: Partial<Record<SupportedLocale, Record<string, unknown>>>,
    locale: SupportedLocale,
    key: string,
  ): string {
    for (const chainLocale of FALLBACK_CHAIN[locale]) {
      const bundle = bundles[chainLocale];
      if (!bundle) continue;
      const raw = lookup(bundle, key);
      if (raw !== null) return raw;
    }
    const fallbackBundle = bundles[DEFAULT_LOCALE];
    return (fallbackBundle ? lookup(fallbackBundle, key) : null) ?? key;
  }

  function rawMainString(key: string, locale?: SupportedLocale): string | null {
    const loc = locale ?? getMainLocale();
    for (const chainLocale of FALLBACK_CHAIN[loc]) {
      const raw = lookup(getLocaleBundle(chainLocale), key);
      if (raw !== null) return raw.replaceAll('{{appName}}', BRAND_NAME);
    }
    return null;
  }

  function mainStringKeysUnder(prefix: string): string[] {
    let cur: unknown = getLocaleBundle(DEFAULT_LOCALE);
    for (const part of prefix.split('.')) {
      if (typeof cur !== 'object' || cur === null) return [];
      cur = (cur as Record<string, unknown>)[part];
    }
    const keys: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (typeof node === 'string') {
        keys.push(path);
        return;
      }
      if (typeof node !== 'object' || node === null) return;
      for (const [key, value] of Object.entries(node)) walk(value, path ? `${path}.${key}` : key);
    };
    walk(cur, '');
    return keys;
  }

  return {
    setMainLocale,
    setMainClassicalStyle,
    getMainClassicalStyle,
    getResolvedMainLocale,
    t,
    tCount,
    lookupWithFallbackForTest,
    rawMainString,
    mainStringKeysUnder,
  };
}
