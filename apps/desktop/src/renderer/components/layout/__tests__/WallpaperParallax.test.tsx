// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParallaxWallpaperScene } from '@cindy/maker-shared/parallax-wallpaper';
import { WallpaperParallax } from '../WallpaperParallax';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { hasBuiltinParallaxWallpaper } from '@/lib/wallpaper';
import { RETIRED_WALLPAPER_IDS, SELECTABLE_WALLPAPER_IDS } from '@/../shared/appearanceSettings';

const state = vi.hoisted(() => ({ reduced: false }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => state.reduced }));

const LAYER_A = `cindy-media://client-wallpaper/${'a'.repeat(64)}.webp`;
const LAYER_B = `cindy-media://client-wallpaper/${'b'.repeat(64)}.webp`;
const SCENE_URL = `cindy-media://client-wallpaper/${'c'.repeat(64)}.json`;

const sampleScene: ParallaxWallpaperScene = {
  version: 1,
  width: 1920,
  height: 1080,
  focus: 0.5,
  focalLength: 1400,
  baseZoom: 1.08,
  camera: {
    maxOffsetX: 30,
    maxOffsetY: 18,
    maxTiltDeg: 0.5,
    dollyZ: 0,
    breatheAmplitude: 0,
    breathePeriodSec: 14,
  },
  layers: [
    { file: LAYER_A, z: 2400 },
    { file: LAYER_B, z: 750 },
  ],
};

function parseTranslateX(transform: string): number {
  const match = /translate3d\(([-\d.]+)px/.exec(transform);
  return match ? Number(match[1]) : 0;
}

describe('WallpaperParallax desktop renderer', () => {
  const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  let originalDecode: PropertyDescriptor | undefined;

  beforeEach(() => {
    state.reduced = false;
    rafQueue.length = 0;
    nextRafId = 1;
    originalDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      value: vi.fn().mockResolvedValue(undefined),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => sampleScene,
      }),
    );
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1080 });
  });

  afterEach(() => {
    cleanup();
    if (originalDecode) {
      Object.defineProperty(HTMLImageElement.prototype, 'decode', originalDecode);
    } else {
      delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
    }
    document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    delete document.documentElement.dataset.wallpaperMotion;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('mounts layers inside an isolated compositing stage and reports decode failures', async () => {
    const onFailure = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
      }),
    );
    const { rerender, unmount } = render(
      <WallpaperParallax sceneUrl={SCENE_URL} motion="dynamic" onFailure={onFailure} />,
    );
    await waitFor(() => {
      expect(onFailure).toHaveBeenCalledOnce();
    });
    expect(document.querySelector('.app-wallpaper-parallax')).toBeNull();

    const onReady = vi.fn();
    rerender(<WallpaperParallax inlineScene={sampleScene} motion="static" onReady={onReady} />);
    await waitFor(() => {
      expect(onReady).toHaveBeenCalledOnce();
    });
    const stage = document.querySelector('.app-wallpaper-parallax-stage');
    expect(stage).not.toBeNull();
    expect(stage?.querySelectorAll('.app-wallpaper-parallax-layer')).toHaveLength(2);
    expect(
      document.querySelector('.app-wallpaper-parallax')?.getAttribute('data-parallax-playing'),
    ).toBe('false');
    unmount();
  });

  it('loads scene.json, responds to mouse pointer movement with depth-ordered parallax, and pauses on reduced motion', async () => {
    const onReady = vi.fn();
    const { rerender, unmount } = render(
      <WallpaperParallax sceneUrl={SCENE_URL} motion="dynamic" onReady={onReady} />,
    );

    await waitFor(() => {
      expect(onReady).toHaveBeenCalledOnce();
    });
    const layers = document.querySelectorAll<HTMLImageElement>('.app-wallpaper-parallax-layer');
    expect(layers).toHaveLength(2);
    expect(document.documentElement.dataset.wallpaperMotion).toBe('dynamic');

    act(() => {
      window.dispatchEvent(new Event('pointermove'));
      const move = new MouseEvent('pointermove', { clientX: 1920, clientY: 540 });
      window.dispatchEvent(move);
    });
    expect(rafQueue.length).toBeGreaterThan(0);

    act(() => {
      let time = 16;
      for (let i = 0; i < 6 && rafQueue.length > 0; i++) {
        const next = rafQueue.shift()!;
        next.cb(time);
        time += 32;
      }
    });

    const farX = parseTranslateX(layers[0].style.transform);
    const nearX = parseTranslateX(layers[1].style.transform);
    expect(farX).toBeLessThan(0);
    expect(nearX).toBeLessThan(farX * 2);

    act(() => {
      document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true');
    });
    await waitFor(() => {
      expect(rafQueue).toHaveLength(0);
    });

    state.reduced = true;
    rerender(<WallpaperParallax sceneUrl={SCENE_URL} motion="dynamic" onReady={onReady} />);
    expect(
      document.querySelector('.app-wallpaper-parallax')?.getAttribute('data-parallax-playing'),
    ).toBe('false');
    expect(parseTranslateX(layers[1].style.transform)).toBe(0);

    unmount();
    expect(document.documentElement.dataset.wallpaperMotion).toBeUndefined();
  });

  it('scales parallax travel live with intensity and covers every built-in wallpaper', async () => {
    const allBuiltins = [
      ...SELECTABLE_WALLPAPER_IDS.filter((id) => id !== 'none' && id !== 'custom'),
      ...RETIRED_WALLPAPER_IDS,
    ];
    for (const id of allBuiltins) {
      expect(hasBuiltinParallaxWallpaper(id)).toBe(true);
    }

    const onReady = vi.fn();
    const { rerender, unmount } = render(
      <WallpaperParallax inlineScene={sampleScene} motion="parallax" intensity={1} onReady={onReady} />,
    );
    await waitFor(() => {
      expect(onReady).toHaveBeenCalledOnce();
    });
    const layers = document.querySelectorAll<HTMLImageElement>('.app-wallpaper-parallax-layer');
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 1920, clientY: 540 }));
    });
    act(() => {
      let time = 16;
      for (let i = 0; i < 6 && rafQueue.length > 0; i++) {
        rafQueue.shift()!.cb(time);
        time += 32;
      }
    });
    const baseNearX = parseTranslateX(layers[1].style.transform);
    expect(baseNearX).toBeLessThan(0);

    rerender(
      <WallpaperParallax inlineScene={sampleScene} motion="parallax" intensity={2} onReady={onReady} />,
    );
    const boostedNearX = parseTranslateX(layers[1].style.transform);
    expect(boostedNearX).toBeCloseTo(baseNearX * 2, 1);

    rerender(
      <WallpaperParallax inlineScene={sampleScene} motion="parallax" intensity={0} onReady={onReady} />,
    );
    expect(
      document.querySelector('.app-wallpaper-parallax')?.getAttribute('data-parallax-playing'),
    ).toBe('false');
    expect(parseTranslateX(layers[1].style.transform)).toBe(0);
    unmount();
  });
});
