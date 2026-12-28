import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.each(Object.entries({
  en: 'desktop actions', de: 'Desktop', es: 'escritorio', fr: 'bureau', id: 'desktop',
  ja: 'デスクトップ', ko: '데스크톱', 'pt-BR': 'área de trabalho', 'pt-PT': 'ambiente de trabalho',
  'zh-CN': '桌面操作', 'zh-TW': '桌面操作', 'zh-Hans-x-lzh': '桌面', 'zh-Hant-x-lzh': '桌面',
}))('explains desktop actions before and during pending checkout in %s', (locale, actions) => {
  const common = JSON.parse(readFileSync(new URL(`../locales/${locale}/common.json`, import.meta.url), 'utf8'));
  expect.soft(common.newChat.workspaceCapsule.onDemandHint).toContain(actions);
  expect.soft(common.chat.worktreeCheckoutPending).toContain(actions);
  expect.soft(common.chat.worktreeCheckoutPending).toContain('{{workspace}}');
  expect(common.chat.worktreeCheckoutPending).toContain('{{branch}}');
});
