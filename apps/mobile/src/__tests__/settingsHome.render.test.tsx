// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SettingsScreen from '../../app/settings';
import settings from '@/i18n/locales/zh-CN/settings.json';
import giftCard from '@/i18n/locales/zh-CN/giftCard.json';
import { i18n } from '@/i18n';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import { withPadWindowControls, type WindowGeometry } from '@/platform/windowGeometry';

const layout = vi.hoisted(() => ({ persistent: false, sidebarWidth: 320, sidebarGap: 0, os: 'ios' }));
type ScrollHandler = (e: { nativeEvent: { contentOffset: { y: number } } }) => void;
const scrollEvents = vi.hoisted(() => new WeakMap<HTMLElement, {
  scroll?: ScrollHandler; endDrag?: ScrollHandler; momentumEnd?: ScrollHandler;
}>());
const navigation = vi.hoisted(() => ({ rawPush: vi.fn(), guardedPush: vi.fn() }));
const authState = vi.hoisted(() => ({
  current: { isAuthenticated: false } as {
    isAuthenticated: boolean;
    getAccountDeletionAvailability?: () => Promise<{ available: boolean }>;
  },
}));
const windowState = vi.hoisted(() => ({
  geometry: null as WindowGeometry | null,
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
}));
const wallpaperState = vi.hoisted(() => ({
  selected: 'none' as 'none' | 'cindy-whisper',
  appearance: { visibility: null as number | null, blur: 0 },
}));

vi.mock('react-native', async () => {
  const React = await import('react');
  type BoxProps = { children?: React.ReactNode; style?: unknown; testID?: string; onClick?: () => void };
  const box = ({ children, style, testID, onClick }: BoxProps) => {
    const flat = Object.assign({}, ...[style].flat(3).filter(Boolean));
    return <div data-fill={flat.backgroundColor} data-padding-top={flat.paddingTop} data-testid={testID} onClick={onClick}>{children}</div>;
  };
  const Scroll = ({ children, contentOffset, onScroll, onScrollEndDrag, onMomentumScrollEnd, testID }: {
    children?: React.ReactNode; contentOffset?: { y: number }; testID?: string;
    onScroll?: ScrollHandler; onScrollEndDrag?: ScrollHandler; onMomentumScrollEnd?: ScrollHandler;
  }) => {
    const element = React.useRef<HTMLDivElement>(null);
    React.useLayoutEffect(() => {
      if (element.current && contentOffset) element.current.scrollTop = contentOffset.y;
    }, [contentOffset]);
    React.useLayoutEffect(() => {
      if (element.current) scrollEvents.set(element.current, { scroll: onScroll, endDrag: onScrollEndDrag, momentumEnd: onMomentumScrollEnd });
    }, [onScroll, onScrollEndDrag, onMomentumScrollEnd]);
    return <div ref={element} data-testid={testID} onScroll={e => onScroll?.({ nativeEvent: { contentOffset: { y: e.currentTarget.scrollTop } } })}>{children}</div>;
  };
  const pressable = ({ onPress, ...rest }: Omit<BoxProps, 'onClick'> & { onPress?: () => void }) =>
    React.createElement(box, { ...rest, onClick: onPress });
  return {
    View: box, Pressable: pressable, ScrollView: Scroll, Platform: { get OS() { return layout.os; }, select: (v: Record<string, unknown>) => v[layout.os] ?? v.default },
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: windowState.geometry?.width ?? (layout.persistent ? 1024 : 390), height: windowState.geometry?.height ?? 844 }),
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
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: navigation.rawPush, replace: vi.fn() }),
}));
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
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => authState.current }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ status: 'offline' }) }));
vi.mock('@/device-link/selfHostedRelay', () => ({ useSelfHostedRelay: () => null }));
vi.mock('@/handheld/handheldMode', () => ({ isHandheldModeSupported: () => false, useHandheldSettings: () => ({}) }));
vi.mock('@/i18n/useLocale', () => ({ useLocale: () => ({ locale: 'zh-CN', effectiveLocale: 'zh-CN' }) }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => navigation.guardedPush }));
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
  layout.os = 'ios';
  windowState.geometry = null;
  windowState.insets = { top: 0, left: 0, right: 0, bottom: 0 };
  wallpaperState.selected = 'none';
  wallpaperState.appearance = { visibility: null, blur: 0 };
  navigation.rawPush.mockClear();
  navigation.guardedPush.mockClear();
  authState.current = { isAuthenticated: false };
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

describe('settings rows that navigate', () => {
  it.each([
    ['settings.sharedTasks.row', { pathname: '/shared-session', params: { mode: 'manage' } }],
    ['settings.providerShares.row', '/provider-shares'],
  ] as const)('sends %s through the guarded push and never through the raw router', async (testID, href) => {
    await i18n.changeLanguage('zh-CN');
    const page = render(<SettingsScreen />);
    const row = page.getByTestId(testID);
    fireEvent.click(row);
    fireEvent.click(row);
    expect.soft(navigation.rawPush).not.toHaveBeenCalled();
    expect.soft(navigation.guardedPush).toHaveBeenCalledTimes(2);
    expect(navigation.guardedPush).toHaveBeenNthCalledWith(1, href);
    expect(navigation.guardedPush).toHaveBeenNthCalledWith(2, href);
  });

  it('sends the delete-account entry through the guarded push and never through the raw router', async () => {
    authState.current = {
      isAuthenticated: true,
      getAccountDeletionAvailability: async () => ({ available: true }),
    };
    await i18n.changeLanguage('zh-CN');
    const page = render(<SettingsScreen />);
    const entry = await page.findByTestId('settings.deleteAccountButton');
    fireEvent.click(entry);
    fireEvent.click(entry);
    expect.soft(navigation.rawPush).not.toHaveBeenCalled();
    expect.soft(navigation.guardedPush).toHaveBeenCalledTimes(2);
    expect(navigation.guardedPush).toHaveBeenNthCalledWith(1, '/account-deletion');
    expect(navigation.guardedPush).toHaveBeenNthCalledWith(2, '/account-deletion');
  });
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

const settingsWindow = (width: number, folded: boolean): WindowGeometry => ({
  width, height: 760, insets: { left: 0, right: 0, top: 24, bottom: 24 },
  regularWidth: width >= 600, regularHeight: true, barEdge: 'none', reservedRegionsSupported: true,
  regions: folded ? [{ kind: 'division', x: 340, y: 0, width: 20, height: 760 }] : [],
});

it('keeps the Android settings menu reading position when a split window folds and reopens', async () => {
  const resize = (width: number, folded = false) => {
    const geometry = settingsWindow(width, folded);
    windowState.geometry = geometry;
    windowState.insets = geometry.insets;
    Object.assign(layout, sessionPaneLayout(geometry), { os: 'android' });
  };
  await i18n.changeLanguage('zh-CN');
  resize(710, true);
  const page = render(<SettingsScreen />);
  const first = page.getByTestId('settings.scroll');
  const scrollTo = (element: HTMLElement, offset: number) => {
    element.scrollTop = offset;
    fireEvent.scroll(element);
  };
  expect(page.getByTestId('settings.sidebar').contains(first)).toBe(true);
  scrollTo(first, 440);

  resize(682, true);
  page.rerender(<SettingsScreen />);
  expect(page.getByTestId('settings.scroll')).toBe(first);
  expect(first.scrollTop).toBe(440);
  const oldScroll = scrollEvents.get(first);

  resize(375);
  page.rerender(<SettingsScreen />);
  const compact = page.getByTestId('settings.scroll');
  expect(page.queryByTestId('settings.sidebar')).toBeNull();
  expect(compact.scrollTop).toBe(440);
  scrollTo(compact, 515);
  expect(oldScroll?.scroll).toBeTypeOf('function');
  oldScroll?.scroll?.({ nativeEvent: { contentOffset: { y: 50 } } });
  oldScroll?.endDrag?.({ nativeEvent: { contentOffset: { y: 75 } } });
  oldScroll?.momentumEnd?.({ nativeEvent: { contentOffset: { y: 120 } } });

  resize(710, true);
  page.rerender(<SettingsScreen />);
  const reopened = page.getByTestId('settings.scroll');
  expect(page.getByTestId('settings.sidebar').contains(reopened)).toBe(true);
  expect(reopened.scrollTop).toBe(515);

  resize(375);
  page.rerender(<SettingsScreen />);
  const foldedAgain = page.getByTestId('settings.scroll');
  expect(foldedAgain.scrollTop).toBe(515);
  scrollTo(foldedAgain, 185);
  resize(710, true);
  page.rerender(<SettingsScreen />);
  expect(page.getByTestId('settings.scroll').scrollTop).toBe(185);

  page.unmount();
  expect(render(<SettingsScreen />).getByTestId('settings.scroll').scrollTop).toBe(0);
});

it('does not attach Android offset restoration to the iOS settings menu', () => {
  const page = render(<SettingsScreen />);
  const original = page.getByTestId('settings.scroll');
  expect(scrollEvents.get(original)).toEqual({ scroll: undefined, endDrag: undefined, momentumEnd: undefined });
  original.scrollTop = 220;
  fireEvent.scroll(original);
  layout.persistent = true;
  page.rerender(<SettingsScreen />);
  expect(page.getByTestId('settings.scroll').scrollTop).toBe(0);
});

it.each(['endDrag', 'momentumEnd'] as const)('restores a final Android %s offset even when no final ordinary scroll is dispatched', async terminal => {
  layout.os = 'android';
  windowState.geometry = settingsWindow(710, true);
  Object.assign(layout, sessionPaneLayout(windowState.geometry));
  await i18n.changeLanguage('zh-CN');
  const page = render(<SettingsScreen />);
  const wide = page.getByTestId('settings.scroll');
  const previous = scrollEvents.get(wide);
  wide.scrollTop = 340;
  fireEvent.scroll(wide);
  previous?.[terminal]?.({ nativeEvent: { contentOffset: { y: 390 } } });
  windowState.geometry = settingsWindow(375, false);
  Object.assign(layout, sessionPaneLayout(windowState.geometry));
  page.rerender(<SettingsScreen />);
  const compact = page.getByTestId('settings.scroll');
  expect(compact.scrollTop).toBe(390);
  scrollEvents.get(compact)?.[terminal]?.({ nativeEvent: { contentOffset: { y: Number.NaN } } });
  previous?.[terminal]?.({ nativeEvent: { contentOffset: { y: 75 } } });
  windowState.geometry = settingsWindow(710, true);
  Object.assign(layout, sessionPaneLayout(windowState.geometry));
  page.rerender(<SettingsScreen />);
  expect(page.getByTestId('settings.scroll').scrollTop).toBe(390);
});
