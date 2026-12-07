// @vitest-environment jsdom
import Module from 'node:module';
import { render } from '@testing-library/react';
import { type ReactNode, useEffect } from 'react';
import { ScreenBackButton } from '@/components/MobilePrimitives';
import { NewSessionLayout } from '@/session/NewSessionLayout';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { palettes, type ThemeMode } from '@/theme/tokens';
import { type WallpaperChoice, useWallpaper, WallpaperContext, wallpaperRaisedFill } from '@/theme/wallpaper';
import { contrastRatio, compositeColor } from './wallpaperContrast';

const theme = vi.hoisted(() => ({ mode: 'dark' as ThemeMode, os: 'android' }));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ mode: theme.mode, colors: palettes[theme.mode] }) }));
vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'),
  useTheme: () => ({ colors: palettes[theme.mode] }),
  useThemedStyles: (make: (colors: typeof palettes.light) => unknown) => make(palettes[theme.mode]),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ ChevronLeft: ({ color }: { color: string }) => <i data-back-ink={color} /> }));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => {} }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ width: 390, height: 844 }),
  PaneViewportProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/session/ResidentHomeList', () => ({
  useSessionPaneLayout: () => ({ persistent: false, detail: { x: 0, y: 0, width: 390, height: 844 } }),
}));
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: () => null }));
vi.mock('@/session/SessionListDrawer', () => ({ SessionListDrawer: () => null }));
vi.mock('react-native', () => ({
  Pressable: ({ children }: { children: ReactNode }) => <button>{children}</button>,
  Platform: { get OS() { return theme.os; } },
  StyleSheet: { absoluteFill: {}, create: (styles: object) => styles }, Image: () => <div data-image />,
  View: ({ style, children, onLayout }: any) => {
    useEffect(() => { onLayout?.({ nativeEvent: { layout: { width: 390, height: 844 } } }); }, [onLayout]);
    const props = Object.assign({}, ...[style].flat());
    return <div data-color={props.backgroundColor} data-opacity={props.opacity}>{children}</div>;
  },
}));

// These native components are loaded lazily with CommonJS by Scene.
const load = Module.prototype.require;
beforeAll(() => {
  vi.spyOn(Module.prototype, 'require').mockImplementation(function (this: NodeJS.Module, id: string) {
    if (id === 'expo-blur') return { BlurTargetView: 'div', BlurView: () => <div data-blur /> };
    if (id === './WallpaperMotion') return { WallpaperMotion: () => <div data-video /> };
    return load.call(this, id);
  });
});
afterAll(() => { vi.restoreAllMocks(); });

const photo = { id: 'photo', imageUri: 'file:///photo.jpg', width: 390, height: 844, video: null, videoUri: null };

function NewTask({ choice }: { choice: WallpaperChoice }) {
  const defaults = useWallpaper();
  return <WallpaperContext.Provider value={{ ...defaults, ...choice }}>
    <NewSessionLayout creatingRef={{ current: false }}>
      <ScreenBackButton testID="newSession.backButton" onPress={() => {}} />
    </NewSessionLayout>
  </WallpaperContext.Provider>;
}

function paint(choice: WallpaperChoice) {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(<NewTask choice={choice} />);
  return host;
}

// New Task's transparent top bar and device selector expose the final media backdrop.
// ScreenBackButton uses primary ink; the label, laptop and disclosure use the colors below.
it.each(['light', 'dark'] as const)('keeps new-task controls readable across the visibility range in %s mode', mode => {
  theme.mode = mode;
  const colors = palettes[mode];
  const frame = mode === 'dark' ? '#ffffff' : '#000000';
  for (const blur of [0, 20]) {
    let previousMedia = 0;
    for (const visibility of [1, 22, 50, 75, 100]) {
      const choice: WallpaperChoice = { selected: 'custom', custom: photo, dynamic: false, appearance: { visibility, blur } };
      const host = paint(choice);
      const veil = host.querySelector<HTMLElement>('[data-opacity]')!;
      const back = host.querySelector<HTMLElement>('[data-back-ink]')!;
      expect(veil.compareDocumentPosition(back) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const opacity = Number(veil.dataset.opacity);
      expect(1 - opacity).toBeGreaterThan(previousMedia);
      previousMedia = 1 - opacity;
      const background = compositeColor(veil.dataset.color!, frame, opacity);
      expect(contrastRatio(back.dataset.backInk!, background)).toBeGreaterThanOrEqual(4.5); // Back
      expect(contrastRatio(colors.textSecondary, background)).toBeGreaterThanOrEqual(4.5); // Device name
      expect(contrastRatio(colors.textTertiary, background)).toBeGreaterThanOrEqual(4.5); // Laptop / build label
      expect(contrastRatio(colors.borderStrong, background)).toBeGreaterThanOrEqual(3); // Disclosure
      for (const surface of [colors.surfaceElevated, colors.surfaceChip]) {
        const fill = wallpaperRaisedFill(surface, mode);
        const card = compositeColor(surface, background, parseInt(fill.slice(7), 16) / 255);
        expect(contrastRatio(colors.textTertiary, card)).toBeGreaterThanOrEqual(4.5);
      }
      expect(Boolean(host.querySelector('[data-blur]'))).toBe(blur > 0);
    }
  }
  expect(paint({ selected: 'none', custom: photo, dynamic: false }).querySelector('[data-opacity]')).toBeNull();
  expect(paint({ selected: 'custom', custom: photo, dynamic: false, appearance: { visibility: 0, blur: 12 } }).querySelector('[data-opacity]')).toBeNull();
});

it.each([false, true])('paints the reading veil after the media and blur (motion=%s)', dynamic => {
  const custom = { ...photo, videoUri: 'file:///movie.mp4', video: 'mp4' as const };
  const choice: WallpaperChoice = { selected: 'custom', custom, dynamic, appearance: { visibility: 100, blur: 20 } };
  const view = render(<WallpaperBackdrop choice={choice} />);
  const image = view.container.querySelector('[data-image]')!;
  const video = view.container.querySelector('[data-video]');
  expect(Boolean(video)).toBe(dynamic);
  const blur = view.container.querySelector('[data-blur]')!;
  const veil = view.container.querySelector('[data-opacity]')!;
  expect((video ?? image).compareDocumentPosition(blur)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(blur.compareDocumentPosition(veil)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  view.unmount();
});

it.each(['light', 'dark'] as const)('preserves existing iOS artwork intensity in %s mode', mode => {
  theme.os = 'ios';
  theme.mode = mode;
  try {
    for (const visibility of [null, 50, 100]) {
      const host = paint({ selected: 'custom', custom: photo, dynamic: false, appearance: { visibility, blur: 0 } });
      const opacity = Number(host.querySelector<HTMLElement>('[data-opacity]')!.dataset.opacity);
      expect(1 - opacity).toBeCloseTo((visibility ?? (mode === 'dark' ? 16 : 22)) / 100);
    }
  } finally {
    theme.os = 'android';
  }
});
