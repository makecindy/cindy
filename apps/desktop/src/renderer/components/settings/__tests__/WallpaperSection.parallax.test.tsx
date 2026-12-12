// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WallpaperSection } from '../WallpaperSection';
import {
  DEFAULT_APPEARANCE_SETTINGS,
  type WallpaperId,
  type WallpaperMotion,
} from '@/../shared/appearanceSettings';

const state = vi.hoisted(() => ({
  id: 'cindy-whisper' as WallpaperId,
  motion: 'static' as WallpaperMotion,
  intensity: 1,
  setMotion: vi.fn(),
  setParallaxIntensity: vi.fn(),
  previewParallaxIntensity: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useWallpaperSettings', () => ({
  useWallpaperSettings: () => ({
    ...DEFAULT_APPEARANCE_SETTINGS,
    wallpaperId: state.id,
    wallpaperMotion: state.motion,
    wallpaperParallaxIntensity: state.intensity === 1 ? null : state.intensity,
    visibility: 1,
    lastBlur: 10,
    parallaxIntensity: state.intensity,
    playbackFailed: false,
    downloadPending: false,
    downloadFailed: false,
    downloadProgress: 0,
    retryDownload: vi.fn(),
    setWallpaper: vi.fn(),
    setVisibility: vi.fn(),
    previewVisibility: vi.fn(),
    setBlur: vi.fn(),
    previewBlur: vi.fn(),
    setParallaxIntensity: state.setParallaxIntensity,
    previewParallaxIntensity: state.previewParallaxIntensity,
    setMotion: state.setMotion,
    resetWallpaper: vi.fn(),
  }),
}));

beforeEach(() => {
  state.id = 'cindy-whisper';
  state.motion = 'static';
  state.intensity = 1;
  state.setMotion.mockReset();
  state.setParallaxIntensity.mockReset();
  state.previewParallaxIntensity.mockReset();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('WallpaperSection parallax mode and intensity controls', () => {
  it('offers static, parallax, and dynamic modes for video built-in wallpapers', () => {
    render(<WallpaperSection />);
    expect(screen.getByRole('radio', { name: 'settings.appearance.wallpaper.motionStatic' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'settings.appearance.wallpaper.motionParallax' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'settings.appearance.wallpaper.motionDynamic' })).toBeTruthy();
    expect(
      screen.queryByRole('slider', { name: 'settings.appearance.wallpaper.parallaxIntensityLabel' }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole('radio', { name: 'settings.appearance.wallpaper.motionParallax' }),
    );
    expect(state.setMotion).toHaveBeenCalledWith('parallax');
  });

  it('offers static and parallax modes for scenic built-in wallpapers and reveals the intensity slider in parallax mode', () => {
    state.id = 'planet-dawn';
    state.motion = 'parallax';
    state.intensity = 1.45;
    render(<WallpaperSection />);
    expect(screen.getByRole('radio', { name: 'settings.appearance.wallpaper.motionStatic' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'settings.appearance.wallpaper.motionParallax' })).toBeTruthy();
    expect(
      screen.queryByRole('radio', { name: 'settings.appearance.wallpaper.motionDynamic' }),
    ).toBeNull();
    const slider = screen.getByRole('slider', {
      name: 'settings.appearance.wallpaper.parallaxIntensityLabel',
    });
    expect(slider.getAttribute('aria-valuenow')).toBe('1.45');
    expect(screen.getByText('145%')).toBeTruthy();
  });
});
