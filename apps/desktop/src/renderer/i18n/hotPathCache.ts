import type { i18n as I18nInstance } from 'i18next';

const MAX_FORMAT_CACHE_ENTRIES = 128;
const MAX_HIERARCHY_CACHE_ENTRIES = 128;
const MAX_PLAIN_TRANSLATION_CACHE_ENTRIES = 2048;

const INSTALLED = new WeakSet<I18nInstance>();

interface LanguageUtilsLike {
  formatLanguageCode?: (code: string) => string;
  toResolveHierarchy?: (code: string, fallbackCode?: unknown) => string[];
}

interface TranslatorLike {
  language?: string;
  translate?: (...args: unknown[]) => unknown;
}

interface ResourceStoreLike {
  on?: (event: string, listener: () => void) => void;
}

function getPlainOptionsNamespace(
  options: unknown,
): { cacheable: true; explicitNs?: string; lng?: string } | { cacheable: false } {
  if (options === undefined) {
    return { cacheable: true };
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    return { cacheable: false };
  }
  const record = options as Record<string, unknown>;
  let explicitNs: string | undefined;
  let lng: string | undefined;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (value === undefined) continue;
    if (key === 'lngs') {
      if (value !== null) return { cacheable: false };
      continue;
    }
    if (key === 'ns') {
      if (typeof value === 'string') {
        explicitNs = value;
      } else if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') {
        explicitNs = value[0];
      } else {
        return { cacheable: false };
      }
      continue;
    }
    if (key === 'lng') {
      if (typeof value === 'string') {
        lng = value;
      } else if (value !== null) {
        return { cacheable: false };
      }
      continue;
    }
    // Any interpolation variable, count, context, defaultValue, returnObjects,
    // keyPrefix, fallbackLng, etc. bypasses the plain-string cache.
    return { cacheable: false };
  }
  return { cacheable: true, explicitNs, lng };
}

/**
 * Memoize i18next's hottest lookup paths on an initialized instance:
 *
 * 1. `languageUtils.formatLanguageCode` — i18next calls `Intl.getCanonicalLocales(code)`
 *    on every `t()` call for hyphenated locales (`zh-CN`, `zh-TW`, `pt-BR`, etc.).
 * 2. `languageUtils.toResolveHierarchy` — avoids recomputing fallback chains on every
 *    `t()` call while returning a shallow copy so callers (such as i18next's
 *    `setResolvedLanguage`) cannot mutate cached entries.
 * 3. `translator.translate` — caches plain option-free string key lookups (including
 *    `react-i18next`'s `getFixedT` shape `{ lngs: null, ns: 'common' }`), invalidated
 *    automatically on language/resource mutations.
 */
export function installI18nHotPathCache(instance: I18nInstance): void {
  if (INSTALLED.has(instance)) return;

  const services = instance.services as {
    languageUtils?: LanguageUtilsLike;
    resourceStore?: ResourceStoreLike;
  } | undefined;
  const languageUtils = services?.languageUtils;
  const translator = (instance as unknown as { translator?: TranslatorLike }).translator;
  if (!languageUtils && !translator) return;

  INSTALLED.add(instance);

  const formatCache = new Map<string, string>();
  const hierarchyCache = new Map<string, string[]>();
  const plainCache = new Map<string, string>();

  const clearLookupCaches = () => {
    hierarchyCache.clear();
    plainCache.clear();
  };

  if (languageUtils?.formatLanguageCode) {
    const originalFormat = languageUtils.formatLanguageCode.bind(languageUtils);
    languageUtils.formatLanguageCode = (code: string): string => {
      if (typeof code !== 'string') return originalFormat(code);
      const cached = formatCache.get(code);
      if (cached !== undefined) return cached;
      const formatted = originalFormat(code);
      if (formatCache.size >= MAX_FORMAT_CACHE_ENTRIES) formatCache.clear();
      formatCache.set(code, formatted);
      return formatted;
    };
  }

  if (languageUtils?.toResolveHierarchy) {
    const originalHierarchy = languageUtils.toResolveHierarchy.bind(languageUtils);
    languageUtils.toResolveHierarchy = (code: string, fallbackCode?: unknown): string[] => {
      if (
        typeof code === 'string' &&
        (fallbackCode === undefined || fallbackCode === false || typeof fallbackCode === 'string')
      ) {
        const fbKey =
          fallbackCode === undefined
            ? 'u'
            : fallbackCode === false
              ? 'f'
              : `s:${fallbackCode}`;
        const cacheKey = `${code}\0${fbKey}`;
        const cached = hierarchyCache.get(cacheKey);
        if (cached !== undefined) return cached.slice();
        const resolved = originalHierarchy(code, fallbackCode);
        if (hierarchyCache.size >= MAX_HIERARCHY_CACHE_ENTRIES) hierarchyCache.clear();
        hierarchyCache.set(cacheKey, resolved.slice());
        return resolved;
      }
      return originalHierarchy(code, fallbackCode);
    };
  }

  if (translator?.translate) {
    const originalTranslate = translator.translate.bind(translator);
    translator.translate = (...args: unknown[]): unknown => {
      const keys = args[0];
      const options = args[1];
      if (
        (args.length <= 2 || (args.length === 3 && args[2] === undefined)) &&
        typeof keys === 'string' &&
        !instance.options?.saveMissing
      ) {
        const parsed = getPlainOptionsNamespace(options);
        if (parsed.cacheable) {
          let nsKey: string;
          if (parsed.explicitNs !== undefined) {
            nsKey = `s:${parsed.explicitNs}`;
          } else {
            const rawDefaultNS = instance.options?.defaultNS;
            if (typeof rawDefaultNS === 'string') {
              nsKey = `s:${rawDefaultNS}`;
            } else if (Array.isArray(rawDefaultNS)) {
              nsKey =
                rawDefaultNS.length === 1 && typeof rawDefaultNS[0] === 'string'
                  ? `s:${rawDefaultNS[0]}`
                  : `m:${rawDefaultNS.join('\x1f')}`;
            } else {
              nsKey = 's:translation';
            }
          }
          const activeLng = parsed.lng ?? translator.language ?? instance.language ?? '';
          const cacheKey = `${activeLng}\0${nsKey}\0${keys}`;
          const cached = plainCache.get(cacheKey);
          if (cached !== undefined) return cached;
          const result = originalTranslate(...args);
          if (typeof result === 'string') {
            if (plainCache.size >= MAX_PLAIN_TRANSLATION_CACHE_ENTRIES) plainCache.clear();
            plainCache.set(cacheKey, result);
          }
          return result;
        }
      }
      return originalTranslate(...args);
    };
  }

  instance.on('languageChanged', clearLookupCaches);
  instance.on('loaded', clearLookupCaches);
  services?.resourceStore?.on?.('added', clearLookupCaches);
  services?.resourceStore?.on?.('removed', clearLookupCaches);
}
