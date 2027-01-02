// @vitest-environment jsdom
import { act, createElement as el, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WallpaperSettings as WallpaperScreen } from '@/settings/WallpaperSettings';
import { useWallpaperAdjustment } from '@/settings/useWallpaperAdjustment';
import { WallpaperProvider } from '@/theme/WallpaperProvider';
import { wallpaperSources, type WallpaperChoice } from '@/theme/wallpaper';

type LayoutEvents = { onLayout(event: { nativeEvent: { layout: { width: number } } }): void };
type SliderEvents = LayoutEvents & {
  onResponderMove(event: { nativeEvent: { locationX: number } }): void;
  onResponderRelease(event: { nativeEvent: { locationX: number } }): void;
};
const h = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  translate: (key: string) => key,
  gallery: undefined as LayoutEvents | undefined,
  slider: undefined as SliderEvents | undefined,
  pressables: [] as string[],
  thumbnails: [] as string[],
  backdrop: [] as Array<number | null | undefined>,
}));

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => h.disk.get(key) ?? null,
  setItem: async (key: string, value: string) => { h.disk.set(key, value); },
  removeItem: async (key: string) => { h.disk.delete(key); },
} }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    StyleSheet: { create: (styles: unknown) => styles },
    Alert: { alert: vi.fn() },
    ActivityIndicator: () => null,
    ScrollView: ({ children, testID }: any) => createElement('div', { 'data-testid': testID }, children),
    Pressable: ({ children, testID, accessibilityState, onPress }: any) => {
      h.pressables.push(testID);
      return createElement('button', { 'data-testid': testID, 'aria-checked': accessibilityState?.checked, onClick: onPress }, children);
    },
    Image: ({ source }: any) => { h.thumbnails.push(String(source)); return null; },
    View: ({ children, testID, accessibilityRole, accessibilityValue, onLayout, ...events }: any) => {
      if (testID === 'settings.wallpaper.visibility') h.slider = { onLayout, ...events };
      if (accessibilityRole === 'radiogroup' && onLayout) h.gallery = { onLayout };
      return createElement('div', { 'data-testid': testID, 'data-now': accessibilityValue?.now }, children);
    },
  };
});
vi.mock('react-native-safe-area-context', async () => {
  const { createElement } = await import('react');
  return { SafeAreaView: ({ children }: any) => createElement('div', null, children) };
});
vi.mock('expo-router', () => ({ useRouter: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.translate }) }));
vi.mock('lucide-react-native', () => ({ Ban: () => null, Check: () => null, Ellipsis: () => null, ImagePlus: () => null, Smartphone: () => null }));
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return { Text: ({ children }: any) => createElement('span', null, children) };
});
vi.mock('@/components/MobilePrimitives', async () => {
  const { createElement } = await import('react');
  return { MainWindowOptionButton: ({ label, selected, testID, onPress }: any) =>
    createElement('button', { 'data-testid': testID, 'aria-pressed': selected, onClick: onPress }, label) };
});
vi.mock('@/platform/chrome', async () => {
  const { createElement } = await import('react');
  return {
    NativePullDownMenu: ({ children }: any) => children,
    SimpleStackHeader: ({ title }: any) => createElement('header', null, title),
    simpleScrollInsetProps: {},
    simpleScrollScreenSafeAreaEdges: () => undefined,
    usesNativePullDownMenu: () => false,
  };
});
vi.mock('@/session/SettingsGroupRows', async () => {
  const { createContext, createElement, useContext } = await import('react');
  const SettingsCardFill = createContext<string | undefined>(undefined);
  return {
    SettingsCardFill,
    SettingsGroup: ({ children, footer }: any) =>
      createElement('section', { 'data-fill': useContext(SettingsCardFill) }, children, footer ? createElement('footer', null, footer) : null),
    ActionInfoRow: ({ label, testID, onPress }: any) => createElement('button', { 'data-testid': testID, onClick: onPress }, label),
    useSettingsRowStyles: () => ({ row: {}, rowLabel: {}, rowLine: {}, rowValue: {} }),
  };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.palettes.dark, mode: 'dark' }) };
});
vi.mock('@/theme/WallpaperBackdrop', async () => {
  const { createElement } = await import('react');
  return { WallpaperBackdrop: ({ choice }: { choice?: WallpaperChoice }) => {
    h.backdrop.push(choice?.appearance?.visibility);
    return createElement('div', { 'data-testid': 'wallpaper' });
  } };
});
vi.mock('@/theme/useFocusedCompanionWallpaper', () => ({ useFocusedCompanionWallpaper: () => {} }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/theme/wallpaper', async importOriginal => {
  const actual = await importOriginal<typeof import('@/theme/wallpaper')>();
  const sources = Object.fromEntries(Object.entries(actual.wallpaperSources).map(([id, scene]) =>
    [id, { ...scene, image: () => `${id}.image`, tile: () => `${id}.tile` }]));
  return { ...actual, wallpaperSources: sources };
});
vi.mock('@/settings/useWallpaperAdjustment', async importOriginal => {
  const actual = await importOriginal<typeof import('@/settings/useWallpaperAdjustment')>();
  return { useWallpaperAdjustment: vi.fn(actual.useWallpaperAdjustment) };
});

let root: Root;
let host: HTMLDivElement;
const byTestID = (id: string) => host.querySelector(`[data-testid="${id}"]`);
const checked = (id: string) => byTestID(`settings.wallpaper.${id}`)?.getAttribute('aria-checked');
const settle = () => new Promise<void>(resolve => { setTimeout(resolve, 0); });
const show = async (props: ComponentProps<typeof WallpaperScreen> = {}) => {
  const { WallpaperSettings } = await import('@/settings/WallpaperSettings');
  await act(async () => { root.render(<WallpaperProvider><WallpaperSettings {...props} /></WallpaperProvider>); await settle(); });
};
const press = (testID: string) => act(async () => { (byTestID(testID) as HTMLButtonElement).click(); await settle(); });
const mount = async () => {
  await show({});
  act(() => h.gallery!.onLayout({ nativeEvent: { layout: { width: 390 } } }));
};
const tileIds = ['none', ...Object.keys(wallpaperSources)].map(id => `settings.wallpaper.${id}`);
const renders = () => ({
  page: vi.mocked(useWallpaperAdjustment).mock.calls.length,
  backdrop: h.backdrop.length,
  tiles: h.pressables.filter(id => tileIds.includes(id)).length,
  thumbnails: h.thumbnails.length,
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.disk.clear(); h.gallery = undefined; h.slider = undefined; h.pressables.length = 0; h.thumbnails.length = 0; h.backdrop.length = 0;
  vi.mocked(useWallpaperAdjustment).mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it('keeps the gallery still while the visibility slider previews', async () => {
  await mount();
  await press('settings.wallpaper.cindy-neon');
  expect(checked('cindy-neon')).toBe('true');
  act(() => h.slider!.onLayout({ nativeEvent: { layout: { width: 120 } } }));
  const before = renders();
  for (const locationX of [30, 60, 90]) act(() => h.slider!.onResponderMove({ nativeEvent: { locationX } }));
  const after = renders();
  expect(after.page).toBe(before.page + 3);
  expect(after.backdrop).toBe(before.backdrop + 3);
  expect(after.tiles).toBe(before.tiles);
  expect(after.thumbnails).toBe(before.thumbnails);
  expect(byTestID('settings.wallpaper.visibility')?.getAttribute('data-now')).toBe('80');
  expect(h.backdrop[h.backdrop.length - 1]).toBe(80);
});

it('keeps the companion follow tile and its thumbnail bound to the app wallpaper', async () => {
  await mount();
  await press('settings.wallpaper.cindy-neon');
  h.thumbnails.length = 0;
  await show({ companionKey: 'bot-1', companionName: 'Ada' });
  expect(checked('follow-app')).toBe('true');
  expect(h.thumbnails[0]).toBe('cindy-neon.tile');
  await press('settings.wallpaper.cindy-prism');
  expect(checked('cindy-prism')).toBe('true');
  expect(checked('follow-app')).toBe('false');
  h.thumbnails.length = 0;
  await press('settings.wallpaper.follow-app');
  expect(checked('follow-app')).toBe('true');
  expect(checked('cindy-prism')).toBe('false');
  expect(h.thumbnails[0]).toBe('cindy-neon.tile');
});
