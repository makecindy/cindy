import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const sourcePath = resolve(__dirname, '..', 'components', 'title-bar', 'MenuButton.tsx');
const source = readFileSync(sourcePath, 'utf8');

describe('MenuButton — settings menu item (#1881)', () => {
  it('renders a settings item backed by the i18n key', () => {
    expect(source).toContain("t('titleBar.menuItems.settings')");
  });

  it('navigates to /settings with the open-settings same-path guard (pathname + search)', () => {
    expect(source).toMatch(
      /if \(`\$\{location\.pathname\}\$\{location\.search\}` !== '\/settings'\) \{\s*\n\s*navigate\('\/settings'\);/,
    );
    expect(source).toContain("import { useLocation, useNavigate } from 'react-router-dom';");
  });

  it('keeps the existing help / issues / check-for-updates items', () => {
    expect(source).toContain("t('titleBar.menuItems.help')");
    expect(source).toContain("t('titleBar.menuItems.issues')");
    expect(source).toContain("t('titleBar.menuItems.checkForUpdates')");
  });
});

describe('MenuButton — locale coverage for the settings item', () => {
  const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;

  for (const lng of locales) {
    it(`${lng} provides titleBar.menuItems.settings`, () => {
      const localePath = resolve(__dirname, '..', 'i18n', 'locales', lng, 'common.json');
      const locale = JSON.parse(readFileSync(localePath, 'utf8')) as {
        titleBar: { menuItems: { settings?: string } };
      };
      const label = locale.titleBar.menuItems.settings;
      expect(label, `${lng} 缺少 titleBar.menuItems.settings`).toBeTruthy();
      expect(label).not.toContain('?');
    });
  }
});
