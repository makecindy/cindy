// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SettingsScreen from '../../app/settings';
import settings from '@/i18n/locales/zh-CN/settings.json';
import giftCard from '@/i18n/locales/zh-CN/giftCard.json';
import { i18n } from '@/i18n';
import { withPadWindowControls, type WindowGeometry } from '@/platform/windowGeometry';

const layout = vi.hoisted(() => ({ persistent: false, sidebarWidth: 320, sidebarGap: 0 }));
const windowState = vi.hoisted(() => ({
  geometry: null as WindowGeometry | null,
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
}));
const wallpaperState = vi.hoisted(() => ({
  selected: 'none' as 'none' | 'cindy-whisper',
  appearance: { visibility: null as number | null, blur: 0 },
}));

vi.mock('react-native', async () => {
  const box = ({ children, style, testID }: { children?: React.ReactNode; style?: unknown; testID?: string }) => {
    const flat = Object.assign({}, ...[style].flat(3).filter(Boolean));
    return <div data-fill={flat.backgroundColor} data-padding-top={flat.paddingTop} data-testid={testID}>{children}</div>;
  };
  return {
    View: box, Pressable: box, ScrollView: box, Platform: { OS: 'ios', select: (v: { ios?: unknown }) => v.ios },
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: layout.persistent ? 1024 : 390, height: 844 }),
  };
});
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View, useSafeAreaInsets: () => windowState.insets,
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => windowState.geometry ?? {
    width: 390, height: 844, insets: windowState.insets, regularWidth: false, regularHeight: true,
    barEdge: 'none', regions: [], reservedRegionsSupported: false,
  },
}));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, useRouter: () => ({}) }));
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
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => vi.fn() }));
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
  SettingsPaneHeader: ({ leadingInset, titleTestID }: { leadingInset?: number; titleTestID?: string }) => (
    <div data-leading-inset={leadingInset} data-testid={titleTestID} />
  ),
  SettingsPaneProvider: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('@/settings/NewTaskPermissionSettings', () => ({ NewTaskPermissionSettings: () => <div data-testid="settings.newTaskPermission" /> }));
vi.mock('@/settings/PromptRecommendationSettings', () => ({ PromptRecommendationSettings: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: () => null }));
vi.mock('@/session/MobileChoicePickerList', () => ({ MobileChoicePickerList: () => null }));
vi.mock('../../app/settings/about', () => ({ default: () => null }));
vi.mock('../../app/settings/appearance', () => ({ default: () => null }));
vi.mock('../../app/settings/connection', () => ({ default: () => null }));
vi.mock('../../app/settings/mcp', () => ({ default: () => null }));
vi.mock('../../app/settings/notifications', () => ({ default: () => null }));
vi.mock('../../app/settings/voice', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  layout.persistent = false;
  layout.sidebarWidth = 320;
  windowState.geometry = null;
  windowState.insets = { top: 0, left: 0, right: 0, bottom: 0 };
  wallpaperState.selected = 'none';
  wallpaperState.appearance = { visibility: null, blur: 0 };
});

it.each([false, true])('shows the setting descriptions in their groups (split=%s)', async split => {
  layout.persistent = split;
  await i18n.changeLanguage('zh-CN');
  const page = render(<SettingsScreen />);
  const list = split ? within(page.getByTestId('settings.sidebar')) : page;
  expect.soft(list.queryByTestId('settings.newTaskPermission')).not.toBeNull();
  const general = within(list.getByTestId('settings.general'));
  expect.soft(general.queryByText(settings.voice.entryHint, { exact: false })).not.toBeNull();
  expect.soft(general.queryByText(settings.language.hint, { exact: false })).not.toBeNull();
  expect.soft(within(list.getByTestId('settings.sharing')).queryByText(giftCard.settingsFooter)).not.toBeNull();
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

describe('split settings beside the iPad window controls', () => {
  const screen = { width: 1180, height: 820 };
  const windowed = (patch: Partial<WindowGeometry> = {}): WindowGeometry => ({
    width: 936, height: 700, insets: { top: 24, left: 0, right: 0, bottom: 20 },
    regularWidth: true, regularHeight: true, barEdge: 'none', regions: [], reservedRegionsSupported: false, ...patch,
  });
  const show = (geometry: WindowGeometry, sidebarWidth: number) => {
    layout.persistent = true;
    layout.sidebarWidth = sidebarWidth;
    windowState.insets = geometry.insets;
    windowState.geometry = withPadWindowControls(geometry, screen);
    return render(<SettingsScreen />);
  };
  const frame = (page: ReturnType<typeof render>) => ({
    top: page.getByTestId('settings.sidebar').parentElement!.getAttribute('data-padding-top'),
    leading: page.getByTestId('settings.title').getAttribute('data-leading-inset'),
  });

  it('moves both pane headers below the controls when the sidebar row is too narrow beside them', () => {
    expect(frame(show(windowed(), 320))).toEqual({ top: '56', leading: '16' });
  });

  it('reserves the expanded controls below the status bar when the window fills the screen width', () => {
    const docked = windowed({ width: screen.width, height: 718.5 });
    expect(frame(show(docked, 400))).toEqual({ top: '56', leading: '16' });
  });

  it('reserves just the controls in a floating window without a status bar', () => {
    const floating = windowed({ width: 760, height: 560, insets: { top: 0, left: 0, right: 0, bottom: 0 } });
    expect(frame(show(floating, 360))).toEqual({ top: '56', leading: '16' });
  });

  it('keeps the row at the top and starts the sidebar header after the controls when it fits', () => {
    expect(frame(show(windowed(), 420))).toEqual({ top: null, leading: '134' });
  });

  it('leaves the full-screen layout untouched', () => {
    expect(frame(show(windowed({ ...screen }), 320))).toEqual({ top: null, leading: null });
  });
});
