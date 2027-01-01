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
import { WallpaperBackdrop, androidStaticWallpaperBlurRadius, androidStaticWallpaperBlurTintOpacity } from '@/theme/WallpaperBackdrop';
import { androidWallpaperBlurTint, palettes, type ThemeMode } from '@/theme/tokens';
import { type WallpaperChoice, useWallpaper, WallpaperContext, wallpaperRaisedFill, wallpaperReadingFill, withReadingWallpaper } from '@/theme/wallpaper';
import { contrastRatio, compositeColor, compositeFill, hexToRgb } from './wallpaperContrast';

const theme = vi.hoisted(() => ({
  mode: 'dark' as ThemeMode,
  os: 'android',
  isPad: false,
  sidebarWidth: 0,
  localTopInset: 0,
  windowY: 0,
  pressed: false,
  layout: { width: 390, height: 844 } as { width: number; height: number } | null,
}));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ mode: theme.mode, colors: palettes[theme.mode] }) }));
vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'),
  useTheme: () => ({ colors: palettes[theme.mode], mode: theme.mode }),
  useThemedStyles: (make: (colors: typeof palettes.light) => unknown) => make(palettes[theme.mode]),
}));
vi.mock('react-native-reanimated', () => ({ default: {} }));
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
  useSessionPaneLayout: () => ({
    persistent: theme.isPad, sidebarWidth: theme.sidebarWidth,
    detail: { x: theme.sidebarWidth, y: 0, width: 390 - theme.sidebarWidth, height: 844 },
  }),
}));
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: () => null }));
vi.mock('@/session/SessionListDrawer', () => ({ SessionListDrawer: () => null }));
vi.mock('react-native', () => ({
  Pressable: ({ children, style }: any) => {
    const styles = typeof style === 'function' ? style({ pressed: theme.pressed }) : style;
    return <button data-color={Object.assign({}, ...[styles].flat(2)).backgroundColor}>{typeof children === 'function' ? children({ pressed: theme.pressed }) : children}</button>;
  },
  Platform: { get OS() { return theme.os; }, get isPad() { return theme.isPad; } },
  StyleSheet: { absoluteFill: {}, create: (styles: object) => styles }, Image: () => <div data-image="rn" />,
  View: ({ ref, style, children, onLayout, testID, accessible, accessibilityElementsHidden, importantForAccessibility, pointerEvents }: any) => {
    const layoutWidth = theme.layout?.width ?? null;
    const layoutHeight = theme.layout?.height ?? null;
    useImperativeHandle(ref, () => ({ measureInWindow: (read: (x: number, y: number) => void) => read(0, theme.windowY) }), []);
    useEffect(() => {
      if (layoutWidth !== null && layoutHeight !== null) {
        onLayout?.({ nativeEvent: { layout: { width: layoutWidth, height: layoutHeight } } });
      }
    }, [onLayout, layoutWidth, layoutHeight]);
    const props = Object.assign({}, ...[style].flat());
    return (
      <div
        data-testid={testID}
        data-height={props.height}
        data-width={props.width}
        data-gradient={props.experimental_backgroundImage}
        data-color={props.backgroundColor}
        data-opacity={props.opacity}
        data-accessible={accessible === undefined ? undefined : String(accessible)}
        data-a11y-hidden={accessibilityElementsHidden === undefined ? undefined : String(accessibilityElementsHidden)}
        data-important-for-a11y={importantForAccessibility}
        data-pointer-events={pointerEvents}
      >
        {children}
      </div>
    );
  },
}));

function MockLocalInsets({ onChange, children }: { onChange: (event: { insets: { top: number } }) => void; children: ReactNode }) {
  const top = theme.localTopInset;
  useEffect(() => { onChange({ insets: { top } }); }, [onChange, top]);
  return <div>{children}</div>;
}

const mockExpoBlur = {
  BlurTargetView: ({ children }: { children?: ReactNode }) => <div data-blur-target>{children}</div>,
  BlurView: ({ intensity, tint, blurMethod }: { intensity?: number; tint?: string; blurMethod?: string }) => (
    <div data-blur data-intensity={intensity} data-tint={tint} data-blur-method={blurMethod} />
  ),
};

const mockExpoImage = {
  Image: ({ blurRadius, allowDownscaling, contentFit, contentPosition, cachePolicy, accessible, transition }: any) => (
    <div
      data-image="expo"
      data-blur-radius={blurRadius}
      data-allow-downscaling={String(Boolean(allowDownscaling))}
      data-content-fit={contentFit}
      data-content-left={typeof contentPosition === 'object' ? contentPosition?.left : undefined}
      data-content-top={typeof contentPosition === 'object' ? contentPosition?.top : undefined}
      data-cache-policy={cachePolicy}
      data-accessible={String(accessible)}
      data-transition={transition}
    />
  ),
};

const mockWallpaperMotion = {
  WallpaperMotion: () => <div data-video />,
};

const load = Module.prototype.require;
beforeAll(() => {
  vi.spyOn(Module.prototype, 'require').mockImplementation(function (this: NodeJS.Module, id: string) {
    if (id === 'react-native-safe-area-context') return { SafeAreaListener: MockLocalInsets };
    if (id === 'expo-blur') return mockExpoBlur;
    if (id === 'expo-image') return mockExpoImage;
    if (id === './WallpaperMotion') return mockWallpaperMotion;
    if (id.endsWith('.jpg') || id.endsWith('.mp4')) return 1;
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

it.each([
  { device: 'iPhone', os: 'ios', mode: 'light' },
  { device: 'iPhone', os: 'ios', mode: 'dark' },
  { device: 'iPad', os: 'ios', mode: 'dark' },
  { device: 'Android', os: 'android', mode: 'light' },
] as const)('keeps the $device new task wallpaper continuous and status icons readable in $mode mode', ({ device, os, mode }) => {
  theme.os = os;
  theme.isPad = device === 'iPad';
  theme.mode = mode;
  theme.localTopInset = 28;
  const surface = palettes[mode].surface;
  const icon = mode === 'dark' ? '#ffffff' : '#000000';
  const task = (visibility: number | null) => <NewTask choice={{
    selected: 'custom', custom: photo, dynamic: false, appearance: { visibility, blur: 0 },
  }} />;
  const view = render(task(null));
  try {
    expect(view.queryByTestId('wallpaper.statusBar')).toBeNull();
    for (const visibility of [35, 50, 100]) {
      view.rerender(task(visibility));
      const bar = view.queryByTestId('wallpaper.statusBar');
      const open = compositeColor(icon, surface, visibility / 100);
      if (contrastRatio(icon, open) >= 4.5) {
        expect(bar).toBeNull();
      } else {
        expect(bar?.dataset.height).toBe('56');
        const gradient = bar?.dataset.gradient;
        const fill = gradient?.match(/(#[0-9a-f]{8}) 50%/i)?.[1];
        expect(gradient).toContain(`${surface}00 100%`);
        expect(contrastRatio(icon, compositeFill(fill, open))).toBeGreaterThanOrEqual(4.5);
      }
    }
  } finally {
    view.unmount(); theme.os = 'android'; theme.isPad = false; theme.localTopInset = 0;
  }
});

it('matches the new task sidebar reading surface only above the visible list', () => {
  theme.os = 'ios'; theme.isPad = true; theme.mode = 'light';
  theme.sidebarWidth = 280; theme.localTopInset = 76; theme.windowY = 16;
  const choice: WallpaperChoice = { selected: 'cindy-whisper', custom: null, dynamic: false };
  const view = render(<NewTask choice={choice} />);
  try {
    const sidebar = view.getByTestId('newSession.sidebarStatusBar');
    expect(sidebar.dataset.width).toBe('280');
    expect(sidebar.dataset.height).toBe('12');
    expect(sidebar.dataset.color).toBe(wallpaperReadingFill(palettes.light.surface, 'light'));
    expect(view.queryByTestId('wallpaper.statusBar')).toBeNull();
    theme.sidebarWidth = 0;
    view.rerender(<NewTask choice={choice} />);
    expect(view.queryByTestId('newSession.sidebarStatusBar')).toBeNull();
  } finally {
    view.unmount(); theme.os = 'android'; theme.isPad = false; theme.sidebarWidth = 0;
    theme.localTopInset = 0; theme.windowY = 0;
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

it('maps appearance blur to bounded Android static expo-image blurRadius and expo-blur tint opacity', () => {
  expect(androidStaticWallpaperBlurRadius(0)).toBe(0);
  expect(androidStaticWallpaperBlurRadius(-5)).toBe(0);
  expect(androidStaticWallpaperBlurRadius(Number.NaN)).toBe(0);
  expect(androidStaticWallpaperBlurRadius(1)).toBe(1);
  expect(androidStaticWallpaperBlurRadius(4)).toBe(5);
  expect(androidStaticWallpaperBlurRadius(10)).toBe(13);
  expect(androidStaticWallpaperBlurRadius(20)).toBe(25);
  expect(androidStaticWallpaperBlurRadius(40)).toBe(25);

  expect(androidStaticWallpaperBlurTintOpacity(0, 'dark')).toBe(0);
  expect(androidStaticWallpaperBlurTintOpacity(0, 'light')).toBe(0);
  expect(androidStaticWallpaperBlurTintOpacity(-5, 'dark')).toBe(0);
  expect(androidStaticWallpaperBlurTintOpacity(Number.NaN, 'light')).toBe(0);
  expect(androidStaticWallpaperBlurTintOpacity(1, 'dark')).toBeCloseTo(8 / 255);
  expect(androidStaticWallpaperBlurTintOpacity(1, 'light')).toBeCloseTo(9 / 255);
  expect(androidStaticWallpaperBlurTintOpacity(10, 'dark')).toBeCloseTo(87 / 255);
  expect(androidStaticWallpaperBlurTintOpacity(10, 'light')).toBeCloseTo(99 / 255);
  expect(androidStaticWallpaperBlurTintOpacity(20, 'dark')).toBeCloseTo(175 / 255);
  expect(androidStaticWallpaperBlurTintOpacity(20, 'light')).toBeCloseTo(198 / 255);
  expect(androidStaticWallpaperBlurTintOpacity(40, 'dark')).toBeCloseTo(175 / 255);
  expect(androidStaticWallpaperBlurTintOpacity(40, 'light')).toBeCloseTo(198 / 255);
});

it.each(['light', 'dark'] as const)('uses downsampled expo-image without blur or tint for default blur=0 Android static wallpaper in %s mode', mode => {
  theme.os = 'android';
  theme.mode = mode;
  const choice: WallpaperChoice = { selected: 'custom', custom: photo, dynamic: false, appearance: { visibility: 100, blur: 0 } };
  const view = render(<WallpaperBackdrop choice={choice} />);
  try {
    expect(view.container.querySelector('[data-image="rn"]')).toBeNull();
    const image = view.container.querySelector<HTMLElement>('[data-image="expo"]');
    expect(image).not.toBeNull();
    expect(image!.dataset.contentFit).toBe('cover');
    expect(image!.dataset.allowDownscaling).toBe('true');
    expect(image!.dataset.cachePolicy).toBe('memory-disk');
    expect(image!.dataset.accessible).toBe('false');
    expect(image!.dataset.transition).toBe('0');
    expect(image!.dataset.contentLeft).toBe('50%');
    expect(image!.dataset.contentTop).toBe('50%');
    expect(image!.dataset.blurRadius).toBeUndefined();
    expect(view.container.querySelector('[data-blur-target]')).toBeNull();
    expect(view.container.querySelector('[data-blur]')).toBeNull();
    expect(view.queryByTestId('wallpaper.staticBlurTint')).toBeNull();
    const veil = view.container.querySelector<HTMLElement>('[data-opacity]')!;
    expect(veil.dataset.color).toBe(palettes[mode].surface);
    expect(Number(veil.dataset.opacity)).toBe(0);
    expect(image!.compareDocumentPosition(veil)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  } finally {
    view.unmount();
  }
});

it.each([
  { mode: 'dark' as const, blur: 1 },
  { mode: 'dark' as const, blur: 10 },
  { mode: 'dark' as const, blur: 20 },
  { mode: 'light' as const, blur: 1 },
  { mode: 'light' as const, blur: 10 },
  { mode: 'light' as const, blur: 20 },
])('uses downsampled expo-image plus tint overlay without BlurView for blurred static Android wallpaper ($mode, blur=$blur)', ({ mode, blur }) => {
  theme.os = 'android';
  theme.mode = mode;
  theme.localTopInset = 28;
  const choice: WallpaperChoice = { selected: 'custom', custom: photo, dynamic: false, appearance: { visibility: 100, blur } };
  const view = render(<WallpaperBackdrop choice={choice} />);
  try {
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.dataset.accessible).toBe('false');
    expect(root.dataset.a11yHidden).toBe('true');
    expect(root.dataset.importantForA11y).toBe('no-hide-descendants');
    expect(root.dataset.pointerEvents).toBe('none');
    const image = view.container.querySelector<HTMLElement>('[data-image="expo"]');
    expect(image).not.toBeNull();
    expect(image!.dataset.contentFit).toBe('cover');
    expect(image!.dataset.allowDownscaling).toBe('true');
    expect(image!.dataset.cachePolicy).toBe('memory-disk');
    expect(image!.dataset.accessible).toBe('false');
    expect(image!.dataset.transition).toBe('0');
    expect(image!.dataset.contentLeft).toBe('50%');
    expect(image!.dataset.contentTop).toBe('50%');
    expect(image!.dataset.blurRadius).toBe(String(androidStaticWallpaperBlurRadius(blur)));
    expect(view.container.querySelector('[data-blur-target]')).toBeNull();
    expect(view.container.querySelector('[data-blur]')).toBeNull();
    expect(view.container.querySelector('[data-video]')).toBeNull();
    const tint = view.queryByTestId('wallpaper.staticBlurTint') as HTMLElement;
    expect(tint).not.toBeNull();
    expect(tint.dataset.color).toBe(androidWallpaperBlurTint[mode]);
    expect(Number(tint.dataset.opacity)).toBeCloseTo(androidStaticWallpaperBlurTintOpacity(blur, mode));
    const veil = Array.from(view.container.querySelectorAll<HTMLElement>('[data-opacity]')).find(
      node => node.dataset.testid !== 'wallpaper.staticBlurTint',
    )!;
    expect(veil.dataset.color).toBe(palettes[mode].surface);
    expect(Number(veil.dataset.opacity)).toBe(0);
    expect(image!.compareDocumentPosition(tint)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(tint.compareDocumentPosition(veil)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const bar = view.queryByTestId('wallpaper.statusBar')!;
    expect(bar.dataset.height).toBe('28');
    expect(veil.compareDocumentPosition(bar)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  } finally {
    theme.localTopInset = 0;
    view.unmount();
  }
});

it.each([0, 10])('waits for valid layout before mounting non-centered cindy-whisper ExpoImage and updates crop on layout changes (blur=%i)', blur => {
  theme.os = 'android';
  theme.mode = 'dark';
  theme.layout = null;
  const choice: WallpaperChoice = {
    selected: 'cindy-whisper',
    custom: null,
    dynamic: false,
    appearance: { visibility: 100, blur },
  };
  const view = render(<WallpaperBackdrop choice={choice} />);
  try {
    expect(view.container.querySelector('[data-image="expo"]')).toBeNull();
    expect(view.container.querySelector('[data-image="rn"]')).toBeNull();
    expect(view.container.querySelector('[data-blur-target]')).toBeNull();
    expect(view.container.querySelector('[data-blur]')).toBeNull();

    for (const invalid of [{ width: 390, height: 0 }, { width: 0, height: 844 }]) {
      theme.layout = invalid;
      view.rerender(<WallpaperBackdrop choice={choice} />);
      expect(view.container.querySelector('[data-image="expo"]')).toBeNull();
    }

    theme.layout = { width: 390, height: 844 };
    view.rerender(<WallpaperBackdrop choice={choice} />);
    let image = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
    expect(image).not.toBeNull();
    expect(image.dataset.contentLeft).toBe('72.97%');
    expect(image.dataset.contentTop).toBe('50%');
    if (blur > 0) {
      expect(image.dataset.blurRadius).toBe(String(androidStaticWallpaperBlurRadius(blur)));
      const tint = view.queryByTestId('wallpaper.staticBlurTint') as HTMLElement;
      expect(image.compareDocumentPosition(tint)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    } else {
      expect(image.dataset.blurRadius).toBeUndefined();
      expect(view.queryByTestId('wallpaper.staticBlurTint')).toBeNull();
    }

    theme.layout = { width: 420, height: 844 };
    view.rerender(<WallpaperBackdrop choice={choice} />);
    image = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
    expect(image.dataset.contentLeft).toBe('73.61%');

    theme.layout = { width: 844, height: 390 };
    view.rerender(<WallpaperBackdrop choice={choice} />);
    image = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
    expect(image.dataset.contentLeft).toBe('67%');

    theme.layout = { width: 390, height: 844 };
    view.rerender(<WallpaperBackdrop choice={choice} />);
    image = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
    expect(image.dataset.contentLeft).toBe('72.97%');
  } finally {
    theme.layout = { width: 390, height: 844 };
    view.unmount();
  }
});

it('keeps the same ExpoImage mounted across blur 0↔20 slider transitions and handles static/dynamic switches on Android', () => {
  theme.os = 'android';
  theme.mode = 'dark';
  const sceneChoice = (blur: number, dynamic: boolean): WallpaperChoice => ({
    selected: 'cindy-whisper',
    custom: null,
    dynamic,
    appearance: { visibility: 100, blur },
  });
  const view = render(<WallpaperBackdrop choice={sceneChoice(0, false)} />);
  try {
    const initialExpoImage = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
    expect(initialExpoImage).not.toBeNull();
    expect(initialExpoImage.dataset.contentLeft).toBe('72.97%');
    expect(initialExpoImage.dataset.contentTop).toBe('50%');
    expect(initialExpoImage.dataset.blurRadius).toBeUndefined();
    expect(view.container.querySelector('[data-image="rn"]')).toBeNull();
    expect(view.container.querySelector('[data-blur-target]')).toBeNull();
    expect(view.container.querySelector('[data-blur]')).toBeNull();
    expect(view.queryByTestId('wallpaper.staticBlurTint')).toBeNull();

    for (const blur of [1, 10, 20]) {
      view.rerender(<WallpaperBackdrop choice={sceneChoice(blur, false)} />);
      const image = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
      expect(image).toBe(initialExpoImage);
      expect(image.dataset.contentLeft).toBe('72.97%');
      expect(image.dataset.contentTop).toBe('50%');
      expect(image.dataset.blurRadius).toBe(String(androidStaticWallpaperBlurRadius(blur)));
      expect(view.container.querySelector('[data-blur-target]')).toBeNull();
      expect(view.container.querySelector('[data-blur]')).toBeNull();
      const tint = view.queryByTestId('wallpaper.staticBlurTint') as HTMLElement;
      expect(Number(tint.dataset.opacity)).toBeCloseTo(androidStaticWallpaperBlurTintOpacity(blur, 'dark'));
    }

    view.rerender(<WallpaperBackdrop choice={sceneChoice(0, false)} />);
    const backToZeroImage = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
    expect(backToZeroImage).toBe(initialExpoImage);
    expect(backToZeroImage.dataset.blurRadius).toBeUndefined();
    expect(view.queryByTestId('wallpaper.staticBlurTint')).toBeNull();

    view.rerender(<WallpaperBackdrop choice={sceneChoice(20, true)} />);
    expect(view.container.querySelector('[data-image="rn"]')).not.toBeNull();
    expect(view.container.querySelector('[data-image="expo"]')).toBeNull();
    expect(view.container.querySelector('[data-video]')).not.toBeNull();
    expect(view.container.querySelector('[data-blur-target]')).not.toBeNull();
    expect(view.container.querySelector('[data-blur]')).not.toBeNull();
    expect(view.queryByTestId('wallpaper.staticBlurTint')).toBeNull();

    view.rerender(<WallpaperBackdrop choice={sceneChoice(20, false)} />);
    const resumedExpoImage = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
    expect(resumedExpoImage).not.toBeNull();
    expect(resumedExpoImage.dataset.blurRadius).toBe('25');
    expect(view.container.querySelector('[data-blur]')).toBeNull();
    expect(view.queryByTestId('wallpaper.staticBlurTint')).not.toBeNull();

    view.rerender(<WallpaperBackdrop choice={sceneChoice(0, false)} />);
    const finalZeroImage = view.container.querySelector<HTMLElement>('[data-image="expo"]')!;
    expect(finalZeroImage).toBe(resumedExpoImage);
    expect(finalZeroImage.dataset.blurRadius).toBeUndefined();
    expect(view.container.querySelector('[data-image="rn"]')).toBeNull();
    expect(view.container.querySelector('[data-blur]')).toBeNull();
    expect(view.queryByTestId('wallpaper.staticBlurTint')).toBeNull();
  } finally {
    view.unmount();
  }
});

it.each([false, true])('paints the visibility adjustment after the media and blur on Android (motion=%s)', dynamic => {
  theme.os = 'android';
  const custom = { ...photo, videoUri: 'file:///movie.mp4', video: 'mp4' as const };
  const choice: WallpaperChoice = { selected: 'custom', custom, dynamic, appearance: { visibility: 100, blur: 20 } };
  const view = render(<WallpaperBackdrop choice={choice} />);
  try {
    const image = view.container.querySelector<HTMLElement>('[data-image]')!;
    const video = view.container.querySelector<HTMLElement>('[data-video]');
    const veil = Array.from(view.container.querySelectorAll<HTMLElement>('[data-opacity]')).find(
      node => node.dataset.testid !== 'wallpaper.staticBlurTint',
    )!;
    expect(Boolean(video)).toBe(dynamic);
    if (dynamic) {
      expect(image.dataset.image).toBe('rn');
      expect(view.container.querySelector('[data-blur-target]')).not.toBeNull();
      const blur = view.container.querySelector<HTMLElement>('[data-blur]')!;
      expect(blur.dataset.intensity).toBe('100');
      expect(blur.dataset.blurMethod).toBe('dimezisBlurView');
      expect(view.queryByTestId('wallpaper.staticBlurTint')).toBeNull();
      expect((video ?? image).compareDocumentPosition(blur)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(blur.compareDocumentPosition(veil)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    } else {
      expect(image.dataset.image).toBe('expo');
      expect(image.dataset.blurRadius).toBe('25');
      expect(view.container.querySelector('[data-blur-target]')).toBeNull();
      expect(view.container.querySelector('[data-blur]')).toBeNull();
      const tint = view.queryByTestId('wallpaper.staticBlurTint') as HTMLElement;
      expect(tint).not.toBeNull();
      expect(image.compareDocumentPosition(tint)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(tint.compareDocumentPosition(veil)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  } finally {
    view.unmount();
  }
});

it.each([
  { dynamic: false, blur: 0 },
  { dynamic: false, blur: 20 },
  { dynamic: true, blur: 20 },
])('keeps BlurView path intact on iOS (dynamic=$dynamic, blur=$blur)', ({ dynamic, blur }) => {
  theme.os = 'ios';
  const custom = { ...photo, videoUri: 'file:///movie.mp4', video: 'mp4' as const };
  const choice: WallpaperChoice = { selected: 'custom', custom, dynamic, appearance: { visibility: 100, blur } };
  const view = render(<WallpaperBackdrop choice={choice} />);
  try {
    const image = view.container.querySelector<HTMLElement>('[data-image]')!;
    const video = view.container.querySelector<HTMLElement>('[data-video]');
    const veil = view.container.querySelector<HTMLElement>('[data-opacity]')!;
    expect(image.dataset.image).toBe('rn');
    expect(view.container.querySelector('[data-image="expo"]')).toBeNull();
    expect(view.queryByTestId('wallpaper.staticBlurTint')).toBeNull();
    expect(view.container.querySelector('[data-blur-target]')).not.toBeNull();
    expect(Boolean(video)).toBe(dynamic);
    const blurView = view.container.querySelector<HTMLElement>('[data-blur]');
    if (blur > 0) {
      expect(blurView).not.toBeNull();
      expect(blurView!.dataset.intensity).toBe(String(blur * 5));
      expect((video ?? image).compareDocumentPosition(blurView!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(blurView!.compareDocumentPosition(veil)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    } else {
      expect(blurView).toBeNull();
      expect(image.compareDocumentPosition(veil)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  } finally {
    theme.os = 'android';
    view.unmount();
  }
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
