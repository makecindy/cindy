import { app } from 'electron';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

import {
  inferPreferredSpokenLocale,
  inferSpokenLocaleFromText,
  type InferredSpokenLocale,
} from '@cindy/voice-input-core';

const MAX_RECENT_SPOKEN_LOCALES = 8;
const SPOKEN_LOCALE_FILENAME = 'spoken-locales.json';
const VALID_SPOKEN_LOCALES = new Set<InferredSpokenLocale>([
  'zh-CN',
  'zh-TW',
  'ja-JP',
  'ko-KR',
  'th-TH',
  'en-US',
]);

let loaded = false;
let recentSpokenLocales: InferredSpokenLocale[] = [];
let customStorePath: string | null = null;
let persistQueue: Promise<void> = Promise.resolve();

function resolveStorePath(): string | null {
  if (customStorePath !== null) return customStorePath || null;
  try {
    if (typeof app?.getPath !== 'function') return null;
    const userData = app.getPath('userData');
    if (!userData) return null;
    return path.join(userData, 'voice-input', SPOKEN_LOCALE_FILENAME);
  } catch {
    return null;
  }
}

function normalizeStoredLocales(value: unknown): InferredSpokenLocale[] {
  if (!Array.isArray(value)) return [];
  const result: InferredSpokenLocale[] = [];
  for (const item of value) {
    if (typeof item === 'string' && VALID_SPOKEN_LOCALES.has(item as InferredSpokenLocale)) {
      result.push(item as InferredSpokenLocale);
      if (result.length >= MAX_RECENT_SPOKEN_LOCALES) break;
    }
  }
  return result;
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  const storePath = resolveStorePath();
  if (!storePath) return;
  try {
    if (!fs.existsSync(storePath)) return;
    const raw = fs.readFileSync(storePath, 'utf8');
    const parsed = JSON.parse(raw) as { recentLocales?: unknown };
    recentSpokenLocales = normalizeStoredLocales(parsed?.recentLocales);
  } catch {
    recentSpokenLocales = [];
  }
}

function schedulePersist(snapshot: readonly InferredSpokenLocale[]): void {
  const storePath = resolveStorePath();
  if (!storePath) return;
  const payload = JSON.stringify({ recentLocales: snapshot });
  persistQueue = persistQueue
    .catch(() => undefined)
    .then(async () => {
      await fsPromises.mkdir(path.dirname(storePath), { recursive: true });
      const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
      await fsPromises.writeFile(tmpPath, payload, 'utf8');
      await fsPromises.rename(tmpPath, storePath);
    })
    .catch(() => undefined);
}

export function getDesktopRecentSpokenLocales(): readonly InferredSpokenLocale[] {
  ensureLoaded();
  return [...recentSpokenLocales];
}

export function recordDesktopObservedSpokenText(
  text: string,
  options?: { appLanguage?: string; deviceLanguageTag?: string | null },
): InferredSpokenLocale | null {
  ensureLoaded();
  const detected = inferSpokenLocaleFromText(text, options);
  if (!detected) return null;
  recentSpokenLocales = [detected, ...recentSpokenLocales].slice(0, MAX_RECENT_SPOKEN_LOCALES);
  schedulePersist(recentSpokenLocales);
  return detected;
}

export function resolveDesktopOnDeviceSpeechLocale(input: {
  explicitLocale?: string | null;
  appLanguage: string;
  deviceLanguageTag?: string | null;
  recentTexts?: readonly string[];
  authRegion?: string | null;
}): string {
  ensureLoaded();
  return inferPreferredSpokenLocale({
    recentLocales: recentSpokenLocales,
    recentTexts: input.recentTexts,
    explicitLocale: input.explicitLocale,
    appLanguage: input.appLanguage,
    deviceLanguageTag: input.deviceLanguageTag,
    authRegion: input.authRegion,
  });
}

export const __desktopSpokenLocaleTesting = {
  reset: (storePathOverride?: string | null): void => {
    loaded = false;
    recentSpokenLocales = [];
    customStorePath = storePathOverride === undefined ? null : (storePathOverride ?? '');
    persistQueue = Promise.resolve();
  },
  flushPersist: async (): Promise<void> => {
    await persistQueue;
  },
};
