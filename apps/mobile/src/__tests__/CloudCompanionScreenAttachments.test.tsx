// @vitest-environment jsdom
import { contrastRatio, compositeFill } from './wallpaperContrast';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getEffectiveAppState, reconcileForegroundStateFromNative, resetAppForegroundStateForTests } from '@/platform/appForegroundState';
import type { NativeForegroundState } from '@/notifications/backgroundWork';
import type { AppStateStatus, ScrollViewProps } from 'react-native';
import type { DeviceView } from '@cindy/device-link';
import CloudCompanionRoute from '../../app/companions/cloud/[actorId]';
import { beginPendingOpen } from '@/session/pendingOpen';

const h = vi.hoisted(() => ({
  platform: 'ios' as 'ios' | 'android',
  selected: 'none' as 'none' | 'custom',
  mode: 'dark' as 'dark' | 'light',
  timeline: undefined as ScrollViewProps | undefined,
  scrollToEnd: vi.fn(),
  stub: (_name: string) => () => null,
  room: { status: 'ready', messages: [] as unknown[], before: null as string | null, loadingOlder: false, reload: vi.fn(), loadOlder: vi.fn(), media: vi.fn() },
  strips: [] as Array<{ messageId: string; align: string; names: string[]; resolve: unknown; previewServerImages: boolean }>,
  roster: { items: [] as unknown[], online: false, pending: false },
  openTeammate: vi.fn(),
  navState: undefined as undefined | { index: number; routes: Array<{ name: string; params?: unknown }> },
  focused: true,
  appState: 'active' as AppStateStatus,
  appStateListeners: new Set<(state: AppStateStatus) => void>(),
  readNativeForegroundState: vi.fn<() => Promise<NativeForegroundState | null>>(),
  readDeviceList: vi.fn<(options?: { fresh?: boolean }) => Promise<{ devices: DeviceView[] }>>(),
  homeDeviceNames: new Map<string, string>(),
  setHome: vi.fn(),
  t: vi.fn((key: string, _opts?: Record<string, unknown>) => key),
  deleteCompanion: vi.fn(async () => undefined),
  backToTaskList: vi.fn(),
  availabilityVersion: 0,
  revoked: new Set<string>(),
  conversationVisible: [] as boolean[],
  conversationHomes: [] as string[],
  actors: [] as Array<{ id: string; name: string; avatar: null; homeDeviceId: string }>,
}));
vi.mock('react-native', async () => {
  const { createElement: el, useImperativeHandle } = await import('react');
  const view = ({ children, testID, style }: any) => el('div', { 'data-testid': testID, 'data-style': JSON.stringify(style ?? null) }, children);
  const ScrollView = (props: ScrollViewProps & { ref?: React.Ref<{ scrollToEnd: typeof h.scrollToEnd }> }) => {
    h.timeline = props;
    useImperativeHandle(props.ref, () => ({ scrollToEnd: h.scrollToEnd }));
    return view(props);
  };
  return { View: view, Pressable: view, ScrollView, ActivityIndicator: view, AppState: {
    get currentState() { return h.appState; },
    addEventListener: (_event: 'change', listener: (state: AppStateStatus) => void) => {
      h.appStateListeners.add(listener);
      return { remove: () => { h.appStateListeners.delete(listener); } };
    },
  },
    Platform: { get OS() { return h.platform; }, select: (o: any) => o[h.platform] ?? o.default },
    StyleSheet: { create: (s: any) => s, hairlineWidth: 1 } };
});
vi.mock('expo-router', () => ({ Stack: {
  Screen: ({ options }: any) => createElement('i', { 'data-native-bar': options.headerShown, 'data-fill': options.headerStyle?.backgroundColor, 'data-material': options.headerBlurEffect }),
  Toolbar: Object.assign(({ children }: any) => children, { View: ({ children }: any) => children }),
}, useRouter: () => ({}), useIsFocused: () => h.focused, useNavigation: () => ({ getState: () => h.navState }), useFocusEffect: () => {},
  useLocalSearchParams: () => ({ actorId: id(1), botId: 'mia', deviceId: 'mac', deviceName: 'Mac', title: 'Mia' }),
}));
vi.mock('expo-router/react-navigation', () => ({ useHeaderHeight: () => 0, useIsFocused: () => true }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyBackgroundWork'
  ? { getForegroundState: h.readNativeForegroundState } : null }));
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('react-native')).View }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'en' } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u' } }) }));
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).View }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: h.stub('avatar') }));
vi.mock('@/chat/useCloudCompanion', () => ({ useCloudCompanionHome: () => ({ actors: h.actors, deviceNames: h.homeDeviceNames, setHome: h.setHome, deleteCompanion: h.deleteCompanion, refresh: vi.fn() }) }));
vi.mock('@/chat/useCloudCompanionRoom', () => ({ useCloudCompanionRoom: () => h.room }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ readDeviceList: h.readDeviceList, availabilityVersion: h.availabilityVersion }) }));
vi.mock('@/device-link/devices', async () => ({ toDeviceListItems: (await import('@cindy/maker-shared/device-list')).toDeviceListItems }));
vi.mock('@/device-link/remoteResourceCache', () => ({ cachedBotItem: () => null }));
vi.mock('@/device-link/revokedDevicesStore', () => ({ useRevokedDevices: () => h.revoked }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const { palettes } = tokens;
  return { ...tokens, useTheme: () => ({ colors: palettes[h.mode], mode: h.mode }), useThemedStyles: (make: any) => make(palettes[h.mode]) };
});
vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
vi.mock('@/theme/wallpaper', async importOriginal => ({
  ...await importOriginal<typeof import('@/theme/wallpaper')>(),
  useWallpaper: () => ({ selected: h.selected, appearance: { visibility: 100, blur: 0 } }),
  useClearCompanionWallpaper: () => vi.fn(async () => undefined),
}));
vi.mock('@/theme/userBubblePreference', () => ({ useUserBubbleAppearance: () => ({ colors: null }) }));
vi.mock('@/utils/useTaskListBack', () => ({
  useTaskListBack: () => h.backToTaskList,
  useTaskListNativeBackMatchesHome: () => true,
}));
vi.mock('@/platform/chrome', () => ({
  NativeSwitch: ({ value, onValueChange, accessibilityLabel, disabled }: any) => createElement('input', {
    type: 'checkbox',
    'aria-label': accessibilityLabel,
    checked: value,
    disabled,
    onChange: (event: any) => onValueChange?.(event.target.checked),
  }),
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: any) => createElement('button', {
    'data-tone': action?.tone,
    onClick: action?.onPress,
    disabled: action?.disabled,
  }, action?.label),
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ width: 402, barEdge: 'none', insets: { left: 0, right: 0 } }) }));
vi.mock('@/session/SessionSidebarToggle', () => ({ SessionSidebarToggle: () => null }));
vi.mock('@/session/BotGroupAvatars', () => ({ BOT_GROUP_MESSAGE_AVATAR_SIZE: 28 }));
vi.mock('@/session/BotGroupMessageText', async () => {
  const { createElement: el } = await import('react');
  return { BotGroupUserText: ({ content }: any) => el('p', { 'data-kind': 'user-text' }, content),
    BotGroupMarkdownText: ({ content }: any) => el('p', { 'data-kind': 'reply-text' }, content) };
});
vi.mock('@/session/MessageRenderer', async () => {
  const { createElement: el } = await import('react');
  return { MarkdownBody: ({ onOpenPayload }: any) => el('button', { 'data-testid': 'open-rich-video', onClick: () => onOpenPayload?.({
    kind: 'media', title: 'Cloud video', media: { kind: 'video', url: 'https://media.test/cloud.mp4', previewable: true },
  }) }, 'Play') };
});
vi.mock('@/session/ImageLightbox', async () => {
  const { createElement: el } = await import('react');
  return { ImageLightbox: ({ images, onClose }: any) => el('button', { 'data-testid': 'shared-viewer', onClick: onClose }, el('video', { src: images[0]?.url })) };
});
vi.mock('@/session/messageContentLayout', () => ({ buildMessageContentLayout: () => ({}) }));
vi.mock('lucide-react-native', () => ({ Settings2: h.stub('settings') }));
vi.mock('@/platform/chrome/NativeChromeBackButton', () => ({ NativeChromeBackButton: h.stub('back') }));
vi.mock('@/session/HomeHeaderGlassButton', () => ({ HomeHeaderGlassButton: h.stub('button') }));
vi.mock('@/session/CompanionCardButton', () => ({
  CompanionCardActions: ({ children }: any) => children,
  CompanionCardButton: ({ testID, label, onPress, busy }: any) => createElement('button', { 'data-testid': testID, onClick: onPress, disabled: busy }, label),
}));
vi.mock('@/session/CompanionSettingsRow', () => ({
  CompanionSettingsRow: ({ testID, label, trailing }: any) => createElement('div', { 'data-testid': testID }, label, trailing),
}));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ visible, onClose, testID, title, children }: any) => visible
    ? createElement('section', { 'data-testid': testID, 'aria-label': title }, createElement('button', { 'data-testid': 'picker-close', onClick: onClose }), children)
    : null,
}));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({ openTeammate: h.openTeammate }) }));
vi.mock('@/session/useTeammateRoster', () => ({ TEAMMATE_COLLECTION_ID: 'teammates',
  useTeammateRoster: () => ({ items: h.roster.items, refresh: vi.fn(), isOnline: () => h.roster.online, isHostPending: () => h.roster.pending }) }));
vi.mock('@/session/BotGroupMessageAttachments', async () => {
  const { createElement: el } = await import('react');
  return { BotGroupMessageAttachments: (props: any) => {
    h.strips.push({ messageId: props.messageId, align: props.align, names: props.attachments.map((a: any) => a.name), resolve: props.resolveServerMedia, previewServerImages: props.previewServerImages });
    return el('div', { 'data-kind': 'strip', 'data-message': props.messageId });
  } };
});
vi.mock('@/session/partnerConversationVisits', () => ({
  usePartnerConversationVisit: ({ enabled, deviceId }: { enabled: boolean; deviceId: string }) => {
    h.conversationVisible.push(enabled); h.conversationHomes.push(deviceId);
  },
}));
import { CloudCompanionScreen } from '@/session/CloudCompanionScreen';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const message = (n: number, authorId: string, content: unknown[]) => ({ id: id(n), seq: String(n), authorId, author: { kind: 'x', name: '' },
  createdAt: `2026-10-13T00:00:0${n}Z`, deleted: false, threadRootId: null, content });
let root: Root;
let container: HTMLElement;
beforeEach(() => {
  h.platform = 'ios'; h.selected = 'none'; h.mode = 'dark';
  h.strips.length = 0; h.room.status = 'ready'; h.room.before = null;
  h.room.messages = [];
  h.timeline = undefined; h.scrollToEnd.mockClear(); h.room.loadOlder.mockClear();
  h.roster = { items: [], online: false, pending: false }; h.openTeammate.mockReset(); h.navState = undefined;
  h.focused = true; h.appState = 'active'; h.appStateListeners.clear();
  h.readNativeForegroundState.mockReset().mockResolvedValue(null);
  h.availabilityVersion = 0; h.readDeviceList.mockReset().mockResolvedValue({ devices: [] }); h.setHome.mockReset();
  h.homeDeviceNames.clear(); h.conversationVisible.length = 0; h.conversationHomes.length = 0;
  h.actors = [{ id: 'actor', name: 'Mia', avatar: null, homeDeviceId: 'mac' }];
  container = document.createElement('div'); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); resetAppForegroundStateForTests(); vi.useRealTimers(); });
const render = () => act(async () => root.render(createElement(CloudCompanionScreen, { actorId: id(1), botId: 'mia', deviceId: 'mac', deviceName: 'Mac', title: 'Mia' })));
const byTestId = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const tap = (testId: string) => act(async () => { byTestId(testId)!.click(); });
const pickerId = 'cloudCompanion.picker';
const macMini: DeviceView = { deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', appVersion: '1', lastSeenAt: null,
  online: true, busy: false, remoteControlEnabled: true, isSelf: false };
const macMiniRow = `${pickerId}.${macMini.deviceId}`;
const savedHistory = message(5, id(1), [{ type: 'text', text: 'Saved conversation' }]);

const setScreenVisible = async (via: 'background' | 'inactive' | 'blur', visible: boolean) => {
  if (via === 'blur') {
    h.focused = visible;
    await render();
    return;
  }
  await act(async () => {
    h.appState = visible ? 'active' : via;
    h.appStateListeners.forEach(listener => listener(h.appState));
  });
};

it.each(['history first', 'directory first'] as const)('shows the same eligible Mac mini in the open picker with %s', async (arrival) => {
  h.room.status = 'loading';
  h.readDeviceList.mockResolvedValueOnce({ devices: [{ ...macMini, remoteControlEnabled: false }] });
  await render();
  await tap('cloudCompanion.switch');
  expect(byTestId(pickerId)).not.toBeNull();
  expect(byTestId(macMiniRow)).toBeNull();

  if (arrival === 'history first') {
    h.room.status = 'ready';
    h.room.messages = [savedHistory];
    await render();
    expect(container.textContent).toContain('Saved conversation');
    expect(byTestId(macMiniRow)).toBeNull();
  }

  h.readDeviceList.mockResolvedValue({ devices: [macMini] });
  h.availabilityVersion++;
  await render();
  expect(byTestId(pickerId)).not.toBeNull();
  expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');

  if (arrival === 'directory first') {
    expect(container.textContent).not.toContain('Saved conversation');
    h.room.status = 'ready';
    h.room.messages = [savedHistory];
    await render();
    expect(container.textContent).toContain('Saved conversation');
    expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');
  }
  expect(h.setHome).not.toHaveBeenCalled();
});

it('finds a directory-only device after an earlier retry and stops reading when closed', async () => {
  vi.useFakeTimers();
  await render();
  await tap('cloudCompanion.switch');
  expect(byTestId(pickerId)).not.toBeNull();
  expect(byTestId(macMiniRow)).toBeNull();

  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(h.readDeviceList).toHaveBeenCalledTimes(2);
  expect(byTestId(macMiniRow)).toBeNull();
  h.readDeviceList.mockResolvedValue({ devices: [macMini] });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');
  await tap('picker-close');
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(h.readDeviceList).toHaveBeenCalledTimes(3);
  expect(h.setHome).not.toHaveBeenCalled();
});

it.each(['background', 'inactive', 'blur'] as const)('pauses picker polling on %s and reads fresh on return', async via => {
  vi.useFakeTimers();
  const iMac = { ...macMini, deviceId: 'imac', name: 'iMac' };
  h.readDeviceList.mockResolvedValueOnce({ devices: [iMac] });
  await render();
  await tap('cloudCompanion.switch');
  const panel = byTestId(pickerId);
  expect(byTestId(`${pickerId}.${iMac.deviceId}`)?.textContent).toBe('iMac');

  await setScreenVisible(via, false);
  h.readDeviceList.mockResolvedValue({ devices: [iMac, macMini] });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(h.readDeviceList).toHaveBeenCalledTimes(1);
  expect(byTestId(macMiniRow)).toBeNull();

  await setScreenVisible(via, true);
  expect(h.readDeviceList).toHaveBeenCalledTimes(2);
  expect(h.readDeviceList).toHaveBeenLastCalledWith({ fresh: true });
  expect(byTestId(pickerId)).toBe(panel);
  expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');
  expect(h.setHome).not.toHaveBeenCalled();
});

it('clears the tapped companion as soon as its cloud page is shown', async () => {
  const request = beginPendingOpen({ kind: 'companion', id: 'mia', deviceId: 'mac' })!;
  await act(async () => { request.go(() => {}); await new Promise(requestAnimationFrame); });
  expect([request.sent, request.live]).toEqual([true, true]);
  await act(async () => root.render(createElement(CloudCompanionRoute)));
  expect(request.live).toBe(false);
});

it.each(['before opening the picker', 'after opening the picker'] as const)('reads in the reconciled foreground %s even when raw state stays in background', async when => {
  vi.useFakeTimers();
  h.appState = 'background';
  h.readNativeForegroundState.mockResolvedValue({
    appState: 'active', windowSceneState: 'foregroundActive', hasVisibleWindow: true, hasKeyWindow: true,
  });
  h.readDeviceList.mockResolvedValue({ devices: [macMini] });
  const reconcile = () => act(async () => {
    expect(await reconcileForegroundStateFromNative('picker-test', { force: true })).toBe(true);
  });

  if (when === 'before opening the picker') {
    await reconcile();
    await act(async () => root.render(createElement(CloudCompanionRoute)));
  } else {
    await render();
  }
  await tap('cloudCompanion.switch');
  const panel = byTestId(pickerId);
  expect(panel).not.toBeNull();
  if (when === 'after opening the picker') {
    expect(h.readDeviceList).not.toHaveBeenCalled();
    expect(byTestId(macMiniRow)).toBeNull();
    await reconcile();
  }

  expect(h.appState).toBe('background');
  expect(getEffectiveAppState()).toBe('active');
  expect(h.readDeviceList).toHaveBeenCalledExactlyOnceWith({ fresh: true });
  expect(byTestId(pickerId)).toBe(panel);
  expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');
  expect(h.setHome).not.toHaveBeenCalled();
});

it.each([
  ['background', 'old first'],
  ['background', 'new first'],
  ['blur', 'old first'],
  ['blur', 'new first'],
] as const)('ignores a paused picker read after %s when replies arrive %s', async (via, order) => {
  vi.useFakeTimers();
  const iMac = { ...macMini, deviceId: 'imac', name: 'iMac' };
  const stale = { ...macMini, deviceId: 'stale-mac', name: 'Old Mac' };
  const old = Promise.withResolvers<{ devices: DeviceView[] }>();
  const next = Promise.withResolvers<{ devices: DeviceView[] }>();
  h.readDeviceList.mockResolvedValueOnce({ devices: [iMac] }).mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  await render();
  await tap('cloudCompanion.switch');
  const panel = byTestId(pickerId);
  expect(byTestId(`${pickerId}.${iMac.deviceId}`)?.textContent).toBe('iMac');
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(h.readDeviceList).toHaveBeenNthCalledWith(2, { fresh: false });

  await setScreenVisible(via, false);
  const oldReply = () => act(async () => { old.resolve({ devices: [stale] }); });
  const newReply = () => act(async () => { next.resolve({ devices: [iMac, macMini] }); });
  if (order === 'old first') await oldReply();
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(h.readDeviceList).toHaveBeenCalledTimes(2);
  expect(byTestId(`${pickerId}.${stale.deviceId}`)).toBeNull();

  await setScreenVisible(via, true);
  expect(h.readDeviceList).toHaveBeenNthCalledWith(3, { fresh: true });
  await newReply();
  expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');
  if (order === 'new first') await oldReply();
  expect(byTestId(pickerId)).toBe(panel);
  expect(byTestId(`${pickerId}.${stale.deviceId}`)).toBeNull();
  expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');
  expect(h.setHome).not.toHaveBeenCalled();
});

it('updates existing choices when another computer becomes eligible without closing the picker', async () => {
  const iMac = { ...macMini, deviceId: 'imac', name: 'iMac' };
  h.readDeviceList.mockResolvedValueOnce({ devices: [iMac] });
  await render();
  await tap('cloudCompanion.switch');
  expect(byTestId(`${pickerId}.${iMac.deviceId}`)?.textContent).toBe('iMac');
  expect(byTestId(macMiniRow)).toBeNull();

  h.readDeviceList.mockResolvedValue({ devices: [iMac, macMini] });
  h.availabilityVersion++;
  await render();
  expect(byTestId(`${pickerId}.${iMac.deviceId}`)?.textContent).toBe('iMac');
  expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');
  expect(h.setHome).not.toHaveBeenCalled();
});

it.each(['old first', 'new first'] as const)('does not apply old directory results to a reopened picker when replies arrive %s', async (arrival) => {
  const staleTarget = { ...macMini, deviceId: 'stale-mac', name: 'Old Mac' };
  const old = Promise.withResolvers<{ devices: DeviceView[] }>();
  const next = Promise.withResolvers<{ devices: DeviceView[] }>();
  h.readDeviceList.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  await render();
  await tap('cloudCompanion.switch');
  expect(byTestId(pickerId)).not.toBeNull();
  await tap('picker-close');
  expect(byTestId(pickerId)).toBeNull();
  await tap('cloudCompanion.switch');
  expect(byTestId(pickerId)).not.toBeNull();

  const oldReply = () => act(async () => { old.resolve({ devices: [staleTarget] }); });
  const newReply = () => act(async () => { next.resolve({ devices: [macMini] }); });
  if (arrival === 'old first') {
    await oldReply();
    expect(byTestId(`${pickerId}.${staleTarget.deviceId}`)).toBeNull();
    await newReply();
  } else {
    await newReply();
    await oldReply();
  }
  expect(byTestId(`${pickerId}.${staleTarget.deviceId}`)).toBeNull();
  expect(byTestId(macMiniRow)?.textContent).toBe('Mac mini');
  expect(h.setHome).not.toHaveBeenCalled();
});

it.each(['light', 'dark'] as const)('protects the offline cloud identity in its native title in %s mode', async mode => {
  h.mode = mode;
  const { palettes } = await import('@/theme/tokens');
  for (const selected of ['custom', 'none'] as const) {
    h.selected = selected;
    await render();
    expect(container.querySelector('[data-testid="cloudCompanion.identity"]')?.textContent).toContain('Mia');
    const bar = container.querySelector('[data-native-bar="true"]')!;
    if (selected === 'none') {
      expect(bar.getAttribute('data-fill')).toBe('transparent');
      expect(bar.hasAttribute('data-material')).toBe(false);
    } else {
      expect(bar.getAttribute('data-material')).toBe(mode === 'dark' ? 'systemMaterialDark' : 'systemMaterialLight');
      const background = compositeFill(bar.getAttribute('data-fill')!, mode === 'dark' ? '#ffffff' : '#000000');
      expect(contrastRatio(palettes[mode].textPrimary, background)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it.each(['dark', 'light'] as const)('keeps offline cloud replies transparent over wallpaper in %s mode', async mode => {
  h.platform = 'android';
  h.mode = mode;
  const rich = '```cindy-ui\n{"version":1,"seq":1,"op":"create","id":"t","kind":"text","props":{"text":"hello"}}\n```';
  h.room.messages = [message(2, id(1), [{ type: 'text', text: 'hello' }]), message(3, id(1), [{ type: 'text', text: rich }])];
  for (const selected of ['custom', 'none'] as const) {
    h.selected = selected;
    await render();
    for (const selector of ['[data-kind="reply-text"]', '[data-testid="open-rich-video"]']) {
      const parent = container.querySelector(selector)!.parentElement!;
      const style = JSON.parse(parent.dataset.style!);
      const fill = Object.assign({}, ...[style].flat()).backgroundColor;
      expect(fill).toBeUndefined();
    }
  }
});

it('opens a cloud rich video in the existing media viewer and closes it', async () => {
  const text = '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'v', kind: 'video', props: { src: 'https://media.test/cloud.mp4' } }) + '\n```';
  h.room.messages = [message(2, id(1), [{ type: 'text', text }])];
  await render();
  act(() => (container.querySelector('[data-testid="open-rich-video"]') as HTMLButtonElement).click());
  expect(container.querySelector('video')?.src).toBe('https://media.test/cloud.mp4');
  act(() => (container.querySelector('[data-testid="shared-viewer"]') as HTMLButtonElement).click());
  expect(container.querySelector('video')).toBeNull();
});

it('shows the owner\'s and the companion\'s attachments under their messages, including messages without text', async () => {
  h.room.messages = [
    message(2, id(9), [{ type: 'text', text: 'please summarise' }, { type: 'media', mediaId: id(20), caption: 'notes.pdf' }]),
    message(3, id(1), [{ type: 'text', text: 'done' }, { type: 'media', mediaId: id(21), caption: 'chart.png' }, { type: 'media', mediaId: id(22), caption: 'report.docx' }]),
    message(4, id(1), [{ type: 'media', mediaId: id(23), caption: 'extra.zip' }]),
    message(5, id(9), [{ type: 'media', mediaId: id(24), caption: 'photo.jpg' }]),
    message(6, id(1), [{ type: 'text', text: 'plain' }]),
  ];
  await render();
  expect(h.strips.map(({ messageId, align, names }) => ({ messageId, align, names }))).toEqual([
    { messageId: id(2), align: 'right', names: ['notes.pdf'] },
    { messageId: id(3), align: 'left', names: ['chart.png', 'report.docx'] },
    { messageId: id(4), align: 'left', names: ['extra.zip'] },
    { messageId: id(5), align: 'right', names: ['photo.jpg'] },
  ]);
  expect(h.strips.every(strip => strip.resolve === h.room.media)).toBe(true);
  expect(h.strips.every(strip => strip.previewServerImages === false)).toBe(true);
  expect(container.querySelectorAll('[data-testid="cloudCompanion.message.user"]')).toHaveLength(2);
  expect(container.querySelectorAll('[data-testid="cloudCompanion.message.companion"]')).toHaveLength(3);
  expect([...container.querySelectorAll('p')].map(node => node.textContent)).toEqual(['please summarise', 'done', 'plain']);
});

it('caps the owner\'s bubble at 86% of a full-width column so long text wraps', async () => {
  h.room.messages = [message(2, id(9), [{ type: 'text', text: 'a long message '.repeat(20) }])];
  await render();
  const column = container.querySelector('[data-testid="cloudCompanion.message.user"] > div') as HTMLElement;
  const bubble = column.firstElementChild as HTMLElement;
  const style = (node: HTMLElement) => [JSON.parse(node.dataset.style!)].flat(2).reduce((all, part) => ({ ...all, ...(part || {}) }), {} as Record<string, unknown>);
  expect(style(bubble).maxWidth).toBe('86%');
  expect(style(column).maxWidth).toBeUndefined();
  expect(style(column).alignItems).toBe('flex-end');
});

it('hands back to the live chat once the main computer answers, unless opened from that chat', async () => {
  h.room.messages = [];
  const row = { key: 'k', host: { deviceId: 'mac', deviceName: 'Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'mia' }, display: { title: 'Mia' }, links: [], revision: '1' } };
  h.roster = { items: [row], online: false, pending: false };
  await render();
  expect(h.openTeammate).not.toHaveBeenCalled();

  h.roster = { items: [row], online: true, pending: false };
  await render();
  expect(h.openTeammate).toHaveBeenCalledTimes(1);
  expect(h.openTeammate).toHaveBeenCalledWith(row, { replace: true });

  act(() => root.unmount()); root = createRoot(container); h.openTeammate.mockReset();
  h.navState = { index: 1, routes: [{ name: 'resources/[collectionId]/[resourceId]', params: { resourceId: 'mia', deviceId: 'mac' } },
    { name: 'companions/cloud/[actorId]' }] };
  await render();
  expect(h.openTeammate).not.toHaveBeenCalled();
});


it.each(['drag end', 'momentum end', 'native scroll'] as const)(
  'keeps reading history after %s without mistaking a layout change for input', async (source) => {
    h.room.messages = [message(2, id(1), [{ type: 'text', text: 'latest' }])];
    await render();
    const timeline = h.timeline!;
    const event = (y: number, height = 1000) => ({ nativeEvent: {
      contentOffset: { x: 0, y }, contentSize: { width: 400, height },
      layoutMeasurement: { width: 400, height: 400 },
    } }) as Parameters<NonNullable<ScrollViewProps['onScroll']>>[0];

    timeline.onScroll?.(event(600));
    timeline.onScroll?.(event(600, 1200));
    timeline.onContentSizeChange?.(400, 1200);
    expect(h.scrollToEnd).toHaveBeenCalledOnce();
    h.scrollToEnd.mockClear();
    timeline.onScroll?.(event(800, 1200));
    h.room.before = 'older-page';

    if (source === 'drag end') {
      timeline.onScrollBeginDrag?.(event(800, 1200));
      timeline.onScrollEndDrag?.(event(80, 1200));
    } else if (source === 'momentum end') {
      timeline.onMomentumScrollBegin?.(event(800, 1200));
      timeline.onMomentumScrollEnd?.(event(80, 1200));
    } else {
      timeline.onScroll?.(event(80, 1200));
    }
    expect(h.room.loadOlder).toHaveBeenCalledOnce();
    timeline.onContentSizeChange?.(400, 1400);
    expect(h.scrollToEnd).not.toHaveBeenCalled();
  },
);

it.each(['', '另一台电脑'])('prefers the current directory name over saved home and picker names with route name "%s"', async deviceName => {
  const { remoteSessionStore } = await import('@/session/remoteSessionStore');
  remoteSessionStore.clear();
  h.homeDeviceNames.set('mac', 'Cached Mac Studio');
  h.readDeviceList.mockResolvedValue({ devices: [{ ...macMini, deviceId: 'mac', name: 'Picker Mac Studio' }] });
  const homeOfflineOptions = () => h.t.mock.calls.findLast(([key]) => key === 'devices.cloudCompanion.homeOffline')?.[1];
  try {
    h.t.mockClear();
    await act(async () => root.render(createElement(CloudCompanionScreen, {
      actorId: id(1), botId: 'mia', deviceId: 'mac', deviceName, title: 'Mia',
    })));
    expect(homeOfflineOptions()).toEqual({ device: 'Cached Mac Studio' });
    await tap('cloudCompanion.switch');
    expect(homeOfflineOptions()).toEqual({ device: 'Picker Mac Studio' });
    act(() => remoteSessionStore.setDeviceDirectory([
      { deviceId: 'mac', name: 'Company Mac Studio', online: false, isSelf: false },
    ], true));
    expect(homeOfflineOptions()).toEqual({ device: 'Company Mac Studio' });
  } finally {
    act(() => { remoteSessionStore.clear(); });
  }
});

it('deletes an offline companion directly from the banner with a single keepLocalProject toggle', async () => {
  h.deleteCompanion.mockClear();
  h.backToTaskList.mockClear();
  await render();
  const deleteTrigger = container.querySelector('[data-testid="cloudCompanion.delete"]') as HTMLButtonElement | null;
  expect(deleteTrigger).toBeTruthy();

  await act(async () => { deleteTrigger!.click(); });
  const sheet = container.querySelector('[data-testid="cloudCompanion.deleteSheet"]');
  expect(sheet).toBeTruthy();
  const toggle = sheet!.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
  expect(toggle?.checked).toBe(false);

  await act(async () => { toggle!.click(); });
  const confirmButton = sheet!.querySelector('button[data-tone="danger"]') as HTMLButtonElement | null;
  await act(async () => { confirmButton!.click(); });

  expect(h.deleteCompanion).toHaveBeenCalledWith(id(1), { keepLocalProject: true });
});

it('counts the cloud conversation as seen only while its history is on screen in the foreground', async () => {
  const seen = () => h.conversationVisible.at(-1);
  h.room.status = 'loading';
  await render();
  expect(seen()).toBe(false);
  h.room.status = 'error';
  await render();
  expect(seen()).toBe(false);
  h.room.status = 'ready';
  await render();
  expect(seen()).toBe(false);

  h.room.messages = [savedHistory];
  await render();
  expect(seen()).toBe(true);
  await setScreenVisible('background', false);
  expect(seen()).toBe(false);
  await setScreenVisible('background', true);
  expect(seen()).toBe(true);
  await setScreenVisible('blur', false);
  expect(seen()).toBe(false);
});

it('counts the cloud conversation as seen on the computer the companion currently lives on', async () => {
  h.room.messages = [savedHistory];
  await render();
  expect(h.conversationHomes.at(-1)).toBe('mac');
  h.actors = [{ id: id(1), name: 'Mia', avatar: null, homeDeviceId: 'mac-mini' }];
  await render();
  expect(h.conversationHomes.at(-1)).toBe('mac-mini');
});

it('shows a lightweight connecting state during the sync window instead of flashing offline switch chrome, then reveals offline actions or hands back seamlessly', async () => {
  h.room.status = 'loading';
  h.room.messages = [];
  h.roster = { items: [], online: false, pending: true };
  await render();
  expect(byTestId('cloudCompanion.header.connecting')).not.toBeNull();
  expect(byTestId('cloudCompanion.header.presence')).toBeNull();
  expect(byTestId('cloudCompanion.banner')).toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).toBeNull();
  expect(byTestId('cloudCompanion.connecting')).not.toBeNull();

  h.room.status = 'error';
  await render();
  expect(byTestId('cloudCompanion.loadFailed')).toBeNull();
  expect(byTestId('cloudCompanion.connecting')).not.toBeNull();

  h.room.status = 'ready';
  h.room.messages = [savedHistory];
  await render();
  expect(container.textContent).toContain('Saved conversation');
  expect(byTestId('cloudCompanion.header.connecting')).not.toBeNull();
  expect(byTestId('cloudCompanion.banner')).toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).toBeNull();

  h.roster = { items: [], online: false, pending: false };
  await render();
  expect(byTestId('cloudCompanion.header.connecting')).toBeNull();
  expect(byTestId('cloudCompanion.header.presence')).not.toBeNull();
  expect(byTestId('cloudCompanion.banner')).not.toBeNull();
  expect(byTestId('cloudCompanion.delete')).not.toBeNull();
  expect(byTestId('cloudCompanion.switch')).not.toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).not.toBeNull();
});

it('keeps offline chrome hidden while handing back seamlessly when the host connects in the pending window', async () => {
  const row = { key: 'k', host: { deviceId: 'mac', deviceName: 'Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'mia' }, display: { title: 'Mia' }, links: [], revision: '1' } };
  h.room.status = 'loading';
  h.roster = { items: [], online: false, pending: true };
  await render();
  expect(byTestId('cloudCompanion.banner')).toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).toBeNull();

  h.roster = { items: [row], online: true, pending: false };
  await render();
  expect(h.openTeammate).toHaveBeenCalledExactlyOnceWith(row, { replace: true });
  expect(byTestId('cloudCompanion.banner')).toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).toBeNull();

  await render();
  expect(byTestId('cloudCompanion.banner')).toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).toBeNull();
});

it('shows offline switch controls immediately when opened explicitly from an existing companion chat', async () => {
  h.navState = {
    index: 1,
    routes: [
      { name: 'sessions/[sessionId]', params: { resourceId: 'mia', deviceId: 'mac' } },
      { name: 'companions/cloud/[actorId]' },
    ],
  };
  h.roster = { items: [], online: false, pending: true };
  await render();
  expect(byTestId('cloudCompanion.banner')).not.toBeNull();
  expect(byTestId('cloudCompanion.switch')).not.toBeNull();
  expect(byTestId('cloudCompanion.delete')).not.toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).not.toBeNull();
  expect(h.openTeammate).not.toHaveBeenCalled();

  act(() => root.unmount());
  root = createRoot(container);
  h.navState = {
    index: 1,
    routes: [
      { name: 'sessions/[sessionId]', params: { sessionId: 'restored-sess', deviceId: 'mac' } },
      { name: 'companions/cloud/[actorId]' },
    ],
  };
  const row = { key: 'k', host: { deviceId: 'mac', deviceName: 'Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'mia' }, display: { title: 'Mia' }, links: [], revision: '1' } };
  h.roster = { items: [row], online: true, pending: true };
  await act(async () => root.render(createElement(CloudCompanionScreen, {
    actorId: id(1), botId: 'mia', deviceId: 'mac', deviceName: 'Mac', title: 'Mia', explicitSwitch: true,
  })));
  expect(byTestId('cloudCompanion.banner')).not.toBeNull();
  expect(byTestId('cloudCompanion.switch')).not.toBeNull();
  expect(byTestId('cloudCompanion.delete')).not.toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).not.toBeNull();
  expect(h.openTeammate).not.toHaveBeenCalled();
});

it('restores actionable offline chrome without retrying in a loop if automatic handback fails, then retries after a reconnect', async () => {
  const row = { key: 'k', host: { deviceId: 'mac', deviceName: 'Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'mia' }, display: { title: 'Mia' }, links: [], revision: '1' } };
  h.room.status = 'ready';
  h.room.messages = [savedHistory];
  h.roster = { items: [], online: false, pending: true };
  await render();
  expect(byTestId('cloudCompanion.banner')).toBeNull();

  h.openTeammate.mockRejectedValueOnce(new Error('select teammate failed'));
  h.roster = { items: [row], online: true, pending: false };
  await render();
  expect(h.openTeammate).toHaveBeenCalledTimes(1);
  expect(byTestId('cloudCompanion.banner')).not.toBeNull();
  expect(byTestId('cloudCompanion.delete')).not.toBeNull();
  expect(byTestId('cloudCompanion.switch')).not.toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).not.toBeNull();

  await render();
  expect(h.openTeammate).toHaveBeenCalledTimes(1);

  h.roster = { items: [], online: false, pending: false };
  await render();
  expect(byTestId('cloudCompanion.banner')).not.toBeNull();
  expect(byTestId('cloudCompanion.delete')).not.toBeNull();
  expect(byTestId('cloudCompanion.switch')).not.toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).not.toBeNull();

  h.openTeammate.mockResolvedValueOnce(undefined);
  h.roster = { items: [row], online: true, pending: false };
  await render();
  expect(h.openTeammate).toHaveBeenCalledTimes(2);
  expect(byTestId('cloudCompanion.banner')).toBeNull();
  expect(byTestId('cloudCompanion.composerHint')).toBeNull();
});
