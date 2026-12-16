// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SettingsScreen from '../../app/settings';
import settings from '@/i18n/locales/zh-CN/settings.json';
import giftCard from '@/i18n/locales/zh-CN/giftCard.json';
import { i18n } from '@/i18n';

const layout = vi.hoisted(() => ({ persistent: false, sidebarWidth: 320, sidebarGap: 0,
  platform: 'ios', focused: true, push: vi.fn(), back: [] as Array<() => boolean>,
}));
const wallpaperState = vi.hoisted(() => ({
  selected: 'none' as 'none' | 'cindy-whisper',
  appearance: { visibility: null as number | null, blur: 0 },
}));

vi.mock('react-native', async () => {
  const box = ({ children, onPress, style, testID }: { children?: React.ReactNode; onPress?: () => void; style?: unknown; testID?: string }) => {
    const flat = Object.assign({}, ...[style].flat(3).filter(Boolean));
    return <div data-fill={flat.backgroundColor} data-testid={testID} onClick={onPress}>{children}</div>;
  };
  return {
    View: box, Pressable: box, ScrollView: box,
    Platform: { get OS() { return layout.platform; }, select: (v: Record<string, unknown>) => v[layout.platform] ?? v.default },
    BackHandler: { addEventListener: (_event: string, listener: () => boolean) => {
      layout.back.push(listener);
      return { remove: () => { layout.back = layout.back.filter(value => value !== listener); } };
    } },
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: layout.persistent ? 1024 : 390, height: 844 }),
  };
});
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View, useSafeAreaInsets: () => ({ top: 0 }),
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { Stack: { Screen: () => null }, useRouter: () => ({}),
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => layout.focused ? effect() : undefined, [effect, layout.focused]) };
});
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null, ChevronDown: () => null, ChevronUp: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: React.PropsWithChildren) => <span>{children}</span> }));
vi.mock('@/session/listDisclosureTransition', async () => ({ DisclosureItem: (await import('react-native')).View }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { surfaceElevated: '#FFFFFC' }, mode: 'light', preference: 'system' }), useThemedStyles: () => ({ card: { backgroundColor: '#FFFFFC' } }) }));
vi.mock('@/theme/wallpaper', async importOriginal => ({
  ...await importOriginal<typeof import('@/theme/wallpaper')>(),
  useAppWallpaper: () => wallpaperState,
}));
vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
vi.mock('@/session/SessionHeaderNativeControls', () => ({ SessionHeaderNativeBlur: ({ height }: { height: number }) => <div data-testid="settings.headerBlur" data-height={height} /> }));
vi.mock('@/session/useOptionalHeaderHeight', () => ({ useOptionalHeaderHeight: () => 88 }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: false }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ status: 'offline' }) }));
vi.mock('@/device-link/selfHostedRelay', () => ({ useSelfHostedRelay: () => null }));
vi.mock('@/handheld/handheldMode', () => ({ isHandheldModeSupported: () => false, useHandheldSettings: () => ({}) }));
vi.mock('@/i18n/useLocale', () => ({ useLocale: () => ({ locale: 'zh-CN', effectiveLocale: 'zh-CN' }) }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => layout.push }));
vi.mock('@/session/ResidentHomeList', () => ({ useSessionPaneLayout: () => layout }));
vi.mock('@/voice-call/mobileVoiceCallStore', () => ({ useMobileVoiceFloatingTopInset: () => 0 }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: {} }));
vi.mock('@/notifications/pushNotifications', () => ({ isPushSupported: () => true }));
vi.mock('@/widgets/agentActivityPush', () => ({ agentActivityNative: null }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionGroup: () => null, StatusDot: () => null }));
vi.mock('@/components/MobileUserAvatar', () => ({ MobileUserAvatar: () => null }));
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: () => null, simpleScrollInsetProps: {}, simpleScrollScreenSafeAreaEdges: () => [],
  usesNativePullDownMenu: () => true, NativePullDownMenu: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('@/settings/SettingsSubpage', () => ({
  SettingsPaneHeader: () => null, SettingsPaneProvider: ({ children }: React.PropsWithChildren) => children,
  SettingsPaneBackProvider: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('@/settings/PromptRecommendationSettings', () => ({ PromptRecommendationSettings: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: () => null }));
vi.mock('@/session/MobileChoicePickerList', () => ({ MobileChoicePickerList: () => null }));
vi.mock('../../app/settings/about', () => ({ default: () => null }));
vi.mock('../../app/settings/appearance', () => ({ default: () => null }));
vi.mock('../../app/settings/connection', () => ({ default: () => null }));
vi.mock('../../app/settings/mcp', async () => {
  const { useState } = await import('react');
  return { default: function DraftDetail() {
    const [value, setValue] = useState('');
    return <input data-testid="settings.testMcpDraft" value={value} onChange={event => setValue(event.target.value)} />;
  } };
});
vi.mock('../../app/settings/notifications', () => ({ default: () => null }));
vi.mock('../../app/settings/voice', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  layout.platform = 'ios'; layout.persistent = false; layout.focused = true; layout.push.mockClear();
  expect(layout.back).toHaveLength(0);
  wallpaperState.selected = 'none';
  wallpaperState.appearance = { visibility: null, blur: 0 };
});

it.each([false, true])('shows the setting descriptions in their groups (split=%s)', async split => {
  layout.persistent = split;
  await i18n.changeLanguage('zh-CN');
  const page = render(<SettingsScreen />);
  const list = split ? within(page.getByTestId('settings.sidebar')) : page;
  const general = within(list.getByTestId('settings.general'));
  expect.soft(general.queryByText(settings.voice.entryHint, { exact: false })).not.toBeNull();
  expect.soft(general.queryByText(settings.language.hint, { exact: false })).not.toBeNull();
  expect.soft(within(list.getByTestId('settings.sharing')).queryByText(giftCard.settingsFooter)).not.toBeNull();
});

it('keeps the selected Settings detail and the same draft input in a narrow Android tablet split', () => {
  layout.platform = 'android';
  layout.persistent = true;
  const page = render(<SettingsScreen />);
  fireEvent.click(page.getByTestId('settings.mcp.row'));
  const input = page.getByTestId('settings.testMcpDraft') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'unsaved config' } });
  expect(input.value).toBe('unsaved config');
  expect(layout.push).not.toHaveBeenCalled();
  expect(layout.back).toHaveLength(0);

  layout.persistent = false;
  page.rerender(<SettingsScreen />);
  expect(page.queryByTestId('settings.sidebar')).toBeNull();
  expect(page.queryByTestId('settings.mcp.row')).toBeNull();
  expect(page.getAllByTestId('settings.testMcpDraft')).toEqual([input]);
  expect(input.value).toBe('unsaved config');
  expect(layout.back).toHaveLength(1);
  expect(layout.push).not.toHaveBeenCalled();

  layout.persistent = true;
  page.rerender(<SettingsScreen />);
  expect(page.getByTestId('settings.sidebar')).not.toBeNull();
  expect(page.getByTestId('settings.testMcpDraft')).toBe(input);
  expect(input.value).toBe('unsaved config');
  expect(layout.back).toHaveLength(0);

  layout.persistent = false;
  page.rerender(<SettingsScreen />);
  layout.focused = false;
  page.rerender(<SettingsScreen />);
  expect(layout.back).toHaveLength(0);
  layout.focused = true;
  page.rerender(<SettingsScreen />);
  act(() => { expect(layout.back[0]?.()).toBe(true); });
  expect(page.queryByTestId('settings.testMcpDraft')).toBeNull();
  expect(page.getByTestId('settings.mcp.row')).not.toBeNull();
  expect(layout.back).toHaveLength(0);
  expect(layout.push).not.toHaveBeenCalled();
});

it('leaves the Android phone settings list and existing detail navigation intact', () => {
  layout.platform = 'android';
  layout.persistent = false;
  const page = render(<SettingsScreen />);
  fireEvent.click(page.getByTestId('settings.mcp.row'));
  expect(layout.push).toHaveBeenCalledExactlyOnceWith('/settings/mcp');
  expect(page.queryByTestId('settings.testMcpDraft')).toBeNull();
  expect(layout.back).toHaveLength(0);
});

it('keeps settings group titles and footers transparent over wallpaper while tinting cards only when visible', async () => {
  const { wallpaperRaisedFill } = await import('@/theme/wallpaper');
  layout.persistent = false;
  wallpaperState.selected = 'cindy-whisper';
  wallpaperState.appearance = { visibility: 22, blur: 0 };
  await i18n.changeLanguage('zh-CN');

  const page = render(<SettingsScreen />);
  const sharing = page.getByTestId('settings.sharing');
  const titleRow = within(sharing).getByText(settings.sharing.title).parentElement!;
  const footerStack = within(sharing).getByText(giftCard.settingsFooter).parentElement!;
  const expectedCardFill = wallpaperRaisedFill('#FFFFFC', 'light', wallpaperState.appearance);

  expect(titleRow.getAttribute('data-fill')).toBeNull();
  expect(footerStack.getAttribute('data-fill')).toBeNull();
  expect(sharing.querySelector(`[data-fill="${expectedCardFill}"]`)).not.toBeNull();

  wallpaperState.appearance = { visibility: 0, blur: 0 };
  page.rerender(<SettingsScreen />);
  expect(page.getByTestId('settings.sharing').querySelector(`[data-fill="${expectedCardFill}"]`)).toBeNull();
});
