// @vitest-environment jsdom
import { act, createContext, createElement as el, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const selection = createContext<'none' | 'custom'>('none');
const h = vi.hoisted(() => ({ selected: 'none' as 'none' | 'custom', mode: 'light' as 'dark' | 'light', awaiting: new Set<string>(), unread: new Set<string>(), realCache: false, user: 'owner',
  listeners: new Set<() => void>(), rowRenders: [] as string[], query: vi.fn() }));
vi.mock('@/session/useRemoteCompanionQuery', () => ({ useRemoteCompanionQuery: h.query }));
vi.mock('@/session/TopicRenameMenu', () => ({ TopicRenameMenu: ({ session, children }: any) => children({ title: session?.title?.trim() }) }));
vi.mock('react-native-reanimated', async () => (await import('./homeRowFixture')).rowReanimatedModule(({ testID }: any) => el('i', { 'data-testid': testID })));
vi.mock('@/platform/gestureHandler', async () => (await import('./homeRowFixture')).rowGestureModule);
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  LayoutAnimation: { configureNext: vi.fn(), Presets: { easeInEaseOut: {} } },
  View: ({ children, testID, style }: any) => el('div', { 'data-testid': testID, style: Object.assign({}, ...[style].flat().filter(Boolean)) }, children),
  Pressable: ({ children, testID, accessibilityLabel, disabled, onPress, onLongPress, style }: any) => {
    if (testID?.startsWith('teammates.item.')) h.rowRenders.push(testID);
    return el('button', { 'data-testid': testID, 'aria-label': accessibilityLabel, disabled, onClick: onPress,
      onContextMenu: onLongPress ? (event: MouseEvent) => { event.preventDefault(); onLongPress(); } : undefined,
      'data-fill': Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style].flat(Infinity)).backgroundColor,
      style: Object.assign({}, ...[typeof style === 'function' ? style({ pressed: false }) : style].flat(Infinity).filter(Boolean)) }, children);
  },
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
}));
vi.mock('@/session/listDisclosureTransition', () => ({ useDisclosurePrepare: () => () => {} }));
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
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: async () => ({ blocks: [] }) }) }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: {
  subscribe: (listener: () => void) => { h.listeners.add(listener); return () => { h.listeners.delete(listener); }; },
  subscribeHomeStatus: (listener: () => void) => { h.listeners.add(listener); return () => { h.listeners.delete(listener); }; },
  getSessionLiveActivity: (id: string) => h.awaiting.has(id) ? { phase: 'needs-interaction' } : null,
  getPendingInteractions: () => [],
} }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: ({ active }: any) => active ? el('i', { 'data-testid': 'ring' }) : null }));
vi.mock('@/session/SessionRightSpinner', () => ({ SessionRightSpinner: ({ testID }: any) => el('i', { 'data-testid': testID }) }));
vi.mock('@/session/BotGroupList', () => ({ OFFLINE_AVATAR_OPACITY: 0.45,
  BotGroupListRow: ({ row, active, pinned, onPress, onLongPress, onTogglePin, statusOverride, trailingAction }: any) => el('div', null,
    el('button', {
      'data-testid': `group.${row.item.ref.id}`,
      'data-group-status': statusOverride,
      'data-active': String(!!active),
      'data-pinned': String(Boolean(pinned)),
      onClick: onPress,
      onContextMenu: onLongPress ? (event: MouseEvent) => { event.preventDefault(); onLongPress(); } : undefined,
    }, row.item.display.title),
    trailingAction ?? null,
    onTogglePin ? el('button', { 'data-testid': `group.pin.${row.item.ref.id}`, onClick: onTogglePin }, 'pin') : null) }));
vi.mock('@/session/SwipeableCompanionRow', () => ({
  SwipeableCompanionRow: ({ children, enabled = true, registry, onTogglePin, actionTestID }: any) => el('div', null,
    children,
    enabled && registry && onTogglePin ? el('button', { 'data-testid': actionTestID, onClick: onTogglePin }, 'pin') : null),
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children), TextInput: ({ testID, autoFocus }: any) => el('input', { 'data-testid': testID, 'data-autofocus': String(autoFocus) }) }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowEmptyState: ({ title, copy }: any) => el('div', null, title, copy),
  RemoteListSyncingPlaceholder: ({ testID }: any) => el('div', { 'data-testid': testID }),
  StatusDot: ({ tone }: any) => el('i', { 'data-testid': 'status-dot', 'data-tone': tone }) }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null, ChevronRight: () => null, MessageSquare: () => null,
  Pin: ({ testID }: any) => el('i', { 'data-testid': testID ?? 'icon-pin' }),
  PinOff: () => null, RefreshCw: () => null, Search: () => null, X: () => null,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, options?: { count?: number }) => options?.count === undefined ? key : `${key}:${options.count}`,
  i18n: { language: 'en' },
}) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'owner' } }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const colors = { ...tokens.lightColors, statusDone: 'green', statusError: 'red', textTertiary: 'gray' };
  return { ...tokens, useThemedStyles: (factory: (value: typeof colors) => unknown) => factory(colors), useTheme: () => ({ colors: palettes[h.mode], mode: h.mode }) };
});
vi.mock('@/theme/wallpaper', async importOriginal => ({ ...await importOriginal<typeof import('@/theme/wallpaper')>(),
  useWallpaper: () => ({ selected: useContext(selection), appearance: { visibility: 100, blur: 0 } }) }));
vi.mock('@/session/WorkingStatusText', () => ({ WorkingStatusText: ({ text }: any) => el('span', null, text) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async () => null, setItem: async () => {}, removeItem: async () => {}, getAllKeys: async () => [], multiRemove: async () => {},
} }));
vi.mock('@/device-link/remoteResourceCache', async importOriginal => {
  const real = await importOriginal<typeof import('@/device-link/remoteResourceCache')>();
  return { ...real,
    isRemoteResourceUnread: (...args: Parameters<typeof real.isRemoteResourceUnread>) => h.realCache ? real.isRemoteResourceUnread(...args) : h.unread.has(args[2]) };
});
vi.mock('@/session/sessionList', () => ({ formatRemoteSessionSidebarTime: () => '' }));
vi.mock('@/utils/useMinuteNow', () => ({ useMinuteNow: () => Date.now() }));
import { palettes } from '@/theme/tokens';
import { wallpaperReadingFill } from '@/theme/wallpaper';
import { HomeActiveSelectionProvider } from '@/session/HomeActiveSelectionContext';
import { teammateRowState, useTeammateEntries, useTeammateRowRenderer } from '../session/TeammateList';
import { groupHomeTeammateTasks } from '../session/teammateWorkspaceTasks';
import * as markdown from '../session/messageMarkdown';
import { beginPendingOpen, cancelWaitingOpen } from '../session/pendingOpen';
import { touchRow } from './homeRowFixture';
function Rows(props: Parameters<typeof useTeammateRowRenderer>[0]) {
  const entries = useTeammateEntries(props.items, props.groups?.items);
  const render = useTeammateRowRenderer(props);
  return el('div', null, entries.map((entry, index) => render(entry, index === entries.length - 1)));
}
const item = { key: 'host:bot', host: { deviceId: 'host', deviceName: 'Computer identity' }, item: {
  ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, revision: '1', links: [], display: { title: 'Mimi', preview: 'Last reply' },
} };
let root: Root; let node: HTMLDivElement;
beforeEach(() => { h.rowRenders = []; h.awaiting.clear(); h.unread.clear(); Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); node = document.createElement('div'); root = createRoot(node); });
afterEach(async () => { await act(async () => root.unmount()); vi.restoreAllMocks(); });
async function render(online = true) {
  await act(async () => root.render(el(selection.Provider, { value: h.selected }, el(Rows, { items: [item], isOnline: () => online, onSelect: vi.fn() }))));
}
it.each(['dark', 'light'] as const)('backs the real companion name and reply preview in %s mode', async mode => {
  h.mode = mode;
  for (const selected of ['custom', 'none'] as const) {
    h.selected = selected;
    await render();
    const row = node.querySelector('button')!;
    expect(row.textContent).toContain('Mimi');
    expect(row.textContent).toContain('Last reply');
    expect(row.getAttribute('data-fill')).toBe(selected === 'none' ? null :
      wallpaperReadingFill(palettes[mode].surface, mode, { visibility: 100, blur: 0 }));
  }
});
function topicList() {
  const row = { ...item, item: { ...item.item, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'dm' } }] } };
  const onSelect = vi.fn();
  const onOpen = vi.fn();
  const toggle = vi.fn();
  const show = (expanded = true, online = true) => act(async () => root.render(el(Rows, {
    items: [row] as never, isOnline: () => online, onSelect,
    teammateKeyForRow: () => 'tm', onToggleTeammateTasks: toggle, expandedTasksByKey: { tm: expanded },
    threads: { active: true, refreshKey: 1, onOpen },
  })));
  return { row, onSelect, onOpen, toggle, show };
}

it('uses generic disclosure labels when only conversation topics can be shown', async () => {
  const { show } = topicList();
  h.query.mockReturnValue({ online: true, value: [] });
  const toggle = () => node.querySelector('[data-testid="teammates.tasksToggle.host.bot"]');
  await show(false);
  expect(toggle()?.getAttribute('aria-label')).toBe('Mimi, devices.glance.showMore');
  await show(true);
  expect(toggle()?.getAttribute('aria-label')).toBe('Mimi, devices.glance.showLess');
  await show(false, false);
  expect(toggle()).toBeNull();
});

it('opens an existing topic under its companion without querying collapsed rows or changing the main conversation', async () => {
  const { row, onSelect, onOpen, toggle, show } = topicList();
  const first = { sessionId: 'old', rootSessionId: 'dm', rootClientId: 'm1', lastReplyAt: 42, replyCount: 1 };
  const recent = { ...first, sessionId: 'recent', rootClientId: 'm2', lastReplyAt: 162 };
  const session = { id: 'recent', title: 'Trip details', status: 'active', source: 'bot' };
  h.query.mockReset().mockImplementation((_device, channel, args) => ({
    online: true,
    value: channel === 'local-db:bots:dm-thread:list'
      ? [first, { ...recent, sessionId: 'foreign', rootSessionId: 'another' }, recent]
      : args[0] === 'recent' ? session : { ...session, id: args[0], title: 'Earlier plans' },
  }));
  const button = (id: string) => node.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  await show(false);
  expect(h.query).not.toHaveBeenCalled();
  expect(button('teammates.tasksToggle.host.bot')).not.toBeNull();
  await act(async () => button('teammates.tasksToggle.host.bot')!.click());
  expect(toggle).toHaveBeenCalledWith('tm', false);
  await show(true);
  expect(h.query).toHaveBeenCalledWith('host', 'local-db:bots:dm-thread:list', [{ botId: 'bot', rootSessionId: 'dm' }],
    expect.objectContaining({ active: true, refreshKey: 1 }));
  expect(node.textContent).toMatch(/Trip details.*Earlier plans/);
  expect(h.query.mock.calls.some(([, , args]) => args[0] === 'foreign')).toBe(false);
  await act(async () => button('home.teammateThread.recent')!.click());
  expect(onOpen).toHaveBeenCalledWith(row, session, recent);
  expect(onSelect).not.toHaveBeenCalled();
  await act(async () => button('teammates.item.host.bot')!.click());
  expect(onSelect).toHaveBeenCalledWith(row);
  await show(true, false);
  expect(button('home.teammateThread.recent')).toBeNull();
  await show(false);
  expect(button('home.teammateThread.recent')).toBeNull();
});

it('makes topics answer the touch, and lights only the one being opened on its own device', async () => {
  const thread = { sessionId: 'old', rootSessionId: 'dm', rootClientId: 'm1', lastReplyAt: 42, replyCount: 1 };
  h.query.mockReset().mockImplementation((_device, channel, args) => ({
    online: true,
    value: channel === 'local-db:bots:dm-thread:list' ? [thread, { ...thread, sessionId: 'recent', lastReplyAt: 162 }]
      : { id: args[0], title: args[0], status: 'active', source: 'bot' },
  }));
  await topicList().show();
  const finger = touchRow('home.teammateThread.recent');
  expect(finger.gesture.enabled).toBe(true);
  const lit = () => [...node.querySelectorAll('button')].filter(row => row.querySelector('[data-testid="home.pendingOpen"]')).map(row => row.dataset.testid);
  try {
    await act(async () => { beginPendingOpen({ kind: 'task', id: 'recent', deviceId: 'other-host' }); });
    expect(lit()).toEqual([]);
    await act(async () => { beginPendingOpen({ kind: 'task', id: 'recent', deviceId: 'host' }); });
    expect(lit()).toEqual(['home.teammateThread.recent']);
  } finally { await act(async () => cancelWaitingOpen()); }
});

it('loads only visible topic titles and excludes archived, empty or mismatched sessions', async () => {
  const topics = Array.from({ length: 8 }, (_, i) => ({
    rootSessionId: 'dm', rootClientId: 'm' + i, sessionId: 'thread' + i, replyCount: i, lastReplyAt: i,
  }));
  const titles = new Set<string>();
  h.query.mockReset().mockImplementation((_device, channel, args) => {
    if (channel === 'local-db:bots:dm-thread:list') return { online: true, value: topics };
    const id = args[0];
    titles.add(id);
    return { online: true, value: {
      id: id === 'thread1' ? 'other' : id, title: id,
      status: id === 'thread2' ? 'archived' : 'active', source: id === 'thread3' ? 'desktop' : 'bot',
    } };
  });
  await topicList().show();
  expect([...titles]).toEqual(['thread7', 'thread6', 'thread5']);
  const toggle = node.querySelector<HTMLButtonElement>('[data-testid="home.teammateThreadsMore.bot"]')!;
  await act(async () => toggle.click());
  expect(titles.has('thread0')).toBe(false);
  expect(node.textContent).toContain('thread4');
  expect(node.textContent).not.toMatch(/thread[123]/);
  await act(async () => toggle.click());
  expect(node.textContent).not.toContain('thread4');
});

it('offers a retry for a failed topic list and keeps older hosts usable', async () => {
  const retry = vi.fn();
  const { show } = topicList();
  const renderIssue = async (cause: unknown) => {
    h.query.mockReturnValue({ online: true, value: null, error: true, cause, refresh: retry });
    await show();
  };
  await renderIssue(new Error('unavailable'));
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="home.teammateTasks.tm"] button')!.click());
  expect(retry).toHaveBeenCalledOnce();
  await renderIssue({ code: 'CHANNEL_NOT_ALLOWED' });
  expect(node.textContent).toContain('groupChat.thread.unavailableTitle');
  expect(node.textContent).not.toContain('devices.resources.retry');
  expect(node.querySelector('[data-testid="teammates.item.host.bot"]')).not.toBeNull();
});

it('distinguishes a pending title from a missing row and only opens a recovered topic', async () => {
  const thread = { sessionId: 'topic-1', rootSessionId: 'dm', rootClientId: 'root-1', lastReplyAt: 10, replyCount: 1 };
  const session = { id: 'topic-1', title: 'Notes', status: 'active', source: 'bot' };
  const { show, onOpen, row } = topicList();
  const refresh = vi.fn();
  const button = () => node.querySelector<HTMLButtonElement>('[data-testid="home.teammateThread.topic-1"]')!;
  const renderTitle = async (missing: boolean, value: typeof session | null) => {
    h.query.mockReset().mockImplementation((_device, channel) => channel === 'local-db:bots:dm-thread:list'
      ? { online: true, value: [thread] }
      : { online: true, error: false, missing, value, refresh });
    await show();
  };
  await renderTitle(false, null);
  expect(button().textContent).toContain('devices.resources.loading');
  expect(button().getAttribute('aria-label')).toBe('devices.resources.loading');
  expect(button().disabled).toBe(true);
  await act(async () => button().click());
  expect(refresh).not.toHaveBeenCalled();
  await renderTitle(true, null);
  expect(button().textContent).toContain('devices.resources.retry');
  expect(button().getAttribute('aria-label')).toBe('devices.resources.retry');
  expect(button().disabled).toBe(false);
  await act(async () => button().click());
  expect(refresh).toHaveBeenCalledOnce();
  expect(onOpen).not.toHaveBeenCalled();
  await renderTitle(false, session);
  expect(button().textContent).toContain(session.title);
  await act(async () => button().click());
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(row, session, thread);
});

it('opens each same-named companion topic on its own device and retries a failed title row', async () => {
  const rowA = { ...item, key: 'device-a:bot', host: { deviceId: 'device-a', deviceName: 'Device A' },
    item: { ...item.item, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'dm' } }] } };
  const rowB = { ...item, key: 'device-b:bot', host: { deviceId: 'device-b', deviceName: 'Device B' },
    item: { ...item.item, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'dm' } }] } };
  const threadA = { sessionId: 'thread-a', rootSessionId: 'dm', rootClientId: 'm-a', lastReplyAt: 10, replyCount: 1 };
  const threadB = { sessionId: 'thread-b', rootSessionId: 'dm', rootClientId: 'm-b', lastReplyAt: 10, replyCount: 1 };
  const sessionA = { id: 'thread-a', title: 'Topic A', status: 'active', source: 'bot' };
  const sessionB = { id: 'thread-b', title: 'Topic B', status: 'active', source: 'bot' };
  let failedB = true;
  const refreshB = vi.fn();
  h.query.mockReset().mockImplementation((device: string, channel: string, args: string[]) => {
    if (channel === 'local-db:bots:dm-thread:list') {
      return { online: true, value: device === 'device-a' ? [threadA] : [threadB] };
    }
    if (device === 'device-b' && failedB) {
      return { online: true, value: null, error: true, cause: new Error('unavailable'), refresh: refreshB };
    }
    return { online: true, value: args[0] === 'thread-a' ? sessionA : sessionB };
  });
  const onOpen = vi.fn();
  const show = () => act(async () => root.render(el(Rows, {
    items: [rowA, rowB] as never, isOnline: () => true, onSelect: vi.fn(),
    teammateKeyForRow: row => row.host.deviceId, onToggleTeammateTasks: vi.fn(),
    expandedTasksByKey: { 'device-a': true, 'device-b': true },
    threads: { active: true, refreshKey: 1, onOpen },
  })));
  await show();
  expect(h.query).toHaveBeenCalledWith('device-a', 'local-db:bots:dm-thread:list', [{ botId: 'bot', rootSessionId: 'dm' }],
    expect.objectContaining({ active: true, refreshKey: 1 }));
  expect(h.query).toHaveBeenCalledWith('device-b', 'local-db:bots:dm-thread:list', [{ botId: 'bot', rootSessionId: 'dm' }],
    expect.objectContaining({ active: true, refreshKey: 1 }));
  expect(node.textContent).toContain('Topic A');
  expect(node.textContent).toContain('devices.resources.retry');
  expect(node.textContent).not.toContain('Topic B');
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="home.teammateThread.thread-b"]')!.click());
  expect(refreshB).toHaveBeenCalledOnce();
  expect(onOpen).not.toHaveBeenCalled();
  failedB = false;
  await show();
  expect(node.textContent).toContain('Topic B');
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="home.teammateThread.thread-b"]')!.click());
  expect(onOpen).toHaveBeenLastCalledWith(rowB, sessionB, threadB);
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="home.teammateThread.thread-a"]')!.click());
  expect(onOpen).toHaveBeenLastCalledWith(rowA, sessionA, threadA);
});

it('lights only the companion row being opened', async () => {
  const other = { ...item, key: 'host:other', item: { ...item.item, ref: { ...item.item.ref, id: 'other' }, display: { title: 'Aster' } } };
  await act(async () => root.render(el(Rows, { items: [item, other], isOnline: () => true, onSelect: vi.fn() })));
  const lit = () => [...node.querySelectorAll('button')].filter(row => row.querySelector('[data-testid="home.pendingOpen"]')).map(row => row.textContent!.match(/Mimi|Aster/)![0]);
  try {
    await act(async () => { beginPendingOpen({ kind: 'companion', id: 'other', deviceId: 'host' }); });
    expect(lit()).toEqual(['Aster']);
    await act(async () => { beginPendingOpen({ kind: 'companion', id: 'bot', deviceId: 'host' }); });
    expect(lit()).toEqual(['Mimi']);
  } finally { await act(async () => cancelWaitingOpen()); }
});
it('marks an offline teammate in words, without device identity', async () => {
  await render(false);
  expect(node.textContent).not.toMatch(/Computer identity/);
  expect(node.textContent).toContain('devices.resources.hostOffline');
  expect(node.textContent).toContain('Last reply');
});
it('shows readable message previews rather than Markdown delimiters or link targets', async () => {
  const formatted = { ...item, item: { ...item.item, display: {
    title: 'Mimi', preview: '**Ready** — [Weekly brief](https://example.com/brief)\n`notes.md`',
  } } };
  await act(async () => root.render(el(Rows, { items: [formatted], isOnline: () => true,
    onSelect: vi.fn() })));
  expect(node.textContent).toContain('Ready — Weekly brief notes.md');
  expect(node.textContent).not.toMatch(/\*\*|https:\/\/|`/);
});

it('shows shared public generation and one working dot, then offline error', async () => {
  const busy = { ...item, item: { ...item.item, display: { ...item.item.display,
    preview: 'Raw tool commentary', generation: { phase: 'replying', startedAt: 1 } } } };
  await act(async () => root.render(el(Rows, { items: [busy], isOnline: () => true,
    onSelect: vi.fn() })));
  expect(node.textContent).toContain('devices.companions.working.replying');
  expect(node.textContent).not.toContain('Raw tool commentary');
  expect(node.querySelector('[data-testid="teammate.status.running"]')).not.toBeNull();
  await render(false);
  expect(node.querySelector('[data-testid="teammate.status.error"]')).not.toBeNull();
  expect(node.textContent).not.toContain('devices.companions.working.replying');
});

it('does not invent an offline error while the roster is unverified', async () => {
  for (const connected of [true, null]) {
    await act(async () => root.render(el(Rows, { items: [item], isOnline: () => false,
      connectionState: () => connected, onSelect: vi.fn() })));
    expect(node.textContent).not.toContain('devices.resources.hostOffline');
    expect(node.querySelector('[data-testid="teammate.status.error"]')).toBeNull();
    if (connected === null) expect(node.textContent).toContain('devices.resources.connectionUnknown');
  }
});

it('falls back to the description, then an invitation, and flags a teammate that needs attention', async () => {
  const described = { ...item, key: 'host:described', item: { ...item.item, ref: { ...item.item.ref, id: 'described' },
    display: { title: 'Aster', subtitle: 'Weekly reports' } } };
  const empty = { ...item, key: 'host:empty', item: { ...item.item, ref: { ...item.item.ref, id: 'empty' },
    display: { title: 'Nova', status: { label: 'Needs attention', tone: 'warning' } } } };
  await act(async () => root.render(el(Rows, { items: [described, empty], isOnline: () => true,
    onSelect: vi.fn() })));
  expect(node.textContent).toContain('Weekly reports');
  expect(node.textContent).toContain('devices.companions.startChat');
  const flags = node.querySelectorAll('[data-testid="teammate.attention"]');
  expect(flags).toHaveLength(1);
  expect(flags[0].textContent).toBe('Needs attention · ');
});

it('keeps every row 78pt with the divider on the text column, none under the last row', async () => {
  const second = { ...item, key: 'host:second', item: { ...item.item, ref: { ...item.item.ref, id: 'second' }, display: { title: 'Aster', preview: 'Hi' } } };
  await act(async () => root.render(el(Rows, { items: [item, second], isOnline: () => true,
    onSelect: vi.fn() })));
  const rows = [...node.querySelectorAll('[data-testid^="teammates.item."]')] as HTMLElement[];
  expect(rows.map((row) => row.style.height)).toEqual(['78px', '78px']);
  const bodies = rows.map((row) => row.children[1] as HTMLElement);
  expect(bodies[0].style.borderBottomWidth).toBe('1px');
  expect(bodies[1].style.borderBottomWidth).toBe('');
});

it('shows the computer name only when two teammates share a name, on the title line', async () => {
  const twin = { ...item, key: 'other:bot', host: { deviceId: 'other', deviceName: 'Office iMac' } };
  await act(async () => root.render(el(Rows, { items: [item, twin], isOnline: () => true,
    onSelect: vi.fn() })));
  expect(node.textContent).toContain('· Computer identity');
  expect(node.textContent).toContain('· Office iMac');
});

it('distinguishes unnamed teammate hosts in visible and accessible labels', async () => {
  const rows = ['host-b', 'host-a'].map(deviceId => ({ ...item, key: `${deviceId}:bot`,
    host: { deviceId, deviceName: deviceId } }));
  const onSelect = vi.fn();
  await act(async () => root.render(el(Rows, { items: rows, isOnline: () => true, onSelect })));
  for (const [id, ordinal] of [['host-a', 1], ['host-b', 2]] as const) {
    const row = node.querySelector(`[data-testid="teammates.item.${id}.bot"]`) as HTMLButtonElement;
    expect(row.textContent).toContain(`Unnamed computer (${ordinal})`);
    expect(row.getAttribute('aria-label')).toContain(`Unnamed computer (${ordinal})`);
    await act(async () => row.click());
    expect(onSelect).toHaveBeenLastCalledWith(rows.find(item => item.host.deviceId === id));
  }
});

it('prefixes a teammate stopped on a question or permission with 「等你确认」', async () => {
  const waiting = { ...item, item: { ...item.item, links: [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: 's1' } }] } };
  h.awaiting = new Set(['s1']);
  await act(async () => root.render(el(Rows, { items: [waiting], isOnline: () => true,
    onSelect: vi.fn() })));
  expect(node.textContent).toContain('devices.companions.awaiting · Last reply');
  h.awaiting = new Set();
});

it('labels nested task toggles by awaiting count while keeping other tasks expandable', async () => {
  const makeSummary = (awaitingCount: number, total: number) => {
    const tasks = Array.from({ length: total }, (_, index) => ({
      session: { id: `child-task-${index}`, title: `Child task ${index}`, status: 'active', deviceLinkDeviceId: 'host' },
      status: index < awaitingCount ? 'awaiting' : 'running',
    }));
    const awaiting = tasks.slice(0, awaitingCount);
    const working = tasks.slice(awaitingCount);
    return {
      sidebarTasks: tasks,
      allTasks: tasks,
      inbox: awaiting,
      working,
      snoozed: [],
      archived: [],
      inboxCount: awaiting.length,
      workingCount: working.length,
      snoozedCount: 0,
      archivedCount: 0,
      awaitingCount,
      errorCount: 0,
      unreadDoneCount: awaitingCount > 0 ? 0 : working.length,
      unreadDoneKeys: [],
    };
  };
  const props = (awaiting: number, expanded = false) => ({
    items: [item],
    isOnline: () => true,
    onSelect: vi.fn(),
    teammateKeyForRow: () => 'tm',
    taskSummaries: new Map([['tm', makeSummary(awaiting, 3) as any]]),
    expandedTasksByKey: { tm: expanded },
    onToggleTeammateTasks: vi.fn(),
    onOpenTask: vi.fn(),
  });
  const toggle = () => node.querySelector('[data-testid="teammates.tasksToggle.host.bot"]');
  await act(async () => root.render(el(selection.Provider, { value: 'none' }, el(Rows, props(2)))));
  expect(toggle()?.getAttribute('aria-label')).toBe('Mimi, devices.companions.needsResponse:2');
  await act(async () => root.render(el(selection.Provider, { value: 'none' }, el(Rows, props(0)))));
  expect(toggle()?.getAttribute('aria-label')).toBe('Mimi, devices.companions.expandNested');
  await act(async () => root.render(el(selection.Provider, { value: 'none' }, el(Rows, props(2, true)))));
  expect(toggle()?.getAttribute('aria-label')).toBe('Mimi, devices.companions.collapseNested');

  const group = {
    key: 'host:g1',
    host: item.host,
    item: {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' },
      revision: '1',
      links: [],
      display: { title: 'Launch' },
    },
  };
  const groupProps = (awaiting: number, expanded = false) => ({
    items: [],
    isOnline: () => true,
    onSelect: vi.fn(),
    groups: { items: [group], isOnline: () => true, onSelect: vi.fn() },
    groupTaskSummaries: new Map([['g1', makeSummary(awaiting, 3) as any]]),
    expandedTasksByKey: { 'group:g1': expanded },
    onOpenTask: vi.fn(),
    onToggleTeammateTasks: vi.fn(),
  });
  const groupToggle = () => node.querySelector('[data-testid="botGroups.tasksToggle.host.g1"]');
  await act(async () => root.render(el(selection.Provider, { value: 'none' }, el(Rows, groupProps(2)))));
  expect(groupToggle()?.getAttribute('aria-label')).toBe('Launch, devices.companions.needsResponse:2');
  await act(async () => root.render(el(selection.Provider, { value: 'none' }, el(Rows, groupProps(0)))));
  expect(groupToggle()?.getAttribute('aria-label')).toBe('Launch, devices.companions.expandNested');
  await act(async () => root.render(el(selection.Provider, { value: 'none' }, el(Rows, groupProps(2, true)))));
  expect(groupToggle()?.getAttribute('aria-label')).toBe('Launch, devices.companions.collapseNested');
});

it('mixes group chats into the list by latest activity', async () => {
  const older = { ...item, item: { ...item.item, display: { title: 'Mimi', preview: 'Old', timestamp: 1 } } };
  const group = { key: 'host:g1', host: item.host, item: { ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' }, revision: '1', links: [],
    display: { title: 'Launch', timestamp: 5 } } };
  const onGroup = vi.fn();
  await act(async () => root.render(el(Rows, { items: [older], isOnline: () => true,
    onSelect: vi.fn(),
    groups: { items: [group], isOnline: () => true, onSelect: onGroup } })));
  const order = [...node.querySelectorAll('[data-testid^="teammates.item."], [data-testid^="group."]')].map((entry) => entry.getAttribute('data-testid'));
  expect(order).toEqual(['group.g1', 'teammates.item.host.bot']);
  await act(async () => (node.querySelector('[data-testid="group.g1"]') as HTMLButtonElement).click());
  expect(onGroup).toHaveBeenCalledWith(group);
});

it.each([
  [false, false, 'idle'],
  [true, false, 'unread'],
  [true, true, 'unread'],
] as const)('keeps group status independent of failed or waiting assistant tasks (unread: %s, waiting: %s)', async (unread, waiting, expected) => {
  const group = { key: 'host:g1', host: item.host, item: { ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' }, revision: '1',
    links: [{ rel: 'assistant-session', target: { kind: 'session' as const, sessionId: 'assistant' } }],
    display: { title: 'Launch', teammateActivity: waiting ? { phase: 'needs-interaction' } : undefined } } };
  const { byGroupId } = groupHomeTeammateTasks({
    sessions: [{ id: 'assistant', title: 'Group assistant', status: 'active', agentKind: 'codex', deviceLinkDeviceId: 'host',
      userId: 'owner', workingDir: null, workspaceKind: 'dialogue', model: 'test', effort: 'medium', permissionMode: 'default',
      fastMode: false, userSendAt: null, createdAt: '2026-12-10T17:00:00Z', updatedAt: '2026-12-10T17:00:00Z' }],
    groups: [group], teammates: [], cloudIds: new Set(), cindyIds: new Set(), nowMs: Date.now(),
    signals: { runningSessionIds: new Set(), getLiveActivity: sessionId => ({ sessionId, phase: 'error', compactDetail: '' }) },
  });
  expect(byGroupId.get('g1')?.sidebarTasks.map(task => task.status)).toEqual(['error']);
  if (unread) h.unread.add('g1');

  await act(async () => root.render(el(Rows, { items: [], isOnline: () => true, onSelect: vi.fn(),
    groups: { items: [group], isOnline: () => true, onSelect: vi.fn() }, groupTaskSummaries: byGroupId })));

  expect(node.querySelector('[data-testid="group.g1"]')?.getAttribute('data-group-status')).toBe(expected);
});

it.each([false, null, true])('opens cached teammates while connection evidence is %s and the roster is unverified', async connected => {
  const select = vi.fn();
  await act(async () => root.render(el(Rows, { items: [item], isOnline: () => false,
    connectionState: () => connected, onSelect: select })));
  const button = node.querySelector<HTMLButtonElement>('[data-testid="teammates.item.host.bot"]')!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(select).toHaveBeenCalledExactlyOnceWith(item);
  if (connected === true) expect(button.textContent).not.toContain('devices.resources.hostOffline');
});

it('keeps a cloud companion quiet while its main computer looks offline: no offline text, dot or dimming', async () => {
  await act(async () => root.render(el(Rows, { items: [item], isOnline: () => false, quietPresence: () => true,
    onSelect: vi.fn() })));
  expect(node.textContent).not.toContain('devices.resources.hostOffline');
  expect(node.querySelector('[data-testid="teammate.connection"] [data-testid="status-dot"]')).toBeNull();
});

it('only redraws the changed teammate after a roster refresh and opens the latest resource', async () => {
  const parse = vi.spyOn(markdown, 'parseMobileMarkdownInlines');
  const second = { ...item, key: 'host:second', item: { ...item.item,
    ref: { ...item.item.ref, id: 'second' }, display: { title: 'Aster', preview: 'Unchanged' } } };
  const firstSelect = vi.fn();
  await act(async () => root.render(el(Rows, { items: [item, second], isOnline: () => true, onSelect: firstSelect })));
  h.rowRenders = [];
  parse.mockClear();
  const fresh = structuredClone([item, second]);
  fresh[1].item.revision = '2';
  fresh[1].item.links = [{ rel: 'conversation', target: { kind: 'session', sessionId: 'latest' } }] as any;
  const latestSelect = vi.fn();
  await act(async () => root.render(el(Rows, { items: fresh, isOnline: () => true, onSelect: latestSelect })));
  expect(h.rowRenders).toEqual([]);
  expect(parse).not.toHaveBeenCalled();
  fresh[0] = { ...fresh[0], item: { ...fresh[0].item, display: { title: 'Mimi', preview: '**New reply**' } } };
  await act(async () => root.render(el(Rows, { items: [...fresh], isOnline: () => true, onSelect: latestSelect })));
  expect(h.rowRenders).toEqual(['teammates.item.host.bot']);
  expect(parse).toHaveBeenCalledExactlyOnceWith('**New reply**');
  expect(node.textContent).toContain('New reply');
  expect(node.textContent).toContain('Unchanged');
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="teammates.item.host.second"]')!.click());
  expect(latestSelect).toHaveBeenCalledExactlyOnceWith(fresh[1]);
  expect(firstSelect).not.toHaveBeenCalled();
  const duplicate = { ...fresh[1], item: { ...fresh[1].item, revision: '3' } };
  await act(async () => root.render(el(Rows, { items: [...fresh, duplicate], isOnline: () => true, onSelect: latestSelect })));
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="teammates.item.host.second"]')!.click());
  expect(latestSelect).toHaveBeenLastCalledWith(duplicate);
});

it('updates waiting, unread and connection states without reparsing the reply', async () => {
  const parse = vi.spyOn(markdown, 'parseMobileMarkdownInlines');
  const waiting = { ...item, item: { ...item.item,
    links: [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: 's1' } }] } };
  const props = { items: [waiting], isOnline: () => true, onSelect: vi.fn() };
  await act(async () => root.render(el(Rows, props)));
  parse.mockClear();
  await act(async () => { h.awaiting.add('s1'); h.listeners.forEach(listener => listener()); });
  expect(node.textContent).toContain('devices.companions.awaiting · Last reply');
  h.unread.add('bot');
  await act(async () => root.render(el(Rows, { ...props })));
  expect(node.querySelector('[data-testid="teammate.status.awaiting"]')).not.toBeNull();
  expect(node.querySelector('button')?.getAttribute('aria-label')).toContain('devices.companions.unread');
  h.unread.clear();
  await act(async () => root.render(el(Rows, { ...props, isOnline: () => false })));
  expect(node.querySelector('[data-testid="companion.row.unread"]')).toBeNull();
  expect(node.textContent).toContain('devices.resources.hostOffline · Last reply');
  expect(node.textContent).not.toContain('devices.companions.awaiting');
  expect(parse).not.toHaveBeenCalled();
});

it('does not turn an unreachable computer into a request when asked quietly, yet keeps an unread reply', () => {
  const state = (quiet: boolean) => teammateRowState(item as never, { online: false, connected: false, quiet,
    activities: new Map(), userId: 'owner', language: 'en' }).status;
  expect(state(false)).toBe('error');
  expect(state(true)).toBe('idle');
  h.unread.add('bot');
  expect(state(true)).toBe('unread');
});

it.each(['light', 'dark'] as const)('highlights only the active bot or group row from the home selection in %s mode', async mode => {
  h.mode = mode;
  h.selected = 'none';
  const botWithSession = {
    ...item,
    item: {
      ...item.item,
      links: [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: 'bot-s1' } }],
    },
  };
  const group = {
    ...item,
    key: 'host:g1',
    item: { ...item.item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' }, display: { title: 'Team', timestamp: 20 } },
  };
  await act(async () => root.render(
    el(selection.Provider, { value: 'none' },
      el(HomeActiveSelectionProvider, { value: { highlightSidebarSelection: true, deviceId: 'host', sessionId: 'bot-s1' } },
        el(Rows, {
          items: [botWithSession],
          isOnline: () => true,
          onSelect: vi.fn(),
          groups: { items: [group], isOnline: () => true, onSelect: vi.fn() },
        }),
      ),
    ),
  ));
  expect(node.querySelector<HTMLElement>('[data-testid="teammates.item.host.bot"]')!.getAttribute('data-fill')).toBe(palettes[mode].surfaceChip);
  expect(node.querySelector<HTMLElement>('[data-testid="group.g1"]')!.getAttribute('data-active')).toBe('false');

  await act(async () => root.render(
    el(selection.Provider, { value: 'none' },
      el(HomeActiveSelectionProvider, { value: { highlightSidebarSelection: true, deviceId: 'host', groupId: 'g1' } },
        el(Rows, {
          items: [botWithSession],
          isOnline: () => true,
          onSelect: vi.fn(),
          groups: { items: [group], isOnline: () => true, onSelect: vi.fn() },
        }),
      ),
    ),
  ));
  expect(node.querySelector<HTMLElement>('[data-testid="teammates.item.host.bot"]')!.getAttribute('data-fill')).toBeNull();
  expect(node.querySelector<HTMLElement>('[data-testid="group.g1"]')!.getAttribute('data-active')).toBe('true');
});

it('renders the pin mark and routes swipe-pin and long-press context menu on teammate rows', async () => {
  const pinnedItem = {
    ...item,
    item: { ...item.item, display: { ...item.item.display, pinned: true, pinnedAt: 500 } },
  };
  const onTogglePin = vi.fn();
  const registry = { onRowOpen: vi.fn(), onRowClose: vi.fn(), closeOpenRow: vi.fn(() => false), captureSessionRowClose: vi.fn() };
  await act(async () => root.render(el(Rows, {
    items: [pinnedItem],
    isOnline: () => true,
    onSelect: vi.fn(),
    swipeRegistry: registry,
    isPinned: () => true,
    onTogglePin,
  })));
  expect(node.querySelector('[data-testid="companion.row.pinned"]')).not.toBeNull();
  const rowBtn = node.querySelector<HTMLButtonElement>('[data-testid="teammates.item.host.bot"]')!;
  expect(rowBtn.getAttribute('aria-label')).toContain('devices.companions.pinned');
  await act(async () => rowBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(registry.closeOpenRow).toHaveBeenCalled();
  const unpinMenuItem = node.querySelector<HTMLButtonElement>('[data-testid="teammates.menu.host.bot.menu.item.unpin"]')!;
  expect(unpinMenuItem.textContent).toBe('devices.companions.unpin');
  await act(async () => unpinMenuItem.click());
  expect(onTogglePin).toHaveBeenCalledTimes(1);
  expect(onTogglePin).toHaveBeenCalledWith({ kind: 'bot', row: pinnedItem });
  await act(async () => node.querySelector<HTMLButtonElement>('[data-testid="teammates.pin.host.bot"]')!.click());
  expect(onTogglePin).toHaveBeenCalledTimes(2);
});

const withDisplay = (id: string, display: Record<string, unknown>) => ({ ...item, key: `host:${id}`,
  item: { ...item.item, ref: { ...item.item.ref, id }, display: { title: id, ...display } } });
const renderRows = (items: any[]) => act(async () => root.render(el(Rows, { items, isOnline: () => true, onSelect: vi.fn() })));
const rowOf = (id: string) => node.querySelector(`[data-testid="teammates.item.host.${id}"]`)!;
const countOf = (id: string) => rowOf(id).querySelector('[data-testid="companion.row.unread"]');

it('keeps the blue avatar dot without any number while the computer sends no counts', async () => {
  h.unread.add('unread');
  await renderRows([withDisplay('unread', {}), withDisplay('read', {})]);
  expect(rowOf('unread').querySelector('[data-testid="teammate.status.unread"]')).not.toBeNull();
  for (const id of ['unread', 'read']) expect(countOf(id)).toBeNull();
  expect(rowOf('read').querySelector('[data-testid^="teammate.status."]')).toBeNull();
});

it.each([
  { name: 'adds the main chat and topics', unread: true, display: { lastReadAt: 100, unreadCount: 3, topicUnreadCount: 2 }, shown: '5' },
  { name: 'shows topics alone', display: { lastReadAt: 100, unreadCount: 0, topicUnreadCount: 2 }, shown: '2' },
  { name: 'drops the main count once the latest reply was read here', display: { lastReadAt: 100, unreadCount: 7, topicUnreadCount: 1 }, shown: '1' },
  { name: 'does not add a reply the computer already counts as read', unread: true, display: { lastReadAt: 100, unreadCount: 0, topicUnreadCount: 0 }, shown: undefined },
  { name: 'counts one new reply while the computer has no read record', unread: true, display: { unreadCount: 0, topicUnreadCount: 0 }, shown: '1' },
  { name: 'counts one new reply while the computer’s read record is zero', unread: true, display: { lastReadAt: 0, unreadCount: 0, topicUnreadCount: 2 }, shown: '3' },
  { name: 'uses today’s main chat rule when only topics are counted', unread: true, display: { topicUnreadCount: 2 }, shown: '3' },
  { name: 'caps large totals', unread: true, display: { lastReadAt: 100, unreadCount: 60, topicUnreadCount: 60 }, shown: '99+' },
  { name: 'shows nothing at zero', display: { lastReadAt: 100, unreadCount: 0, topicUnreadCount: 0 }, shown: undefined },
])('$name at the end of a counted row and drops the blue avatar dot', async ({ unread, display, shown }: { unread?: boolean; display: object; shown?: string }) => {
  if (unread) h.unread.add('bot');
  await renderRows([withDisplay('bot', { ...display, teammateActivity: { phase: 'completed' } })]);
  expect(countOf('bot')?.textContent).toBe(shown);
  expect(rowOf('bot').querySelector('[data-testid^="teammate.status."]')).toBeNull();
  expect(rowOf('bot').getAttribute('aria-label')!.includes('devices.detail.badge.unread')).toBe(shown !== undefined);
});

it('counts from the saved teammates of a new phone, then drops only the main chat once its latest reply was read here', async () => {
  const cache = await import('@/device-link/remoteResourceCache');
  h.realCache = true;
  const receive = async (display: Record<string, number>) => {
    const row = withDisplay('bot', display);
    const saved = { ...row, item: { ...row.item, ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, revision: 'r', links: [] } };
    await cache.cacheRemoteResourceItems(h.user, 'teammates', [saved as never]);
    await renderRows((await cache.readRemoteResourceSnapshot(h.user)).items.teammates.map(item => ({ ...item, key: 'host:bot' })));
    return countOf('bot')?.textContent;
  };
  try {
    expect(await receive({ lastReadAt: 100, lastReplyAt: 200, unreadCount: 1, topicUnreadCount: 2 })).toBe('3');
    await cache.markRemoteResourceRead(h.user, 'host', 'bot', 200);
    expect(await receive({ lastReadAt: 100, lastReplyAt: 200, unreadCount: 1, topicUnreadCount: 2 })).toBe('2');
    expect(await receive({ lastReadAt: 100, lastReplyAt: 300, unreadCount: 2, topicUnreadCount: 2 })).toBe('4');
    expect(await receive({ lastReadAt: 300, lastReplyAt: 300, unreadCount: 0, topicUnreadCount: 0 })).toBeUndefined();
  } finally {
    h.realCache = false;
    await cache.clearRemoteResourceCache();
  }
});

it('keeps waiting, failed and running dots next to the count', async () => {
  const counts = { lastReadAt: 100, unreadCount: 0, topicUnreadCount: 1 };
  await renderRows([
    withDisplay('awaiting', { ...counts, teammateActivity: { phase: 'needs-interaction' } }),
    withDisplay('error', { ...counts, status: { label: 'Needs attention', tone: 'warning' } }),
    withDisplay('running', { ...counts, generation: { phase: 'replying', startedAt: 1 } }),
  ]);
  for (const status of ['awaiting', 'error', 'running']) {
    expect(rowOf(status).querySelector(`[data-testid="teammate.status.${status}"]`)).not.toBeNull();
    expect(countOf(status)?.textContent).toBe('1');
  }
});

it('takes the sentence, time and order from the topic whenever the computer sends one, with pinned rows first', async () => {
  await renderRows([
    withDisplay('topic', { preview: 'Old main', timestamp: 120, topicPreview: '**Draft** two', topicTimestamp: 110, topicUnreadCount: 1 }),
    withDisplay('main', { preview: 'Main is newer', timestamp: 115, topicUnreadCount: 1 }),
    withDisplay('pinned', { preview: 'Pinned', timestamp: 1, pinned: true, pinnedAt: 1 }),
  ]);
  expect([...node.querySelectorAll('[data-testid^="teammates.item."]')].map(row => row.getAttribute('data-testid')))
    .toEqual(['pinned', 'main', 'topic'].map(id => `teammates.item.host.${id}`));
  expect(rowOf('main').textContent).toContain('Main is newer');
  expect(rowOf('topic').textContent).toContain('Draft two');
  expect(rowOf('topic').textContent).not.toContain('Old main');
  expect(rowOf('topic').getAttribute('aria-label')).toContain(new Date(110).toLocaleString('en'));
});

it('keeps an idle teammate reply preview when only its nested tasks are running or awaiting', async () => {
  const makeNestedSummary = (kind: 'running' | 'awaiting') => {
    const task = {
      session: { id: `nested-${kind}`, title: `Nested ${kind}`, status: 'active', deviceLinkDeviceId: 'host' },
      status: kind,
    };
    return {
      sidebarTasks: [task],
      allTasks: [task],
      inbox: kind === 'awaiting' ? [task] : [],
      working: kind === 'running' ? [task] : [],
      snoozed: [],
      archived: [],
      inboxCount: kind === 'awaiting' ? 1 : 0,
      workingCount: kind === 'running' ? 1 : 0,
      snoozedCount: 0,
      archivedCount: 0,
      awaitingCount: kind === 'awaiting' ? 1 : 0,
      errorCount: 0,
      unreadDoneCount: 0,
      unreadDoneKeys: [],
    };
  };

  for (const kind of ['running', 'awaiting'] as const) {
    await act(async () => root.render(el(Rows, {
      items: [item],
      isOnline: () => true,
      onSelect: vi.fn(),
      teammateKeyForRow: () => 'tm',
      taskSummaries: new Map([['tm', makeNestedSummary(kind) as any]]),
      onToggleTeammateTasks: vi.fn(),
      onOpenTask: vi.fn(),
    })));
    const row = rowOf('bot');
    expect(row.querySelector(`[data-testid="teammate.status.${kind}"]`)).not.toBeNull();
    expect(row.textContent).toContain('Last reply');
    expect(row.textContent).not.toContain('devices.companions.working.processing');
    expect(row.textContent).not.toContain('devices.companions.awaiting');
    expect(row.getAttribute('aria-label')).toContain(`devices.companions.avatarStatus.${kind}`);
    expect(row.getAttribute('aria-label')).toContain('Last reply');
    expect(row.getAttribute('aria-label')).not.toContain('devices.companions.working.processing');
  }
});

it('shows processing copy only when the teammate itself is running online', async () => {
  const active = withDisplay('bot', { preview: 'Stale reply', teammateActivity: { phase: 'running' } });
  await act(async () => root.render(el(Rows, { items: [active], isOnline: () => true, onSelect: vi.fn() })));
  expect(rowOf('bot').textContent).toContain('devices.companions.working.processing');
  expect(rowOf('bot').textContent).not.toContain('Stale reply');
  expect(rowOf('bot').getAttribute('aria-label')).toContain('devices.companions.working.processing');

  await act(async () => root.render(el(Rows, {
    items: [active],
    isOnline: () => false,
    connectionState: () => null,
    onSelect: vi.fn(),
  })));
  expect(rowOf('bot').textContent).toContain('devices.resources.connectionUnknown');
  expect(rowOf('bot').textContent).toContain('Stale reply');
  expect(rowOf('bot').textContent).not.toContain('devices.companions.working.processing');
});

it('opens private topics on the second device even when only the first row owns shared tasks', async () => {
  const items = ['first', 'second'].map(deviceId => ({
    key: deviceId + ':cindy-default', host: { deviceId, deviceName: deviceId },
    item: { ...item.item, ref: { ...item.item.ref, id: 'cindy-default' },
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: deviceId + '-dm' } }] },
  }));
  const thread = { rootSessionId: 'second-dm', rootClientId: 'm', sessionId: 'topic', replyCount: 1 };
  const session = { id: 'topic', title: 'Second topic', status: 'active', source: 'bot' };
  h.query.mockReset().mockImplementation((_device, channel) => ({
    online: true, value: channel === 'local-db:bots:dm-thread:list' ? [thread] : session,
  }));
  const onOpen = vi.fn();
  const expanded: Record<string, boolean> = {};
  const show = () => act(async () => root.render(el(Rows, {
    items: items as never, isOnline: () => true, onSelect: vi.fn(),
    teammateKeyForRow: row => row.key === items[0].key ? JSON.stringify(['teammate', 'cindy']) : '',
    onToggleTeammateTasks: (key, current) => { expanded[key] = !current; },
    expandedTasksByKey: expanded, threads: { active: true, refreshKey: 0, onOpen },
  })));
  await show();
  const button = (id: string) => node.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  const toggle = button('teammates.tasksToggle.second.cindy-default');
  expect(toggle).not.toBeNull();
  await act(async () => toggle!.click());
  await show();
  expect(h.query.mock.calls.map(([device]) => device)).toEqual(['second', 'second']);
  await act(async () => button('home.teammateThread.topic')!.click());
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(items[1], session, thread);
});
