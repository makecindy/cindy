// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';

import { applyAppearance } from '../AppearancePresenter';
import { DEFAULT_APPEARANCE_SETTINGS } from '../../../shared/appearanceSettings';

describe('AppearancePresenter sidebar typography rules', () => {
  it('injects sidebar weight rules without overriding semibold emphasis when configured', async () => {
    const style = document.createElement('style');
    const status = await applyAppearance(
      {
        ...DEFAULT_APPEARANCE_SETTINGS,
        sidebar: { projectWeight: 600, sessionWeight: 400 },
      },
      {
        bridge: {} as never,
        style,
        faces: new Map(),
        pending: new Map(),
        dark: () => true,
        current: () => true,
        applyFonts: vi.fn(),
      },
    );

    expect(status).toBe('applied');
    expect(style.textContent).toContain('[data-sidebar-typography="project"]{font-weight:600}');
    expect(style.textContent).toContain(
      '[data-sidebar-typography="session"]:not(.font-semibold){font-weight:400}',
    );
  });

  it('omits sidebar weight rules when no sidebar overrides are present', async () => {
    const style = document.createElement('style');
    const status = await applyAppearance(DEFAULT_APPEARANCE_SETTINGS, {
      bridge: {} as never,
      style,
      faces: new Map(),
      pending: new Map(),
      dark: () => false,
      current: () => true,
      applyFonts: vi.fn(),
    });

    expect(status).toBe('applied');
    expect(style.textContent).not.toContain('data-sidebar-typography');
  });
});
