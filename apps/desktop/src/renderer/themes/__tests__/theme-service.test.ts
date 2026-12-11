// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import { defaultDark } from '../builtin/default-dark';
import { defaultLight } from '../builtin/default-light';
import '../colors';
import { exportThemeColors, themeService } from '../theme-service';

describe('ThemeService native control color scheme', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.classList.remove('dark');
    document.documentElement.style.removeProperty('color-scheme');
    document.getElementById('theme-vars')?.remove();
  });

  it('updates the native control color scheme when switching themes', () => {
    themeService.applyTheme(defaultDark);
    expect(document.documentElement.style.colorScheme).toBe('dark');

    themeService.applyTheme(defaultLight);
    expect(document.documentElement.style.colorScheme).toBe('light');
  });

  it.each([defaultLight, defaultDark])('preserves legacy shadow references in $type themes', base => {
    const theme = { ...base, colors: { ...base.colors, 'shadow-menu': 'var(--shadow-chip-raised)' } };
    const expected = base.type === 'light'
      ? '0 1px 2px rgba(0, 0, 0, 0.12)'
      : '0 1px 2px rgba(0, 0, 0, 0.4)';
    const exported = exportThemeColors(theme);
    expect(exported['shadow-menu']).toBe('var(--shadow-chip-raised)');
    expect(exported['shadow-chip-raised']).toBe(expected);
    themeService.applyTheme(theme);
    const injected = document.getElementById('theme-vars')?.textContent;
    expect(injected).toContain(`--shadow-chip-raised:${expected}`);
    expect(injected).toContain('--shadow-menu:var(--shadow-chip-raised)');
  });
});

describe('ThemeService package decorations', () => {
  afterEach(() => {
    document.getElementById('theme-vars')?.remove();
    document.getElementById('theme-decorations')?.remove();
  });

  it('writes hook-scoped, motion-gated rules and clears them for themes without decorations', () => {
    themeService.applyTheme(defaultLight);
    expect(document.getElementById('theme-decorations')).toBeNull();

    const viewBox: [number, number, number, number] = [0, 0, 40, 40];
    const paths = ['M2 2 L38 2 L38 38 L2 38 Z'];
    themeService.applyTheme({ ...defaultLight, id: 'paper-local', decorations: {
      row: { hover: { viewBox, paths, placement: 'underline', color: 'accent', revealMs: 120 },
        selected: { viewBox, paths, placement: 'frame', slice: 12, color: 'chat-input-border', fadeMs: 70, fadeFrom: 0.4 } },
      composer: { rest: { viewBox, paths, slice: 12, color: 'chat-input-border' } },
      selection: { style: 'wavy-underline', color: '#ff6699' },
    } });
    const css = document.getElementById('theme-decorations')!.textContent!;
    const rule = (selector: string) => css.split('\n').find(line => line.startsWith(`${selector}{`)) ?? '';
    const hover = rule('[data-theme-decor="row"]:not([data-theme-decor-state="selected"]):is(:hover,:focus-visible,:has(:focus-visible))::after');
    expect(hover).toContain('background-color:currentColor');
    expect(hover).toContain('mask:url("data:image/svg+xml,');
    const selected = rule('[data-theme-decor="row"][data-theme-decor-state="selected"]::after');
    expect(selected).toContain('background-color:var(--chat-input-border)');
    expect(selected).toMatch(/-webkit-mask-box-image:url\("data:image\/svg\+xml,[^"]+"\) 12 \/ 12px stretch/);
    const animated = css.split('\n').filter(line => line.includes('animation:'));
    expect(animated).toHaveLength(4);
    for (const line of animated) {
      expect(line.startsWith('@media (prefers-reduced-motion:no-preference){:root:not([data-cindy-reduced-motion="true"]) ')).toBe(true);
    }
    expect(animated.join(' ')).toContain('cindy-decor-row-selected-fade 70ms');
    for (const composer of [rule('[data-theme-decor="composer"]'), rule('[data-theme-decor="composer"]:focus-within')]) {
      expect(composer).toContain(encodeURIComponent('stroke="#d7d7d4"'));
      expect(composer).toContain(' 12 / 12px / 0px stretch');
    }
    const editable = '[contenteditable]:not([contenteditable="false"])';
    expect(rule(`:where(:not(input,textarea,${editable},${editable} *))::selection`))
      .toContain('text-decoration-style:wavy;text-decoration-color:#ff6699');

    themeService.applyTheme(defaultDark);
    expect(document.getElementById('theme-decorations')?.textContent).toBe('');
  });

  it('never bakes a non-color palette value into composer art', () => {
    const viewBox: [number, number, number, number] = [0, 0, 40, 40];
    themeService.applyTheme({ ...defaultLight, id: 'hostile-local',
      colors: { ...defaultLight.colors, 'text-primary': 'red;}body{display:none}', 'chat-input-border': 'url(x)' },
      decorations: { composer: { rest: { viewBox, paths: ['M2 2 L38 38'], slice: 12, color: 'chat-input-border' } } } });
    const css = document.getElementById('theme-decorations')!.textContent!;
    expect(css).toContain(encodeURIComponent('stroke="currentColor"'));
    expect(css).not.toContain('display');
    expect(css).not.toContain(encodeURIComponent('url(x)'));
  });
  it('installs optional artwork only on host-owned marks and removes it on theme change', () => {
    const art = { viewBox: [0, 0, 24, 24] as [number, number, number, number], paths: ['M1 6L23 7'] };
    themeService.applyTheme({ ...defaultLight, decorations: {
      controls: { sliderFill: { ...art, redraw: [art] }, sendButton: { ...art, texture: 'watercolor' } },
      marks: { planDivider: art },
      usage: { style: 'watercolor', tokenBar: art },
    } });
    const sheet = document.getElementById('theme-decorations')?.textContent ?? '';
    expect(sheet).toContain('@keyframes theme-redraw-sliderFill');
    expect(sheet).toContain('mask-composite:intersect');
    expect(sheet).toContain('[data-inline-plan-divider]::before');
    expect(sheet).toContain('[data-usage-mark="usage-token-bar"]:not(:empty)');
    expect(document.documentElement.dataset.themeUsage).toBe('watercolor');
    themeService.applyTheme(defaultLight);
    expect(document.documentElement.hasAttribute('data-theme-usage')).toBe(false);
    expect(document.getElementById('theme-decorations')?.textContent ?? '').toBe('');
  });

});
