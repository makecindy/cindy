// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TeammateRowStatus } from '../TeammateStatusDot';

const expected = {
  de: ['1 ungelesene Nachricht', '2 ungelesene Nachrichten'],
  en: ['1 unread message', '2 unread messages'],
  es: ['1 mensaje sin leer', '2 mensajes sin leer'],
  fr: ['1 message non lu', '2 messages non lus'],
  id: ['1 pesan belum dibaca', '2 pesan belum dibaca'],
  ja: ['未読メッセージ 1 件', '未読メッセージ 2 件'],
  ko: ['읽지 않은 메시지 1개', '읽지 않은 메시지 2개'],
  'pt-BR': ['1 mensagem não lida', '2 mensagens não lidas'],
  'pt-PT': ['1 mensagem não lida', '2 mensagens não lidas'],
  'zh-CN': ['1 条未读消息', '2 条未读消息'],
  'zh-TW': ['1 則未讀訊息', '2 則未讀訊息'],
  'zh-Hans-x-lzh': ['1 则未读之讯', '2 则未读之讯'],
  'zh-Hant-x-lzh': ['1 則未讀之訊', '2 則未讀之訊'],
} as const;
const locales = Object.keys(expected) as (keyof typeof expected)[];

const i18n = i18next.createInstance();
void i18n.init({
  lng: 'en',
  initAsync: false,
  fallbackLng: false,
  interpolation: { escapeValue: false },
  resources: Object.fromEntries(locales.map(locale => [locale, {
    translation: JSON.parse(readFileSync(resolve(__dirname, `../../../i18n/locales/${locale}/common.json`), 'utf8')),
  }])),
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => i18n.t(key, options) }),
}));

afterEach(cleanup);

describe.each(locales)('teammate row unread message label (%s)', locale => {
  it.each([[1, expected[locale][0]], [2, expected[locale][1]]] as const)('counts %i as messages', async (count, label) => {
    await i18n.changeLanguage(locale);
    render(<TeammateRowStatus status="unread" groupUnread={count} />);
    const badge = screen.getByRole('img');
    expect(badge.getAttribute('aria-label')).toBe(label);
    expect(badge.getAttribute('title')).toBe(label);
    expect(badge.textContent).toBe(String(count));
  });
});

it('keeps the navigation label counting conversations', async () => {
  await i18n.changeLanguage('zh-CN');
  expect(i18n.t('sidebar.teammateUnreadCount', { count: 2 })).toBe('2 段对话未读');
  expect(i18n.t('sidebar.teammateUnreadMessageCount', { count: 2 })).toBe('2 条未读消息');
});
