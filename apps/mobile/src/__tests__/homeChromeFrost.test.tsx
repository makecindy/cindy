// @vitest-environment jsdom
import { render, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HomeChromeFrost } from '@/session/HomeChromeFrost';
import { palettes, type ThemeMode } from '@/theme/tokens';
import { AppWallpaperContext, WallpaperContext, useAppWallpaper, wallpaperReadingFill, type WallpaperId } from '@/theme/wallpaper';

const theme = vi.hoisted(() => ({ mode: 'dark' as ThemeMode }));
vi.mock('@/theme', () => ({ useTheme: () => ({ mode: theme.mode, colors: palettes[theme.mode] }) }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  StyleSheet: { absoluteFill: {}, create: (styles: unknown) => styles },
  View: ({ style, children }: any) => <div data-fill={Object.assign({}, ...[style].flat()).backgroundColor}>{children}</div>,
}));
vi.mock('@/session/BlurBackdrop', () => ({
  BlurBackdrop: ({ intensity, overlayColor }: any) => <div data-blur={intensity} data-overlay={overlayColor} />,
}));
afterEach(cleanup);

function HomeBar({ selected, embedded, visible }: { selected: WallpaperId; embedded: boolean; visible: boolean }) {
  const defaults = useAppWallpaper();
  const custom = { id: 'photo', imageUri: 'file:///photo.jpg', width: 390, height: 844, video: null, videoUri: null };
  const art = { ...defaults, selected, custom, appearance: { visibility: 100, blur: 0 } };
  const other = { ...art, selected: 'custom' as const, appearance: { visibility: 20, blur: 0 } };
  return <AppWallpaperContext.Provider value={embedded ? other : art}>
    <WallpaperContext.Provider value={embedded ? art : other}>
      <HomeChromeFrost visible={visible} scope={embedded ? 'effective' : 'app'}>
        <button>Select device</button>
      </HomeChromeFrost>
    </WallpaperContext.Provider>
  </AppWallpaperContext.Provider>;
}

// Home's list supplies the frost flag; returning to the top clears it while the device selector remains.
it.each(['dark', 'light'] as const)('protects the Android home selector at the top and preserves scrolled glass in %s mode', mode => {
  theme.mode = mode;
  const view = render(<></>);
  for (const embedded of [false, true]) {
    for (const visible of [false, true, false]) {
      view.rerender(<HomeBar selected="custom" embedded={embedded} visible={visible} />);
      expect(view.getByRole('button', { name: 'Select device' })).toBeTruthy();
      if (visible) {
        expect(view.container.querySelector('[data-blur="50"]')?.getAttribute('data-overlay')).toBe(palettes[mode].surfaceTranslucent);
      } else {
        expect(view.container.querySelector('[data-blur]')).toBeNull();
        expect(view.container.querySelector('[data-fill]')?.getAttribute('data-fill')).toBe(
          wallpaperReadingFill(palettes[mode].surface, mode, { visibility: 100, blur: 0 }));
      }
    }
    view.rerender(<HomeBar selected="none" embedded={embedded} visible={false} />);
    expect(view.container.querySelector('[data-fill]')?.getAttribute('data-fill')).toBe(palettes[mode].surface);
    view.rerender(<HomeBar selected="none" embedded={embedded} visible />);
    expect(view.container.querySelector('[data-blur="50"]')?.getAttribute('data-overlay')).toBe(palettes[mode].surfaceTranslucent);
  }
});
