// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SettingsScreen from '../../app/settings';
import settings from '@/i18n/locales/zh-CN/settings.json';
import giftCard from '@/i18n/locales/zh-CN/giftCard.json';
import { i18n } from '@/i18n';

const layout = vi.hoisted(() => ({ persistent: false, sidebarWidth: 320, sidebarGap: 0 }));

// Keep the route, rows, footers and translations real. Replace native services and sibling pages.
vi.mock('react-native', async () => {
  const box = ({ children, testID }: { children?: React.ReactNode; testID?: string }) =>
    <div data-testid={testID}>{children}</div>;
  return {
    View: box, Pressable: box, ScrollView: box, Platform: { OS: 'ios', select: (v: { ios?: unknown }) => v.ios },
    StyleSheet: { create: (v: unknown) => v }, useWindowDimensions: () => ({ width: layout.persistent ? 1024 : 390, height: 844 }),
  };
});
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaView: (await import('react-native')).View, useSafeAreaInsets: () => ({ top: 0 }),
}));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, useRouter: () => ({}) }));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null, ChevronDown: () => null, ChevronUp: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: React.PropsWithChildren) => <span>{children}</span> }));
vi.mock('@/session/listDisclosureTransition', async () => ({ DisclosureItem: (await import('react-native')).View }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {}, mode: 'light', preference: 'system' }), useThemedStyles: () => ({}) }));
vi.mock('@/theme/wallpaper', () => ({ useAppWallpaper: () => ({ selected: 'none' }) }));
vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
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
  SettingsPaneHeader: () => null, SettingsPaneProvider: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('@/settings/PromptRecommendationSettings', () => ({ PromptRecommendationSettings: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: () => null }));
vi.mock('@/session/MobileChoicePickerList', () => ({ MobileChoicePickerList: () => null }));
vi.mock('../../app/settings/about', () => ({ default: () => null }));
vi.mock('../../app/settings/appearance', () => ({ default: () => null }));
vi.mock('../../app/settings/connection', () => ({ default: () => null }));
vi.mock('../../app/settings/notifications', () => ({ default: () => null }));
vi.mock('../../app/settings/voice', () => ({ default: () => null }));

afterEach(cleanup);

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
