import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  fileURLToPath(new URL('../styles/globals.css', import.meta.url)),
  'utf8',
);
const component = readFileSync(
  fileURLToPath(new URL('../components/branding/BrandLoadingMark.tsx', import.meta.url)),
  'utf8',
);
const locales = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko'].map((locale) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../i18n/locales/${locale}/common.json`, import.meta.url)),
      'utf8',
    ),
  ),
);

describe('BrandLoadingMark design exception contract', () => {
  it('uses compositor-only motion and both motion gates', () => {
    expect(css).toMatch(/\.brand-loading-mark-sheen::before[\s\S]*?animation:\s*brand-loading-sheen[\s\S]*?infinite/);
    expect(css).toContain("[data-app-hidden='true'] .brand-loading-mark-sheen::before");
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.brand-loading-mark-sheen::before[\s\S]*?animation:\s*none/,
    );
    expect(css).toMatch(/@keyframes brand-loading-sheen[\s\S]*?transform:\s*translateX\(350%\)/);
  });

  it('exposes a localized accessible status name', () => {
    expect(component).toContain("t('chat.sessionLoading', '正在加载任务')");
    expect(component).toContain('aria-label={loadingLabel}');
    expect(component).toContain('role="status"');
    expect(locales.every((locale) => typeof locale.chat.sessionLoading === 'string')).toBe(true);
    expect(locales.every((locale) => locale.chat.sessionLoading.length > 0)).toBe(true);
  });

  it('uses the product term for session loading in English, Japanese, and Korean', () => {
    expect(locales[0].chat.sessionLoading).toContain('session');
    expect(locales[3].chat.sessionLoading).toContain('タスク');
    expect(locales[3].chat.sessionLoading).not.toContain('セッション');
    expect(locales[4].chat.sessionLoading).toContain('작업');
    expect(locales[4].chat.sessionLoading).not.toContain('세션');
  });
});
