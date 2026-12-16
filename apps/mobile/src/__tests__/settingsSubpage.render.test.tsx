// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SliderEvents = {
  onLayout(event: { nativeEvent: { layout: { width: number } } }): void;
  onResponderMove(event: { nativeEvent: { locationX: number } }): void;
};
const h = vi.hoisted(() => ({ os: 'android', slider: undefined as SliderEvents | undefined, showAdjustment: false, mode: 'dark' as 'dark' | 'light', selected: 'none' as 'none' | 'custom', nativeHeaders: [] as Array<{ title: string; hasBack: boolean; hasRight: boolean }> }));

vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  return {
    Platform: { get OS() { return h.os; }, select: (p: any) => p.android ?? p.default },
    Pressable: ({ children, testID, accessibilityLabel, accessibilityRole, disabled, onPress, style }: any) => {
      const { minWidth, minHeight, width } = Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style].flat());
      return el('button', { 'data-testid': testID, 'aria-label': accessibilityLabel, role: accessibilityRole, disabled, onClick: onPress, style: { minWidth, minHeight, width } }, children);
    },
    useWindowDimensions: () => ({ width: 640, height: 900 }),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: ({ children, testID, style, ...events }: any) => {
      if (testID === 'settings.wallpaper.visibility') h.slider = events as SliderEvents;
      const { backgroundColor, flexWrap, gap } = Object.assign({}, ...[style].flat());
      return el('div', { 'data-testid': testID, 'data-fill': backgroundColor, style: { flexWrap, gap } }, children);
    },
    ScrollView: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
  };
});
vi.mock('react-native-safe-area-context', async () => {
  const { createElement: el } = await import('react');
  return { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }), SafeAreaView: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children) };
});
vi.mock('@/components/AppText', async () => {
  const { createElement: el } = await import('react');
  return {
    Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children),
    TextInput: ({ testID, value, onChangeText, style }: { testID: string; value: string; onChangeText: (v: string) => void; style: React.CSSProperties }) =>
      <input data-testid={testID} value={value} onInput={e => onChangeText(e.currentTarget.value)}
        style={{ flexBasis: style.flexBasis, flexGrow: style.flexGrow, flexShrink: style.flexShrink, maxWidth: style.maxWidth }} />,
  };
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
    React.isValidElement<{ id?: string }>(child) && child.props.id === 'visibility') ? children : null, ActionInfoRow: ({ testID, onPress }: { testID: string; onPress: () => void }) =>
      <button data-testid={testID} onClick={onPress} />, useSettingsRowStyles: () => ({}) }));
const saveBubble = vi.hoisted(() => vi.fn(async (_value: string) => {}));
vi.mock('@/theme/userBubblePreference', () => ({
  useUserBubbleAppearance: () => ({ preference: '#123456', mode: h.mode, setPreference: saveBubble }),
  resolveMobileUserBubbleColors: () => null,
}));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ visible, children }: React.PropsWithChildren<{ visible: boolean }>) => visible ? children : null }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: React.PropsWithChildren) => children }));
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
  useAppWallpaper: () => ({ selected: h.selected, appearance: { visibility: 100, blur: 0 } }),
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

async function openCustomBubbleColors() {
  const { UserBubbleSettings } = await import('@/settings/UserBubbleSettings');
  act(() => root.render(<UserBubbleSettings />));
  act(() => (byTestID('settings.userBubble.open') as HTMLButtonElement).click());
  const input = byTestID('settings.userBubble.hex') as HTMLInputElement;
  const apply = input.parentElement!.querySelector('button')!;
  const hues = host.querySelectorAll<HTMLButtonElement>('button[aria-label*=" #"]');
  return { input, apply, hues };
}

it('leaves room for Android bubble colors and a complete hex draft in narrow sheets', async () => {
  const { input, apply, hues } = await openCustomBubbleColors();
  expect(hues).toHaveLength(12);
  const presets = host.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  expect(presets.length).toBeGreaterThan(0);
  const narrowest = (buttons: NodeListOf<HTMLButtonElement>, available: number) =>
    Math.min(...Array.from(buttons, ({ style }) => Math.max(parseFloat(style.minWidth) || 0, available * parseFloat(style.width) / 100)));
  expect.soft(narrowest(hues, 168)).toBeGreaterThanOrEqual(44);
  expect.soft(narrowest(presets, 120)).toBeGreaterThanOrEqual(44);
  expect.soft(presets[0]!.parentElement!.style.flexWrap).toBe('wrap');
  expect.soft(hues[0]!.parentElement!.style.flexWrap).toBe('wrap');
  expect.soft(input.parentElement!.style.flexWrap).toBe('wrap');
  const basis = parseFloat(input.style.flexBasis) || 0;
  expect.soft(basis).toBeGreaterThanOrEqual(128);
  expect.soft(input.style.flexGrow).toBe('1');
  expect.soft(Number(input.style.flexShrink)).toBe(0);
  expect.soft(input.style.maxWidth).toBe('100%');
  expect.soft(basis + parseFloat(input.parentElement!.style.gap) + parseFloat(apply.style.minWidth)).toBeLessThanOrEqual(248);
});

it('applies the selected hue and only saves complete typed colors', async () => {
  const { input, apply, hues } = await openCustomBubbleColors();
  act(() => hues[11]!.click());
  expect(input.value).toBe(hues[11]!.getAttribute('aria-label')!.slice(-7));
  expect(saveBubble).toHaveBeenLastCalledWith(input.value);
  const type = (value: string) => act(() => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  type('#abc');
  expect(apply.disabled).toBe(true);
  type('#AbC123');
  act(() => apply.click());
  expect(saveBubble).toHaveBeenLastCalledWith('#abc123');
});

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
