import { AUXILIARY_MODEL_PIN_MAX_LENGTH, normalizeAuxiliaryModelRef } from './auxiliaryModelSettings.js';
import type { SupportedLocale } from './locale.js';

export const TRANSLATION_RELAY_TARGET_LOCALES = [
  'zh-CN',
  'zh-TW',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt-PT',
  'pt-BR',
  'id',
  'zh-Hans-x-lzh',
  'zh-Hant-x-lzh',
] as const;

export type TranslationRelayTargetLocale = (typeof TRANSLATION_RELAY_TARGET_LOCALES)[number];
export type TranslationRelayTargetLanguage = 'auto' | TranslationRelayTargetLocale;

export interface TranslationRelaySettings {
  enabled: boolean;
  targetLanguage: TranslationRelayTargetLanguage;
  model: string;
}

export type TranslationRelaySettingsPatch = Partial<TranslationRelaySettings>;

export const TRANSLATION_RELAY_SETTINGS_DEFAULTS: TranslationRelaySettings = {
  enabled: false,
  targetLanguage: 'auto',
  model: '',
};

export interface TranslationRelaySettingsState extends TranslationRelaySettings {
  isCustomized: boolean;
  customizedKeys: string[];
  defaults: TranslationRelaySettings;
}

export type TranslationRelayDirection = 'to-english' | 'from-english';
export type TranslationRelayStatus = 'pending' | 'done' | 'failed';

export interface MessageTranslationRelayMeta {
  direction: TranslationRelayDirection;
  status: TranslationRelayStatus;
  targetLanguage: TranslationRelayTargetLocale;
  originalText: string;
  translatedText?: string;
  model?: string;
  errorReason?: string;
}

export interface TranslationRelayUpdatePayload {
  sessionId: string;
  clientId: string;
  role: 'user' | 'assistant';
  status: TranslationRelayStatus;
  content?: string;
  translationRelay: MessageTranslationRelayMeta;
}

export const TRANSLATION_RELAY_SETTINGS_SECTION = 'translation-relay-settings';

const TARGET_LOCALE_SET: ReadonlySet<string> = new Set(TRANSLATION_RELAY_TARGET_LOCALES);

const TARGET_LANGUAGE_ENGLISH_NAMES: Record<TranslationRelayTargetLocale, string> = {
  'zh-CN': 'Simplified Chinese',
  'zh-TW': 'Traditional Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  'pt-PT': 'European Portuguese',
  'pt-BR': 'Brazilian Portuguese',
  id: 'Indonesian',
  'zh-Hans-x-lzh': 'Classical Chinese (Simplified)',
  'zh-Hant-x-lzh': 'Classical Chinese (Traditional)',
};

const TARGET_LANGUAGE_NATIVE_NAMES: Record<TranslationRelayTargetLocale, string> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  'pt-PT': 'Português (Portugal)',
  'pt-BR': 'Português (Brasil)',
  id: 'Bahasa Indonesia',
  'zh-Hans-x-lzh': '文言（简体）',
  'zh-Hant-x-lzh': '文言（繁體）',
};

export function isTranslationRelayTargetLocale(value: unknown): value is TranslationRelayTargetLocale {
  return typeof value === 'string' && TARGET_LOCALE_SET.has(value);
}

export function isValidTranslationRelayTargetLanguage(
  value: unknown,
): value is TranslationRelayTargetLanguage {
  return value === 'auto' || isTranslationRelayTargetLocale(value);
}

export function normalizeTranslationRelayTargetLanguage(
  value: unknown,
): TranslationRelayTargetLanguage {
  return isValidTranslationRelayTargetLanguage(value)
    ? value
    : TRANSLATION_RELAY_SETTINGS_DEFAULTS.targetLanguage;
}

export function normalizeTranslationRelayModel(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length > AUXILIARY_MODEL_PIN_MAX_LENGTH) return '';
  return normalizeAuxiliaryModelRef(trimmed) ?? '';
}

export function isValidTranslationRelayModelInput(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  return normalizeTranslationRelayModel(value) === value;
}

export function normalizeTranslationRelaySettings(value: unknown): TranslationRelaySettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...TRANSLATION_RELAY_SETTINGS_DEFAULTS };
  }
  const raw = value as Record<string, unknown>;
  return {
    enabled: raw.enabled === true,
    targetLanguage: normalizeTranslationRelayTargetLanguage(raw.targetLanguage),
    model: normalizeTranslationRelayModel(raw.model),
  };
}

export function resolveTranslationRelayTargetLocale(
  configured: TranslationRelayTargetLanguage,
  uiLocale?: SupportedLocale | string | null,
): TranslationRelayTargetLocale | null {
  if (configured !== 'auto') return configured;
  if (isTranslationRelayTargetLocale(uiLocale)) return uiLocale;
  return null;
}

export function translationRelayEnglishName(locale: TranslationRelayTargetLocale): string {
  return TARGET_LANGUAGE_ENGLISH_NAMES[locale];
}

export function translationRelayNativeName(locale: TranslationRelayTargetLocale): string {
  return TARGET_LANGUAGE_NATIVE_NAMES[locale];
}

export function readMessageTranslationRelayMeta(
  agentMeta: unknown,
): MessageTranslationRelayMeta | null {
  if (!agentMeta || typeof agentMeta !== 'object' || Array.isArray(agentMeta)) return null;
  const candidate = (agentMeta as { translationRelay?: unknown }).translationRelay;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const record = candidate as Record<string, unknown>;
  const direction = record.direction;
  const status = record.status;
  const targetLanguage = record.targetLanguage;
  const originalText = record.originalText;
  if (
    (direction !== 'to-english' && direction !== 'from-english') ||
    (status !== 'pending' && status !== 'done' && status !== 'failed') ||
    !isTranslationRelayTargetLocale(targetLanguage) ||
    typeof originalText !== 'string'
  ) {
    return null;
  }
  return {
    direction,
    status,
    targetLanguage,
    originalText,
    ...(typeof record.translatedText === 'string' ? { translatedText: record.translatedText } : {}),
    ...(typeof record.model === 'string' && record.model.length > 0 ? { model: record.model } : {}),
    ...(typeof record.errorReason === 'string' && record.errorReason.length > 0
      ? { errorReason: record.errorReason }
      : {}),
  };
}
