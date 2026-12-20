// @vitest-environment jsdom
import React, { act } from 'react';
import { GeometryContext } from '@/platform/geometryContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SliderEvents = {
  onLayout(event: { nativeEvent: { layout: { width: number } } }): void;
  onResponderGrant(event: { nativeEvent: { locationX: number } }): void;
  onResponderRelease(event: { nativeEvent: { locationX: number } }): void;
  onResponderMove(event: { nativeEvent: { locationX: number } }): void;
};
const h = vi.hoisted(() => ({ os: 'android', rtl: false, setAppearance: vi.fn(), slider: undefined as SliderEvents | undefined, showAdjustment: false, mode: 'dark' as 'dark' | 'light', selected: 'none' as 'none' | 'custom', nativeHeaders: [] as Array<{ title: string; hasBack: boolean; hasRight: boolean }> }));

vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  return {
    I18nManager: { get isRTL() { return h.rtl; } },
    Platform: { get OS() { return h.os; }, select: (p: any) => p.android ?? p.default },
    Pressable: ({ children, testID }: any) => el('button', { 'data-testid': testID }, children),
    StyleSheet: { create: (styles: unknown) => styles },
    View: ({ children, testID, style, ...events }: any) => {
      if (testID === 'settings.wallpaper.visibility') h.slider = events as SliderEvents;
      const flat = Object.assign({}, ...[style].flat());
      return el('div', { 'data-testid': testID, 'data-fill': flat.backgroundColor, 'data-padding-left': flat.paddingLeft }, children);
    },
    ScrollView: ({ children, testID, style }: any) => el('div', {
      'data-testid': testID, 'data-width': style?.width, 'data-align': style?.alignSelf,
    }, children),
  };
});
vi.mock('react-native-safe-area-context', async () => {
  const { createElement: el } = await import('react');
  return { SafeAreaView: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children) };
});
vi.mock('@/components/AppText', async () => {
  const { createElement: el } = await import('react');
  return { Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children) };
});
vi.mock('@/platform/chrome', async () => {
  const chrome = await import('@/platform/chrome/SimpleStackHeader');
  return { ...chrome, SimpleStackHeader: (props: React.ComponentProps<typeof chrome.SimpleStackHeader>) => {
    h.nativeHeaders.push({ title: props.title, hasBack: Boolean(props.onBack), hasRight: Boolean(props.right) });
    return <chrome.SimpleStackHeader {...props} />;
  } };
});
vi.mock('lucide-react-native', () => ({ ChevronLeft: () => null, ImagePlus: () => null }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => {} }));
vi.mock('@/platform/chrome/NativeChromeBackButton', async () => {
  const { createElement: el } = await import('react');
  return { NativeChromeBackButton: ({ testID, onPress }: any) => el('button', { 'data-testid': testID, onClick: onPress }) };
});
vi.mock('@/session/SettingsGroupRows', () => ({ SettingsCardFill: { Provider: ({ children }: any) => children }, SettingsGroup: ({ children }: { children: React.ReactNode }) =>
  h.showAdjustment && React.Children.toArray(children).some(child =>
    React.isValidElement<{ id?: string }>(child) && child.props.id === 'visibility') ? children : null, ActionInfoRow: () => null, useSettingsRowStyles: () => ({}) }));
vi.mock('@/session/SessionHeaderNativeControls', async () => {
  const { createElement: el } = await import('react');
  return { SessionHeaderNativeBlur: ({ height }: { height: number }) => el('div', { 'data-testid': 'settings.headerBlur', 'data-height': height }) };
});
vi.mock('@/session/useOptionalHeaderHeight', () => ({ useOptionalHeaderHeight: () => 88 }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.palettes[h.mode], mode: h.mode }), useThemedStyles: (fn: any) => fn(tokens.palettes[h.mode]) };
});
vi.mock('@/theme/WallpaperBackdrop', async () => {
  const { createElement: el } = await import('react');
  return { WallpaperBackdrop: ({ choice }: { choice?: { appearance?: { visibility: number } } }) =>
    el('div', { 'data-testid': 'wallpaper', 'data-visibility': choice?.appearance?.visibility }) };
});
vi.mock('@/theme/wallpaper', async importOriginal => ({
  ...await importOriginal<typeof import('@/theme/wallpaper')>(),
  useAppWallpaper: () => ({ selected: h.selected, setAppearance: h.setAppearance, appearance: { visibility: 100, blur: 0 } }),
}));
vi.mock('@/theme/useFocusedCompanionWallpaper', () => ({ useFocusedCompanionWallpaper: () => {} }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/voice-call/mobileVoiceCallStore', () => ({ useMobileVoiceFloatingTopInset: () => 0 }));
vi.mock('expo-router', () => ({
  useRouter: () => ({}),
  Stack: {
    Screen: ({ options }: { options: { headerTransparent: boolean; headerStyle: { backgroundColor: string }; headerBlurEffect?: string; headerTitle(): React.ReactNode } }) =>
      <header data-native-transparent={options.headerTransparent} data-native-fill={options.headerStyle.backgroundColor} data-native-material={options.headerBlurEffect}>{options.headerTitle()}</header>,
    Toolbar: Object.assign(() => null, { Button: () => null }),
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { SettingsPaneHeader, SettingsPaneProvider, SettingsSubpage } from '@/settings/SettingsSubpage';

let root: Root;
let host: HTMLDivElement;
const byTestID = (id: string) => host.querySelector(`[data-testid="${id}"]`);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.rtl = false; h.setAppearance.mockClear();
  h.os = 'android'; h.nativeHeaders = []; h.selected = 'none'; h.slider = undefined; h.showAdjustment = false;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const page = (
  <SettingsSubpage headerRight={<i data-testid="refresh" />} testID="settings.voice" title="Voice">
    <p data-testid="body" />
  </SettingsSubpage>
);

describe('SettingsSubpage', () => {
  it.each(['dark', 'light'] as const)('keeps Android settings navigation readable in %s mode', async mode => {
    const { wallpaperReadingFill } = await import('@/theme/wallpaper');
    const { palettes } = await import('@/theme/tokens');
    h.mode = mode;
    for (const selected of ['custom', 'none'] as const) {
      h.selected = selected;
      for (const split of [true, false]) {
        act(() => root.render(<SettingsPaneProvider value={split}>{React.cloneElement(page)}</SettingsPaneProvider>));
        const title = byTestID('settings.voice.title')!;
        const bar = split ? title.parentElement : byTestID('settings.voice.backButton')!.parentElement;
        expect(bar?.contains(title)).toBe(true);
        expect(bar?.getAttribute('data-fill')).toBe(selected === 'none' ? null :
          wallpaperReadingFill(palettes[mode].surface, mode, { visibility: 100, blur: 0 }));
      }
    }
  });

  it.each(['dark', 'light'] as const)('protects both custom iOS pane headers and keeps narrow native navigation in %s mode', async mode => {
    const { wallpaperReadingFill } = await import('@/theme/wallpaper');
    const { palettes } = await import('@/theme/tokens');
    h.os = 'ios'; h.mode = mode;
    for (const selected of ['custom', 'none'] as const) {
      h.selected = selected;
      act(() => root.render(<>
        <SettingsPaneHeader title="Settings" titleTestID="settings.title" onBack={() => {}} />
        <SettingsPaneProvider value>{React.cloneElement(page)}</SettingsPaneProvider>
      </>));
      const fill = selected === 'none' ? null : wallpaperReadingFill(palettes[mode].surface, mode, { visibility: 100, blur: 0 });
      for (const [title, control] of [['settings.title', 'settings.pane.back'], ['settings.voice.title', 'refresh']] as const) {
        const bar = byTestID(title)!.parentElement!;
        expect(bar.contains(byTestID(control))).toBe(true);
        expect(bar.getAttribute('data-fill')).toBe(fill);
      }
      expect(host.querySelector('header')).toBeNull();
      act(() => root.render(React.cloneElement(page)));
      const native = host.querySelector('header[data-native-transparent="true"]')!;
      expect(native.contains(byTestID('settings.voice.title'))).toBe(true);
      expect(native.getAttribute('data-native-fill')).toBe('transparent');
      expect(native.hasAttribute('data-native-material')).toBe(false);
      expect(native.querySelector('[data-fill]')).toBeNull();
      expect(Boolean(byTestID('settings.headerBlur'))).toBe(selected !== 'none');
    }
  });

  it('starts only the requested pane header after the window controls', () => {
    h.os = 'ios';
    act(() => root.render(<>
      <SettingsPaneHeader leadingInset={134} title="Settings" titleTestID="settings.title" onBack={() => {}} />
      <SettingsPaneProvider value>{React.cloneElement(page)}</SettingsPaneProvider>
    </>));
    expect(byTestID('settings.title')!.parentElement!.getAttribute('data-padding-left')).toBe('134');
    expect(byTestID('settings.voice.title')!.parentElement!.hasAttribute('data-padding-left')).toBe(false);
  });

  it('uses the current wallpaper picker preview for the Android back button and title', async () => {
    const { WallpaperSettings } = await import('@/settings/WallpaperSettings');
    const { wallpaperReadingFill } = await import('@/theme/wallpaper');
    const { darkColors } = await import('@/theme/tokens');
    h.mode = 'dark';
    for (const selected of ['custom', 'none'] as const) {
      h.selected = selected;
      act(() => root.render(<WallpaperSettings />));
      const bar = byTestID('screen.backButton')!.parentElement!;
      expect(bar.textContent).toContain('settings.appearance.wallpaper.title');
      expect(bar.getAttribute('data-fill')).toBe(selected === 'none' ? null :
        wallpaperReadingFill(darkColors.surface, 'dark', { visibility: 100, blur: 0 }));
    }
  });

  it.each(['light', 'dark'] as const)('sends the slider draft to the picker backdrop and its local header in %s mode', async mode => {
    const { WallpaperSettings } = await import('@/settings/WallpaperSettings');
    const { wallpaperReadingFill } = await import('@/theme/wallpaper');
    const { palettes } = await import('@/theme/tokens');
    h.mode = mode; h.selected = 'custom'; h.showAdjustment = true;
    act(() => root.render(<WallpaperSettings />));
    act(() => h.slider!.onLayout({ nativeEvent: { layout: { width: 120 } } }));
    for (const visibility of [0, 50, 100]) {
      act(() => h.slider!.onResponderMove({ nativeEvent: { locationX: 10 + visibility } }));
      expect(byTestID('wallpaper')?.getAttribute('data-visibility')).toBe(String(visibility));
      const local = byTestID('screen.backButton')!.parentElement?.getAttribute('data-fill');
      expect(local).toBe(visibility ? wallpaperReadingFill(palettes[mode].surface, mode, { visibility, blur: 0 }) : null);
    }
  });

  async function saveMidpoint(width: number) {
    act(() => h.slider!.onLayout({ nativeEvent: { layout: { width } } }));
    const midpoint = { nativeEvent: { locationX: width / 2 } };
    act(() => h.slider!.onResponderGrant(midpoint));
    expect(byTestID('wallpaper')?.getAttribute('data-visibility')).toBe('50');
    await act(async () => { h.slider!.onResponderRelease(midpoint); });
    expect(h.setAppearance).toHaveBeenCalledExactlyOnceWith({ visibility: 50 });
  }

  it.each([false, true])('keeps wallpaper controls on one Android pane as the hinge moves (RTL: %s)', async rtl => {
    const { WallpaperSettings } = await import('@/settings/WallpaperSettings');
    h.rtl = rtl; h.selected = 'custom'; h.showAdjustment = true;
    const show = (x: number | null) => {
      const window: WindowGeometry = {
        width: 1024, height: 800, insets: { left: 12, right: 12, top: 24, bottom: 0 },
        regularWidth: true, regularHeight: true, barEdge: 'none', reservedRegionsSupported: true,
        regions: x === null ? [] : [{ kind: 'division', x, y: 0, width: 24, height: 800 }],
      };
      act(() => root.render(<GeometryContext.Provider value={window}><WallpaperSettings /></GeometryContext.Provider>));
      return byTestID('settings.wallpaper.screen')!;
    };
    const controls = show(500);
    expect(controls.getAttribute('data-width')).toBe('488');
    expect(controls.getAttribute('data-align')).toBe(rtl ? 'flex-start' : 'flex-end');
    expect(controls.contains(byTestID('settings.wallpaper.visibility'))).toBe(true);
    expect(controls.contains(byTestID('settings.wallpaper.blur'))).toBe(true);
    expect(byTestID('wallpaper')).not.toBeNull();
    expect(controls.contains(byTestID('wallpaper'))).toBe(false);
    await saveMidpoint(424);
    expect(show(670)).toBe(controls);
    expect(controls.getAttribute('data-width')).toBe('658');
    expect(controls.getAttribute('data-align')).toBe(rtl ? 'flex-end' : 'flex-start');
    expect(show(null).getAttribute('data-width')).toBeNull();
    expect(controls.getAttribute('data-align')).toBeNull();
  });

  it.each([
    { device: 'phone', os: 'android', width: 390, regions: [] },
    { device: 'horizontal fold', os: 'android', width: 900, regions: [{ kind: 'division' as const, x: 0, y: 410, width: 900, height: 20 }] },
    { device: 'iPad', os: 'ios', width: 900, regions: [{ kind: 'division' as const, x: 440, y: 0, width: 20, height: 840 }] },
  ])('keeps the full $device picker and saves the touched midpoint', async ({ os, width, regions }) => {
    const { WallpaperSettings } = await import('@/settings/WallpaperSettings');
    h.selected = 'custom'; h.showAdjustment = true;
    h.os = os;
    const geometry: WindowGeometry = {
      width, height: 840, insets: { left: 0, right: 0, top: 24, bottom: 16 },
      regularWidth: width >= 600, regularHeight: true, barEdge: 'none', reservedRegionsSupported: regions.length > 0, regions,
    };
    act(() => root.render(<GeometryContext.Provider value={geometry}><WallpaperSettings /></GeometryContext.Provider>));
    expect(byTestID('settings.wallpaper.screen')!.getAttribute('data-width')).toBeNull();
    await saveMidpoint(320);
  });

  it('renders a full page with the native header and its own wallpaper', () => {
    act(() => root.render(page));
    expect(h.nativeHeaders).toEqual([{ title: 'Voice', hasBack: true, hasRight: true }]);
    expect(byTestID('settings.voice.screen')).not.toBeNull();
    expect(byTestID('wallpaper')).not.toBeNull();
    expect(byTestID('settings.voice.scroll')?.querySelector('[data-testid="body"]')).not.toBeNull();
  });

  it('renders as the wide-window detail column without touching the native header', () => {
    act(() => root.render(<SettingsPaneProvider value>{page}</SettingsPaneProvider>));
    expect(h.nativeHeaders).toEqual([]);
    expect(byTestID('wallpaper')).toBeNull();
    expect(byTestID('settings.pane.back')).toBeNull();
    expect(byTestID('settings.voice.title')?.textContent).toBe('Voice');
    expect(byTestID('refresh')).not.toBeNull();
    expect(byTestID('settings.voice.scroll')?.querySelector('[data-testid="body"]')).not.toBeNull();
  });
});
