import { describe, expect, it } from 'vitest';

import { cindyDark } from '../builtin/cindy-dark';
import { cindyLight } from '../builtin/cindy-light';
import { renderOAuthResultPage } from '../../../main/oauthResultPage';
import { colorRegistry } from '../color-registry';
import '../colors';

const LOGIN_TEXT_TIERS: ReadonlyArray<readonly [loginId: string, inkTierId: string]> = [
  ['login-title-text', 'text-primary'],
  ['login-control-text', 'text-primary'],
  ['login-callback-title', 'text-primary'],
  ['login-secondary-text', 'text-secondary'],
  ['login-callback-body', 'text-secondary'],
  ['login-control-placeholder', 'text-placeholder'],
];

describe('登录页文字档 = 主界面墨水阶梯', () => {
  for (const [mode, theme] of [
    ['light', cindyLight],
    ['dark', cindyDark],
  ] as const) {
    it.each(LOGIN_TEXT_TIERS)(`${mode}: %s 与 %s 同值`, (loginId, inkTierId) => {
      const ink = theme.colors[inkTierId];
      expect(ink, `${theme.id} 缺少 ${inkTierId}`).toMatch(/^rgba\((0, 0, 0|255, 255, 255), 0\.\d+\)$/);
      expect(colorRegistry.resolveDefault(loginId, mode)).toBe(ink);
    });
  }
});

const LOGIN_SURFACE_ROLES: ReadonlyArray<readonly [loginId: string, mainId: string]> = [
  ['login-panel-bg', 'surface-elevated'],
  ['login-callback-card-bg', 'surface-elevated'],
  ['login-deletion-bubble-bg', 'surface-elevated'],
  ['login-control-bg', 'surface-chip'],
  ['login-action-control-bg', 'surface-chip'],
  ['login-disabled-button-bg', 'surface-chip'],
  ['login-secondary-button-bg', 'surface-chip'],
  ['login-consent-radio-bg', 'surface-chip'],
  ['login-panel-border', 'border-default'],
  ['login-callback-card-border', 'border-default'],
  ['login-deletion-bubble-border', 'border-default'],
  ['login-control-border', 'border-default'],
  ['login-back-border', 'border-default'],
  ['login-secondary-button-border', 'border-default'],
  ['login-primary-button-bg', 'accent-cta-bg-pure'],
  ['login-primary-button-border', 'accent-cta-bg-pure'],
  ['login-callback-cta-bg', 'accent-cta-bg-pure'],
  ['login-callback-cta-border', 'accent-cta-bg-pure'],
  ['login-consent-radio-checked-bg', 'accent-cta-bg-pure'],
  ['login-primary-button-text', 'accent-pure-cta-fg'],
  ['login-callback-cta-text', 'accent-pure-cta-fg'],
  ['login-consent-radio-check', 'accent-pure-cta-fg'],
  ['login-control-border-active', 'text-primary'],
  ['login-link-text', 'text-primary'],
  ['login-secondary-button-text', 'text-primary'],
  ['login-link-hover', 'text-secondary-mid'],
  ['login-link-pressed', 'text-primary-emphasis'],
  ['login-consent-radio-border', 'text-secondary'],
  ['login-disabled-button-text', 'text-placeholder'],
  ['login-bg-base', 'surface'],
];

describe('登录页面板 / 控件 / 主按钮 = 主界面墨水口径', () => {
  for (const [mode, theme] of [
    ['light', cindyLight],
    ['dark', cindyDark],
  ] as const) {
    it.each(LOGIN_SURFACE_ROLES)(`${mode}: %s 与 %s 同值`, (loginId, mainId) => {
      const main = theme.colors[mainId];
      if (main === undefined) throw new Error(`${theme.id} 缺少 ${mainId}`);
      expect(colorRegistry.resolveDefault(loginId, mode)).toBe(main);
    });
  }
});

const CALLBACK_VARS: ReadonlyArray<readonly [cssVar: string, inkTierId: string]> = [
  ['--title', 'text-primary'],
  ['--body', 'text-secondary'],
  ['--detail', 'text-tertiary'],
  ['--page', 'surface'],
  ['--card', 'surface-elevated'],
  ['--card-border', 'border-default'],
  ['--cta', 'accent-cta-bg-pure'],
  ['--cta-border', 'accent-cta-bg-pure'],
  ['--cta-text', 'accent-pure-cta-fg'],
];

function normalizeColor(value: string): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hex) {
    const n = hex[1] ?? '';
    return `${parseInt(n.slice(0, 2), 16)},${parseInt(n.slice(2, 4), 16)},${parseInt(n.slice(4, 6), 16)},1`;
  }
  const match = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(value.trim());
  if (!match) throw new Error(`无法识别的颜色: ${value}`);
  return `${match[1]},${match[2]},${match[3]},${Number(match[4])}`;
}

function callbackPageVars(theme: 'light' | 'dark' | undefined) {
  const html = renderOAuthResultPage({
    htmlLang: 'zh-CN',
    theme,
    pageKind: 'desktop-login',
    copyKind: 'login.browserCallback',
    variant: 'error',
    title: 'title',
    body: 'body',
    detail: 'STATE_MISMATCH',
    action: { href: 'cindy://login', label: 'back' },
  });
  const block = (pattern: RegExp) => {
    const body = pattern.exec(html)?.[1];
    if (body === undefined) throw new Error(`回调页缺少 CSS 规则: ${pattern}`);
    return Object.fromEntries(
      body
        .split(';')
        .map((declaration) => declaration.split(/:(.+)/))
        .filter(([name, value]) => name?.startsWith('--') && value)
        .map(([name, value]) => [name, value]),
    ) as Record<string, string>;
  };
  return {
    light: block(/:root\{([^}]*)\}/),
    dark: block(/:root\[data-theme="dark"\]\{([^}]*)\}/),
    systemDark: block(/@media\(prefers-color-scheme:dark\)\{:root:not\(\[data-theme\]\)\{([^}]*)\}/),
  };
}

describe('浏览器登录回调页 = 主界面墨水口径', () => {
  const vars = callbackPageVars(undefined);
  for (const [rule, theme] of [
    ['light', cindyLight],
    ['dark', cindyDark],
    ['systemDark', cindyDark],
  ] as const) {
    it.each(CALLBACK_VARS)(`${rule}: %s 与 %s 同值`, (cssVar, inkTierId) => {
      const ink = theme.colors[inkTierId];
      const actual = vars[rule][cssVar];
      if (ink === undefined) throw new Error(`${theme.id} 缺少 ${inkTierId}`);
      if (actual === undefined) throw new Error(`${rule} 规则缺少 ${cssVar}`);
      expect(normalizeColor(actual)).toBe(normalizeColor(ink));
    });
  }
});

const CALLBACK_OVERLAYS: ReadonlyArray<readonly [cssVar: string, loginId: string]> = [
  ['--cta-hover', 'login-overlay-button-hover'],
  ['--cta-active', 'login-overlay-button-pressed'],
];

describe('浏览器登录回调页 CTA 叠层 = 登录主按钮叠层', () => {
  const vars = callbackPageVars(undefined);
  for (const [rule, mode] of [
    ['light', 'light'],
    ['dark', 'dark'],
    ['systemDark', 'dark'],
  ] as const) {
    it.each(CALLBACK_OVERLAYS)(`${rule}: %s 与 %s 同值`, (cssVar, loginId) => {
      const actual = vars[rule][cssVar];
      if (actual === undefined) throw new Error(`${rule} 规则缺少 ${cssVar}`);
      const expected = colorRegistry.resolveDefault(loginId, mode);
      if (expected === null) throw new Error(`${loginId} 缺少 ${mode} 默认值`);
      expect(normalizeColor(actual)).toBe(normalizeColor(expected));
    });
  }
});
