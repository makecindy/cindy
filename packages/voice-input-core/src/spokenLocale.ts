export type InferredSpokenLocale = 'zh-CN' | 'zh-TW' | 'ja-JP' | 'ko-KR' | 'th-TH' | 'en-US';

const SPEECH_LOCALE_BY_APP_LANGUAGE: Record<string, string> = {
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  'zh-Hans-x-lzh': 'zh-CN',
  'zh-Hant-x-lzh': 'zh-TW',
  en: 'en-US',
  ja: 'ja-JP',
  ko: 'ko-KR',
  de: 'de-DE',
  es: 'es-ES',
  fr: 'fr-FR',
  id: 'id-ID',
  'pt-BR': 'pt-BR',
  'pt-PT': 'pt-PT',
  th: 'th-TH',
};

const KANA_PATTERN = /[\u3040-\u309f\u30a0-\u30ff]/g;
const HANGUL_PATTERN = /[\uac00-\ud7af\u1100-\u11ff]/g;
const HAN_PATTERN = /[\u4e00-\u9fff]/g;
const THAI_PATTERN = /[\u0e00-\u0e7f]/g;
const LATIN_FALLBACK_LANGUAGES = new Set(['de', 'es', 'fr', 'id', 'pt']);
const LATIN_PATTERN = /[A-Za-z]/g;

function languageOf(tag: string): string {
  return tag.split(/[-_]/)[0]?.toLowerCase() ?? '';
}

function prefersTraditionalChinese(
  appLanguage: string,
  deviceLanguageTag?: string | null,
): boolean {
  if (appLanguage === 'zh-TW' || appLanguage === 'zh-Hant-x-lzh') return true;
  const tag = deviceLanguageTag?.trim().toLowerCase().replace(/_/g, '-') ?? '';
  return tag.startsWith('zh') && (tag.includes('hant') || /(?:-|^)(?:tw|hk|mo)(?:-|$)/.test(tag));
}

export function resolveFallbackSpeechLocale(
  appLanguage: string,
  deviceLanguageTag?: string | null,
): string {
  const preferred = SPEECH_LOCALE_BY_APP_LANGUAGE[appLanguage] ?? (appLanguage || 'en-US');
  const device = deviceLanguageTag?.trim();
  if (!device || languageOf(device) !== languageOf(preferred)) return preferred;
  if (languageOf(preferred) === 'zh') return preferred;
  return device;
}

export function inferSpokenLocaleFromText(
  text: string,
  options?: { appLanguage?: string; deviceLanguageTag?: string | null },
): InferredSpokenLocale | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const kana = trimmed.match(KANA_PATTERN)?.length ?? 0;
  if (kana >= 2) return 'ja-JP';
  const hangul = trimmed.match(HANGUL_PATTERN)?.length ?? 0;
  if (hangul >= 2) return 'ko-KR';
  const thai = trimmed.match(THAI_PATTERN)?.length ?? 0;
  if (thai >= 2) return 'th-TH';
  const han = trimmed.match(HAN_PATTERN)?.length ?? 0;
  if (han >= 2) {
    return prefersTraditionalChinese(options?.appLanguage ?? '', options?.deviceLanguageTag)
      ? 'zh-TW'
      : 'zh-CN';
  }
  const latin = trimmed.match(LATIN_PATTERN)?.length ?? 0;
  if (latin >= 6 && han === 0 && kana === 0 && hangul === 0 && thai === 0) {
    return 'en-US';
  }
  return null;
}

export function inferPreferredSpokenLocale(input: {
  recentLocales?: readonly InferredSpokenLocale[];
  recentTexts?: readonly string[];
  explicitLocale?: string | null;
  appLanguage: string;
  deviceLanguageTag?: string | null;
  authRegion?: string | null;
}): string {
  const explicit = input.explicitLocale?.trim();
  if (explicit && explicit.toLowerCase() !== 'auto') {
    return explicit;
  }

  const samples: InferredSpokenLocale[] = [];
  for (const locale of input.recentLocales ?? []) {
    samples.push(locale);
  }
  for (const text of input.recentTexts ?? []) {
    const detected = inferSpokenLocaleFromText(text, {
      appLanguage: input.appLanguage,
      deviceLanguageTag: input.deviceLanguageTag,
    });
    if (detected) samples.push(detected);
  }

  const scores = new Map<InferredSpokenLocale, number>();
  const window = samples.slice(0, 8);
  for (let index = 0; index < window.length; index += 1) {
    const locale = window[index];
    const weight = Math.max(1, window.length - index);
    scores.set(locale, (scores.get(locale) ?? 0) + weight);
  }

  let bestLocale: InferredSpokenLocale | null = null;
  let bestScore = 0;
  for (const [locale, score] of scores.entries()) {
    if (score > bestScore) {
      bestScore = score;
      bestLocale = locale;
    }
  }
  if (bestLocale) {
    if (bestLocale === 'en-US') {
      const fallback = resolveFallbackSpeechLocale(input.appLanguage, input.deviceLanguageTag);
      if (LATIN_FALLBACK_LANGUAGES.has(languageOf(fallback))) return fallback;
      const device = input.deviceLanguageTag?.trim();
      if (device && languageOf(device) === 'en') return device;
    }
    return bestLocale;
  }

  if (input.authRegion === 'cn') {
    return prefersTraditionalChinese(input.appLanguage, input.deviceLanguageTag)
      ? 'zh-TW'
      : 'zh-CN';
  }

  return resolveFallbackSpeechLocale(input.appLanguage, input.deviceLanguageTag);
}
