// @vitest-environment jsdom
import Module from 'node:module';
import { render } from '@testing-library/react';
import { type ReactNode, useEffect, useImperativeHandle } from 'react';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { NewSessionSelector } from '@/session/NewSessionSelector';
import { ScreenBackButton } from '@/components/MobilePrimitives';
import { NewSessionLayout } from '@/session/NewSessionLayout';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { palettes, type ThemeMode } from '@/theme/tokens';
import { type WallpaperChoice, useWallpaper, WallpaperContext, wallpaperRaisedFill, wallpaperReadingFill, withReadingWallpaper } from '@/theme/wallpaper';
import { contrastRatio, compositeColor, compositeFill, hexToRgb } from './wallpaperContrast';

const theme = vi.hoisted(() => ({ mode: 'dark' as ThemeMode, os: 'android', localTopInset: 0, windowY: 0, pressed: false }));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ mode: theme.mode, colors: palettes[theme.mode] }) }));
vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'),
  useTheme: () => ({ colors: palettes[theme.mode], mode: theme.mode }),
  useThemedStyles: (make: (colors: typeof palettes.light) => unknown) => make(palettes[theme.mode]),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({
  ChevronLeft: ({ color }: { color: string }) => <i data-ink={color} data-control="back" />,
  Laptop: ({ color }: { color: string }) => <i data-ink={color} data-control="laptop" />,
  ChevronsUpDown: ({ color }: { color: string }) => <i data-ink={color} data-control="disclosure" />,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ style, children }: any) => <span data-control="label" data-ink={Object.assign({}, ...style).color}>{children}</span>,
}));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => {} }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ width: 390, height: 844, insets: { top: 28 } }),
  PaneViewportProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/session/ResidentHomeList', () => ({
  useSessionPaneLayout: () => ({ persistent: false, detail: { x: 0, y: 0, width: 390, height: 844 } }),
}));
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: () => null }));
vi.mock('@/session/SessionListDrawer', () => ({ SessionListDrawer: () => null }));
vi.mock('react-native', () => ({
  Pressable: ({ children, style }: any) => {
    const styles = typeof style === 'function' ? style({ pressed: theme.pressed }) : style;
    return <button data-color={Object.assign({}, ...[styles].flat(2)).backgroundColor}>{typeof children === 'function' ? children({ pressed: theme.pressed }) : children}</button>;
  },
  Platform: { get OS() { return theme.os; } },
  StyleSheet: { absoluteFill: {}, create: (styles: object) => styles }, Image: () => <div data-image />,
  View: ({ ref, style, children, onLayout, testID }: any) => {
    useImperativeHandle(ref, () => ({ measureInWindow: (read: (x: number, y: number) => void) => read(0, theme.windowY) }), []);
    useEffect(() => { onLayout?.({ nativeEvent: { layout: { width: 390, height: 844 } } }); }, [onLayout]);
    const props = Object.assign({}, ...[style].flat());
    return <div data-testid={testID} data-height={props.height} data-color={props.backgroundColor} data-opacity={props.opacity}>{children}</div>;
  },
}));

function MockLocalInsets({ onChange, children }: { onChange: (event: { insets: { top: number } }) => void; children: ReactNode }) {
  const top = theme.localTopInset;
  useEffect(() => { onChange({ insets: { top } }); }, [onChange, top]);
  return <div>{children}</div>;
}

const load = Module.prototype.require;
beforeAll(() => {
  vi.spyOn(Module.prototype, 'require').mockImplementation(function (this: NodeJS.Module, id: string) {
    if (id === 'react-native-safe-area-context') return { SafeAreaListener: MockLocalInsets };
    if (id === 'expo-blur') return { BlurTargetView: 'div', BlurView: () => <div data-blur /> };
    if (id === './WallpaperMotion') return { WallpaperMotion: () => <div data-video /> };
    return load.call(this, id);
  });
});
afterAll(() => { vi.restoreAllMocks(); });

const photo = { id: 'photo', imageUri: 'file:///photo.jpg', width: 390, height: 844, video: null, videoUri: null };

function Controls() {
  const surface = useWallpaperReadingSurface(useWallpaper());
  return <>
    {theme.os !== 'ios' && <ScreenBackButton testID="newSession.backButton" onPress={() => {}} style={surface} />}
    <NewSessionSelector label="QA device" />
  </>;
}

function NewTask({ choice }: { choice: WallpaperChoice }) {
  const defaults = useWallpaper();
  return <WallpaperContext.Provider value={{ ...defaults, ...choice }}>
    <NewSessionLayout creatingRef={{ current: false }}>
      <Controls />
    </NewSessionLayout>
  </WallpaperContext.Provider>;
}

function paint(choice: WallpaperChoice) {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(<NewTask choice={choice} />);
  return host;
}

it.each(['light', 'dark'] as const)('renders the requested artwork contribution on the open canvas in %s mode', mode => {
  theme.mode = mode;
  const surface = palettes[mode].surface;
  const frame = mode === 'dark' ? '#ffffff' : '#000000';
  for (const dynamic of [false, true]) {
    for (const visibility of [0, 22, 50, 75, 100]) {
      const custom = { ...photo, videoUri: 'file:///movie.mp4', video: 'mp4' as const };
      const choice: WallpaperChoice = { selected: 'custom', custom, dynamic, appearance: { visibility, blur: 0 } };
      for (const scene of [<WallpaperBackdrop choice={choice} />, <NewTask choice={choice} />]) {
        const view = render(scene);
        const veil = view.container.querySelector<HTMLElement>('[data-opacity]');
        expect(Boolean(view.container.querySelector('[data-image]'))).toBe(visibility > 0);
        expect(Boolean(view.container.querySelector('[data-video]'))).toBe(dynamic && visibility > 0);
        const pixel = veil ? compositeColor(veil.dataset.color!, frame, Number(veil.dataset.opacity)) : surface;
        expect.soft(pixel.toLowerCase(), `${mode} visibility ${visibility}%`).toBe(compositeColor(frame, surface, visibility / 100));
        view.unmount();
      }
    }
  }
});

it.each(['light', 'dark'] as const)('uses session reading contrast across the home canvas and its rows in %s mode', mode => {
  theme.mode = mode;
  const surface = palettes[mode].surface;
  const artwork = mode === 'light' ? '#000000' : '#ffffff';
  for (const visibility of [0, 4, 22, 100]) {
    const choice: WallpaperChoice = { selected: 'custom', custom: photo, dynamic: false, appearance: { visibility, blur: 0 } };
    const page = withReadingWallpaper(choice, mode);
    const view = render(<WallpaperBackdrop choice={page} />);
    const veil = view.container.querySelector<HTMLElement>('[data-opacity]');
    const canvas = veil ? compositeColor(surface, artwork, Number(veil.dataset.opacity)) : surface;
    const original = compositeColor(artwork, surface, visibility / 100);
    const reference = compositeFill(wallpaperReadingFill(surface, mode, choice.appearance), original);
    const expectedChannels = hexToRgb(reference);
    hexToRgb(canvas).forEach((channel, index) => expect(Math.abs(channel - expectedChannels[index]!)).toBeLessThanOrEqual(1));
    expect(compositeFill(wallpaperReadingFill(surface, mode, page.appearance), canvas)).toBe(canvas.toLowerCase());
    view.unmount();
  }
});

it.each(['dark', 'light'] as const)('protects only the status-bar overlap of the actual backdrop in %s mode', mode => {
  theme.mode = mode;
  const surface = palettes[mode].surface;
  const icon = mode === 'dark' ? '#ffffff' : '#000000';
  const preview = (visibility: number, selected: WallpaperChoice['selected'] = 'custom') =>
    <WallpaperBackdrop choice={{ selected, custom: photo, dynamic: false, appearance: { visibility, blur: 0 } }} />;
  const view = render(preview(0));
  try {
    for (const overlap of [28, 12, 0]) {
      theme.localTopInset = overlap;
      for (const visibility of [0, 50, 100]) {
        view.rerender(preview(visibility));
        const bar = view.queryByTestId('wallpaper.statusBar');
        const veil = view.container.querySelector<HTMLElement>('[data-opacity]');
        const open = veil ? compositeColor(surface, icon, Number(veil.dataset.opacity)) : surface;
        expect(open.toLowerCase()).toBe(compositeColor(icon, surface, visibility / 100));
        if (overlap > 0 && visibility > 0) {
          expect(bar?.dataset.height).toBe(String(overlap));
          expect(veil!.compareDocumentPosition(bar!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
          expect(contrastRatio(icon, compositeFill(bar!.dataset.color, open))).toBeGreaterThanOrEqual(4.5);
        } else {
          expect(bar).toBeNull();
        }
      }
    }
    theme.localTopInset = 28;
    view.rerender(preview(100, 'none'));
    expect(view.container.childElementCount).toBe(0);
  } finally {
    theme.localTopInset = 0;
    view.unmount();
  }
});

it.each(['dark', 'light'] as const)('clips the iPad status backing to actual window overlap in %s mode', mode => {
  theme.os = 'ios'; theme.mode = mode;
  const scene = (visibility: number) => <WallpaperBackdrop choice={{ selected: 'custom', custom: photo, dynamic: false, appearance: { visibility, blur: 0 } }} />;
  const view = render(scene(0));
  try {
    for (const [y, localInset, overlap] of [[0, 76, 28], [16, 60, 12], [40, 36, 0], [0, 0, 0]] as const) {
      theme.windowY = y; theme.localTopInset = localInset;
      view.rerender(scene(0));
      view.rerender(scene(100));
      const bar = view.queryByTestId('wallpaper.statusBar');
      expect(bar?.dataset.height ?? '0').toBe(String(overlap));
      if (bar) {
        const icon = mode === 'dark' ? '#ffffff' : '#000000';
        expect(contrastRatio(icon, compositeFill(bar.dataset.color, icon))).toBeGreaterThanOrEqual(4.5);
      }
      expect(view.container.querySelector('[data-opacity]')?.getAttribute('data-opacity')).toBe('0');
    }
  } finally {
    view.unmount(); theme.os = 'android'; theme.localTopInset = 0; theme.windowY = 0;
  }
});

it.each(['light', 'dark'] as const)('measures foreground contrast independently from the open pixel in %s mode', mode => {
  theme.mode = mode;
  const colors = palettes[mode];
  const frame = mode === 'dark' ? '#ffffff' : '#000000';
  for (const visibility of [0, 22, 50, 75, 100]) {
    const host = paint({ selected: 'custom', custom: photo, dynamic: false, appearance: { visibility, blur: 0 } });
    const open = compositeColor(frame, colors.surface, visibility / 100);
    for (const name of ['back', 'label', 'laptop', 'disclosure']) {
      const control = host.querySelector<HTMLElement>(`[data-control="${name}"]`)!;
      const pixel = compositeFill(control.parentElement!.dataset.color, open);
      expect(contrastRatio(control.dataset.ink!, pixel)).toBeGreaterThanOrEqual(name === 'disclosure' ? 3 : 4.5);
    }
    for (const surface of [colors.surfaceElevated, colors.surfaceChip]) {
      const fill = wallpaperRaisedFill(surface, mode, { visibility, blur: 0 });
      const card = compositeFill(fill, open);
      expect(contrastRatio(colors.textTertiary, card)).toBeGreaterThanOrEqual(4.5);
    }
  }
  const plain = paint({ selected: 'none', custom: photo, dynamic: false });
  expect(plain.querySelector('[data-opacity]')).toBeNull();
  expect(plain.querySelector('[data-control="label"]')?.parentElement?.dataset.color).toBeUndefined();
});

it.each(['light', 'dark'] as const)('keeps the pressed device selector readable over full artwork in %s mode', mode => {
  theme.mode = mode;
  theme.pressed = true;
  try {
    const host = paint({ selected: 'custom', custom: photo, dynamic: false, appearance: { visibility: 100, blur: 0 } });
    for (const name of ['laptop', 'label', 'disclosure']) {
      const control = host.querySelector<HTMLElement>(`[data-control="${name}"]`)!;
      const backing = control.parentElement!;
      expect(backing.parentElement?.dataset.color).toBeUndefined();
      expect(contrastRatio(control.dataset.ink!, backing.dataset.color!)).toBeGreaterThanOrEqual(name === 'disclosure' ? 3 : 4.5);
    }
  } finally {
    theme.pressed = false;
  }
});

it.each([false, true])('paints the visibility adjustment after the media and blur (motion=%s)', dynamic => {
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
      const frame = mode === 'dark' ? '#ffffff' : '#000000';
      const open = compositeColor(palettes[mode].surface, frame, opacity);
      for (const name of ['label', 'laptop', 'disclosure']) {
        const control = host.querySelector<HTMLElement>(`[data-control="${name}"]`)!;
        const pixel = compositeFill(control.parentElement?.dataset.color, open);
        expect(contrastRatio(control.dataset.ink!, pixel)).toBeGreaterThanOrEqual(name === 'disclosure' ? 3 : 4.5);
      }
      expect(host.querySelector('[data-control="back"]')).toBeNull();
    }
  } finally {
    theme.os = 'android';
  }
});
