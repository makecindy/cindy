import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BRAND_NAME } from '@cindy/maker-shared/branding';

import type { OAuthResultPageLang } from '../../src/main/oauthResultPage.js';

const LOCALE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/renderer/i18n/locales',
);

export const OAUTH_LANG_TO_APP_LOCALES: Record<OAuthResultPageLang, string[]> = {
  zh: ['zh-CN'],
  'zh-TW': ['zh-TW', 'zh-CN'],
  en: ['en'],
  ja: ['ja'],
  ko: ['ko'],
  'es': ['es'],
  'fr': ['fr'],
  'de': ['de'],
  'pt-PT': ['pt-PT'],
  'pt-BR': ['pt-BR'],
  'id': ['id', 'en'],
  'zh-Hant-x-lzh': ['zh-Hant-x-lzh', 'zh-TW', 'zh-CN'],
  'zh-Hans-x-lzh': ['zh-Hans-x-lzh', 'zh-CN'],
};

export const OAUTH_RESULT_LANGS = Object.keys(OAUTH_LANG_TO_APP_LOCALES) as OAuthResultPageLang[];

export interface LoginBrowserCallbackCopy {
  successTitle: string;
  successBody: string;
  closeCountdown: string;
  errorTitle: string;
  errorBody: string;
  returnButton: string;
}

export function loadLoginCallbackCopy(lang: OAuthResultPageLang): LoginBrowserCallbackCopy {
  for (const locale of OAUTH_LANG_TO_APP_LOCALES[lang]) {
    const file = path.join(LOCALE_DIR, locale, 'common.json');
    if (!existsSync(file)) continue;
    const common = JSON.parse(readFileSync(file, 'utf8')) as {
      login?: { browserCallback?: Record<string, unknown> };
    };
    const raw = common.login?.browserCallback;
    if (!raw) continue;
    const resolve = (key: keyof LoginBrowserCallbackCopy): string => {
      const value = raw[key];
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`login.browserCallback.${key} missing in ${locale}/common.json`);
      }
      return value.replaceAll('{{appName}}', BRAND_NAME);
    };
    return {
      successTitle: resolve('successTitle'),
      successBody: resolve('successBody'),
      closeCountdown: resolve('closeCountdown'),
      errorTitle: resolve('errorTitle'),
      errorBody: resolve('errorBody'),
      returnButton: resolve('returnButton'),
    };
  }
  throw new Error(`No locale file provides login.browserCallback for lang=${lang}`);
}
