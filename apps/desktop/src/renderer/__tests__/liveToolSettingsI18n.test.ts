import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { SUPPORTED_LOCALES } from '../../shared/locale';

const nextTurn = {
  de: /nächsten (?:Runde|Nachricht)/i, en: /next turn/i, es: /siguiente turno/i,
  fr: /prochain tour/i, id: /giliran berikutnya/i, ja: /次のターン/, ko: /다음 턴/,
  'pt-BR': /próxim[oa] (?:turno|rodada)/i, 'pt-PT': /próxim[oa] (?:turno|ronda)/i,
  'zh-CN': /下一轮/, 'zh-TW': /下一輪/, 'zh-Hans-x-lzh': /下轮/, 'zh-Hant-x-lzh': /下輪/,
};

it.each(SUPPORTED_LOCALES)('%s describes live tool changes without promising every tool reloads', locale => {
  const { settings } = JSON.parse(readFileSync(resolve(__dirname, '..', 'i18n', 'locales', locale, 'common.json'), 'utf8'));
  const { builtinTools, computerUse: { browser }, mcp } = settings;
  for (const hint of [builtinTools.toggleHint, browser.toggleHint, mcp.dialog.desc, mcp.deleteConfirm.message]) {
    expect(hint).toMatch(nextTurn[locale]);
  }
  expect(browser.userDefaultToggleHint).toContain('Codex');
  expect(browser.userDefaultToggleHint).not.toContain('Pi ');
  expect(mcp.dialog.desc).toMatch(/HTTP.*SSE/i);
  for (const toast of [builtinTools.toast.enabled, builtinTools.toast.disabled]) {
    expect(toast).toContain('{{name}}');
    expect(toast).not.toMatch(/session|sitzung|sesi|会话|會話|セッション|세션|sesión|sessão/i);
  }
});
