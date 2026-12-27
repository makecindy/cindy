import { expect, it } from 'vitest';

import de from '../../../i18n/locales/de/common.json';
import en from '../../../i18n/locales/en/common.json';
import es from '../../../i18n/locales/es/common.json';
import fr from '../../../i18n/locales/fr/common.json';
import id from '../../../i18n/locales/id/common.json';
import ja from '../../../i18n/locales/ja/common.json';
import ko from '../../../i18n/locales/ko/common.json';
import ptBR from '../../../i18n/locales/pt-BR/common.json';
import ptPT from '../../../i18n/locales/pt-PT/common.json';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import zhHansxlzh from '../../../i18n/locales/zh-Hans-x-lzh/common.json';
import zhHantxlzh from '../../../i18n/locales/zh-Hant-x-lzh/common.json';
import zhTW from '../../../i18n/locales/zh-TW/common.json';

const locales = { de, en, es, fr, id, ja, ko, 'pt-BR': ptBR, 'pt-PT': ptPT, 'zh-CN': zhCN, 'zh-Hans-x-lzh': zhHansxlzh, 'zh-Hant-x-lzh': zhHantxlzh, 'zh-TW': zhTW };
const placeholders = (text: string) => text.match(/\{\{\w+\}\}/g) ?? [];

it.each(Object.entries(locales))('%s explains both failure outcomes and offers a retry', (locale, { legacyMigration }) => {
  const { failedDescription, failedFilesDescription, retry, continueUsing } = legacyMigration;
  const texts = [failedDescription, failedFilesDescription, retry, continueUsing];
  expect(texts.every((text) => text.trim().length > 0)).toBe(true);
  expect(new Set(texts).size).toBe(texts.length);
  if (locale !== 'en') {
    expect(failedDescription).not.toBe(en.legacyMigration.failedDescription);
    expect(failedFilesDescription).not.toBe(en.legacyMigration.failedFilesDescription);
  }
  for (const text of [failedDescription, failedFilesDescription]) {
    expect(placeholders(text).every((name) => name === '{{appName}}')).toBe(true);
  }
});

it('says what continuing means before the choice is made', () => {
  const { failedDescription, failedFilesDescription } = zhCN.legacyMigration;
  expect(failedDescription).toMatch(/原样保留.*重试.*继续使用.*空数据库.*已经有内容，就不会自动迁移旧对话/);
  expect(failedFilesDescription).toMatch(/对话数据不受影响.*下次登录时会接着迁移/);
});
