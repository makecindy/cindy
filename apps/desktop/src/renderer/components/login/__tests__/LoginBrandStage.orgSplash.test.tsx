// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { resetDesktopOrgSplashCacheForTest } from '@/lib/orgSplash';
import type { DesktopActiveOrgSplash } from '../../../../shared/orgSplash';

const handoffState = vi.hoisted(() => ({
  brandStageMounted: true,
  brandLayout: 'splash' as 'splash' | 'login',
  startSignals: { splashExitCompleted: false },
  brandExiting: false,
  sloganRevealed: false,
  isPlaying: false,
  phase: 'splash' as const,
  panelBottomReserve: 0,
  reportBrandAssetsReady: vi.fn(),
}));

const darkState = vi.hoisted(() => ({ isDark: false }));

vi.mock('@/contexts/LoginHandoffContext', () => ({
  LOGIN_HANDOFF_TIMINGS: { panelMs: 300, panelEasing: 'ease', sloganMs: 300, sloganEasing: 'ease' },
  useLoginHandoff: () => handoffState,
}));

vi.mock('@/components/markdown/useIsDarkMode', () => ({
  useIsDarkMode: () => darkState.isDark,
}));

import { themeService } from '@/themes/theme-service';
import { LoginBrandStage } from '../LoginBrandStage';

const SAMPLE_SPLASH: DesktopActiveOrgSplash = {
  orgId: 'org-1',
  version: 2,
  fitMode: 'cover',
  lightSrc: 'cindy-media://org-splash/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
  darkSrc: 'cindy-media://org-splash/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png',
  bgLight: '#FAF9F5',
  bgDark: '#101014',
};

describe('LoginBrandStage custom enterprise splash', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDesktopOrgSplashCacheForTest();
    handoffState.brandStageMounted = true;
    handoffState.brandLayout = 'splash';
    handoffState.brandExiting = false;
    handoffState.startSignals.splashExitCompleted = false;
    darkState.isDark = false;
    (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI = {
      authGetOrgSplashSync: () => null,
    };
  });

  afterEach(() => {
    cleanup();
    resetDesktopOrgSplashCacheForTest();
  });

  it('renders default Cindy brand canvas when orgSplash is unconfigured', () => {
    render(<LoginBrandStage />);
    expect(screen.getByTestId('login-brand-canvas')).toBeTruthy();
    expect(screen.queryByTestId('org-splash-artwork')).toBeNull();
  });

  it('uses the active circular illustration below enterprise artwork and falls back on error', () => {
    const current = vi.spyOn(themeService, 'getCurrentTheme').mockReturnValue({
      id: 'sample', name: 'Sample', type: 'light', colors: {}, brand: { splash: { src: 'sample.png' } },
    });
    try {
      window.electronAPI = { authGetOrgSplashSync: () => SAMPLE_SPLASH } as typeof window.electronAPI;
      render(<LoginBrandStage />);
      fireEvent.error(screen.getByTestId('org-splash-artwork'));
      const hero = screen.getByTestId('login-brand-hero');
      expect(hero.getAttribute('src')).toBe('sample.png');
      expect(hero.style.borderRadius).toBe('50%');
      fireEvent.error(hero);
      expect(hero.getAttribute('src')).toContain('hero.webp');
      expect(hero.getAttribute('srcset')).toContain('hero@2x.webp');
    } finally { current.mockRestore(); }
  });

  it('renders light/dark custom org splash during splash layout and falls back on image error', () => {
    (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI = {
      authGetOrgSplashSync: () => SAMPLE_SPLASH,
    };

    const { rerender } = render(<LoginBrandStage />);
    const img = screen.getByTestId('org-splash-artwork') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(SAMPLE_SPLASH.lightSrc);
    expect(screen.queryByTestId('login-brand-canvas')).toBeNull();

    darkState.isDark = true;
    rerender(<LoginBrandStage />);
    expect((screen.getByTestId('org-splash-artwork') as HTMLImageElement).getAttribute('src')).toBe(
      SAMPLE_SPLASH.darkSrc,
    );

    fireEvent.error(screen.getByTestId('org-splash-artwork'));
    expect(screen.getByTestId('login-brand-canvas')).toBeTruthy();
    expect(screen.queryByTestId('org-splash-artwork')).toBeNull();
  });

  it('keeps the enterprise artwork during the first brand fade but not a later cover', () => {
    window.electronAPI = { authGetOrgSplashSync: () => SAMPLE_SPLASH } as typeof window.electronAPI;
    const first = render(<LoginBrandStage />);
    expect(screen.getByTestId('org-splash-artwork')).toBeTruthy();
    handoffState.brandExiting = true;
    handoffState.startSignals.splashExitCompleted = true;
    first.rerender(<LoginBrandStage />);
    expect(screen.getByTestId('org-splash-artwork')).toBeTruthy();
    expect(screen.getByTestId('login-brand-bg').style.backgroundColor).toBe('rgb(250, 249, 245)');
    handoffState.brandExiting = false;
    first.rerender(<LoginBrandStage />);
    expect(screen.queryByTestId('org-splash-artwork')).toBeNull();
    first.unmount();
    render(<LoginBrandStage />);
    expect(screen.getByTestId('login-brand-canvas')).toBeTruthy();
  });

  it.each([
    { dark: true, missing: { darkSrc: null, bgDark: null }, expected: 'rgb(250, 249, 245)' },
    { dark: false, missing: { lightSrc: null, bgLight: null }, expected: 'rgb(16, 16, 20)' },
    { dark: true, missing: { darkSrc: null, bgDark: '#111111' }, expected: 'rgb(17, 17, 17)' },
  ])('selects the background for a fallback image ($dark, $expected)', ({ dark, missing, expected }) => {
    darkState.isDark = dark;
    window.electronAPI = {
      authGetOrgSplashSync: () => ({ ...SAMPLE_SPLASH, ...missing }),
    } as typeof window.electronAPI;
    render(<LoginBrandStage />);
    expect(screen.getByTestId('org-splash-artwork').getAttribute('src'))
      .toBe(dark ? SAMPLE_SPLASH.lightSrc : SAMPLE_SPLASH.darkSrc);
    expect(screen.getByTestId('login-brand-bg').style.backgroundColor).toBe(expected);
  });

  it('reverts to default Cindy brand canvas on login layout', () => {
    (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI = {
      authGetOrgSplashSync: () => SAMPLE_SPLASH,
    };
    handoffState.brandLayout = 'login';
    render(<LoginBrandStage />);
    expect(screen.getByTestId('login-brand-canvas')).toBeTruthy();
    expect(screen.queryByTestId('org-splash-artwork')).toBeNull();
  });
});
