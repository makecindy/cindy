
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BRAND_NAME } from '@cindy/maker-shared/branding';
import {
  defaultClassicalReplyStyleFor,
  type ClassicalReplyStyleId,
} from '@cindy/maker-shared/classical-reply';

import {
  DEFAULT_LOCALE,
  resolvePreferredSystemLocale,
  SUPPORTED_LOCALES,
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

// Only English is bundled statically in the main process; the remaining 12
// renderer catalogs (~19 MB UTF-8 -> ~90+ MB UTF-16 script source + parsed V8
// heap objects) are read synchronously on first lookup so main keeps only the
// active locale(s) in memory.
const enBundle: LocaleBundle = withCloudStringsForLocale('en', enCommon as LocaleBundle);
const loadedBundles = new Map<SupportedLocale, LocaleBundle>([['en', enBundle]]);

function resolveCurrentDir(): string {
  if (typeof __dirname === 'string' && __dirname.length > 0) return __dirname;
  return path.dirname(fileURLToPath(import.meta.url));
}

function loadLocaleBundleFromDisk(locale: SupportedLocale): LocaleBundle {
  const dir = resolveCurrentDir();
  const candidates = [
    // Bundled Desktop (.vite/build/i18n-locales/<locale>.json) and packaged Host (bin/i18n-locales/<locale>.json).
    path.join(dir, 'i18n-locales', `${locale}.json`),
    // Source / Vitest / Host tsx execution (apps/desktop/src/main/i18n.ts -> ../renderer/i18n/locales/<locale>/common.json).
    path.resolve(dir, '../renderer/i18n/locales', locale, 'common.json'),
  ];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as LocaleBundle;
      if (parsed && typeof parsed === 'object') {
        return withCloudStringsForLocale(locale, parsed);
      }
    } catch {
      // Try next candidate; missing files fall back cleanly to DEFAULT_LOCALE via FALLBACK_CHAIN.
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

/**
 * Receipt wording for every dialect, for the shared formatter. Built from the compact generated
 * cross-locale table (~21 KB) so loading all 13 full catalogs into Main heap is avoided.
 */
export const forwardedRequestCopyTable: ForwardedRequestCopyTable = Object.fromEntries(
  SUPPORTED_LOCALES.map(locale => [locale, forwardedRequestCopyOf(locale)]),
) as ForwardedRequestCopyTable;

setForwardedRequestCopyTable(forwardedRequestCopyTable);

/**
 * 与 renderer i18next 的 fallbackLng 对齐:缺 key 先落本 locale 再落 en。
 * 链尾统一由 t() 落回 key 本身。
 */
const FALLBACK_CHAIN: Record<SupportedLocale, readonly SupportedLocale[]> = {
  es: ['es', 'en'],
  fr: ['fr', 'en'],
  de: ['de', 'en'],
  'pt-PT': ['pt-PT', 'en'],
  'pt-BR': ['pt-BR', 'en'],
  id: ['id', 'en'],
  it: ['it', 'en'],
  // 文言版缺 key 先落其现代底本，再落英文。
  'zh-Hant-x-lzh': ['zh-Hant-x-lzh', 'zh-TW', 'en'],
  'zh-Hans-x-lzh': ['zh-Hans-x-lzh', 'zh-CN', 'en'],
  'zh-CN': ['zh-CN', 'en'],
  'zh-TW': ['zh-TW', 'zh-CN', 'en'],
  en: ['en'],
  ja: ['ja', 'en'],
  ko: ['ko', 'en'],
};

/** Shared locale and fallback rules. Only system language discovery is platform specific. */
export function createMainI18n(resolveSystemLanguages: () => string[]) {
  let cachedLocale: SupportedLocale | null = null;

  function resolveOsLocale(): SupportedLocale {
    let languages: string[] = [];
    try {
      languages = resolveSystemLanguages();
    } catch {
      /* platform not ready */
    }
    return languages.length ? resolvePreferredSystemLocale(languages) : DEFAULT_LOCALE;
  }

  function getMainLocale(): SupportedLocale {
    if (cachedLocale) return cachedLocale;
    cachedLocale = resolveOsLocale();
    return cachedLocale;
  }

  /**
   * Keep main-process native surfaces in sync with the renderer language
   * preference after the renderer has mounted.
   */
  function setMainLocale(locale: SupportedLocale): void {
    cachedLocale = locale;
  }

  let classicalStyle: ClassicalReplyStyleId | null = null;

  /**
   * This computer's classical output style, mirrored from the renderer next to the
   * language. Remote clients send their own with each turn. Until the renderer reports
   * one, the interface language decides (see defaultClassicalReplyStyleFor).
   */
  function setMainClassicalStyle(style: ClassicalReplyStyleId): void {
    classicalStyle = style;
  }

  function getMainClassicalStyle(): ClassicalReplyStyleId {
    return classicalStyle ?? defaultClassicalReplyStyleFor(getMainLocale());
  }

  /**
   * Resolved main-side locale (renderer preference after sync, OS fallback
   * before). learn-host 用它决定蒸馏自述的语言(跟随系统语言配置,规则 9:
   * 用代码注入确定性语言,不靠模型从请求里猜)。
   */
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

  /**
   * Translate a dot-path key (e.g. 'update.moveToApplications.title') using
   * the OS-resolved main-side locale, walking the locale's FALLBACK_CHAIN
   * (zh-TW → zh-CN → en; others → en), then falling back to the key itself.
   *
   * 与 renderer i18next 的 interpolation.defaultVariables 对齐:locale 文案里的
   * {{appName}} 由品牌常量注入(本迷你 i18n 不支持其它变量,main 消费的 key 若
   * 需要更多插值,应像 bootstrap 菜单那样在调用点自行 replace)。
   */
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

  /**
   * Plural form of `key` for `count`, i18next-style: picks `<key>_<plural category>` for the
   * locale (falling back to `<key>_other`) and fills `{{count}}`.
   */
  function tCount(key: string, count: number, locale?: SupportedLocale): string {
    const loc = locale ?? getMainLocale();
    let category = 'other';
    try {
      category = new Intl.PluralRules(loc).select(count);
    } catch {
      // Unknown tag: `other` is always present.
    }
    const raw =
      rawMainString(`${key}_${category}`, loc) ?? rawMainString(`${key}_other`, loc) ?? key;
    return raw.replaceAll('{{count}}', String(count));
  }

  /**
   * 测试专用:用注入的资源表跑同一条 fallback 链(i18nFallback.test.ts 用人为
   * 删 key 的隔离负 fixture 验证 zh-TW → zh-CN → en → key,不污染真实资源)。
   */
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

  /**
   * Raw template for `key` (no interpolation) walking the same fallback chain as t(), or null
   * when no locale has it. For native surfaces that fill their own placeholders.
   */
  function rawMainString(key: string, locale?: SupportedLocale): string | null {
    const loc = locale ?? getMainLocale();
    for (const chainLocale of FALLBACK_CHAIN[loc]) {
      const raw = lookup(getLocaleBundle(chainLocale), key);
      if (raw !== null) return raw.replaceAll('{{appName}}', BRAND_NAME);
    }
    return null;
  }

  /** Leaf keys under `prefix` in the default locale, relative to `prefix` (dot-separated). */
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
