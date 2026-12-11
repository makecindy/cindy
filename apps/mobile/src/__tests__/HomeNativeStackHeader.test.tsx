// @vitest-environment jsdom
import { act, createElement as el, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dark: false, frameWidth: 390, naturalWidth: null as number | null,
  detachedHeader: false, options: {} as any, loops: new Set<object>(), appListeners: new Set<() => void>(),
  menuFrame: null as [number, number] | null, detachedToolbar: false, toolbarItems: [] as any[],
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: (_event: string, listener: () => void) => {
    h.appListeners.add(listener);
    return { remove: () => h.appListeners.delete(listener) };
  } },
  Animated: {
    Value: class { setValue() {} interpolate() { return this; } },
    View: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
    timing: () => ({}),
    loop: () => {
      const loop = { start: () => h.loops.add(loop), stop: () => h.loops.delete(loop) };
      return loop;
    },
  },
  Easing: { linear: (value: number) => value },
  StyleSheet: { create: (value: unknown) => value },
  Image: () => null,
  Pressable: ({ children, style }: any) => {
    const flat = [typeof style === 'function' ? style({ pressed: false }) : style].flat(Infinity);
    const pick = (key: string) => flat.reduce((found: unknown, s: any) => s?.[key] ?? found, undefined);
    return el('div', { 'data-title-hit': true, 'data-padding-left': pick('paddingLeft'), 'data-margin-left': pick('marginLeft') },
      typeof children === 'function' ? children({ pressed: false }) : children);
  },
  View: ({ children, onLayout, style, ref }: any) => {
    const width = [style].flat(Infinity).reduce((found: unknown, s: any) => s?.width ?? found, undefined);
    const reported = typeof width === 'number' ? width : h.naturalWidth;
    useEffect(() => { if (onLayout && reported != null) onLayout({ nativeEvent: { layout: { width: reported } } }); }, [onLayout, reported]);
    const attach = (node: any) => {
      if (ref && node) ref.current = Object.assign(node, { measureInWindow: (cb: any) => cb(h.menuFrame?.[0] ?? 0, 0, h.menuFrame?.[1] ?? 0, 44) });
    };
    return el('div', { 'data-width': typeof width === 'number' ? width : undefined, ref: attach }, children);
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaFrame: () => ({ width: h.frameWidth, height: 844, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-router', () => ({ Stack: {
  Screen: ({ options }: any) => { h.options = options; return h.detachedHeader ? null : options.headerTitle(); },
  Header: () => null,
  Toolbar: Object.assign(({ children }: any) => children, {
    View: ({ children }: any) => {
      if (h.detachedToolbar) { h.toolbarItems.push(children); return null; }
      return el('div', { 'data-testid': 'custom-toolbar-item' }, children);
    },
    Button: () => null,
    Menu: ({ icon, iconRenderingMode, accessibilityLabel }: any) => el('div', {
      'data-testid': 'display-menu', 'data-icon': icon, 'data-rendering': iconRenderingMode, 'aria-label': accessibilityLabel,
    }),
    MenuAction: () => null,
  }),
} }));
vi.mock('lucide-react-native', () => ({ ChevronDown: () => null, LoaderCircle: () => el('i') }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', null, children) }));
vi.mock('@/components/ConnectionNoticeOverlay', () => ({ useDelayedConnectionNotice: (active: boolean) => active }));
vi.mock('@/platform/chrome/NativePullDownMenu', () => ({
  NativePullDownMenu: ({ children }: any) => children,
  usesNativePullDownMenu: () => true,
}));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({ usesNativeStackHeader: () => true }));
vi.mock('@/platform/chrome/homeMenuIcon', () => ({ homeMenuIcon: 'home-menu', homeMenuArtworkSize: 26 }));
vi.mock('@/session/HomeHeaderGlassButton', () => ({ HomeHeaderGlassButton: () => null }));
vi.mock('@/platform/chrome/homeDisplayIcon', () => ({
  homeDisplayIcon: 'plain-ellipsis',
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    useTheme: () => ({ colors: h.dark ? tokens.darkColors : tokens.lightColors, mode: h.dark ? 'dark' : 'light' }),
    useThemedStyles: (make: (colors: unknown) => unknown) => make(tokens.lightColors),
    fontWeight: tokens.fontWeight,
    iconSize: tokens.iconSize,
    iconStroke: tokens.iconStroke,
    typeScale: tokens.typeScale,
  };
});
vi.mock('@/session/useHomeSessionResume', () => ({ useHomeSessionResume: () => {} }));
vi.mock('@/session/useHomeMode', () => ({ useHomeMode: () => ({ hydrated: true }) }));
vi.mock('@/session/useOptionalHeaderHeight', () => ({ useOptionalHeaderHeight: () => 72 }));
vi.mock('@/session/SessionHeaderNativeControls', () => ({ SessionHeaderNativeBlur: () => el('i', { 'data-route-blur': true }) }));
vi.mock('@/session/HomeSurface', () => ({ MobileHome: () => el(HomeNativeStackHeader, {
  displayA11y: 'Display', displayActions: [], menuA11y: 'Open menu', onDisplayAction: vi.fn(),
  onOpenDeviceMenu: vi.fn(), onOpenMenu: vi.fn(), remoteDesktopA11y: 'Desktop', showRemoteGuide: false,
  title: 'QA device', titleA11y: 'Select device',
}) }));
import HomeScreen from '../../app/devices/index';
import { AppWallpaperContext, useAppWallpaper } from '@/theme/wallpaper';
import { compositeFill, contrastRatio } from './wallpaperContrast';
import { HomeNativeStackHeader } from '@/platform/chrome/HomeNativeStackHeader';
import { AnimationVisibilityProvider } from '@/hooks/useLoopingAnimation';

let root: Root;
let node: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.dark = false;
  h.frameWidth = 390;
  h.naturalWidth = null;
  h.menuFrame = null;
  h.detachedToolbar = false;
  h.toolbarItems = [];
  h.detachedHeader = false;
  h.options = {};
  node = document.createElement('div');
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(h.loops.size).toBe(0);
  expect(h.appListeners.size).toBe(0);
});

async function renderMenu(displayA11y: string) {
  await act(async () => root.render(el(HomeNativeStackHeader, {
    displayA11y, displayActions: [], menuA11y: 'Open menu',
    onDisplayAction: vi.fn(), onOpenDeviceMenu: vi.fn(), onOpenMenu: vi.fn(), remoteDesktopA11y: 'Remote desktop',
    showRemoteGuide: false, title: 'All tasks', titleA11y: 'Select scope',
  })));
  return node.querySelector('[data-testid="display-menu"]')!;
}

it.each([false, true])('uses a plain display menu icon and reads the archive status (dark=%s)', async (dark) => {
  h.dark = dark;
  const menu = await renderMenu('Display settings, Archived');
  expect(menu.getAttribute('data-icon')).toBe('plain-ellipsis');
  expect(menu.getAttribute('data-rendering')).toBe('template');
  expect(menu.getAttribute('aria-label')).toBe('Display settings, Archived');
});

it.each(['light', 'dark'] as const)('backs the home device selector with one header material in %s mode', async mode => {
  h.dark = mode === 'dark';
  function Home({ visibility, selected }: { visibility: number; selected: 'custom' | 'none' }) {
    const defaults = useAppWallpaper();
    return <AppWallpaperContext.Provider value={{ ...defaults, selected, appearance: { visibility, blur: 0 } }}><HomeScreen /></AppWallpaperContext.Provider>;
  }
  for (const [selected, visibility] of [['custom', 100], ['custom', 0], ['none', 100]] as const) {
    await act(async () => root.render(<Home selected={selected} visibility={visibility} />));
    expect(node.textContent).toContain('QA device');
    const visible = selected === 'custom' && visibility > 0;
    expect(h.options.headerBlurEffect).toBe(visible ? (h.dark ? 'systemMaterialDark' : 'systemMaterialLight') : undefined);
    expect(!!node.querySelector('[data-route-blur]')).toBe(!visible);
    if (visible) {
      expect(contrastRatio(h.options.headerTintColor, compositeFill(h.options.headerStyle.backgroundColor, h.dark ? '#ffffff' : '#000000'))).toBeGreaterThanOrEqual(4.5);
    } else expect(h.options.headerStyle.backgroundColor).toBe('transparent');
  }
});

async function renderTitleWidth(props: { statusRowReserve?: number; remoteDesktop: boolean; keepMenuTopLeft?: boolean }) {
  await act(async () => root.render(el(HomeNativeStackHeader, {
    displayA11y: 'Display settings', displayActions: [], menuA11y: 'Open menu',
    onDisplayAction: vi.fn(), onOpenDeviceMenu: vi.fn(), onOpenMenu: vi.fn(), remoteDesktopA11y: 'Remote desktop',
    onOpenRemoteDesktop: props.remoteDesktop ? vi.fn() : undefined, statusRowReserve: props.statusRowReserve,
    keepMenuTopLeft: props.keepMenuTopLeft,
    showRemoteGuide: false, title: 'Dash MacBook Pro', titleA11y: 'Select scope',
  })));
  return Number(node.querySelector('[data-width]')!.getAttribute('data-width'));
}

it.each([
  [238, true, 150, 224],
  [238, true, 300, 224],
  [238, false, 150, 268],
  [60, false, 150, 360],
  [0, false, 300, 360],
] as const)('Duo reserve=%s remote=%s natural=%s sizes the title view to %s', async (reserve, remoteDesktop, natural, width) => {
  h.frameWidth = 662;
  h.naturalWidth = natural;
  expect(await renderTitleWidth({ statusRowReserve: reserve, remoteDesktop })).toBe(width);
});

it('carries visibility into a native title rendered outside the home route', async () => {
  h.detachedHeader = true;
  const headerNode = document.createElement('div');
  const headerRoot = createRoot(headerNode);
  const props = {
    displayA11y: 'Display settings', displayActions: [], menuA11y: 'Open menu',
    onDisplayAction: vi.fn(), onOpenDeviceMenu: vi.fn(), onOpenMenu: vi.fn(), remoteDesktopA11y: 'Remote desktop',
    showRemoteGuide: false, title: 'All tasks', titleA11y: 'Select scope',
  };
  const syncingHeader = el(HomeNativeStackHeader, { ...props, syncing: true });
  const render = async (visible: boolean, syncing = true) => {
    await act(async () => root.render(el(AnimationVisibilityProvider, { visible,
      children: syncing ? syncingHeader : el(HomeNativeStackHeader, { ...props, syncing: false }),
    })));
    await act(async () => headerRoot.render(h.options.headerTitle()));
  };
  try {
    await render(true);
    expect(h.loops.size).toBe(1);
    const glyph = headerNode.querySelector('[data-testid="connection.quietSync"]');
    expect(glyph).not.toBeNull();
    await render(false);
    expect(h.loops.size).toBe(0);
    expect(headerNode.querySelector('[data-testid="connection.quietSync"]')).toBe(glyph);
    expect(headerNode.textContent).toContain('All tasks');
    await render(true);
    expect(h.loops.size).toBe(1);
    await render(false, false);
    expect(h.loops.size).toBe(0);
    expect(headerNode.querySelector('[data-testid="connection.quietSync"]')).toBeNull();
    await render(true, false);
    expect(h.loops.size).toBe(0);
  } finally {
    await act(async () => headerRoot.unmount());
  }
});

async function renderSideTitle(natural: number, menuFrame: [number, number] | null, frameWidth = 382) {
  vi.useFakeTimers();
  try {
    h.frameWidth = frameWidth;
    h.naturalWidth = natural;
    h.menuFrame = menuFrame;
    await renderTitleWidth({ remoteDesktop: true, keepMenuTopLeft: true });
    await act(async () => { vi.advanceTimersByTime(300); });
    const item = [...node.querySelectorAll('[data-testid="custom-toolbar-item"]')]
      .find((candidate) => candidate.textContent?.includes('Dash MacBook Pro'))!;
    return { width: Number(item.querySelector('[data-width]')!.getAttribute('data-width')), hit: item.querySelector('[data-title-hit]')! };
  } finally {
    vi.useRealTimers();
  }
}

it.each([
  [300, null, 0, 4],
  [92, [22, 44], 0, 33],
  [300, [22, 44], -34, 4],
] as const)('Duo vertical system bar natural=%s menu=%j starts the title at margin %s padding %s',
  async (natural, menu, margin, padding) => {
    const { width, hit } = await renderSideTitle(natural, menu as [number, number] | null);
    expect(width).toBe(270);
    expect(Number(hit.getAttribute('data-margin-left'))).toBe(margin);
    expect(Number(hit.getAttribute('data-padding-left'))).toBe(padding);
  });

it('Duo wide window keeps a tap target of a centered short title inside the trailing item', async () => {
  const { width, hit } = await renderSideTitle(92, [22, 44], 900);
  expect(width).toBe(360);
  expect(Number(hit.getAttribute('data-margin-left'))).toBe(-56);
  expect(Number(hit.getAttribute('data-padding-left'))).toBe(4);
});

it('carries visibility into the Duo trailing title item rendered outside the home route', async () => {
  h.detachedToolbar = true;
  const itemNode = document.createElement('div');
  const itemRoot = createRoot(itemNode);
  const props = {
    displayA11y: 'Display settings', displayActions: [], menuA11y: 'Open menu',
    onDisplayAction: vi.fn(), onOpenDeviceMenu: vi.fn(), onOpenMenu: vi.fn(), remoteDesktopA11y: 'Remote desktop',
    showRemoteGuide: false, title: 'All tasks', titleA11y: 'Select scope',
    keepMenuTopLeft: true, syncing: true,
  };
  const syncingHeader = el(HomeNativeStackHeader, props);
  const render = async (visible: boolean) => {
    h.toolbarItems = [];
    await act(async () => root.render(el(AnimationVisibilityProvider, { visible, children: syncingHeader })));
    await act(async () => itemRoot.render(h.toolbarItems.at(-1)));
  };
  try {
    await render(true);
    expect(h.loops.size).toBe(1);
    await render(false);
    expect(h.loops.size).toBe(0);
    expect(itemNode.textContent).toContain('All tasks');
    await render(true);
    expect(h.loops.size).toBe(1);
  } finally {
    await act(async () => itemRoot.unmount());
  }
});
