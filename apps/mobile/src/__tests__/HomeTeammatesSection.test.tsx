// @vitest-environment jsdom
import { act, createContext, createElement as el, memo, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const selection = createContext<'none' | 'custom'>('none');
const h = vi.hoisted(() => ({ ready: true, upsert: vi.fn(), mode: 'dark' as 'dark' | 'light', selected: 'none' as 'none' | 'custom', cloudRefresh: vi.fn(async () => {}), cloudError: null as string | null, push: vi.fn(),
  openTeammate: vi.fn(async (_row: unknown, options?: { onOpened?: () => void }) => { options?.onOpened?.(); }),
  setTeammatesCollapsed: vi.fn(async (_collapsed: boolean) => {}),
  press: vi.fn(), listHiddenGroups: vi.fn(), restoreHiddenGroup: vi.fn(),
  owner: 'owner', chatEnabled: true,
  invoke: vi.fn(async () => ({ effects: [], pinned: true, pinnedAt: 9_000 })),
  openLink: vi.fn(async () => {}),
  alert: vi.fn(),
  disk: new Map<string, string>(),
  cloudActor: null as null | { id: string }, createOptions: null as any, collapsed: false, showAvatars: true, unread: false,
  cachedBot: null as import('@cindy/device-link').RemoteCollectionItem | null,
  sessions: [] as import('@/session/types').RemoteSession[],
  sessionDevices: new Map<string, string>(),
  cacheRevision: 0, cacheListeners: new Set<() => void>(), unreadIds: new Set<string>(),
  stripRenders: [] as string[], avatarRenders: [] as string[], sectionRenders: [] as string[], identityReads: 0 }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: vi.fn(async (key: string) => h.disk.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { h.disk.set(key, value); }),
  removeItem: vi.fn(async (key: string) => { h.disk.delete(key); }),
} }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke, openLink: h.openLink }) }));
const visibility = vi.hoisted(() => ({ isActive: () => true, onResume: () => () => {} }));
vi.mock('@/session/remoteSessionStore', () => ({ useRemoteSessionStoreVisibility: () => visibility, remoteSessionStore: { subscribe: () => () => {}, subscribeHomeStatus: () => () => {}, getPendingInteractions: () => [], getSessionLiveActivity: () => null, upsertDeviceSession: h.upsert, getSessions: () => h.sessions, getSessionDeviceId: (id: string) => h.sessionDevices.get(id) } }));
vi.mock('@/session/SessionRightSpinner', () => ({ SessionRightSpinner: ({ testID }: any) => el('i', { 'data-testid': testID }) }));
vi.mock('react-native-reanimated', async () => (await import('./homeRowFixture')).rowReanimatedModule(({ testID }: any) => el('i', { 'data-testid': testID })));
vi.mock('@/platform/gestureHandler', async () => (await import('./homeRowFixture')).rowGestureModule);
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Alert: { alert: (...args: unknown[]) => h.alert(...args) },
  View: ({ children, testID, style }: any) => {
    const flat = Object.assign({}, ...[style].flat(Infinity));
    return el('div', {
      'data-testid': testID,
      'data-fill': flat.backgroundColor,
      'data-border': flat.borderColor,
      'data-border-width': flat.borderWidth,
      'data-inset': flat.inset,
      'data-height': flat.height,
      'data-right': flat.right,
      'data-bottom': flat.bottom,
      'data-padding-x': flat.paddingHorizontal,
    }, children);
  },
  ScrollView: ({ children, testID, onLayout, onContentSizeChange }: any) => el('div', {
    'data-testid': testID,
    ref: (element: HTMLDivElement | null) => {
      if (element) Object.assign(element, { onLayout, onContentSizeChange });
    },
  }, children),
  Pressable: ({ children, testID, disabled, onPress, onLongPress, accessibilityLabel, style }: any) => {
    if (testID?.startsWith('home.teammatesStrip.bot.')) h.stripRenders.push(testID);
    if (testID === 'home.teammatesHeader') h.sectionRenders.push(testID);
    return el('button', {
      'data-testid': testID,
      disabled,
      onClick: onPress,
      onContextMenu: onLongPress ? (event: MouseEvent) => { event.preventDefault(); onLongPress(); } : undefined,
      'aria-label': accessibilityLabel,
      'data-fill': Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style].flat(Infinity)).backgroundColor,
    }, children);
  },
  ActivityIndicator: () => el('i', { 'data-testid': 'spinner' }),
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  Keyboard: { dismiss: () => {} },
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
}));
vi.mock('@/platform/chrome/NativePullDownMenu', () => ({
  usesNativePullDownMenu: () => false,
  NativePullDownMenu: ({ children }: any) => children,
}));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({
  AnchoredPullDownMenu: ({ children, actions, open, onOpenChange, onAction, testID }: any) => el('div', { 'data-testid': testID },
    children,
    open ? el('div', { 'data-testid': `${testID}.menu` }, actions.map((action: any) => el('button', {
      key: action.id,
      'data-testid': `${testID}.menu.item.${action.id}`,
      onClick: () => { onOpenChange?.(false); onAction(action.id); },
    }, action.title))) : null),
}));
vi.mock('expo-router/react-navigation', () => ({
  NavigationContext: createContext(null), NavigationRouteContext: createContext(null), useIsFocused: () => true,
}));
vi.mock('expo-router', () => ({ useFocusEffect: () => {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('lucide-react-native', () => ({
  AlertCircle: () => null, Check: () => null, ChevronDown: () => null, ChevronRight: () => null, ChevronUp: () => null,
  Circle: () => null, CircleCheck: () => null, CircleUserRound: () => null, Clock: () => null, LayoutList: () => null,
  MessageCircleQuestion: () => null, Eye: () => null, Link2: () => null, Pin: () => null, PinOff: () => null, Plus: () => null, RefreshCw: () => null, UserPlus: () => null, UsersRound: () => null,
}));
vi.mock('@/chat/useChatServer', () => ({
  useChatClient: () => ({ owner: h.owner, enabled: h.chatEnabled, current: () => true,
    client: { listHiddenGroups: h.listHiddenGroups, restoreHiddenGroup: h.restoreHiddenGroup } }),
}));
vi.mock('@/chat/chatInviteIntent', () => ({ openManualChatInvite: vi.fn() }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'owner' } }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children) }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: ({ name, avatar }: any) => {
  h.avatarRenders.push(name);
  return el('i', { 'data-testid': `avatar.${name}` }, avatar?.value);
} }));
vi.mock('@/chat/cloudCompanion', () => ({ CLOUD_ROW_REVISION: 'cloud', cloudActorForRow: () => h.cloudActor, cloudCompanionRows: (items: unknown) => items }));
vi.mock('@/session/teammateNavigation', async () => {
  const actual = await vi.importActual<typeof import('@/session/teammateNavigation')>('@/session/teammateNavigation');
  return { ...actual, cloudCompanionRoute: () => '/cloud-chat' };
});
vi.mock('@/session/botGroupNavigation', () => ({ botGroupRoute: () => '/group-chat' }));
vi.mock('@/chat/useCloudCompanion', () => ({ useCloudCompanionHome: () => ({ supported: true, actors: [], deviceNames: {}, error: h.cloudError, refresh: h.cloudRefresh }) }));
vi.mock('@/device-link/remoteResourceCache', () => ({
  cachedBotItem: () => h.cachedBot,
  isRemoteResourceUnread: (_owner: string, _device: string, id: string) => h.unread || h.unreadIds.has(id),
  remoteResourceCacheRevision: () => h.cacheRevision,
  subscribeRemoteResourceCache: (listener: () => void) => { h.cacheListeners.add(listener); return () => { h.cacheListeners.delete(listener); }; },
}));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => h.push, useNavigationReady: () => () => h.ready }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useThemedStyles: (factory: (value: typeof tokens.lightColors) => unknown) => factory(tokens.palettes[h.mode]), useTheme: () => ({ colors: tokens.palettes[h.mode], mode: h.mode }) };
});
vi.mock('@/theme/wallpaper', async importOriginal => ({ ...await importOriginal<typeof import('@/theme/wallpaper')>(),
  useWallpaper: () => ({ selected: useContext(selection), appearance: { visibility: 100, blur: 0 } }) }));
vi.mock('@/session/BotGroupAvatars', () => ({ BotGroupDuoAvatar: () => null,
  useBotGroupIdentities: () => { h.identityReads++; return () => ({}); } }));
vi.mock('@/session/BotGroupList', () => ({ OFFLINE_AVATAR_OPACITY: 0.45 }));
vi.mock('@/session/CompanionListRow', () => ({ COMPANION_ROW_AVATAR_SIZE: 44, COMPANION_ROW_DOT_SIZE: 10 }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: () => null }));
vi.mock('@/session/HomeRosterContext', () => ({ useHomeRoster: () => null }));
vi.mock('@/session/HomeListVisuals', () => ({ homeListStyles: () => ({}), SESSION_ROW_LONG_PRESS_MS: 400 }));
vi.mock('@/session/SwipeableSectionHeader', () => ({
  SwipeableSectionHeader: ({ children, enabled = true, registry, onOptions, actionTestID }: any) => el('div', null,
    children,
    enabled && registry ? el('button', { 'data-testid': actionTestID, onClick: onOptions }, 'options') : null,
  ),
}));
vi.mock('@/session/HomeSectionOptionsSheet', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    HomeSectionOptionsSheet: ({ visible, sections, testID, onClose, onClosed }: any) => {
      const wasVisible = useRef(visible);
      useEffect(() => {
        if (wasVisible.current && !visible) onClosed?.();
        wasVisible.current = visible;
      }, [visible, onClosed]);
      if (!visible) return null;
      return el('div', { 'data-testid': testID }, [
        el('button', { key: '__close', 'data-testid': `${testID}.close`, onClick: onClose }, 'close'),
        ...sections.flatMap((section: any) =>
          section.items.map((item: any) => el('button', {
            key: item.id,
            'data-testid': item.testID,
            'data-sf-symbol': item.sfSymbol,
            'aria-label': [item.title, item.subtitle].filter(Boolean).join(', '),
            'aria-selected': item.selected,
            disabled: item.disabled,
            onClick: item.onPress,
          }, item.title))),
      ]);
    },
  };
});
vi.mock('@/session/listDisclosureTransition', () => ({
  DisclosureItem: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
  useDisclosurePrepare: () => () => {},
}));
vi.mock('@/session/TeammateCreateController', () => ({ useTeammateCreateController: (options: any) => {
  h.createOptions = options;
  return {
    renderTrigger: (trigger: unknown) => trigger,
    press: h.press,
    label: 'create',
    botLabel: 'devices.companions.createTeammate',
    groupLabel: 'groupChat.create.title',
    orderedTargets: options.targets ?? [],
    orderedGroupTargets: options.groupTargets ?? [],
    sheets: null,
  };
} }));
vi.mock('@/session/TeammateList', async () => {
  const { PendingOpenFill } = await import('@/session/PendingOpenFill');
  const { hostTeammatePinState } = await vi.importActual<typeof import('@/session/teammateNavigation')>('@/session/teammateNavigation');
  return {
    useTeammateEntries: (items: any[], groups: any[] = [], query = '', pinOf?: (entry: any) => { pinned: boolean; pinnedAt: number }) => {
      const resolvePin = pinOf ?? ((entry: any) => (entry.kind === 'bot' ? hostTeammatePinState(entry.row) : { pinned: false, pinnedAt: 0 }));
      return [...items.map(row => ({ kind: 'bot', row })), ...groups.map(row => ({ kind: 'group', row }))]
        .filter(entry => entry.row.item.display.title.includes(query))
        .sort((a, b) => {
          const ap = resolvePin(a);
          const bp = resolvePin(b);
          const pinDiff = Number(bp.pinned) - Number(ap.pinned);
          if (pinDiff !== 0) return pinDiff;
          if (ap.pinned && bp.pinned && bp.pinnedAt !== ap.pinnedAt) return bp.pinnedAt - ap.pinnedAt;
          return (b.row.item.display.timestamp ?? 0) - (a.row.item.display.timestamp ?? 0);
        });
    },
    useTeammateRowRenderer: (options: any) => (entry: any) => {
      const pinned = Boolean(options.isPinned?.(entry));
      const canPin = options.canPin ? options.canPin(entry) : true;
      return el('div', { key: `${entry.kind}:${entry.row.key}`, 'data-testid': `entry.${entry.kind}.${entry.row.item.ref.id}`, 'data-pinned': String(pinned) },
        el('button', {
          'data-testid': `row.${entry.kind}`,
          onClick: () => entry.kind === 'bot' ? options.onSelect(entry.row) : options.groups.onSelect(entry.row),
        }, entry.row.item.display.title),
        entry.kind === 'bot' ? el('button', {
          'data-testid': `topic.${entry.row.item.ref.id}`,
          onClick: () => options.threads.onOpen(entry.row, { id: 'topic' }, { sessionId: 'topic', rootSessionId: 'dm', rootClientId: 'm1' }),
        }, el(PendingOpenFill, { kind: 'task', id: 'topic', deviceId: entry.row.host.deviceId })) : null,
        canPin && options.onTogglePin ? el('button', {
          'data-testid': `swipePin.${entry.kind}.${entry.row.item.ref.id}`,
          onClick: () => options.onTogglePin(entry),
        }, pinned ? 'unpin' : 'pin') : null);
    },
  };
});
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({
  owner: h.owner, teammatesCollapsed: h.collapsed, showCollapsedTeammateAvatars: h.showAvatars, lastTeammate: null,
  setTeammatesCollapsed: h.setTeammatesCollapsed, openTeammate: h.openTeammate, openCreatedTeammate: async () => {} }) }));
import AsyncStorage from '@react-native-async-storage/async-storage';
import { wallpaperRaisedFill, wallpaperReadingFill } from '@/theme/wallpaper';
import { palettes } from '@/theme/tokens';
import { HomeActiveSelectionProvider } from '@/session/HomeActiveSelectionContext';
import { HomeTeammatesSection } from '../session/HomeTeammatesSection';
import { cancelWaitingOpen, PENDING_OPEN_FALLBACK_MS } from '../session/pendingOpen';
import { groupHomeTeammateTasks, useStableTeammateTaskGrouping, type MobileHomeTeammateTasksGrouping } from '../session/teammateWorkspaceTasks';
import { __testing as pinStoreTesting, botPinFallbackKey, setMobileBotGroupPinned, unpinMobileBotGroup } from '../session/teammatePinStore';
import { resetMobilePartnerTaskDoneAckForTests } from '../session/partnerTaskDoneAckStore';
import { resetPartnerConversationVisitsForTests, usePartnerConversationVisit } from '../session/partnerConversationVisits';
import { getHomeViewSession } from '../session/homeViewSession';
import { CONNECTION_NOTICE_DELAY_MS } from '../components/connectionNoticeDelay';

const item = { key: 'host:bot', host: { deviceId: 'host', deviceName: 'Mac' }, item: {
  ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, revision: '1', links: [], display: { title: 'Mimi' } } };
const roster = { items: [item], replyEpochs: new WeakMap(), createTargets: [], groupTargets: [], loading: false, refreshing: false, error: 'LIST_FAILED' as string | null,
  isOnline: () => true, connectionState: undefined, refresh: vi.fn(async () => {}) };
const groups = { items: [] as any[], supported: true, refreshing: false, error: null, isOnline: () => true, refresh: vi.fn(async () => {}) };
let root: Root; let node: HTMLDivElement;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); node = document.createElement('div'); root = createRoot(node); vi.clearAllMocks(); h.disk.clear(); pinStoreTesting.reset(); resetMobilePartnerTaskDoneAckForTests(); resetPartnerConversationVisitsForTests(); h.cloudActor = null; vi.useFakeTimers(); vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { run(0); return 1; }); h.ready = true; roster.error = 'LIST_FAILED'; roster.isOnline = () => true; roster.items = [item]; h.selected = 'none'; h.collapsed = false; h.showAvatars = true; h.unread = false; groups.items = [];
  h.openTeammate.mockReset().mockImplementation(async (_row, options) => { options?.onOpened?.(); });
  h.push.mockReset().mockImplementation((_href: unknown, onAccepted?: () => void) => { onAccepted?.(); });
  h.owner = 'owner'; h.chatEnabled = true;
  h.invoke.mockResolvedValue({ effects: [], pinned: true, pinnedAt: 9_000 });
  h.cacheRevision = 0; h.unreadIds.clear(); h.stripRenders = []; h.avatarRenders = []; h.sectionRenders = []; h.identityReads = 0;
  h.cloudError = null; getHomeViewSession().write('teammatesShowAll', false);
});
const endOpen = () => { cancelWaitingOpen(); vi.advanceTimersByTime(PENDING_OPEN_FALLBACK_MS); };
const tapped = (kind: 'companion' | 'group', id = 'bot') => expect.objectContaining({ target: { kind, id, deviceId: 'host' } });
afterEach(async () => { await act(async () => root.unmount()); endOpen(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const render = (refreshKey: number, overrides: Partial<Parameters<typeof HomeTeammatesSection>[0]> = {}) => act(async () => root.render(el(selection.Provider, { value: h.selected }, el(HomeTeammatesSection, {
  context: { navigation: null, route: null, shared: { roster, groups } } as any, active: true, refreshKey,
  visible: true, query: '', showCollapsedAvatars: h.showAvatars, showFooter: false, runDisclosure: (apply: () => void) => apply(), prepareDisclosure: () => {},
  ...overrides,
}))));
const byId = (id: string) => node.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const MemoizedHomeTeammatesSection = memo(HomeTeammatesSection);
const GroupedHomeTeammatesSection = ({ grouping, ...props }: { grouping: MobileHomeTeammateTasksGrouping } &
  Omit<Parameters<typeof HomeTeammatesSection>[0], 'activeTasksByTeammate' | 'activeTasksByGroup'>) => {
  const stable = useStableTeammateTaskGrouping(grouping);
  return el(MemoizedHomeTeammatesSection, { ...props, activeTasksByTeammate: stable.byTeammateKey, activeTasksByGroup: stable.byGroupId });
};

it.each(['light', 'dark'] as const)('backs only the home header and occupied icon cells in %s mode', async mode => {
  h.mode = mode;
  for (const selected of ['custom', 'none'] as const) {
    h.selected = selected;
    await render(0, { viewMode: 'icons' });
    const fill = selected === 'none' ? null : wallpaperReadingFill(palettes[mode].surface, mode, { visibility: 100, blur: 0 });
    expect(byId('home.teammatesHeader')!.getAttribute('data-fill')).toBe(fill ?? 'transparent');
    const strip = byId('home.teammatesStrip')!;
    expect(strip.querySelector('button')!.getAttribute('data-fill')).toBe(fill);
    expect(strip.closest('[data-fill]')).toBeNull();
  }
});

it('keeps cached teammates and clean header chrome, exposing retry inside header options on failure', async () => {
  await render(0);
  expect(node.textContent).toContain('Mimi');
  expect(byId('home.teammatesRetry')).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(CONNECTION_NOTICE_DELAY_MS));
  expect(byId('home.teammatesError')).toBeNull();
  expect(byId('home.teammatesRetry')).toBeNull();
  await act(async () => byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(byId('home.teammatesOptions.retry')?.getAttribute('aria-label')).toContain('devices.companions.stale');
  h.cloudRefresh.mockClear();
  await act(async () => byId('home.teammatesOptions.retry')!.click());
  expect(roster.refresh).toHaveBeenCalledTimes(1);
  expect(groups.refresh).not.toHaveBeenCalled();
  expect(h.cloudRefresh).not.toHaveBeenCalled();
  roster.error = null;
  await render(0);
  await act(async () => byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(byId('home.teammatesOptions.retry')).toBeNull();
});

it('never flashes a recovered background error', async () => {
  await render(0);
  await act(async () => vi.advanceTimersByTimeAsync(CONNECTION_NOTICE_DELAY_MS - 1));
  roster.error = null;
  await render(0);
  await act(async () => vi.advanceTimersByTimeAsync(CONNECTION_NOTICE_DELAY_MS));
  expect(byId('home.teammatesRetry')).toBeNull();
  expect(byId('home.teammatesError')).toBeNull();
  expect(node.textContent).toContain('Mimi');
});

it('re-reads cloud companions on each manual home refresh', async () => {
  await render(0);
  h.cloudRefresh.mockClear();
  await render(1);
  expect(h.cloudRefresh).toHaveBeenCalledTimes(1);
});

it('exposes one create action on the header and keeps it out of section options', async () => {
  await render(0, {
    context: { navigation: null, route: null, shared: {
      roster: { ...roster, createTargets: [item.host] }, groups,
    } } } as any);
  expect(byId('home.teammatesCreate')).not.toBeNull();
  await act(async () => byId('home.teammatesCreate')!.click());
  expect(h.press).toHaveBeenCalledTimes(1);
  await act(async () => byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(byId('home.teammatesOptions.createBot.host')).toBeNull();
});

it('shows minimal-ink numeric badges on collapsed group avatars with 99+ cap, muted dots, and header aggregate in header-only mode', async () => {
  h.mode = 'light';
  h.collapsed = true; h.showAvatars = true;
  const group: any = { ...item, key: 'host:group', notificationMode: 'all', chatUnread: { count: 3, mentioned: false, threadCount: 1, threadMentioned: false },
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'group' }, display: { title: 'Team' } } };
  const mentionsQuiet: any = { ...item, key: 'host:group-mentions', notificationMode: 'mentions', chatUnread: { count: 4, mentioned: false, threadCount: 0, threadMentioned: false },
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'group-mentions' }, display: { title: 'Quiet' } } };
  const muted: any = { ...item, key: 'host:group-none', notificationMode: 'none', chatUnread: { count: 5, mentioned: true, threadCount: 0, threadMentioned: false },
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'group-none' }, display: { title: 'Muted' } } };
  groups.items = [group, mentionsQuiet, muted];
  const onChangeViewMode = vi.fn();
  await render(0, { onChangeViewMode });
  const cell = () => byId('home.teammatesStrip.group.host.group');
  const ordinaryBadge = cell()?.querySelector('[data-testid="teammate.unreadCount"]');
  expect(ordinaryBadge?.textContent).toBe('1');
  expect(ordinaryBadge?.getAttribute('data-height')).toBe('16');
  expect(ordinaryBadge?.getAttribute('data-right')).toBe('-2');
  expect(ordinaryBadge?.getAttribute('data-bottom')).toBe('-2');
  expect(ordinaryBadge?.getAttribute('data-padding-x')).toBe('0');
  expect(ordinaryBadge?.firstElementChild?.getAttribute('data-inset')).toBe('0.75');
  expect(ordinaryBadge?.firstElementChild?.nextElementSibling?.getAttribute('data-border-width')).toBe('1.5');
  expect(ordinaryBadge?.querySelector('[data-fill]')?.getAttribute('data-fill')).toBe(palettes.light.botAvatarUnreadPillFallback);
  expect(ordinaryBadge?.querySelector('[data-border]')?.getAttribute('data-border')).toBe(palettes.light.surface);
  expect(byId('home.teammatesStrip.group.host.group-mentions')?.querySelector('[data-testid="teammate.status.mutedUnread"]')).toBeNull();
  expect(byId('home.teammatesStrip.group.host.group-none')?.querySelector('[data-testid="teammate.unreadCount"]')).toBeNull();
  expect(byId('home.teammatesStrip.group.host.group-none')?.querySelector('[data-testid="teammate.status.mutedUnread"]')).toBeNull();
  expect(byId('home.teammatesAttention')).toBeNull();
  expect(byId('home.teammatesHeaderUnread')).toBeNull();

  h.unread = true;
  await render(0, { onChangeViewMode });
  expect(cell()?.querySelector('[data-testid="teammate.unreadCount"]')?.textContent).toBe('3');
  const mutedDot = byId('home.teammatesStrip.group.host.group-mentions')?.querySelector('[data-testid="teammate.status.mutedUnread"]');
  expect(mutedDot).not.toBeNull();
  expect(mutedDot?.querySelector('[data-fill]')?.getAttribute('data-fill')).toBe(palettes.light.botAvatarUnreadPillFallback);
  expect(mutedDot?.querySelector('[data-border]')?.getAttribute('data-border')).toBe(palettes.light.surface);
  expect(byId('home.teammatesHeaderUnread')).toBeNull();

  group.chatUnread = { count: 12, mentioned: false, threadCount: 0, threadMentioned: false };
  await render(0, { onChangeViewMode });
  const doubleBadge = cell()?.querySelector('[data-testid="teammate.unreadCount"]');
  expect(doubleBadge?.textContent).toBe('12');
  expect(doubleBadge?.getAttribute('data-padding-x')).toBe('5');

  group.chatUnread = { count: 120, mentioned: false, threadCount: 0, threadMentioned: false };
  await render(0, { onChangeViewMode });
  const overflowBadge = cell()?.querySelector('[data-testid="teammate.unreadCount"]');
  expect(overflowBadge?.textContent).toBe('99+');
  expect(overflowBadge?.getAttribute('data-padding-x')).toBe('4.5');

  group.chatUnread = { count: 0, mentioned: false, threadCount: 0, threadMentioned: false };
  await render(0, { onChangeViewMode });
  expect(cell()?.querySelector('[data-testid="teammate.unreadCount"]')).toBeNull();
  expect(byId('home.teammatesHeaderUnread')).toBeNull();

  group.chatUnread = { count: 2, mentioned: true, threadCount: 0, threadMentioned: false };
  await render(0, { onChangeViewMode });
  const mentionBadge = cell()?.querySelector('[data-testid="teammate.unreadCount.mentioned"]');
  expect(mentionBadge?.textContent).toBe('2');
  expect(mentionBadge?.querySelector('[data-fill]')?.getAttribute('data-fill')).toBe(palettes.light.botUnread);
  expect(byId('home.teammatesHeaderUnread')).toBeNull();
  expect(byId('home.teammatesAttention')?.getAttribute('data-fill')).toBe(palettes.light.botUnread);

  group.chatUnread = { count: 2, mentioned: false, threadCount: 0, threadMentioned: false };
  h.showAvatars = false;
  await render(0, { viewMode: 'list', onChangeViewMode });
  expect(byId('home.teammatesHeaderUnread')?.textContent).toBe('2');
  await act(async () => byId('home.teammatesHeaderUnread')!.click());
  expect(h.setTeammatesCollapsed).toHaveBeenCalledWith(false);
});

it('opens all rows from an overflowing strip and clears the summary once the offscreen group is read', async () => {
  h.collapsed = true;
  roster.items = Array.from({ length: 8 }, (_, index) => ({
    ...item, key: `host:bot${index}`,
    item: { ...item.item, ref: { ...item.item.ref, id: `bot${index}` }, display: { title: `Bot ${index}`, timestamp: 100 } },
  }));
  const group = {
    ...item, key: 'host:last',
    chatUnread: { count: 3, mentioned: false, threadCount: 3, threadMentioned: false },
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'last' }, display: { title: 'Last', timestamp: 1 } },
  };
  groups.items = [group];
  await render(0);
  const measure = async (width: number) => {
    const strip = byId('home.teammatesStrip') as HTMLElement & {
      onLayout(event: { nativeEvent: { layout: { width: number } } }): void;
      onContentSizeChange(width: number, height: number): void;
    };
    await act(async () => {
      strip.onLayout({ nativeEvent: { layout: { width } } });
      strip.onContentSizeChange(528, 72);
    });
  };
  await measure(375);
  expect(byId('home.teammatesHeaderUnread')?.textContent).toBe('3');
  await measure(600);
  expect(byId('home.teammatesHeaderUnread')).toBeNull();
  await measure(375);
  await act(async () => byId('home.teammatesHeaderUnread')!.click());
  expect(byId('entry.group.last')).not.toBeNull();
  await act(async () => byId('home.teammatesHeader')!.click());
  await measure(375);
  expect(byId('home.teammatesHeaderUnread')?.textContent).toBe('3');
  group.chatUnread = { ...group.chatUnread, count: 0, threadCount: 0 };
  await render(1);
  expect(byId('home.teammatesHeaderUnread')).toBeNull();
  expect(byId('home.teammatesStrip.group.host.last')?.querySelector('[data-testid="teammate.unreadCount"]')).toBeNull();
});

it.each(['cloud', 'group', 'created-group'] as const)('defers the %s route until the drawer closes', async kind => {
  let routeAfterClose: (() => void) | undefined;
  const bot = { ...item, item: { ...item.item, revision: 'cloud' } };
  const group = { ...item, key: 'host:group', item: { ...item.item, ref: { ...item.item.ref, id: 'group' } } };
  h.cloudActor = { id: 'actor' };
  await render(0, { push: href => { routeAfterClose = () => h.push(href); },
    context: { navigation: null, route: null, shared: { roster: { ...roster, items: [bot] }, groups: { ...groups, items: [group] } } } as any });
  await act(async () => {
    if (kind === 'created-group') h.createOptions.onGroupCreated(item.host, 'group');
    else byId(`row.${kind === 'cloud' ? 'bot' : 'group'}`)!.click();
  });
  expect(h.push).not.toHaveBeenCalled();
  routeAfterClose?.();
  expect(h.push).toHaveBeenCalledExactlyOnceWith(kind === 'cloud' ? '/cloud-chat' : '/group-chat');
});

it('opens the cloud screen for a cached cloud companion whose computer is offline', async () => {
  h.cloudActor = { id: 'actor' };
  await render(0, { context: { navigation: null, route: null, shared: { roster: { ...roster, isOnline: () => false }, groups } } as any });
  await act(async () => byId('row.bot')!.click());
  expect(h.push).toHaveBeenCalledExactlyOnceWith('/cloud-chat');
  expect(h.openTeammate).not.toHaveBeenCalled();
});

it('opens the cached live chat while a known session host is reconnecting instead of flashing the cloud offline screen', async () => {
  h.cloudActor = { id: 'actor' };
  const cachedWithSession = {
    ...item,
    item: {
      ...item.item,
      links: [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: 'sess-cached' } }],
    },
  };
  await render(0, {
    context: {
      navigation: null,
      route: null,
      shared: {
        roster: { ...roster, items: [cachedWithSession], isOnline: () => false, isHostPending: () => true },
        groups,
      },
    } as any,
  });
  await act(async () => byId('row.bot')!.click());
  expect(h.openTeammate).toHaveBeenCalledExactlyOnceWith(cachedWithSession, { watchForOffline: true, onOpened: undefined, request: tapped('companion') });
  expect(h.push).not.toHaveBeenCalled();

  await act(async () => endOpen());
  h.openTeammate.mockClear();
  h.cloudActor = null;
  await render(0, {
    context: {
      navigation: null,
      route: null,
      shared: {
        roster: { ...roster, items: [cachedWithSession], isOnline: () => false, isHostPending: () => false },
        groups,
      },
    } as any,
  });
  await act(async () => byId('row.bot')!.click());
  expect(h.openTeammate).toHaveBeenCalledExactlyOnceWith(cachedWithSession, { watchForOffline: true, onOpened: undefined, request: tapped('companion') });
  expect(h.push).not.toHaveBeenCalled();

  await act(async () => endOpen());
  h.cloudActor = { id: 'actor' };
  h.openTeammate.mockClear();
  await render(0, {
    context: {
      navigation: null,
      route: null,
      shared: {
        roster: { ...roster, items: [cachedWithSession], isOnline: () => false, isHostPending: () => false },
        groups,
      },
    } as any,
  });
  await act(async () => byId('row.bot')!.click());
  expect(h.push).toHaveBeenCalledExactlyOnceWith('/cloud-chat');
  expect(h.openTeammate).not.toHaveBeenCalled();

  await act(async () => endOpen());
  h.push.mockClear();
  const cloudPlaceholder = { ...cachedWithSession, item: { ...cachedWithSession.item, revision: 'cloud', links: [] } };
  await render(0, {
    context: {
      navigation: null,
      route: null,
      shared: {
        roster: { ...roster, items: [cloudPlaceholder], isOnline: () => false, isHostPending: () => true },
        groups,
      },
    } as any,
  });
  await act(async () => byId('row.bot')!.click());
  expect(h.push).toHaveBeenCalledExactlyOnceWith('/cloud-chat');
  expect(h.openTeammate).not.toHaveBeenCalled();

  await act(async () => endOpen());
  h.push.mockClear();
  h.openTeammate.mockClear();
  h.cachedBot = cachedWithSession.item;
  try {
    await render(0, {
      context: {
        navigation: null,
        route: null,
        shared: {
          roster: { ...roster, items: [cloudPlaceholder], isOnline: () => false, isHostPending: () => true },
          groups,
        },
      } as any,
    });
    await act(async () => byId('row.bot')!.click());
    expect(h.openTeammate).toHaveBeenCalledExactlyOnceWith(
      { ...cloudPlaceholder, item: cachedWithSession.item },
      { watchForOffline: true, onOpened: undefined, request: tapped('companion') },
    );
    expect(h.push).not.toHaveBeenCalled();

    await act(async () => endOpen());
    h.push.mockClear();
    h.openTeammate.mockClear();
    h.cachedBot = null;
    h.sessions = [{
      id: 'sess-store-canonical',
      userId: 'owner',
      source: 'bot',
      title: 'Buddy',
      workingDir: null,
      workspaceKind: 'dialogue',
      model: '',
      effort: '',
      permissionMode: 'ask',
      fastMode: false,
      agentKind: 'cc',
      status: 'active',
      userSendAt: null,
      createdAt: '',
      updatedAt: '',
      deviceLinkDeviceId: 'host',
      companion: { id: 'bot', role: 'canonical' },
    }];
    await render(0, {
      context: {
        navigation: null,
        route: null,
        shared: {
          roster: { ...roster, items: [cloudPlaceholder], isOnline: () => false, isHostPending: () => true },
          groups,
        },
      } as any,
    });
    await act(async () => byId('row.bot')!.click());
    expect(h.openTeammate).toHaveBeenCalledExactlyOnceWith(
      {
        ...cloudPlaceholder,
        item: {
          ...cloudPlaceholder.item,
          links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'sess-store-canonical' } }],
        },
      },
      { watchForOffline: true, onOpened: undefined, request: tapped('companion') },
    );
    expect(h.push).not.toHaveBeenCalled();

    await act(async () => endOpen());
    h.push.mockClear();
    h.openTeammate.mockClear();
    await render(0, {
      context: {
        navigation: null,
        route: null,
        shared: {
          roster: { ...roster, items: [cloudPlaceholder], isOnline: () => false, isHostPending: () => false },
          groups,
        },
      } as any,
    });
    await act(async () => byId('row.bot')!.click());
    expect(h.push).toHaveBeenCalledExactlyOnceWith('/cloud-chat');
    expect(h.openTeammate).not.toHaveBeenCalled();
  } finally {
    h.cachedBot = null;
    h.sessions = [];
    h.sessionDevices.clear();
  }
});

it('lights the tapped companion or group at once, opens it once, and ignores long press and closing a swiped row', async () => {
  const group = { ...item, key: 'host:group', item: { ...item.item, ref: { ...item.item.ref, id: 'group' }, display: { title: 'Team' } } };
  let swiped = false;
  const swipeRegistry = { onRowOpen: vi.fn(), onRowClose: vi.fn(), closeOpenRow: vi.fn(() => swiped) };
  h.openTeammate.mockImplementation(async () => {});
  h.push.mockImplementation(() => {});
  await render(0, { viewMode: 'icons', swipeRegistry: swipeRegistry as any,
    context: { navigation: null, route: null, shared: { roster, groups: { ...groups, items: [group] } } } as any });
  const bot = () => byId('home.teammatesStrip.bot.host.bot')!, team = () => byId('home.teammatesStrip.group.host.group')!;
  const lit = (cell: HTMLElement) => cell.querySelector('[data-testid="home.pendingOpen"]') !== null;
  await act(async () => { bot().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
  expect(lit(bot())).toBe(false);
  swiped = true;
  await act(async () => bot().click());
  expect(lit(bot())).toBe(false);
  expect(h.openTeammate).not.toHaveBeenCalled();
  swiped = false;
  h.ready = false;
  await act(async () => { bot().click(); team().click(); });
  expect([lit(bot()), lit(team()), h.openTeammate.mock.calls, h.push.mock.calls]).toEqual([false, false, [], []]);
  h.ready = true;
  await act(async () => { bot().click(); bot().click(); });
  expect([lit(bot()), lit(team())]).toEqual([true, false]);
  expect(h.openTeammate).toHaveBeenCalledOnce();
  await act(async () => { team().click(); team().click(); });
  expect([lit(bot()), lit(team())]).toEqual([false, true]);
  expect(h.push).toHaveBeenCalledExactlyOnceWith('/group-chat');
});

it('keeps a name restored after a failed rename when the tapped topic opens on the next frame', async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run));
  const stored = new Map<string, { id: string; title?: string }>();
  h.upsert.mockImplementation((_device: string, _name: string, session: { id: string }) => { stored.set(session.id, session); });
  await render(0);
  await act(async () => byId('topic.bot')!.click());
  expect(h.push).not.toHaveBeenCalled();
  stored.set('topic', { ...stored.get('topic')!, title: 'Original name' });
  await act(async () => { for (const run of frames) run(0); });
  expect(h.push).toHaveBeenCalledOnce();
  expect(stored.get('topic')!.title).toBe('Original name');
  h.upsert.mockReset();
});

it('lights a tapped topic at once and opens it once, only when the home page can leave', async () => {
  let swiped = true;
  await render(0, { viewMode: 'list', swipeRegistry: { onRowOpen: vi.fn(), onRowClose: vi.fn(), closeOpenRow: () => swiped } as any });
  const topic = () => byId('topic.bot')!;
  const lit = () => topic().querySelector('[data-testid="home.pendingOpen"]') !== null;
  h.push.mockImplementation(() => {});
  await act(async () => topic().click());
  swiped = false;
  h.ready = false;
  await act(async () => topic().click());
  expect([lit(), h.push.mock.calls, h.upsert.mock.calls]).toEqual([false, [], []]);
  h.ready = true;
  await act(async () => { topic().click(); topic().click(); });
  expect(lit()).toBe(true);
  expect(h.upsert).toHaveBeenCalledExactlyOnceWith('host', item.host.deviceName, { id: 'topic' });
  expect(h.push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pathname: '/sessions/[sessionId]',
    params: expect.objectContaining({ sessionId: 'topic', deviceId: 'host', resourceId: 'bot', resourceThreadRootSessionId: 'dm' }) }));
  await act(async () => endOpen());
  h.push.mockImplementation(() => false);
  await act(async () => topic().click());
  expect(lit()).toBe(false);
});

it('keeps a 50-companion strip quiet through ten refreshes and updates only the affected cell', async () => {
  h.collapsed = true; h.showAvatars = true;
  const items = Array.from({ length: 50 }, (_, index) => ({ ...item, key: `host:bot${index}`,
    item: { ...item.item, ref: { ...item.item.ref, id: `bot${index}` }, display: { title: `Bot ${index}`, avatar: undefined as any } } }));
  const show = (rows: typeof items) => render(0, { context: {
    navigation: null, route: null, shared: { roster: { ...roster, items: rows }, groups },
  } } as any);
  await show(items);
  expect(h.avatarRenders).toHaveLength(50);
  h.stripRenders = []; h.avatarRenders = []; h.identityReads = 0;
  let latest = items;
  for (let index = 0; index < 10; index++) {
    latest = structuredClone(items);
    latest[17].item.revision = String(index + 2);
    await show(latest);
    await act(async () => { h.cacheRevision++; h.cacheListeners.forEach(listener => listener()); });
  }
  expect(h.stripRenders).toHaveLength(0);
  expect(h.avatarRenders).toHaveLength(0);
  expect(h.identityReads).toBe(0);
  await act(async () => { h.unreadIds.add('bot17'); h.cacheRevision++; h.cacheListeners.forEach(listener => listener()); });
  expect(h.stripRenders).toEqual(['home.teammatesStrip.bot.host.bot17']);
  expect(byId('home.teammatesStrip.bot.host.bot17')?.querySelector('[data-testid="teammate.status.unread"]')).not.toBeNull();
  expect(h.avatarRenders).toHaveLength(0);
  h.stripRenders = [];
  await act(async () => { h.unreadIds.clear(); h.cacheRevision++; h.cacheListeners.forEach(listener => listener()); });
  expect(h.stripRenders).toEqual(['home.teammatesStrip.bot.host.bot17']);
  expect(byId('home.teammatesStrip.bot.host.bot17')?.querySelector('[data-testid="teammate.status.unread"]')).toBeNull();
  expect(h.avatarRenders).toHaveLength(0);
  h.stripRenders = [];
  latest[17] = { ...latest[17], item: { ...latest[17].item, display: {
    ...latest[17].item.display, avatar: { kind: 'emoji', value: '🤖', fallbackText: 'B' },
  } } };
  await show([...latest]);
  expect(h.stripRenders).toEqual(['home.teammatesStrip.bot.host.bot17']);
  expect(h.avatarRenders).toEqual(['Bot 17']);
  expect(byId('avatar.Bot 17')?.textContent).toBe('🤖');
  await act(async () => byId('home.teammatesStrip.bot.host.bot17')!.click());
  expect(h.openTeammate).toHaveBeenCalledExactlyOnceWith(latest[17], { onOpened: undefined, request: tapped('companion', 'bot17'), replyEpochs: roster.replyEpochs });
});

it('keeps the expanded roster when the home presentation remounts', async () => {
  const original = roster.items;
  roster.items = Array.from({ length: 5 }, (_, index) => ({ ...item, key: String(index), item: { ...item.item, display: { title: `Teammate ${index}` } } }));
  try {
    await render(0);
    await act(async () => byId('home.teammatesShowAll')!.click());
    expect(node.querySelectorAll('[data-testid="row.bot"]')).toHaveLength(5);
    await act(async () => root.unmount()); root = createRoot(node);
    await render(0);
    expect(node.querySelectorAll('[data-testid="row.bot"]')).toHaveLength(5);
  } finally { roster.items = original; }
});
it('retries a cloud roster failure without restarting healthy computer or group lists', async () => {
  roster.error = null; h.cloudError = 'CLOUD_ROSTER_FAILED';
  await render(0); h.cloudRefresh.mockClear();
  await act(async () => vi.advanceTimersByTimeAsync(CONNECTION_NOTICE_DELAY_MS));
  expect(byId('home.teammatesRetry')).toBeNull();
  await act(async () => byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  await act(async () => byId('home.teammatesOptions.retry')!.click());
  expect(h.cloudRefresh).toHaveBeenCalledTimes(1);
  expect(roster.refresh).not.toHaveBeenCalled(); expect(groups.refresh).not.toHaveBeenCalled();
});

it.each([[false, false, false], [true, false, false], [false, true, false], [false, true, true]])(
  'retains invite access via header options with no computers (loading=%s, collapsed=%s, avatars=%s)', async (loading, collapsed, showAvatars) => {
  const original = roster.items;
  try {
    roster.items = []; roster.loading = loading; roster.error = null;
    h.collapsed = collapsed; h.showAvatars = showAvatars;
    await render(0);
    expect(byId('home.teammatesCreate')).not.toBeNull();
    expect(byId('home.teammatesAdd')).toBeNull();
    expect(h.createOptions.onInvite).toBeTypeOf('function');
    await act(async () => byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    expect(byId('home.teammatesOptionsSheet')).not.toBeNull();
    expect(byId('home.teammatesOptions.invite')).toBeNull();
    await act(async () => byId('home.teammatesCreate')!.click());
    expect(h.press).toHaveBeenCalledTimes(1);
    await render(0, { query: 'missing' });
    expect(byId('home.teammates')).toBeNull();
  } finally { roster.items = original; roster.loading = false; }
});

it('keeps only the header when avatars are disabled, restores the strip when enabled, and never changes the fold when the setting changes', async () => {
  h.collapsed = true; h.showAvatars = false;
  await render(0);
  expect(byId('home.teammatesHeader')).not.toBeNull();
  expect(byId('home.teammatesStrip')).toBeNull();
  expect(byId('row.bot')).toBeNull();
  h.showAvatars = true; await render(0);
  expect(byId('home.teammatesStrip')).not.toBeNull();
  await act(async () => byId('home.teammatesHeader')!.click());
  h.showAvatars = false; await render(0);
  expect(byId('row.bot')).not.toBeNull();
  await act(async () => byId('home.teammatesHeader')!.click());
  expect(byId('row.bot')).toBeNull();
  expect(byId('home.teammatesStrip')).toBeNull();
  await render(0, { query: 'Mimi' });
  expect(byId('row.bot')).not.toBeNull();
  await render(0, { query: 'no match' });
  expect(byId('home.teammates')).toBeNull();
  await render(0);
  expect(byId('row.bot')).toBeNull();
  expect(byId('home.teammatesStrip')).toBeNull();
});
it('keeps display preferences inside header options while exposing create on the header when collapsed', async () => {
  const onChangeShowCollapsedAvatars = vi.fn();
  const swipeRegistry = { onRowOpen: vi.fn(), onRowClose: vi.fn(), closeOpenRow: vi.fn(() => false) };
  h.collapsed = true; h.showAvatars = false;
  await render(0, {
    onChangeShowCollapsedAvatars,
    swipeRegistry,
    context: { navigation: null, route: null, shared: {
      roster: { ...roster, items: [], createTargets: [item.host] }, groups,
    } },
  } as any);
  expect(byId('home.teammatesCreate')).not.toBeNull();
  expect(byId('home.teammatesAdd')).toBeNull();
  expect(byId('home.teammatesStripCreate')).toBeNull();
  await act(async () => byId('home.teammatesSettings')!.click());
  expect(byId('home.teammatesOptionsSheet')).not.toBeNull();
  await act(async () => byId('home.teammatesOptions.showCollapsedAvatars')!.click());
  expect(onChangeShowCollapsedAvatars).toHaveBeenCalledWith(true);
  expect(byId('home.teammatesOptions.createBot.host')).toBeNull();
  await act(async () => byId('home.teammatesCreate')!.click());
  expect(h.press).toHaveBeenCalledTimes(1);
  await act(async () => byId('home.teammatesHeader')!.click());
  expect(byId('home.teammatesAdd')).toBeNull();
});
it('carries unread and pending attention on the hidden header without opening it or changing read receipts', async () => {
  h.collapsed = true; h.showAvatars = false;
  const group = { ...item, key: 'host:group', chatUnread: { count: 1, mentioned: false, threadCount: 1, threadMentioned: false },
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'group' }, display: { title: 'Team' } } };
  groups.items = [group];
  await render(0);
  expect(byId('home.teammatesAttention')).toBeNull();
  expect(byId('home.teammatesHeaderUnread')?.textContent).toBe('1');
  expect(byId('home.teammatesHeader')?.getAttribute('aria-label')).toContain('devices.companions.unread');
  group.chatUnread = { count: 0, mentioned: false, threadCount: 0, threadMentioned: false };
  await render(0);
  expect(byId('home.teammatesAttention')).toBeNull();
  expect(byId('home.teammatesHeaderUnread')).toBeNull();
  await act(async () => { h.unreadIds.add('bot'); h.cacheListeners.forEach(listener => listener()); });
  expect(byId('home.teammatesAttention')).not.toBeNull();
  expect(byId('home.teammatesStrip')).toBeNull();
  expect(byId('row.bot')).toBeNull();
  await act(async () => { h.unreadIds.clear(); h.cacheListeners.forEach(listener => listener()); });
  expect(byId('home.teammatesAttention')).toBeNull();
  await render(0, { context: { navigation: null, route: null, shared: {
    roster: { ...roster, items: [{ ...item, item: { ...item.item, display: { title: 'Mimi', status: { tone: 'warning', label: 'Needs attention' } } } }] }, groups,
  } } } as any);
  expect(byId('home.teammatesAttention')).not.toBeNull();
  expect(byId('home.teammatesStrip')).toBeNull();
  await render(0, { context: { navigation: null, route: null, shared: {
    roster: { ...roster, items: [{ ...item, item: { ...item.item, display: { title: 'Mimi',
      teammateActivity: { phase: 'needs-interaction' }, generation: { phase: 'replying', startedAt: 1 },
      status: { tone: 'warning', label: 'Needs attention' } } } }] }, groups,
  } } } as any);
  expect(byId('home.teammatesHeader')?.getAttribute('aria-label')).toContain('devices.companions.awaiting');
  expect(byId('home.teammatesHeader')?.getAttribute('aria-label')).not.toContain('Needs attention');
  expect(byId('home.teammatesAttention')).not.toBeNull();
  expect(byId('home.teammatesStrip')).toBeNull();
});

it.each(['light', 'dark'] as const)('keeps group activity and task waits quiet while showing real @me mentions (%s)', async mode => {
  h.mode = mode;
  h.collapsed = true;
  h.showAvatars = false;
  const group: any = { ...item, key: 'host:group', chatUnread: { count: 0, threadCount: 0, mentioned: false, threadMentioned: false },
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'group' }, display: { title: 'Team', teammateActivity: { phase: 'needs-interaction' } } } };
  groups.items = [group];
  const taskSummary = {
    inbox: [], working: [], snoozed: [], archived: [], channelTasks: [], allTasks: [], sidebarTasks: [],
    inboxCount: 1, workingCount: 0, snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0, unreadDoneCount: 1, unreadDoneKeys: [],
  };
  const renderGroup = (overrides = {}) => render(0, {
    activeTasksByGroup: new Map([['group', { ...taskSummary, ...overrides }]]),
  });
  const dotColor = () => byId('home.teammatesAttention')?.getAttribute('data-fill');

  await renderGroup();
  expect(byId('home.teammatesAttention')).toBeNull();
  expect(byId('home.teammatesHeader')?.getAttribute('aria-label')).not.toContain('devices.companions.avatarStatus.done');
  await renderGroup({ workingCount: 1 });
  expect(byId('home.teammatesAttention')).toBeNull();
  await renderGroup({ awaitingCount: 1 });
  expect(byId('home.teammatesAttention')).toBeNull();

  group.chatUnread = { count: 1, threadCount: 1, mentioned: true, threadMentioned: true };
  await renderGroup({ awaitingCount: 1 });
  expect(dotColor()).toBe(palettes[mode].botUnread);

  h.showAvatars = true;
  await renderGroup({ awaitingCount: 1 });
  const cell = byId('home.teammatesStrip.group.host.group');
  expect(cell?.querySelector('[data-testid="teammate.status.awaiting"]')).toBeNull();
  const mentionBadge = cell?.querySelector('[data-testid="teammate.unreadCount.mentioned"]');
  expect(mentionBadge?.textContent).toBe('1');
  expect(mentionBadge?.querySelector('[data-fill]')?.getAttribute('data-fill')).toBe(palettes[mode].botUnread);
});

it('shows neutral unread count pill instead of gray dot on show-all row when extra groups have ordinary unread', async () => {
  const bots = ['one', 'two', 'three'].map((id) => ({
    ...item,
    key: `host:${id}`,
    item: { ...item.item, ref: { ...item.item.ref, id }, display: { title: id, timestamp: 100 } },
  }));
  const extraGroup = {
    ...item,
    key: 'host:g-extra',
    notificationMode: 'all' as const,
    chatUnread: { count: 4, mentioned: false, threadCount: 4, threadMentioned: false },
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g-extra' }, display: { title: 'Extra Group', timestamp: 1 } },
  };
  await render(0, { context: { navigation: null, route: null, shared: {
    roster: { ...roster, items: bots },
    groups: { ...groups, items: [extraGroup] },
  } } } as any);
  expect(byId('home.teammatesMoreAttention')).toBeNull();
  expect(byId('home.teammatesMoreUnread')?.textContent).toBe('4');
});

it.each([
  { collapsed: false, viewMode: 'list', pending: 'four', disclosure: 'home.teammatesShowAll', dot: 'home.teammatesMoreAttention' },
  { collapsed: true, viewMode: 'list', pending: 'four', disclosure: 'home.teammatesHeader', dot: 'home.teammatesAttention' },
  { collapsed: false, viewMode: 'icons', pending: 'four', disclosure: 'home.teammatesHeader', dot: 'home.teammatesAttention' },
  { collapsed: false, viewMode: 'icons', pending: 'one', disclosure: 'home.teammatesHeader', dot: 'home.teammatesAttention' },
] as const)('surfaces $pending’s pending decision in $viewMode mode (collapsed=$collapsed)', async ({ collapsed, viewMode, pending, disclosure, dot }) => {
  h.collapsed = collapsed;
  const items = ['one', 'two', 'three', 'four'].map((id) => ({
    ...item,
    key: `host:${id}`,
    item: {
      ...item.item,
      ref: { ...item.item.ref, id },
      display: { title: id, ...(id === pending ? { teammateActivity: { phase: 'needs-interaction' } } : {}) },
    },
  }));
  await render(0, { viewMode, context: { navigation: null, route: null, shared: {
    roster: { ...roster, items }, groups,
  } } } as any);
  expect(byId(dot)).not.toBeNull();
  expect(byId(disclosure)?.getAttribute('aria-label')).toContain('devices.companions.awaiting');
  if (collapsed || viewMode === 'icons') {
    expect(byId('home.teammatesStrip')).not.toBeNull();
    expect(byId('home.teammatesShowAll')).toBeNull();
    return;
  }
  expect(node.textContent).not.toContain('four');
  await act(async () => byId(disclosure)!.click());
  expect(node.textContent).toContain('four');
  expect(byId(dot)).toBeNull();
  expect(byId(disclosure)?.getAttribute('aria-label')).not.toContain('devices.companions.awaiting');
});

it('ignores legacy error activity on group rows in the home teammates section', async () => {
  h.collapsed = true;
  const erroredGroup = {
    key: 'chat:g-err',
    host: { deviceId: '', deviceName: '' },
    item: {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g-err' },
      display: { title: 'Group', teammateActivity: { phase: 'error' } },
      revision: '1',
      links: [],
    },
  };
  await render(0, { context: { navigation: null, route: null, shared: {
    roster: { ...roster, items: [] },
    groups: { ...groups, items: [erroredGroup] },
  } } } as any);
  expect(byId('home.teammatesAttention')).toBeNull();
  expect(byId('home.teammatesHeader')?.getAttribute('aria-label') ?? '').not.toContain('devices.companions.error');
});

it('consistently claims visible teammate and group tasks even when collapsed or behind show-all', async () => {
  const items = ['one', 'two', 'three', 'four'].map(id => ({
    ...item, key: `host:${id}`, item: { ...item.item, ref: { ...item.item.ref, id }, display: { title: id } },
  }));
  const groupRow = {
    host: item.host,
    key: 'host:group-1',
    item: {
      ref: { collectionId: 'bot-groups', kind: 'group', id: 'group-1' },
      display: { title: 'Dev Group', timestamp: 10 },
      links: [],
      revision: '1',
    },
  };
  const onNestedTaskKeys = vi.fn();
  const options = {
    context: {
      navigation: null,
      route: null,
      shared: { roster: { ...roster, items }, groups: { ...groups, items: [groupRow] } },
    },
    onOpenTask: vi.fn(),
    onNestedTaskKeys,
    activeTasksByTeammate: new Map([[JSON.stringify(['host', 'four']), {
      sidebarTasks: [{ session: { id: 'follow-up', status: 'active', deviceLinkDeviceId: 'host', title: 'Follow-up' }, status: 'running' }],
      inbox: [], working: [], snoozed: [], archived: [], allTasks: [],
      inboxCount: 0, workingCount: 1, snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0, unreadDoneCount: 0, unreadDoneKeys: [],
    }]]),
    activeTasksByGroup: new Map([['group-1', {
      sidebarTasks: [{ session: { id: 'group-task', status: 'active', deviceLinkDeviceId: 'host', title: 'Group Cindy task' }, status: 'pending' }],
      inbox: [], working: [], snoozed: [], archived: [],
      allTasks: [
        { session: { id: 'group-task', status: 'active', deviceLinkDeviceId: 'host', title: 'Group Cindy task' }, status: 'pending' },
        { session: { id: 'group-snoozed', status: 'active', deviceLinkDeviceId: 'host', title: 'Group snoozed task' }, status: 'snoozed' },
        { session: { id: 'group-muted', status: 'active', deviceLinkDeviceId: 'host', title: 'Group muted task' }, status: null },
        { session: { id: 'group-archived', status: 'archived', deviceLinkDeviceId: 'host', title: 'Group archived task' }, status: 'done' },
        { session: { id: 'group-pinned', status: 'active', pinnedAt: '2026-12-06T09:00:00Z', deviceLinkDeviceId: 'host', title: 'Group pinned task' }, status: 'pending' },
      ],
      inboxCount: 1, workingCount: 0, snoozedCount: 1, archivedCount: 1, awaitingCount: 0, errorCount: 0, unreadDoneCount: 0, unreadDoneKeys: [],
    }]]),
  } as unknown as Partial<Parameters<typeof HomeTeammatesSection>[0]>;
  await render(0, options);
  expect(onNestedTaskKeys).toHaveBeenLastCalledWith(new Set(['host:follow-up', 'host:group-muted', 'host:group-snoozed', 'host:group-task']));
  await act(async () => byId('home.teammatesShowAll')!.click());
  expect(onNestedTaskKeys).toHaveBeenLastCalledWith(new Set(['host:follow-up', 'host:group-muted', 'host:group-snoozed', 'host:group-task']));
  await act(async () => byId('home.teammatesHeader')!.click());
  expect(onNestedTaskKeys).toHaveBeenLastCalledWith(new Set(['host:follow-up', 'host:group-muted', 'host:group-snoozed', 'host:group-task']));
});

it.each([
  { viewMode: 'list', showAvatars: true },
  { viewMode: 'list', showAvatars: false },
  { viewMode: 'icons', showAvatars: true },
] as const)('folds teammate tasks with the section and keeps their attention visible ($viewMode, avatars=$showAvatars)', async ({ viewMode, showAvatars }) => {
  h.showAvatars = showAvatars;
  roster.error = null;
  const options = {
    viewMode,
    onOpenTask: vi.fn(),
    activeTasksByTeammate: new Map([[JSON.stringify(['host', 'bot']), {
      sidebarTasks: [{ session: { id: 'waiting-task', status: 'active', deviceLinkDeviceId: 'host', title: 'Waiting task' }, status: 'awaiting' }],
      inbox: [], working: [], snoozed: [], archived: [], allTasks: [],
      inboxCount: 1, workingCount: 0, snoozedCount: 0, archivedCount: 0, awaitingCount: 1, errorCount: 0, unreadDoneCount: 0, unreadDoneKeys: [],
    }]]),
  } as unknown as Partial<Parameters<typeof HomeTeammatesSection>[0]>;
  await render(0, options);
  if (viewMode === 'icons') {
    await act(async () => byId('home.teammatesStripTasksToggle')!.click());
    expect(byId('home.teammatesStripTask.waiting-task')).not.toBeNull();
  }

  await act(async () => byId('home.teammatesHeader')!.click());
  expect(byId('home.teammatesStripTasks')).toBeNull();
  expect(node.textContent).not.toContain('Waiting task');
  expect(byId('home.teammatesHeader')!.getAttribute('aria-label')).toContain('devices.companions.awaiting');
  expect(byId('home.teammatesAttention')).not.toBeNull();

  await act(async () => byId('home.teammatesHeader')!.click());
  if (viewMode === 'icons') expect(byId('home.teammatesStripTask.waiting-task')).not.toBeNull();
  else expect(byId('row.bot')).not.toBeNull();
});

it.each(['cloud', 'regular'] as const)('retains the %s partner dot until its navigation is accepted', async kind => {
  let accept: (() => void) | undefined;
  const summary = { sidebarTasks: [{ session: { id: 'guarded-task', status: 'active', deviceLinkDeviceId: 'host' }, status: 'pending', unreadDone: true }],
    inbox: [], working: [], snoozed: [], archived: [], allTasks: [], inboxCount: 1, workingCount: 0,
    snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0, unreadDoneCount: 1, unreadDoneKeys: ['guarded-completion'] };
  h.cloudActor = kind === 'cloud' ? { id: 'actor' } : null;
  h.openTeammate.mockImplementationOnce(async (_row: unknown, options?: { onOpened?: () => void }) => { accept = options?.onOpened; });
  await render(0, { viewMode: 'icons', push: (_href: unknown, onAccepted?: () => void) => { accept = onAccepted; },
    activeTasksByTeammate: new Map([[JSON.stringify(['host', 'bot']), summary]]),
  } as unknown as Partial<Parameters<typeof HomeTeammatesSection>[0]>);
  const cell = () => byId('home.teammatesStrip.bot.host.bot')!;
  expect(cell().getAttribute('aria-label')).toContain('avatarStatus.done');
  await act(async () => cell().click());
  expect(cell().getAttribute('aria-label')).toContain('avatarStatus.done');
  expect(accept).toBeTypeOf('function');
  await act(async () => accept!());
  expect(cell().getAttribute('aria-label')).not.toContain('avatarStatus.done');
});

it('clears the mobile partner done dot and collapsed attention indicator on press without clearing nested unread state, then re-lights on newer completions', async () => {
  const initialDoneAt = 2_000;
  const makeSummary = (latestUnreadDoneAtMs: number) => ({
    sidebarTasks: [{ session: { id: 'task-done-1', status: 'active', deviceLinkDeviceId: 'host', title: 'Done task' }, status: 'pending', unreadDone: true }],
    inbox: [], working: [], snoozed: [], archived: [], allTasks: [],
    inboxCount: 1, workingCount: 0, snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0,
    unreadDoneCount: 1,
    unreadDoneKeys: [JSON.stringify(['host', 'task-done-1', latestUnreadDoneAtMs])],
  });
  const renderWithSummary = (latestUnreadDoneAtMs: number, collapsed = false) => {
    h.collapsed = collapsed;
    h.showAvatars = !collapsed;
    return render(0, {
      viewMode: 'icons',
      activeTasksByTeammate: new Map([[JSON.stringify(['host', 'bot']), makeSummary(latestUnreadDoneAtMs)]]),
    } as unknown as Partial<Parameters<typeof HomeTeammatesSection>[0]>);
  };

  await renderWithSummary(initialDoneAt, false);
  const botCell = byId('home.teammatesStrip.bot.host.bot')!;
  expect(botCell.getAttribute('aria-label')).toContain('devices.companions.avatarStatus.done');

  await act(async () => botCell.click());
  expect(byId('home.teammatesStrip.bot.host.bot')!.getAttribute('aria-label')).not.toContain('devices.companions.avatarStatus.done');

  await renderWithSummary(initialDoneAt, true);
  expect(byId('home.teammatesAttention')).toBeNull();

  await renderWithSummary(initialDoneAt - 500, false);
  expect(byId('home.teammatesStrip.bot.host.bot')!.getAttribute('aria-label')).toContain('devices.companions.avatarStatus.done');
});

it('clears the partner done dot when the conversation is opened from outside the home list', async () => {
  const doneKey = JSON.stringify(['host', 'notified-task', 2_000]);
  const summary = { sidebarTasks: [{ session: { id: 'notified-task', status: 'active', deviceLinkDeviceId: 'host' }, status: 'pending', unreadDone: true }],
    inbox: [], working: [], snoozed: [], archived: [], allTasks: [], inboxCount: 1, workingCount: 0,
    snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0, unreadDoneCount: 1, unreadDoneKeys: [doneKey] };
  await render(0, { viewMode: 'icons', activeTasksByTeammate: new Map([[JSON.stringify(['host', 'bot']), summary]]) } as unknown as Partial<Parameters<typeof HomeTeammatesSection>[0]>);
  const cell = () => byId('home.teammatesStrip.bot.host.bot')!;
  expect(cell().getAttribute('aria-label')).toContain('avatarStatus.done');

  const conversation = createRoot(document.createElement('div'));
  const OpenedFromNotification = () => { usePartnerConversationVisit({ enabled: true, userId: 'owner', deviceId: 'host', botId: 'bot' }); return null; };
  await act(async () => conversation.render(el(OpenedFromNotification)));
  expect(h.openTeammate).not.toHaveBeenCalled();
  expect(cell().getAttribute('aria-label')).not.toContain('avatarStatus.done');
  await act(async () => conversation.unmount());
});

it('syncs multi-device Cindy task-done ack across strip cells and collapsed header, and ignores swipe-dismiss taps', async () => {
  const cindyKey = JSON.stringify(['teammate', 'cindy']);
  const cindyOne = {
    ...item,
    key: 'dev-1:cindy-default',
    host: { deviceId: 'dev-1', deviceName: 'Mac 1' },
    item: { ...item.item, ref: { collectionId: 'teammates', kind: 'bot', id: 'cindy-default' }, display: { title: 'Cindy' } },
  };
  const cindyTwo = {
    ...item,
    key: 'dev-2:cindy-default',
    host: { deviceId: 'dev-2', deviceName: 'Mac 2' },
    item: { ...item.item, ref: { collectionId: 'teammates', kind: 'bot', id: 'cindy-default' }, display: { title: 'Cindy' } },
  };
  const summary = {
    sidebarTasks: [{ session: { id: 'cindy-task-1', status: 'active', deviceLinkDeviceId: 'dev-1', title: 'Done task' }, status: 'pending', unreadDone: true }],
    inbox: [], working: [], snoozed: [], archived: [], allTasks: [],
    inboxCount: 1, workingCount: 0, snoozedCount: 0, archivedCount: 0, awaitingCount: 0, errorCount: 0,
    unreadDoneCount: 1,
    unreadDoneKeys: ['dev-1:cindy-task-1:5000'],
  };
  let closeResult = true;
  const swipeRegistry = { closeOpenRow: vi.fn(() => closeResult) };
  const renderMulti = (collapsed: boolean) => {
    h.collapsed = collapsed;
    h.showAvatars = !collapsed;
    return render(0, {
      viewMode: 'icons',
      swipeRegistry: swipeRegistry as any,
      context: { navigation: null, route: null, shared: { roster: { ...roster, items: [cindyOne, cindyTwo] }, groups } } as any,
      activeTasksByTeammate: new Map([[cindyKey, summary]]),
    } as unknown as Partial<Parameters<typeof HomeTeammatesSection>[0]>);
  };

  await renderMulti(false);
  expect(byId('home.teammatesStrip.bot.dev-1.cindy-default')!.getAttribute('aria-label')).toContain('devices.companions.avatarStatus.done');
  expect(byId('home.teammatesStrip.bot.dev-2.cindy-default')!.getAttribute('aria-label')).toContain('devices.companions.avatarStatus.done');

  await act(async () => byId('home.teammatesStrip.bot.dev-1.cindy-default')!.click());
  expect(byId('home.teammatesStrip.bot.dev-1.cindy-default')!.getAttribute('aria-label')).toContain('devices.companions.avatarStatus.done');

  closeResult = false;
  await act(async () => byId('home.teammatesStrip.bot.dev-1.cindy-default')!.click());
  expect(byId('home.teammatesStrip.bot.dev-1.cindy-default')!.getAttribute('aria-label')).not.toContain('devices.companions.avatarStatus.done');
  expect(byId('home.teammatesStrip.bot.dev-2.cindy-default')!.getAttribute('aria-label')).not.toContain('devices.companions.avatarStatus.done');

  await renderMulti(true);
  expect(byId('home.teammatesAttention')).toBeNull();
});

it('keeps the teammates section quiet when the home grouping is recomputed from identical input, then re-renders only the changed cell', async () => {
  const mimi = item;
  const jo = { ...item, key: 'host:bot2', item: { ...item.item, ref: { ...item.item.ref, id: 'bot2' }, display: { title: 'Jo' } } };
  const task = { id: 'task-1', status: 'active', title: 'Write the release notes', source: 'bot', companion: { id: 'bot', role: 'routine' },
    deviceLinkDeviceId: 'host', createdAt: '2026-12-20T09:00:00Z', updatedAt: '2026-12-20T09:30:00Z' } as any;
  const group = (awaiting: boolean) => groupHomeTeammateTasks({
    sessions: [task], teammates: [mimi, jo], cloudIds: new Set(), cindyIds: new Set(),
    signals: {
      runningSessionIds: new Set(awaiting ? [] : ['task-1']),
      getLiveActivity: sessionId => sessionId === 'task-1' && awaiting ? { sessionId, phase: 'needs-interaction', compactDetail: '', attention: true } : null,
    },
    nowMs: Date.parse('2026-12-20T10:00:00Z'),
  });
  const context = { navigation: null, route: null, shared: { roster: { ...roster, items: [mimi, jo] }, groups } } as any;
  const runDisclosure = (apply: () => void) => apply();
  const prepareDisclosure = () => {};
  const onOpenTask = vi.fn();
  const show = (grouping: MobileHomeTeammateTasksGrouping) => act(async () => root.render(el(selection.Provider, { value: h.selected },
    el(GroupedHomeTeammatesSection, {
      grouping, context, active: true, refreshKey: 0, visible: true, query: '', viewMode: 'icons', showCollapsedAvatars: true, showFooter: false,
      runDisclosure, prepareDisclosure, onOpenTask,
    }))));
  await show(group(false));
  expect(byId('home.teammatesStrip.bot.host.bot')!.getAttribute('aria-label')).toContain('devices.companions.avatarStatus.running');
  expect(byId('home.teammatesStrip.bot.host.bot2')).not.toBeNull();
  expect(h.sectionRenders.length).toBeGreaterThan(0);
  h.sectionRenders = []; h.stripRenders = [];
  await show(group(false));
  expect([...h.sectionRenders, ...h.stripRenders]).toEqual([]);
  await show(group(true));
  expect([...h.sectionRenders, ...h.stripRenders]).toEqual(['home.teammatesHeader', 'home.teammatesStrip.bot.host.bot']);
  expect(byId('home.teammatesStrip.bot.host.bot')!.getAttribute('aria-label')).toContain('devices.companions.avatarStatus.awaiting');
});

it('switches between list and avatar modes inside header options and gates collapsed avatars to list mode', async () => {
  const onChangeViewMode = vi.fn();
  const onChangeShowCollapsedAvatars = vi.fn();
  const openSheet = () => act(async () => {
    byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });

  await render(0, { viewMode: 'list', onChangeViewMode, onChangeShowCollapsedAvatars });
  expect(byId('row.bot')).not.toBeNull();
  expect(byId('home.teammatesStrip')).toBeNull();
  await openSheet();
  expect(byId('home.teammatesOptions.view.list')).not.toBeNull();
  expect(byId('home.teammatesOptions.view.icons')).not.toBeNull();
  expect(byId('home.teammatesOptions.showCollapsedAvatars')).not.toBeNull();
  await act(async () => byId('home.teammatesOptions.view.icons')!.click());
  expect(onChangeViewMode).toHaveBeenCalledWith('icons');
  expect(h.setTeammatesCollapsed).not.toHaveBeenCalled();

  await render(0, { viewMode: 'icons', onChangeViewMode, onChangeShowCollapsedAvatars });
  expect(byId('home.teammatesStrip')).not.toBeNull();
  expect(byId('row.bot')).toBeNull();
  await openSheet();
  expect(byId('home.teammatesOptions.view.icons')).not.toBeNull();
  expect(byId('home.teammatesOptions.showCollapsedAvatars')).toBeNull();

  await act(async () => byId('home.teammatesHeader')!.click());
  expect(byId('home.teammatesStrip')).toBeNull();
  expect(byId('row.bot')).toBeNull();
  await render(0, { viewMode: 'icons', query: 'Mimi', onChangeViewMode, onChangeShowCollapsedAvatars });
  expect(byId('row.bot')).not.toBeNull();
  await render(0, { viewMode: 'icons', onChangeViewMode, onChangeShowCollapsedAvatars });
  expect(byId('home.teammatesStrip')).toBeNull();

  h.collapsed = true;
  h.showAvatars = true;
  onChangeViewMode.mockClear();
  h.setTeammatesCollapsed.mockClear();
  await render(0, { viewMode: 'list', showCollapsedAvatars: true, onChangeViewMode, onChangeShowCollapsedAvatars });
  await openSheet();
  await act(async () => byId('home.teammatesOptions.view.icons')!.click());
  expect(onChangeViewMode).toHaveBeenCalledWith('icons');
  expect(h.setTeammatesCollapsed).toHaveBeenCalledWith(false);
});

it('restores a personally hidden group from the companions section options sheet without occupying a list row', async () => {
  h.listHiddenGroups.mockResolvedValue([{ id: 'hidden-group', name: 'Hidden project', revision: 3 }]);
  h.restoreHiddenGroup.mockResolvedValue(undefined);
  await render(0);
  expect(byId('home.hiddenChatGroups')).toBeNull();
  expect(node.textContent).not.toContain('groupChat.hiddenGroups.title');
  expect(node.textContent).not.toContain('Hidden project');
  expect(h.listHiddenGroups).not.toHaveBeenCalled();

  await act(async () => byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  const entry = byId('home.teammatesOptions.hiddenGroups');
  expect(entry).not.toBeNull();
  expect(entry!.getAttribute('data-sf-symbol')).toBe('eye');
  await act(async () => entry!.click());

  expect(byId('home.teammatesOptionsSheet')).toBeNull();
  const sheet = byId('home.hiddenChatGroupsSheet')!;
  expect(sheet).not.toBeNull();
  const restore = sheet.querySelector<HTMLButtonElement>('[aria-label="Hidden project, groupChat.hiddenGroups.restore"]');
  expect(restore).not.toBeNull();
  expect(restore!.getAttribute('data-sf-symbol')).toBe('eye');
  await act(async () => restore!.click());
  expect(h.restoreHiddenGroup).toHaveBeenCalledWith('hidden-group', 3, expect.any(String));
  expect(groups.refresh).toHaveBeenCalledOnce();
  expect(sheet.textContent).toContain('groupChat.hiddenGroups.empty');

  await act(async () => byId('home.hiddenChatGroupsSheet.close')!.click());
  expect(byId('home.hiddenChatGroupsSheet')).toBeNull();

  h.listHiddenGroups.mockResolvedValueOnce([{ id: 'hidden-group-2', name: 'Second hidden', revision: 4 }]);
  await act(async () => byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  await act(async () => byId('home.teammatesOptions.hiddenGroups')!.click());
  expect(byId('home.hiddenChatGroupsSheet')!.textContent).toContain('Second hidden');
  const requestsBeforeSwitch = h.listHiddenGroups.mock.calls.length;

  h.owner = 'owner-2';
  await render(0);
  expect(byId('home.hiddenChatGroupsSheet')).toBeNull();

  h.owner = 'owner';
  await render(0);
  expect(byId('home.hiddenChatGroupsSheet')).toBeNull();
  expect(h.listHiddenGroups).toHaveBeenCalledTimes(requestsBeforeSwitch);

  h.chatEnabled = false;
  await render(0);
  await act(async () => byId('home.teammatesHeader')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(byId('home.teammatesOptions.hiddenGroups')).toBeNull();
});

it.each(['light', 'dark'] as const)('highlights only the active companion or group cell in the icon strip in %s mode', async mode => {
  h.mode = mode;
  const group = { ...item, key: 'host:group', chatUnread: { count: 1, threadCount: 1, mentioned: true, threadMentioned: true },
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'group' }, display: { title: 'Team' } } };
  groups.items = [group];
  for (const selectedWallpaper of ['none', 'custom'] as const) {
    h.selected = selectedWallpaper;
    const expectedActive = selectedWallpaper === 'none'
      ? palettes[mode].surfaceChip
      : wallpaperRaisedFill(palettes[mode].surfaceChip, mode, { visibility: 100, blur: 0 });
    const expectedInactive = selectedWallpaper === 'none'
      ? null
      : wallpaperReadingFill(palettes[mode].surface, mode, { visibility: 100, blur: 0 });

    await act(async () => root.render(
      el(selection.Provider, { value: h.selected },
        el(HomeActiveSelectionProvider, { value: { highlightSidebarSelection: true, deviceId: 'host', botId: 'bot', sessionId: 'bot-session' } },
          el(HomeTeammatesSection, {
            context: { navigation: null, route: null, shared: { roster, groups } } as any,
            active: true, refreshKey: 0, visible: true, query: '', viewMode: 'icons',
            showCollapsedAvatars: h.showAvatars, showFooter: false,
            runDisclosure: (apply: () => void) => apply(), prepareDisclosure: () => {},
          }),
        ),
      ),
    ));
    expect(byId('home.teammatesStrip.bot.host.bot')!.getAttribute('data-fill')).toBe(expectedActive);
    const groupCell = () => byId('home.teammatesStrip.group.host.group')!;
    const groupBadge = () => groupCell().querySelector('[data-testid="teammate.unreadCount.mentioned"]')!;
    expect(groupCell().getAttribute('data-fill')).toBe(expectedInactive);
    expect(groupBadge().querySelector('[data-border]')?.getAttribute('data-border')).toBe(palettes[mode].surface);

    await act(async () => root.render(
      el(selection.Provider, { value: h.selected },
        el(HomeActiveSelectionProvider, { value: { highlightSidebarSelection: true, deviceId: 'host', groupId: 'group' } },
          el(HomeTeammatesSection, {
            context: { navigation: null, route: null, shared: { roster, groups } } as any,
            active: true, refreshKey: 0, visible: true, query: '', viewMode: 'icons',
            showCollapsedAvatars: h.showAvatars, showFooter: false,
            runDisclosure: (apply: () => void) => apply(), prepareDisclosure: () => {},
          }),
        ),
      ),
    ));
    expect(byId('home.teammatesStrip.bot.host.bot')!.getAttribute('data-fill')).toBe(expectedInactive);
    expect(groupCell().getAttribute('data-fill')).toBe(expectedActive);
    expect(groupCell().getAttribute('aria-label')).toContain('groupChat.thread.mentioned');
    expect(groupBadge().querySelector('[data-border]')?.getAttribute('data-border')).toBe(expectedActive);
    expect(groupBadge().querySelector('[data-fill]')?.getAttribute('data-fill')).toBe(palettes[mode].botUnread);
  }
});

it('pins and unpins private chats and groups in mixed order, handles host errors, and supports avatar strip long-press', async () => {
  const hostBot = {
    key: 'host:bot-host',
    host: { deviceId: 'host', deviceName: 'Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-host' }, revision: '1', links: [],
      display: { title: 'Nova', timestamp: 100, pinned: false } },
  };
  const legacyBot = {
    key: 'old-host:bot-old',
    host: { deviceId: 'old-host', deviceName: 'Old Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-old' }, revision: '1', links: [],
      display: { title: 'Legacy', timestamp: 300 } },
  };
  const groupRow = {
    key: 'chat:grp-1',
    host: { deviceId: '', deviceName: '' },
    item: { ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'grp-1' }, revision: '1', links: [],
      display: { title: 'Launch', timestamp: 50 } },
  };
  roster.error = null;
  roster.items = [hostBot, legacyBot];
  groups.items = [groupRow];

  const rowOrder = () => [...node.querySelectorAll<HTMLElement>('[data-testid^="entry."]')].map((el) => el.getAttribute('data-testid'));

  await render(0);
  expect(rowOrder()).toEqual(['entry.bot.bot-old', 'entry.bot.bot-host', 'entry.group.grp-1']);

  await act(async () => byId('swipePin.group.grp-1')!.click());
  expect(rowOrder()).toEqual(['entry.group.grp-1', 'entry.bot.bot-old', 'entry.bot.bot-host']);
  expect(byId('entry.group.grp-1')?.getAttribute('data-pinned')).toBe('true');

  await act(async () => byId('swipePin.bot.bot-host')!.click());
  expect(h.openLink).toHaveBeenCalledWith('host');
  expect(h.invoke).toHaveBeenCalledWith('host', 'maker:remote-resources:invoke', [expect.objectContaining({
    collectionId: 'teammates',
    actionId: 'pin',
    resourceRef: hostBot.item.ref,
    input: { pinned: true },
  })]);
  expect(byId('entry.bot.bot-host')?.getAttribute('data-pinned')).toBe('true');

  h.invoke.mockRejectedValueOnce(new Error('NETWORK_DOWN'));
  await act(async () => byId('swipePin.bot.bot-host')!.click());
  expect(h.alert).toHaveBeenCalledWith('devices.companions.pinFailed');
  expect(byId('entry.bot.bot-host')?.getAttribute('data-pinned')).toBe('true');

  const hostBotUnpinned = {
    ...hostBot,
    item: { ...hostBot.item, revision: '2', display: { ...hostBot.item.display, pinned: false } },
  };
  roster.items = [hostBotUnpinned, legacyBot];
  await render(0);
  expect(byId('entry.bot.bot-host')?.getAttribute('data-pinned')).toBe('false');

  await act(async () => byId('swipePin.bot.bot-old')!.click());
  expect(byId('entry.bot.bot-old')?.getAttribute('data-pinned')).toBe('true');
  expect(rowOrder()[0]).toBe('entry.bot.bot-old');

  roster.isOnline = () => false;
  await render(0);
  expect(byId('swipePin.bot.bot-host')).toBeNull();
  const hostButton = byId('entry.bot.bot-host')!.querySelector<HTMLElement>('[data-testid="row.bot"]')!;
  await act(async () => hostButton.click());
  expect(h.openTeammate).toHaveBeenCalledWith(hostBotUnpinned, { onOpened: undefined, request: tapped('companion', 'bot-host') });

  roster.isOnline = () => true;
  await render(0, { viewMode: 'icons' });
  const groupAvatar = byId('home.teammatesStrip.group..grp-1')!;
  await act(async () => groupAvatar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(byId('home.teammatesRowOptionsSheet')).toBeNull();
  const stripUnpin = byId('home.teammatesStrip.menu.group..grp-1.menu.item.unpin')!;
  expect(stripUnpin.textContent).toBe('devices.companions.unpin');
  await act(async () => stripUnpin.click());
  await render(0, { viewMode: 'list' });
  expect(byId('entry.group.grp-1')?.getAttribute('data-pinned')).toBe('false');
});

it('rolls back concurrent failed local pins per key and preserves oversized stored pin maps on write', async () => {
  const groupA = {
    key: 'chat:grp-a',
    host: { deviceId: '', deviceName: '' },
    item: { ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'grp-a' }, revision: '1', links: [],
      display: { title: 'Alpha', timestamp: 20 } },
  };
  const groupB = {
    key: 'chat:grp-b',
    host: { deviceId: '', deviceName: '' },
    item: { ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'grp-b' }, revision: '1', links: [],
      display: { title: 'Beta', timestamp: 10 } },
  };
  roster.error = null;
  roster.items = [];
  groups.items = [groupA, groupB];
  await render(0);

  vi.mocked(AsyncStorage.setItem)
    .mockRejectedValueOnce(new Error('DISK_FULL_A'))
    .mockRejectedValueOnce(new Error('DISK_FULL_B'));
  await act(async () => {
    const first = setMobileBotGroupPinned('owner', 'grp-a', true, 1_000);
    const second = setMobileBotGroupPinned('owner', 'grp-b', true, 2_000);
    expect(await Promise.all([first, second])).toEqual([false, false]);
  });
  expect(byId('entry.group.grp-a')?.getAttribute('data-pinned')).toBe('false');
  expect(byId('entry.group.grp-b')?.getAttribute('data-pinned')).toBe('false');

  vi.mocked(AsyncStorage.setItem)
    .mockRejectedValueOnce(new Error('DISK_FULL_1'))
    .mockRejectedValueOnce(new Error('DISK_FULL_2'));
  await act(async () => {
    const first = setMobileBotGroupPinned('owner', 'grp-a', true, 1_500);
    const second = setMobileBotGroupPinned('owner', 'grp-a', false);
    expect(await Promise.all([first, second])).toEqual([false, false]);
  });
  expect(byId('entry.group.grp-a')?.getAttribute('data-pinned')).toBe('false');

  const oversizedGroups: Record<string, number> = {};
  for (let i = 0; i < 200; i += 1) {
    oversizedGroups[`${'g'.repeat(400)}-${i}`] = 1_000 + i;
  }
  const oversizedRaw = JSON.stringify({ groups: oversizedGroups, bots: {} });
  expect(oversizedRaw.length).toBeGreaterThan(pinStoreTesting.maxWriteChars);
  const storageKey = `${pinStoreTesting.storagePrefix}${encodeURIComponent('owner')}`;
  h.disk.set(storageKey, oversizedRaw);

  await act(async () => {
    expect(await setMobileBotGroupPinned('owner', 'grp-a', true, 5_000)).toBe(true);
  });
  const savedRaw = h.disk.get(storageKey) ?? '';
  expect(savedRaw.length).toBeLessThanOrEqual(pinStoreTesting.maxWriteChars);
  const saved = JSON.parse(savedRaw) as { groups: Record<string, number> };
  expect(saved.groups['grp-a']).toBe(5_000);
  expect(saved.groups[`${'g'.repeat(400)}-199`]).toBe(1_199);
  expect(Object.keys(saved.groups).length).toBeGreaterThan(100);

  pinStoreTesting.reset();
  h.disk.clear();
  let resolveSlowHydrate: ((value: string | null) => void) | null = null;
  vi.mocked(AsyncStorage.getItem).mockImplementationOnce(
    () => new Promise<string | null>((resolve) => { resolveSlowHydrate = resolve; }),
  );
  h.owner = 'slow-owner';
  await render(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  await act(async () => {
    expect(await setMobileBotGroupPinned('slow-owner', 'grp-a', true, 7_000)).toBe(true);
  });
  expect(byId('entry.group.grp-a')?.getAttribute('data-pinned')).toBe('true');
  await act(async () => {
    resolveSlowHydrate?.(JSON.stringify({ groups: {}, bots: {} }));
    await Promise.resolve();
  });
  expect(byId('entry.group.grp-a')?.getAttribute('data-pinned')).toBe('true');

  pinStoreTesting.reset();
  h.disk.clear();
  const unpinOwnerKey = `${pinStoreTesting.storagePrefix}${encodeURIComponent('slow-unpin-owner')}`;
  h.disk.set(unpinOwnerKey, JSON.stringify({ groups: { 'grp-a': 8_000 }, bots: {} }));
  let resolveSlowUnpinHydrate: ((value: string | null) => void) | null = null;
  vi.mocked(AsyncStorage.getItem).mockImplementationOnce(
    () => new Promise<string | null>((resolve) => { resolveSlowUnpinHydrate = resolve; }),
  );
  h.owner = 'slow-unpin-owner';
  await render(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  await act(async () => {
    expect(await unpinMobileBotGroup('slow-unpin-owner', 'grp-a')).toBe(true);
  });
  await act(async () => {
    resolveSlowUnpinHydrate?.(JSON.stringify({ groups: { 'grp-a': 8_000 }, bots: {} }));
    await Promise.resolve();
  });
  expect(byId('entry.group.grp-a')?.getAttribute('data-pinned')).toBe('false');
  expect(JSON.parse(h.disk.get(unpinOwnerKey) ?? '{}').groups).toEqual({});
});

it('attempts failed fallback pin cleanup only once per owner and scopes in-flight pin locks per request', async () => {
  const hostBot = {
    key: 'host:bot-host',
    host: { deviceId: 'host', deviceName: 'Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-host' }, revision: '1', links: [],
      display: { title: 'Nova', timestamp: 100, pinned: false } },
  };
  roster.error = null;
  roster.items = [hostBot];
  groups.items = [];

  const storageKey = `${pinStoreTesting.storagePrefix}${encodeURIComponent('owner')}`;
  h.disk.set(storageKey, JSON.stringify({ groups: {}, bots: { [botPinFallbackKey('host', 'bot-host')]: 1_000 } }));
  const setItemMock = vi.mocked(AsyncStorage.setItem);
  setItemMock.mockRejectedValue(new Error('STORAGE_READONLY'));
  try {
    await render(0);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setItemMock).toHaveBeenCalledTimes(1);
  } finally {
    setItemMock.mockImplementation(async (key: string, value: string) => { h.disk.set(key, value); });
  }

  let resolveOwnerA: ((value: { effects: never[]; pinned: boolean; pinnedAt: number }) => void) | null = null;
  let resolveOwnerB: ((value: { effects: never[]; pinned: boolean; pinnedAt: number }) => void) | null = null;
  h.invoke
    .mockImplementationOnce(() => new Promise((resolve) => { resolveOwnerA = resolve; }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveOwnerB = resolve; }));

  await act(async () => byId('swipePin.bot.bot-host')!.click());
  expect(h.invoke).toHaveBeenCalledTimes(1);

  h.owner = 'owner-b';
  await render(0);
  await act(async () => byId('swipePin.bot.bot-host')!.click());
  expect(h.invoke).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveOwnerA?.({ effects: [], pinned: true, pinnedAt: 1_000 });
    await Promise.resolve();
    await Promise.resolve();
  });

  await act(async () => byId('swipePin.bot.bot-host')!.click());
  expect(h.invoke).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveOwnerB?.({ effects: [], pinned: true, pinnedAt: 2_000 });
    await Promise.resolve();
  });
});

const topicRow = (id: string, topicUnreadCount?: number) => ({ ...item, key: `host:${id}`, item: { ...item.item,
  ref: { ...item.item.ref, id }, display: { title: id, ...(topicUnreadCount === undefined ? {} : { unreadCount: 0, topicUnreadCount }) } } });
const renderTopicRows = (items: any[], overrides = {}) => render(0, { viewMode: 'list', context: { navigation: null, route: null,
  shared: { roster: { ...roster, items }, groups } } as any, ...overrides });
const shownRows = () => [...node.querySelectorAll('[data-testid^="entry.bot."]')].map(row => row.getAttribute('data-testid')!.slice('entry.bot.'.length));

it('brings a teammate with an unread topic out of the folded rows and folds it back once read', async () => {
  const items = (count: number) => [topicRow('one', 0), topicRow('two', 0), topicRow('three', 0), topicRow('four', 0), topicRow('five', count)];
  await renderTopicRows(items(2));
  expect(shownRows()).toEqual(['one', 'two', 'three', 'five']);
  expect(byId('home.teammatesMoreAttention')).toBeNull();
  await act(async () => byId('home.teammatesShowAll')!.click());
  expect(shownRows()).toEqual(['one', 'two', 'three', 'four', 'five']);
  await act(async () => byId('home.teammatesShowAll')!.click());
  await renderTopicRows(items(0));
  expect(shownRows()).toEqual(['one', 'two', 'three']);
});

it('drops the fold when every remaining teammate has an unread topic and stays folded for an older computer', async () => {
  await renderTopicRows([topicRow('one', 0), topicRow('two', 0), topicRow('three', 0), topicRow('four', 1)]);
  expect(shownRows()).toEqual(['one', 'two', 'three', 'four']);
  expect(byId('home.teammatesShowAll')).toBeNull();
  await renderTopicRows([topicRow('one'), topicRow('two'), topicRow('three'), topicRow('four')]);
  expect(shownRows()).toEqual(['one', 'two', 'three']);
  expect(byId('home.teammatesShowAll')).not.toBeNull();
});

it('lights the folded header and the avatar for a teammate whose only unread is in a topic', async () => {
  h.collapsed = true;
  await renderTopicRows([topicRow('one', 0)]);
  expect(byId('home.teammatesAttention')).toBeNull();
  expect(node.querySelector('[data-testid="teammate.status.unread"]')).toBeNull();
  await renderTopicRows([topicRow('one', 1)]);
  expect(byId('home.teammatesAttention')).not.toBeNull();
  expect(byId('home.teammatesStrip.bot.host.one')!.querySelector('[data-testid="teammate.status.unread"]')).not.toBeNull();
});

it.each([
  { name: 'only its main chat is unread', unread: true, display: { lastReadAt: 100, unreadCount: 1, topicUnreadCount: 0 }, lit: true },
  { name: 'the latest reply was already read here', display: { lastReadAt: 100, unreadCount: 1, topicUnreadCount: 0 }, lit: false },
  { name: 'the computer has read what this phone still calls new', unread: true, display: { lastReadAt: 100, unreadCount: 0, topicUnreadCount: 0 }, lit: false },
])('uses the row’s count for the header, show-all and avatar dots when $name', async ({ unread, display, lit }: { unread?: boolean; display: object; lit: boolean }) => {
  const last = { ...item, key: 'host:last', item: { ...item.item, ref: { ...item.item.ref, id: 'last' }, display: { title: 'last', ...display } } };
  if (unread) h.unreadIds.add('last');
  try {
    await renderTopicRows([topicRow('one', 0), topicRow('two', 0), topicRow('three', 0), last]);
    expect(byId('home.teammatesMoreAttention') !== null).toBe(lit);
    h.collapsed = true;
    await renderTopicRows([topicRow('one', 0), topicRow('two', 0), topicRow('three', 0), last]);
    expect(byId('home.teammatesAttention') !== null).toBe(lit);
    expect(byId('home.teammatesStrip.bot.host.last')!.querySelector('[data-testid="teammate.status.unread"]') !== null).toBe(lit);
  } finally { h.unreadIds.clear(); }
});

it('renders a single pin divider between pinned and unpinned avatars in the strip and removes it when uniform or unpinned', async () => {
  const pinnedBot = {
    key: 'host:bot-pinned',
    host: { deviceId: 'host', deviceName: 'Mac' },
    item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-pinned' },
      revision: '1',
      links: [],
      display: { title: 'PinnedBot', timestamp: 100, pinned: true, pinnedAt: 2_000 },
    },
  };
  const unpinnedBot = {
    key: 'host:bot-plain',
    host: { deviceId: 'host', deviceName: 'Mac' },
    item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-plain' },
      revision: '1',
      links: [],
      display: { title: 'PlainBot', timestamp: 500, pinned: false },
    },
  };
  const pinnedGroup = {
    key: 'chat:grp-pinned',
    host: { deviceId: '', deviceName: '' },
    item: {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'grp-pinned' },
      revision: '1',
      links: [],
      display: { title: 'PinnedGroup', timestamp: 50 },
    },
  };
  roster.error = null;
  roster.items = [unpinnedBot];
  groups.items = [pinnedGroup];

  await render(0, { viewMode: 'icons' });
  expect(byId('home.teammatesStrip.pinDivider')).toBeNull();

  await act(async () => {
    await setMobileBotGroupPinned('owner', 'grp-pinned', true, 3_000);
  });
  roster.items = [unpinnedBot, pinnedBot];
  await render(0, { viewMode: 'icons' });

  const strip = byId('home.teammatesStrip')!;
  const divider = byId('home.teammatesStrip.pinDivider')!;
  expect(divider).not.toBeNull();
  expect(divider.getAttribute('data-fill')).toBe(palettes.dark.border);
  const stripChildIds = Array.from(strip.children).map((node) => node.getAttribute('data-testid'));
  expect(stripChildIds).toEqual([
    'home.teammatesStrip.menu.group..grp-pinned',
    'home.teammatesStrip.menu.bot.host.bot-pinned',
    'home.teammatesStrip.pinDivider',
    'home.teammatesStrip.menu.bot.host.bot-plain',
  ]);

  roster.items = [pinnedBot];
  await render(0, { viewMode: 'icons' });
  expect(byId('home.teammatesStrip.pinDivider')).toBeNull();

  roster.items = [unpinnedBot];
  await render(0, { viewMode: 'icons' });
  expect(byId('home.teammatesStrip.pinDivider')).not.toBeNull();

  const groupAvatar = byId('home.teammatesStrip.group..grp-pinned')!;
  await act(async () => groupAvatar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  await act(async () => byId('home.teammatesStrip.menu.group..grp-pinned.menu.item.unpin')!.click());
  expect(byId('home.teammatesStrip.pinDivider')).toBeNull();
});

it.each([
  { pinned: false, retry: false },
  { pinned: true, retry: false },
  { pinned: false, retry: true },
])('keeps the confirmed toggle across a refresh without new data and accepts later revisions (pinned=$pinned, failed reversal=$retry)', async ({ pinned, retry }) => {
  const bot = (revision: string) => ({
    key: 'host:bot-host',
    host: { deviceId: 'host', deviceName: 'Mac' },
    item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-host' },
      revision,
      links: [],
      display: { title: 'Nova', timestamp: Number(revision) * 100, pinned, pinnedAt: pinned ? 1000 : 0 },
    },
  });
  roster.error = null;
  roster.items = [bot('1')];
  groups.items = [];

  let confirm!: () => void;
  let finishRefresh!: () => void;
  let failReversal!: () => void;
  const previousRefresh = roster.refresh;
  h.invoke.mockImplementationOnce(() => new Promise((resolve) => {
    confirm = () => resolve({ effects: [], pinned: !pinned, pinnedAt: pinned ? 0 : 1500 });
  }));
  roster.refresh = vi.fn(() => new Promise<void>((resolve) => { finishRefresh = resolve; }));
  const displayed = () => byId('entry.bot.bot-host')?.getAttribute('data-pinned');
  const toggle = () => act(async () => byId('swipePin.bot.bot-host')!.click());

  try {
    await render(0);
    await toggle();
    expect(displayed()).toBe(String(!pinned));
    roster.items = [bot('2')];
    await render(0);
    expect(displayed()).toBe(String(!pinned));
    await act(async () => confirm());
    expect(displayed()).toBe(String(!pinned));
    expect(roster.refresh).toHaveBeenCalledTimes(1);

    if (retry) {
      h.invoke.mockImplementationOnce(() => new Promise((_, reject) => {
        failReversal = () => reject(new Error('NETWORK_DOWN'));
      }));
      await toggle();
      expect(displayed()).toBe(String(pinned));
    }
    await act(async () => finishRefresh());
    if (retry) {
      await act(async () => failReversal());
      expect(h.alert).toHaveBeenCalledWith('devices.companions.pinFailed');
    }
    expect(displayed()).toBe(String(!pinned));

    roster.items = [bot('3')];
    await render(0);
    expect(displayed()).toBe(String(pinned));
  } finally {
    roster.refresh = previousRefresh;
  }
});
