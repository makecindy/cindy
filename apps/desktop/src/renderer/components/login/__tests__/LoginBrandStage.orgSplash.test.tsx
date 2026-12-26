// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { themeService } from '@/themes/theme-service';
import { saveThemeSplashArtworkPreference } from '@/appearance/splashArtworkPreference';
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
    vi.restoreAllMocks();
    saveThemeSplashArtworkPreference(false);
    cleanup();
    resetDesktopOrgSplashCacheForTest();
  });

  function provideArtwork(src = 'xdt-file://local/?path=hero.png') {
    vi.spyOn(themeService, 'getCurrentTheme').mockReturnValue({
      id: 'test-local', type: 'light', name: 'Test', colors: {}, brand: { splashArtwork: { src } },
    });
    return src;
  }

  it('only replaces the startup hero after opt-in and restores both default sources on error', () => {
    const src = provideArtwork();
    const initial = render(<LoginBrandStage />);
    const hero = () => screen.getByTestId('login-brand-hero');
    const original = hero().getAttribute('src');
    const originalSet = hero().getAttribute('srcset');
    expect(original).not.toBe(src);
    expect(originalSet).toBeTruthy();
    initial.unmount();
    saveThemeSplashArtworkPreference(true);
    render(<LoginBrandStage />);
    expect(hero().getAttribute('src')).toBe(src);
    expect(hero().hasAttribute('srcset')).toBe(false);
    fireEvent.error(hero());
    expect(hero().getAttribute('src')).toBe(original);
    expect(hero().getAttribute('srcset')).toBe(originalSet);
  });

  it('keeps the default illustration for login and subsequent covers', () => {
    const src = provideArtwork();
    saveThemeSplashArtworkPreference(true);
    const { rerender } = render(<LoginBrandStage />);
    const hero = () => screen.getByTestId('login-brand-hero').getAttribute('src');
    expect(hero()).toBe(src);
    handoffState.brandLayout = 'login';
    rerender(<LoginBrandStage />);
    expect(hero()).not.toBe(src);
    handoffState.brandLayout = 'splash';
    handoffState.startSignals.splashExitCompleted = true;
    rerender(<LoginBrandStage />);
    expect(hero()).not.toBe(src);
  });

  it('renders default Cindy brand canvas when orgSplash is unconfigured', () => {
    render(<LoginBrandStage />);
    expect(screen.getByTestId('login-brand-canvas')).toBeTruthy();
    expect(screen.queryByTestId('org-splash-artwork')).toBeNull();
  });

  it('renders light/dark custom org splash during splash layout and falls back on image error', () => {
    (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI = {
      authGetOrgSplashSync: () => SAMPLE_SPLASH,
    };

    const themeHero = provideArtwork();
    saveThemeSplashArtworkPreference(true);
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
    expect(screen.getByTestId('login-brand-hero').getAttribute('src')).not.toBe(themeHero);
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
