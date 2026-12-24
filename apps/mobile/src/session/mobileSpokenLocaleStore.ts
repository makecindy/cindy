import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  inferPreferredSpokenLocale,
  inferSpokenLocaleFromText,
  type InferredSpokenLocale,
} from '@cindy/voice-input-core';
import { AUTH_REGION } from '@/config/env';

const STORAGE_KEY = 'xdt-maker.mobile.spoken-locale-samples.v1';
const MAX_STORED_SAMPLES = 8;
const VALID_SAMPLES: ReadonlySet<string> = new Set(['zh-CN', 'zh-TW', 'ja-JP', 'ko-KR', 'th-TH', 'en-US']);

let hydrated = false;
let hydrating: Promise<void> | null = null;
let recentObservedLocales: InferredSpokenLocale[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeMobileSpokenLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function hydrateMobileSpokenLocale(): Promise<void> {
  if (hydrated) return Promise.resolve();
  if (hydrating) return hydrating;
  hydrating = AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      const valid = parsed.filter(
        (item): item is InferredSpokenLocale => typeof item === 'string' && VALID_SAMPLES.has(item),
      );
      if (valid.length > 0 && recentObservedLocales.length === 0) {
        recentObservedLocales = valid.slice(0, MAX_STORED_SAMPLES);
        notify();
      }
    })
    .catch(() => undefined)
    .finally(() => {
      hydrated = true;
      hydrating = null;
    });
  return hydrating;
}

export function recordObservedSpokenText(
  text: string,
  options?: { appLanguage?: string; deviceLanguageTag?: string | null },
): InferredSpokenLocale | null {
  const detected = inferSpokenLocaleFromText(text, options);
  if (!detected) return null;
  recentObservedLocales = [detected, ...recentObservedLocales].slice(0, MAX_STORED_SAMPLES);
  notify();
  void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(recentObservedLocales)).catch(() => undefined);
  return detected;
}

export function resolveMobileOnDeviceSpeechLocale(input: {
  appLanguage: string;
  deviceLanguageTag?: string | null;
  recentHistory?: readonly string[];
  explicitLocale?: string | null;
  authRegion?: string | null;
}): string {
  return inferPreferredSpokenLocale({
    recentLocales: recentObservedLocales,
    recentTexts: input.recentHistory,
    explicitLocale: input.explicitLocale,
    appLanguage: input.appLanguage,
    deviceLanguageTag: input.deviceLanguageTag,
    authRegion: input.authRegion ?? AUTH_REGION,
  });
}

export const __testing = {
  reset() {
    hydrated = false;
    hydrating = null;
    recentObservedLocales = [];
    listeners.clear();
  },
  getRecentObservedLocales: () => [...recentObservedLocales],
  storageKey: STORAGE_KEY,
};
