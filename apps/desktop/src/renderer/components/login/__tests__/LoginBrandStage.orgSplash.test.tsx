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

  it('renders light/dark custom org splash during splash layout and falls back on image error', () => {
    (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI = {
      authGetOrgSplashSync: () => SAMPLE_SPLASH,
    };

    const { rerender } = render(<LoginBrandStage />);
    const img = screen.getByTestId('org-splash-artwork') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(SAMPLE_SPLASH.lightSrc);
    expect(screen.queryByTestId('login-brand-canvas')).toBeNull();

    // Dark mode switches to darkSrc
    darkState.isDark = true;
    rerender(<LoginBrandStage />);
    expect((screen.getByTestId('org-splash-artwork') as HTMLImageElement).getAttribute('src')).toBe(
      SAMPLE_SPLASH.darkSrc,
    );

    // Image load error immediately falls back to default Cindy canvas
    fireEvent.error(screen.getByTestId('org-splash-artwork'));
    expect(screen.getByTestId('login-brand-canvas')).toBeTruthy();
    expect(screen.queryByTestId('org-splash-artwork')).toBeNull();
  });

  // Regression for PR #15452: a later account cover reuses splash layout after the first
  // exit. The brand stage must not reveal the previous owner's cached image (unit).
  it('does not reuse the first enterprise image on a later startup cover', () => {
    window.electronAPI = { authGetOrgSplashSync: () => SAMPLE_SPLASH } as typeof window.electronAPI;
    const first = render(<LoginBrandStage />);
    expect(screen.getByTestId('org-splash-artwork')).toBeTruthy();
    handoffState.startSignals.splashExitCompleted = true;
    first.rerender(<LoginBrandStage />);
    expect(screen.queryByTestId('org-splash-artwork')).toBeNull();
    first.unmount();
    render(<LoginBrandStage />);
    expect(screen.getByTestId('login-brand-canvas')).toBeTruthy();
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
