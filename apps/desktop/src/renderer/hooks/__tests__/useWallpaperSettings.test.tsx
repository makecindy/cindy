// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WallpaperSettingsProvider,
  useWallpaperSettings,
  useSetRouteCompanionWallpaper,
  usePreviewCompanionWallpaper,
  useCompanionWallpaperSettings,
} from '../useWallpaperSettings';
import type { CompanionWallpaperMap } from '@/../shared/companionWallpapers';
import { DEFAULT_APPEARANCE_SETTINGS } from '@/../shared/appearanceSettings';
import type { WallpaperDownloadProgress } from '@/../shared/appearanceSettings';
import manifest from '@/../shared/wallpaper-video-manifest.json';
import { getBuiltinWallpaperBackground } from '@/lib/wallpaper';
import { useReducedMotion } from '../useReducedMotion';

function Controls() {
  const settings = useWallpaperSettings();
  return (
    <>
      <button onClick={() => settings.setWallpaper('cindy-window')}>Choose</button>
      <button onClick={() => settings.setWallpaper('night-launch')}>Choose Still</button>
      <button onClick={settings.retryDownload}>Retry</button>
      <button onClick={settings.resetWallpaper}>Reset</button>
      <button onClick={() => settings.setMotion('dynamic')}>Animate</button>
      <button onClick={() => settings.setMotion('static')}>Static</button>
      <button onClick={() => settings.setVisibility(1)}>Show Fully</button>
      <button onClick={() => settings.setVisibility(0)}>Hide</button>
      <button onClick={() => settings.setBlur(12)}>Blur</button>
      <button onClick={() => settings.setBlur(0)}>Clear Blur</button>
      <span data-testid="visibility">{settings.visibility}</span>
      <span data-testid="motion">{settings.wallpaperMotion}</span>
      <span data-testid="download-progress">{settings.downloadProgress}</span>
    </>
  );
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('application wallpaper lifecycle', () => {
  // Detached roots have no ThemeProvider. Reuse their real wallpaper snapshot
  // subscription: motion=0 must stop video loading and reach child consumers.
  it('follows package motion through the detached window existing subscription', async () => {
    const initial = { ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'cindy-window' as const,
      wallpaperMotion: 'dynamic' as const, motion: 0 };
    let changed!: (value: typeof initial) => void;
    const unsubscribe = vi.fn(), ensureVideo = vi.fn().mockResolvedValue(null);
    const onChanged = vi.fn(listener => { changed = listener; return unsubscribe; });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('electronAPI', { appearanceSettings: {
      getSync: () => initial, onChanged, ensureWallpaperVideo: ensureVideo,
      ensureWallpaperImage: vi.fn().mockResolvedValue(null),
    } });
    function Motion() { return <span data-testid="reduced">{String(useReducedMotion())}</span>; }
    const { unmount } = render(<WallpaperSettingsProvider desktopBackground={false}><Motion /></WallpaperSettingsProvider>);
    await act(async () => {});
    expect(screen.getByTestId('reduced').textContent).toBe('true');
    expect(ensureVideo).not.toHaveBeenCalled();
    expect(document.querySelector('video')).toBeNull();
    act(() => changed({ ...initial, motion: 1 }));
    expect(screen.getByTestId('reduced').textContent).toBe('false');
    await waitFor(() => expect(ensureVideo).toHaveBeenCalledExactlyOnceWith('cindy-window'));
    act(() => changed(initial));
    expect(screen.getByTestId('reduced').textContent).toBe('true');
    expect(onChanged).toHaveBeenCalledOnce();
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  // #8591: A -> B must show B's preview immediately, then its decoded original.
  // Existing coverage required retaining A instead. Minimal input: two selections
  // with out-of-order image downloads; unit tier, real provider and canvas.
  it('shows the selected preview immediately, ignoring late downloads of the previous selection', async () => {
    const finishes = new Map<string, (url: string) => void>();
    const ensureImage = vi.fn(
      (id: string) =>
        new Promise<string>((resolve) => {
          finishes.set(id, resolve);
        }),
    );
    const ensureVideo = vi.fn();
    const setPatch = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        decode = async () => {};
      },
    );
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'cindy-window' }),
        onChanged: () => () => {},
        setPatch,
        ensureWallpaperImage: ensureImage,
        ensureWallpaperVideo: ensureVideo,
      },
    });
    render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    await waitFor(() => expect(ensureImage).toHaveBeenCalledExactlyOnceWith('cindy-window'));
    const background = () =>
      document.documentElement.style.getPropertyValue('--app-wallpaper-image');
    const originalBackground = background();
    fireEvent.click(screen.getByText('Choose Still'));
    const preview = getBuiltinWallpaperBackground('night-launch');
    expect(background()).toBe(preview);
    expect(background()).not.toBe(originalBackground);
    await waitFor(() =>
      expect(setPatch).toHaveBeenCalledExactlyOnceWith({ wallpaperId: 'night-launch' }),
    );
    expect(background()).toBe(preview);
    await act(async () =>
      finishes.get('cindy-window')!(`cindy-media://client-wallpaper/${'a'.repeat(64)}.webp`),
    );
    expect(background()).toBe(preview);
    const stillUrl = `cindy-media://client-wallpaper/${'b'.repeat(64)}.webp`;
    await act(async () => finishes.get('night-launch')!(stillUrl));
    expect(background()).toContain(stillUrl);
    const root = document.documentElement;
    expect(root.style.getPropertyValue('--app-wallpaper-previous-image')).toBe(preview);
    expect(root.dataset.wallpaperTransition).toBe('true');
    const finished = new Event('animationend', { bubbles: true });
    Object.defineProperty(finished, 'animationName', { value: 'app-wallpaper-image-out' });
    fireEvent(document.body, finished);
    expect(root.dataset.wallpaperTransition).toBeUndefined();
    expect(root.style.getPropertyValue('--app-wallpaper-previous-image')).toBe('');
    expect(background()).toContain(stillUrl);
    expect(ensureImage).toHaveBeenCalledTimes(2);
    expect(ensureVideo).not.toHaveBeenCalled();
  });

  // #8591: failures used to pin A indefinitely. The asset hook's retry tests
  // did not check the displayed canvas. Minimal input: ready A, failed B, retry;
  // unit tier, covering both download and decode failures through the provider.
  it.each(['download', 'decode'])(
    'keeps B preview after %s failure and upgrades after retry',
    async (failure) => {
      vi.useFakeTimers();
      try {
        const a = 'cindy-media://client-wallpaper/a.webp';
        const b = 'cindy-media://client-wallpaper/b.webp';
        const ensureImage = vi
          .fn()
          .mockResolvedValueOnce(a)
          .mockResolvedValueOnce(failure === 'download' ? null : b)
          .mockResolvedValue(b);
        const decode = vi.fn().mockResolvedValue(undefined);
        if (failure === 'decode')
          decode.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('decode'));
        vi.stubGlobal(
          'Image',
          class {
            src = '';
            decode = decode;
          },
        );
        vi.stubGlobal('electronAPI', {
          appearanceSettings: {
            getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'cindy-window' }),
            onChanged: () => () => {},
            setPatch: vi.fn().mockResolvedValue(undefined),
            ensureWallpaperImage: ensureImage,
          },
        });
        render(
          <WallpaperSettingsProvider>
            <Controls />
          </WallpaperSettingsProvider>,
        );
        const background = () =>
          document.documentElement.style.getPropertyValue('--app-wallpaper-image');
        await act(async () => {});
        expect(background()).toContain(a);
        fireEvent.click(screen.getByText('Choose Still'));
        expect(background()).toBe(getBuiltinWallpaperBackground('night-launch'));
        await act(async () => {});
        expect(background()).toBe(getBuiltinWallpaperBackground('night-launch'));
        fireEvent.click(screen.getByText('Retry'));
        await act(async () => {});
        expect(background()).toContain(b);
      } finally {
        cleanup();
        vi.useRealTimers();
      }
    },
  );

  it('weights required image and video progress by bytes, excluding video in static mode', async () => {
    const listeners = new Set<(progress: WallpaperDownloadProgress) => void>();
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({
          ...DEFAULT_APPEARANCE_SETTINGS,
          wallpaperId: 'cindy-window',
          wallpaperMotion: 'dynamic',
        }),
        onChanged: () => () => {},
        setPatch: vi.fn().mockResolvedValue(undefined),
        ensureWallpaperImage: () => new Promise(() => {}),
        ensureWallpaperVideo: () => new Promise(() => {}),
        onWallpaperDownloadProgress: (fn: (progress: WallpaperDownloadProgress) => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    });
    render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    const imageTotal = manifest['cindy-window'].image.bytes;
    const videoTotal = manifest['cindy-window'].bytes;
    act(() => {
      for (const listener of listeners) {
        listener({
          wallpaperId: 'cindy-window',
          kind: 'image',
          loaded: imageTotal / 2,
          total: imageTotal,
        });
        listener({
          wallpaperId: 'cindy-window',
          kind: 'video',
          loaded: videoTotal / 4,
          total: videoTotal,
        });
      }
    });
    expect(Number(screen.getByTestId('download-progress').textContent)).toBeCloseTo(
      (imageTotal / 2 + videoTotal / 4) / (imageTotal + videoTotal),
    );
    fireEvent.click(screen.getByText('Static'));
    expect(Number(screen.getByTestId('download-progress').textContent)).toBe(0.5);
  });
  it.each(['webp', 'mp4'])(
    'applies blur to %s, follows window updates and clears on hide/reset',
    async (ext) => {
      let changed: (value: typeof DEFAULT_APPEARANCE_SETTINGS) => void = () => {};
      const initial = {
        ...DEFAULT_APPEARANCE_SETTINGS,
        wallpaperId: 'custom' as const,
        wallpaperMotion: 'dynamic' as const,
        customWallpaperUrl: `cindy-media://client-wallpaper/${'a'.repeat(64)}.${ext}`,
      };
      const setPatch = vi.fn().mockResolvedValue(undefined);
      const resetFields = vi.fn().mockResolvedValue(DEFAULT_APPEARANCE_SETTINGS);
      vi.stubGlobal('electronAPI', {
        appearanceSettings: {
          getSync: () => initial,
          onChanged: (fn: typeof changed) => {
            changed = fn;
            return () => {};
          },
          setPatch,
          resetFields,
        },
      });
      const { unmount } = render(
        <WallpaperSettingsProvider>
          <Controls />
        </WallpaperSettingsProvider>,
      );
      const root = document.documentElement;
      expect(root.dataset.wallpaperBlur).toBeUndefined();
      const video = document.querySelector('video');
      fireEvent.click(screen.getByText('Blur'));
      expect(root.style.getPropertyValue('--app-wallpaper-blur')).toBe('12px');
      expect(root.dataset.wallpaperBlur).toBe('true');
      expect(document.querySelector('video')).toBe(video);
      await waitFor(() => expect(setPatch).toHaveBeenCalledWith({ wallpaperBlur: 12 }));
      act(() => changed({ ...initial, wallpaperBlur: 8 }));
      expect(root.style.getPropertyValue('--app-wallpaper-blur')).toBe('8px');
      fireEvent.click(screen.getByText('Hide'));
      expect(root.dataset.wallpaperBlur).toBeUndefined();
      expect(root.style.getPropertyValue('--app-wallpaper-blur')).toBe('');
      fireEvent.click(screen.getByText('Reset'));
      await waitFor(() =>
        expect(setPatch).toHaveBeenLastCalledWith({ wallpaperId: 'none', wallpaperOverlay: 0.2,
          wallpaperVisibility: null, desktopVisibility: null, wallpaperBlur: null, wallpaperMotion: 'static' }),
      );
      expect(resetFields).not.toHaveBeenCalled();
      expect(root.dataset.wallpaperBlur).toBeUndefined();
      unmount();
      expect(root.style.getPropertyValue('--app-wallpaper-blur')).toBe('');
    },
  );
  it('restores the confirmed blur when saving fails', async () => {
    const setPatch = vi.fn().mockRejectedValue(new Error('save failed'));
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({
          ...DEFAULT_APPEARANCE_SETTINGS,
          wallpaperId: 'cindy-window',
          wallpaperBlur: 4,
        }),
        onChanged: () => () => {},
        setPatch,
      },
    });
    render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    fireEvent.click(screen.getByText('Blur'));
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-blur')).toBe('12px');
    await waitFor(() => expect(setPatch).toHaveBeenCalledWith({ wallpaperBlur: 12 }));
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--app-wallpaper-blur')).toBe('4px'),
    );
  });
  it('updates literal visibility and restores the previous value when saving fails', async () => {
    const setPatch = vi.fn().mockRejectedValue(new Error('save failed'));
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'cindy-window' }),
        onChanged: () => () => {},
        setPatch,
      },
    });
    render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    expect(screen.getByTestId('visibility').textContent).toBe('0.37');
    fireEvent.click(screen.getByText('Show Fully'));
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-veil')).toBe('0%');
    await waitFor(() => expect(setPatch).toHaveBeenCalledWith({ wallpaperVisibility: 1 }));
    await waitFor(() => expect(screen.getByTestId('visibility').textContent).toBe('0.37'));
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-veil')).toBe('63%');
  });
  it.each([false, true])(
    'hides custom video at zero visibility and fully reveals it at 100% (dark=%s)',
    (dark) => {
      document.documentElement.classList.toggle('dark', dark);
      let changed: (value: typeof DEFAULT_APPEARANCE_SETTINGS) => void = () => {};
      const settings = {
        ...DEFAULT_APPEARANCE_SETTINGS,
        wallpaperId: 'custom' as const,
        wallpaperMotion: 'dynamic' as const,
        customWallpaperUrl: `cindy-media://client-wallpaper/${'a'.repeat(64)}.mp4`,
      };
      vi.stubGlobal('electronAPI', {
        appearanceSettings: {
          getSync: () => settings,
          onChanged: (fn: typeof changed) => {
            changed = fn;
            return () => {};
          },
        },
      });
      render(
        <WallpaperSettingsProvider>
          <Controls />
        </WallpaperSettingsProvider>,
      );
      const video = document.querySelector('video')!;
      expect(video).not.toBeNull();
      expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toBe('none');
      act(() => changed({ ...settings, wallpaperVisibility: 0 }));
      expect(document.documentElement.style.getPropertyValue('--app-wallpaper-veil')).toBe('100%');
      expect(document.querySelector('video')).toBeNull();
      expect(video.getAttribute('src')).toBeNull();
      act(() => changed({ ...settings, wallpaperVisibility: 1 }));
      expect(document.querySelector('video')).not.toBeNull();
      expect(document.documentElement.style.getPropertyValue('--app-wallpaper-veil')).toBe('0%');
    },
  );
  it('loads client artwork without subscribing to account changes', async () => {
    const url = `cindy-media://client-wallpaper/${'b'.repeat(64)}.webp`;
    const subscribeAuth = vi.fn();
    const get = vi.fn().mockResolvedValue({
      value: { ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'custom', customWallpaperUrl: url },
    });
    vi.stubGlobal('electronAPI', {
      onAuthStateChange: subscribeAuth,
      appearanceSettings: {
        getSync: () => DEFAULT_APPEARANCE_SETTINGS,
        get,
        onChanged: () => () => {},
      },
    });
    render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toContain(
        url,
      ),
    );
    expect(document.querySelector('video')).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toContain(url);
    expect(subscribeAuth).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledOnce();
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toContain(url);
  });
  it('does not enable transparent surfaces for a missing custom image', () => {
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({
          ...DEFAULT_APPEARANCE_SETTINGS,
          wallpaperId: 'custom',
          customWallpaperUrl: 'file:///private.png',
        }),
        onChanged: () => () => {},
      },
    });
    render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    expect(document.documentElement.dataset.wallpaperActive).toBeUndefined();
  });
  it.each(['cindy-window', 'cindy-studio', 'cindy-dream'] as const)(
    'keeps %s as one full-window scene across pane and theme changes',
    async (wallpaperId) => {
      let changed: (value: typeof DEFAULT_APPEARANCE_SETTINGS) => void = () => {};
      vi.stubGlobal('electronAPI', {
        appearanceSettings: {
          getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'none' }),
          onChanged: (fn: typeof changed) => {
            changed = fn;
            return () => {};
          },
        },
      });
      render(
        <WallpaperSettingsProvider>
          <Controls />
        </WallpaperSettingsProvider>,
      );
      act(() => changed({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId }));
      const style = document.documentElement.style;
      const artwork = style.getPropertyValue('--app-wallpaper-image');
      const veil = parseFloat(style.getPropertyValue('--app-wallpaper-veil'));
      expect(artwork.match(/url\(/g)).toHaveLength(1);
      expect(style.getPropertyValue('--app-wallpaper-figure-size')).toBe('');
      expect(style.getPropertyValue('--app-wallpaper-figure-position')).toBe('');
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
        document.documentElement.classList.add('dark');
      });
      await waitFor(() =>
        expect(parseFloat(style.getPropertyValue('--app-wallpaper-veil'))).toBeGreaterThan(veil),
      );
      expect(style.getPropertyValue('--app-wallpaper-image')).toBe(artwork);
      expect(style.getPropertyValue('--app-wallpaper-figure-position')).toBe('');
    },
  );
  // Windows without the native backdrop bridge (the detached sidebar) must keep their opaque canvas
  // when no wallpaper is chosen; the main window opts into the desktop background by default.
  it('enables the desktop background with no wallpaper unless the window opts out', () => {
    vi.stubGlobal('electronAPI', {
      platform: 'darwin',
      appearanceSettings: { getSync: () => ({
        ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'none', desktopVisibility: 0.4,
      }) },
    });
    const first = render(<WallpaperSettingsProvider><Controls /></WallpaperSettingsProvider>);
    expect(document.documentElement.dataset.desktopBackground).toBe('true');
    first.unmount();
    render(<WallpaperSettingsProvider desktopBackground={false}><Controls /></WallpaperSettingsProvider>);
    expect(document.documentElement.dataset.desktopBackground).toBeUndefined();
  });
  // #9424, extended 2026-11-10: the sidebar has no separate material on any
  // platform, so the default 0% desktop background would leave it opaque on macOS
  // and unblurred on Windows. Keep the original backdrop until the user raises
  // transparency.
  it.each(['darwin', 'win32'])('keeps the original %s backdrop at 0% desktop transparency', (platform) => {
    vi.stubGlobal('electronAPI', {
      platform,
      appearanceSettings: {
        getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'none' }),
        setPatch: vi.fn().mockResolvedValue(undefined),
      },
    });
    render(<WallpaperSettingsProvider><Controls /></WallpaperSettingsProvider>);
    expect(document.documentElement.dataset.desktopBackground).toBeUndefined();
    fireEvent.click(screen.getByText('Show Fully'));
    expect(document.documentElement.dataset.desktopBackground).toBe('true');
  });
  it('covers the document, including portals, and restores the theme on reset/unmount', () => {
    vi.stubGlobal('electronAPI', undefined);
    const { unmount } = render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    expect(document.documentElement.dataset.wallpaperActive).toBeUndefined();
    fireEvent.click(screen.getByText('Choose'));
    expect(document.documentElement.dataset.wallpaperActive).toBe('true');
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toMatch(
      /^url\(/,
    );
    fireEvent.click(screen.getByText('Reset'));
    expect(document.documentElement.dataset.wallpaperActive).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toBe('');
    unmount();
    expect(document.documentElement.dataset.wallpaperActive).toBeUndefined();
  });

  it('applies another window’s settings and removes the image when that window disables it', () => {
    let changed: (value: typeof DEFAULT_APPEARANCE_SETTINGS) => void = () => {};
    const unsubscribes: ReturnType<typeof vi.fn>[] = [];
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'cindy-studio' }),
        onChanged: (fn: typeof changed) => {
          changed = fn;
          const unsubscribe = vi.fn(); unsubscribes.push(unsubscribe);
          return unsubscribe;
        },
      },
    });
    const { unmount } = render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    expect(document.documentElement.dataset.wallpaperActive).toBe('true');
    act(() => changed({ ...DEFAULT_APPEARANCE_SETTINGS }));
    expect(document.documentElement.dataset.wallpaperActive).toBeUndefined();
    unmount();
    for (const unsubscribe of unsubscribes) expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('rolls back the document background if saving the selection fails', async () => {
    const setPatch = vi.fn().mockRejectedValue(new Error('save failed'));
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => DEFAULT_APPEARANCE_SETTINGS,
        onChanged: () => () => {},
        setPatch,
      },
    });
    render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    fireEvent.click(screen.getByText('Choose'));
    await waitFor(() => expect(setPatch).toHaveBeenCalledOnce());
    await waitFor(() => expect(document.documentElement.dataset.wallpaperActive).toBeUndefined());
  });

  it('persists motion independently, follows other windows, and resets it with wallpaper', async () => {
    let changed: (value: typeof DEFAULT_APPEARANCE_SETTINGS) => void = () => {};
    const setPatch = vi.fn().mockResolvedValue(undefined);
    const resetFields = vi.fn().mockResolvedValue(DEFAULT_APPEARANCE_SETTINGS);
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'cindy-studio' }),
        onChanged: (callback: typeof changed) => {
          changed = callback;
          return () => {};
        },
        setPatch,
        resetFields,
      },
    });
    render(
      <WallpaperSettingsProvider>
        <Controls />
      </WallpaperSettingsProvider>,
    );
    const original = document.documentElement.style.getPropertyValue('--app-wallpaper-image');
    fireEvent.click(screen.getByText('Animate'));
    await waitFor(() => expect(setPatch).toHaveBeenCalledWith({ wallpaperMotion: 'dynamic' }));
    expect(screen.getByTestId('motion').textContent).toBe('dynamic');
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toBe(original);
    act(() =>
      changed({
        ...DEFAULT_APPEARANCE_SETTINGS,
        wallpaperId: 'cindy-studio',
        wallpaperMotion: 'static',
      }),
    );
    expect(screen.getByTestId('motion').textContent).toBe('static');
    fireEvent.click(screen.getByText('Animate'));
    fireEvent.click(screen.getByText('Reset'));
    await waitFor(() =>
      expect(setPatch).toHaveBeenLastCalledWith({ wallpaperId: 'none', wallpaperOverlay: 0.2,
        wallpaperVisibility: null, desktopVisibility: null, wallpaperBlur: null, wallpaperMotion: 'static' }),
    );
    expect(resetFields).not.toHaveBeenCalled();
    expect(screen.getByTestId('motion').textContent).toBe('static');
    expect(document.documentElement.dataset.wallpaperActive).toBeUndefined();
  });

  // Full theme contract, unit with the real wallpaper provider: removing the
  // user's wallpaper override reveals the theme's artwork, never a static none.
  it('restores the active theme wallpaper from the shared owner on reset', async () => {
    const theme = { ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'cindy-studio' as const,
      wallpaperBlur: 6, wallpaperVisibility: 0.8 };
    const resetFields = vi.fn().mockResolvedValue(theme);
    const setPatch = vi.fn();
    vi.stubGlobal('electronAPI', { appearanceSettings: {
      getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, customizedKeys: ['wallpaperId'] }),
      onChanged: () => () => {}, resetFields, setPatch,
    } });
    render(<WallpaperSettingsProvider><Controls /></WallpaperSettingsProvider>);
    await act(async () => { fireEvent.click(screen.getByText('Reset')); });
    expect(resetFields).toHaveBeenCalledExactlyOnceWith(['wallpaper', 'desktopVisibility']);
    expect(setPatch).not.toHaveBeenCalled();
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toBe(getBuiltinWallpaperBackground('cindy-studio'));
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-blur')).toBe('6px');
    expect(screen.getByTestId('visibility').textContent).toBe('0.8');
  });

  // Per-buddy independent wallpaper lifecycle: entering a customized buddy overrides
  // the whole window's wallpaper; switching buddies swaps independently; leaving or
  // entering an uncustomized buddy restores the app's global wallpaper.
  it('switches the whole window wallpaper per buddy and restores the app wallpaper when leaving', async () => {
    let map: CompanionWallpaperMap = {
      'bot-a': { wallpaperId: 'cindy-neon', wallpaperVisibility: 0.72, wallpaperBlur: 6 },
      'bot-b': { wallpaperId: 'ocean-clouds', wallpaperVisibility: 0.5 },
      'bot-plain': { wallpaperId: 'none' },
    };
    const setPatch = vi.fn(async (key: string, patch: Record<string, unknown>) => {
      map = { ...map, [key]: { ...map[key], ...patch } };
      return map;
    });
    const reset = vi.fn(async (key: string) => {
      const next = { ...map };
      delete next[key];
      map = next;
      return map;
    });
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({
          ...DEFAULT_APPEARANCE_SETTINGS,
          wallpaperId: 'cindy-whisper',
          wallpaperVisibility: 0.4,
          wallpaperBlur: 2,
        }),
        onChanged: () => () => {},
      },
      companionWallpapers: {
        getSync: () => map,
        get: async () => map,
        onChanged: () => () => {},
        setPatch,
        reset,
      },
    });

    function PreviewPanel({ buddyKey }: { buddyKey: string }) {
      usePreviewCompanionWallpaper(buddyKey);
      const buddy = useCompanionWallpaperSettings(buddyKey);
      return (
        <button type="button" onClick={() => buddy.setWallpaper('dune-dawn')}>
          Set Preview Buddy
        </button>
      );
    }

    function Harness({ routeKey, previewKey }: { routeKey: string | null; previewKey?: string | null }) {
      useSetRouteCompanionWallpaper(routeKey);
      return previewKey ? <PreviewPanel buddyKey={previewKey} /> : null;
    }

    const root = document.documentElement;
    const { rerender } = render(
      <WallpaperSettingsProvider>
        <Harness routeKey={null} />
      </WallpaperSettingsProvider>,
    );
    expect(root.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('cindy-whisper'),
    );
    expect(root.style.getPropertyValue('--app-wallpaper-blur')).toBe('2px');

    // Enter Buddy A -> whole window becomes Buddy A's wallpaper + blur + visibility.
    rerender(
      <WallpaperSettingsProvider>
        <Harness routeKey="bot-a" />
      </WallpaperSettingsProvider>,
    );
    expect(root.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('cindy-neon'),
    );
    expect(root.style.getPropertyValue('--app-wallpaper-blur')).toBe('6px');
    expect(root.style.getPropertyValue('--background-visibility')).toBe('0.72');

    // Switch to Buddy B -> independent wallpaper, default blur cleared.
    rerender(
      <WallpaperSettingsProvider>
        <Harness routeKey="bot-b" />
      </WallpaperSettingsProvider>,
    );
    expect(root.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('ocean-clouds'),
    );
    expect(root.style.getPropertyValue('--app-wallpaper-blur')).toBe('');

    // Enter Buddy explicitly configured to 'none' -> hides app wallpaper while inside.
    rerender(
      <WallpaperSettingsProvider>
        <Harness routeKey="bot-plain" />
      </WallpaperSettingsProvider>,
    );
    expect(root.dataset.wallpaperActive).toBeUndefined();
    expect(root.style.getPropertyValue('--app-wallpaper-image')).toBe('');

    // Enter Buddy without override -> follows App wallpaper.
    rerender(
      <WallpaperSettingsProvider>
        <Harness routeKey="bot-c" />
      </WallpaperSettingsProvider>,
    );
    expect(root.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('cindy-whisper'),
    );
    expect(root.style.getPropertyValue('--app-wallpaper-blur')).toBe('2px');

    // Live preview for another buddy (e.g. opened from a group chat) overrides route wallpaper
    // and reverts once the preview panel unmounts.
    rerender(
      <WallpaperSettingsProvider>
        <Harness routeKey={null} previewKey="bot-c" />
      </WallpaperSettingsProvider>,
    );
    fireEvent.click(screen.getByText('Set Preview Buddy'));
    expect(root.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('dune-dawn'),
    );
    await waitFor(() =>
      expect(setPatch).toHaveBeenCalledWith('bot-c', { wallpaperId: 'dune-dawn' }),
    );
    rerender(
      <WallpaperSettingsProvider>
        <Harness routeKey={null} previewKey={null} />
      </WallpaperSettingsProvider>,
    );
    expect(root.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('cindy-whisper'),
    );
  });

  it('rolls back a buddy wallpaper change when persistence fails', async () => {
    const setPatch = vi.fn().mockRejectedValue(new Error('disk full'));
    vi.stubGlobal('electronAPI', {
      appearanceSettings: {
        getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'none' }),
        onChanged: () => () => {},
      },
      companionWallpapers: {
        getSync: () => ({}),
        get: async () => ({}),
        onChanged: () => () => {},
        setPatch,
      },
    });
    function BuddyControls() {
      useSetRouteCompanionWallpaper('bot-err');
      const buddy = useCompanionWallpaperSettings('bot-err');
      return (
        <button type="button" onClick={() => buddy.setWallpaper('cindy-neon')}>
          Pick Neon
        </button>
      );
    }
    render(
      <WallpaperSettingsProvider>
        <BuddyControls />
      </WallpaperSettingsProvider>,
    );
    fireEvent.click(screen.getByText('Pick Neon'));
    expect(document.documentElement.dataset.wallpaperActive).toBe('true');
    await waitFor(() => expect(setPatch).toHaveBeenCalledOnce());
    await waitFor(() => expect(document.documentElement.dataset.wallpaperActive).toBeUndefined());
  });
});
