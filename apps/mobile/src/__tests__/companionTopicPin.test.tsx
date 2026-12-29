// @vitest-environment jsdom
import { act, createElement as el, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RemoteResource } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface TopicTask {
  id: string;
  title: string;
  source: string;
  status: string;
  pinnedAt: string | null;
}

const h = vi.hoisted(() => ({
  invoke: vi.fn(), alert: vi.fn(), push: vi.fn(), reseed: vi.fn(), upsert: vi.fn(),
  epoch: 1, online: true, focused: true, account: 0,
  pushes: new Set<(device: string, channel: string, payload: unknown) => void>(),
  storeRows: new Map<string, object>(),
}));

vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ barEdge: 'none', width: 390, height: 844, insets: { top: 0, bottom: 0, left: 0, right: 0 } }) }));
vi.mock('react-native', () => {
  const Pressable = ({ children, onPress, onLongPress, testID, disabled, accessibilityLabel }: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    onLongPress?: () => void;
    testID?: string;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => el('button', { onClick: onPress, onContextMenu: onLongPress, disabled, 'data-testid': testID, 'aria-label': accessibilityLabel },
    typeof children === 'function' ? children({ pressed: false }) : children);
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) => el('div', { 'data-testid': testID }, children);
  return {
    Alert: { alert: h.alert },
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
    Keyboard: { dismiss: () => undefined },
    Platform: { OS: 'android' },
    Pressable, ScrollView: View, View,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('react-native-svg', () => ({ default: () => null, Defs: () => null, LinearGradient: () => null, Rect: () => null, Stop: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('lucide-react-native', () => ({
  ChevronLeft: () => null, LayoutGrid: () => null, MessagesSquare: () => null, Pencil: () => null,
  Pin: ({ fill }: { fill?: string }) => el('i', { 'data-pin': fill === 'none' ? 'outline' : 'filled' }),
  PinOff: () => null, Settings2: () => null,
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.account, user: { id: 'u' } }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children?: ReactNode }) => el('span', null, children) }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors, mode: 'light' }), useThemedStyles: (make: (colors: unknown) => unknown) => make(tokens.lightColors) };
});
vi.mock('@/session/SessionSidebarToggle', () => ({ SessionSidebarToggle: () => null }));
vi.mock('@/session/HomeHeaderGlassButton', () => ({ HomeHeaderGlassButton: ({ onPress, testID, children, disabled, accessibilityLabel }: {
  onPress?: () => void; testID?: string; children?: ReactNode; disabled?: boolean; accessibilityLabel?: string;
}) => el('button', { onClick: onPress, disabled, 'data-testid': testID, 'aria-label': accessibilityLabel }, children) }));
vi.mock('@/session/CompanionListRow', () => ({ CompanionTime: () => null }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: () => null }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children, visible }: { children?: ReactNode; visible: boolean }) => visible ? children : null }));
vi.mock('@/session/CompanionGlanceSheet', () => ({ CompanionGlanceSheet: () => null }));
vi.mock('@/session/CompanionProfileSheet', () => ({ CompanionProfileSheet: () => null }));
vi.mock('@/session/CloudHomeSwitchSheet', () => ({ CloudHomeSwitchSheet: () => null }));
vi.mock('@/session/RenameSessionModal', () => ({ RenameSessionModal: () => null }));
vi.mock('@/session/useTeammateNavigation', () => ({ useTeammateNavigation: () => ({}) }));
vi.mock('@/chat/useCloudCompanion', () => ({ useCloudCompanionHome: () => ({ supported: false, actors: [] }) }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async () => null, write: async () => undefined, remove: async () => undefined, files: async () => [],
}) }));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({
  AnchoredPullDownMenu: ({ children, actions, open, onAction, onOpenChange }: {
    children?: ReactNode; actions: Array<{ id: string; title: string }>; open: boolean;
    onAction(id: string): void; onOpenChange(open: boolean): void;
  }) => el('div', null, children, open ? actions.map((action) => el('button', {
    key: action.id, 'data-testid': `menu.${action.id}`, onClick: () => { onOpenChange(false); onAction(action.id); },
  }, action.title)) : null),
}));
vi.mock('@/device-link/localNetworkStatus', () => ({ useLocalNetworkStatus: () => 'available' }));
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: (error: Error) => error.message }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: h.online ? 'online' : 'offline', connectionEpoch: h.epoch, getPresenceAvailability: () => h.online, invoke: h.invoke }),
  subscribeRemoteBotChanges: (listener: (device: string, channel: string, payload: unknown) => void) => {
    h.pushes.add(listener);
    return () => { h.pushes.delete(listener); };
  },
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (effect: () => void) => useEffect(effect, [effect]), useIsFocused: () => h.focused, useRouter: () => ({ push: h.push }),
    Stack: { Screen: () => null, Toolbar: () => null } };
});
vi.mock('@/session/remoteSessionStore', async () => {
  const { createLatestWriteGuard, createPendingWriteTracker, createSessionWriteQueue } = await import('@/session/swipeRowRegistry');
  return {
    sessionMetaWriteGuard: createLatestWriteGuard(),
    sessionMetaWriteQueue: createSessionWriteQueue(),
    sessionPendingWrites: createPendingWriteTracker(),
    remoteSessionStore: {
      getDeviceSessions: () => [...h.storeRows.values()],
      applySessionPatch: (_device: string, id: string, patch: object) => {
        const row = h.storeRows.get(id);
        if (row) h.storeRows.set(id, { ...row, ...patch });
      },
      requestReseed: h.reseed,
      upsertDeviceSession: h.upsert,
    },
  };
});

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { CompanionHeader } from '@/session/CompanionHeader';
import { CompanionThreadPin } from '@/session/CompanionThreadPin';
import { clearRemoteCompanionQueryCache } from '@/session/useRemoteCompanionQuery';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const day = (n: number) => `2025-12-${String(n).padStart(2, '0')}T00:00:00.000Z`;
let root: Root;
let host: HTMLDivElement;
let tasks: Map<string, TopicTask>;
let profile: Array<{ id: string; role: string; status: string; unreadCount: number; lastMessagePreview: string | null; lastMessageAt: number; threadRoot: object | null }>;
let summaryAt: number;
let ownerPin: (id: string, pinnedAt: string | null) => Promise<unknown>;
let heldPins: Array<PromiseWithResolvers<unknown>> = [];
const holdPins = () => {
  const held = Promise.withResolvers<unknown>();
  heldPins.push(held);
  ownerPin = () => held.promise;
  return held;
};

const topic = (id: string, lastMessageAt: number, unreadCount = 0, pinnedAt: string | null = null) => {
  tasks.set(id, { id, title: `Topic ${id}`, source: 'bot', status: 'active', pinnedAt });
  profile.push({ id, role: 'thread', status: 'active', unreadCount, lastMessagePreview: `Last ${id}`, lastMessageAt,
    threadRoot: { rootSessionId: 'main', rootClientId: `root-${id}` } });
};
const find = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const ids = (prefix: string) => [...host.querySelectorAll(`button[data-testid^="${prefix}"]`)].map((node) => node.getAttribute('data-testid')!.slice(prefix.length));
const pills = () => ids('companion.pinnedTopic.');
const rows = () => ids('companion.topic.');
const taskReads = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get-many').map(([, , args]) => args[0] as string[]);
const pinWrites = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta').map(([device, , args]) => [device, ...args]);
const press = (id: string) => act(async () => { find(id)!.click(); });
const longPress = (id: string) => act(async () => { find(id)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
const push = (id: string, patch: object, device = 'mac') => act(async () => {
  for (const listener of [...h.pushes]) listener(device, 'local-db:sessions:patched', { sessionId: id, patch });
});
const chat = () => el(CompanionHeader, { topicsEnabled: true, sessionId: 'main', deviceId: 'mac', deviceName: 'Mac', online: h.online,
  resource: { ref: { kind: 'bot', collectionId: 'teammates', id: 'bot' }, display: { title: 'Asuka', topicTimestamp: summaryAt } } as unknown as RemoteResource,
  onBack: () => undefined, onSearch: () => undefined });
const show = (node: ReactNode = chat()) => act(async () => { root.render(node); });
async function choose(id: string, action: 'pin' | 'unpin') {
  await longPress(`companion.topic.${id}`);
  await press(`menu.${action}`);
}

beforeEach(() => {
  setMobileAuthOwner(`account-${++h.account}`);
  clearRemoteCompanionQueryCache();
  vi.clearAllMocks();
  h.epoch = 1; h.online = true; h.focused = true;
  h.storeRows.clear();
  tasks = new Map(); profile = []; summaryAt = 1;
  ownerPin = async (id, pinnedAt) => {
    const updated = { ...tasks.get(id)!, pinnedAt };
    tasks.set(id, updated);
    return updated;
  };
  h.invoke.mockImplementation(async (_device: string, channel: string, args: any[]) => {
    if (channel === 'local-db:bots:get') return { dmThreadsSupported: true, canonicalSessionId: 'main', sessions: structuredClone(profile) };
    if (channel === 'local-db:sessions:get-many') return args[0].flatMap((id: string) => tasks.get(id) ?? []);
    if (channel === 'local-db:sessions:patch-meta') return ownerPin(args[0], args[1].pinnedAt);
    throw new Error(`unexpected ${channel}`);
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setMobileAuthOwner(null);
  await act(async () => { heldPins.splice(0).forEach((held) => held.resolve(null)); });
  vi.useRealTimers();
});

describe('pinned topics under the companion name', () => {
  it('takes no space when nothing is pinned', async () => {
    topic('a', 1, 2);
    await show();
    expect(find('companion.pinnedTopics')).toBeNull();
    expect(taskReads()).toEqual([['a']]);
  });

  it('shows pinned topics latest pin first without opening the topic list', async () => {
    topic('a', 1, 0, day(2));
    topic('b', 9, 4);
    topic('c', 5, 3, day(1));
    await show();
    expect(pills()).toEqual(['a', 'c']);
    expect(find('companion.pinnedTopic.a')!.textContent).toBe('Topic a');
    expect(find('companion.pinnedTopic.a')!.querySelector('[data-testid="companion.pinnedTopicUnread"]')).toBeNull();
    expect(find('companion.pinnedTopic.c')!.querySelector('[data-testid="companion.pinnedTopicUnread"]')).not.toBeNull();
    expect(taskReads()).toEqual([['a', 'b', 'c']]);
  });

  it('opens the topic through its own route once and leaves its unread alone', async () => {
    topic('a', 1, 3, day(1));
    await show();
    await act(async () => { find('companion.pinnedTopic.a')!.click(); find('companion.pinnedTopic.a')!.click(); });
    expect(h.push).toHaveBeenCalledOnce();
    expect(h.push).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({
      sessionId: 'a', deviceId: 'mac', resourceId: 'bot', resourceThreadRootSessionId: 'main', resourceThreadRootClientId: 'root-a',
    }) }));
    expect(new Set(h.invoke.mock.calls.map(([, channel]) => channel))).toEqual(new Set(['local-db:bots:get', 'local-db:sessions:get-many']));
  });

  it('keeps a newer copy of the topic when opening it', async () => {
    topic('a', 1, 0, day(1));
    h.storeRows.set('a', { id: 'a', title: 'Newer' });
    await show();
    await press('companion.pinnedTopic.a');
    expect(h.push).toHaveBeenCalledOnce();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('keeps order and reads no topic again when a message arrives', async () => {
    topic('a', 1, 0, day(2));
    topic('b', 2, 0, day(1));
    await show();
    const reads = taskReads().length;
    profile[1] = { ...profile[1]!, unreadCount: 5, lastMessageAt: 99 };
    profile.reverse();
    summaryAt = 99;
    await show();
    expect(pills()).toEqual(['a', 'b']);
    expect(find('companion.pinnedTopic.b')!.querySelector('[data-testid="companion.pinnedTopicUnread"]')).not.toBeNull();
    expect(taskReads()).toHaveLength(reads);
  });

  it('follows pins, names and archiving from another device', async () => {
    topic('a', 1, 0, day(1));
    topic('b', 2);
    await show();
    await push('b', { pinnedAt: day(3) }, 'other-mac');
    expect(pills()).toEqual(['a']);
    await push('b', { pinnedAt: day(3) });
    expect(pills()).toEqual(['b', 'a']);
    await push('b', { title: 'Renamed' });
    expect(pills()).toEqual(['b', 'a']);
    expect(find('companion.pinnedTopic.b')!.textContent).toBe('Renamed');
    await push('b', { status: 'archived' });
    expect(pills()).toEqual(['a']);
    await push('a', { pinnedAt: null });
    expect(find('companion.pinnedTopics')).toBeNull();
    expect(taskReads()).toHaveLength(1);
  });

  it.each([
    ['archived', () => { profile[0]!.status = 'archived'; }],
    ['without an original message', () => { profile[0]!.threadRoot = null; }],
    ['deleted on the computer', () => { tasks.delete('a'); }],
    ['not a companion topic', () => { tasks.set('a', { ...tasks.get('a')!, source: 'desktop' }); }],
  ])('leaves out a pinned topic that is %s', async (_kind, change) => {
    topic('a', 1, 0, day(1));
    topic('b', 2, 0, day(2));
    change();
    await show();
    expect(pills()).toEqual(['b']);
  });

  it('reads the pins again after reconnecting', async () => {
    topic('a', 1);
    await show();
    tasks.set('a', { ...tasks.get('a')!, pinnedAt: day(1) });
    h.epoch += 1;
    await show();
    expect(pills()).toEqual(['a']);
  });

  it('cannot open a topic while the computer is offline', async () => {
    topic('a', 1, 0, day(1));
    await show();
    h.online = false;
    await show();
    expect(pills()).toEqual(['a']);
    expect(find('companion.pinnedTopic.a')!.disabled).toBe(true);
  });

  it('keeps the pills while a new topic is being read', async () => {
    topic('a', 1, 0, day(1));
    await show();
    const answer = h.invoke.getMockImplementation()!;
    let finish!: () => void;
    h.invoke.mockImplementation((device: string, channel: string, args: any[]) => channel === 'local-db:sessions:get-many'
      ? new Promise((resolve) => { finish = () => resolve(answer(device, channel, args)); })
      : answer(device, channel, args));
    topic('b', 2, 0, day(2));
    summaryAt = 2;
    await show();
    expect(pills()).toEqual(['a']);
    await act(async () => finish());
    expect(pills()).toEqual(['b', 'a']);
  });
});

describe('late answers', () => {
  it('ignores an earlier read that answers after a newer change was announced', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    topic('a', 1, 0, day(1));
    await show();
    const answer = h.invoke.getMockImplementation()!;
    const early = Promise.withResolvers<void>();
    let held = false;
    h.invoke.mockImplementation(async (device: string, channel: string, args: any[]) => {
      const value = await answer(device, channel, args);
      if (channel === 'local-db:sessions:get-many' && !held) {
        held = true;
        await early.promise;
      }
      return value;
    });
    h.epoch += 1;
    await show();
    expect(held).toBe(true);
    tasks.set('a', { ...tasks.get('a')!, pinnedAt: null });
    await push('a', { pinnedAt: null });
    expect(pills()).toEqual([]);
    await act(async () => early.resolve());
    expect(pills()).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(pills()).toEqual([]);
  });

  it('shows nothing of the previous account while the next one is being read', async () => {
    topic('a', 1, 0, day(1));
    await show();
    expect(pills()).toEqual(['a']);
    const answer = h.invoke.getMockImplementation()!;
    const next = Promise.withResolvers<void>();
    h.invoke.mockImplementation(async (device: string, channel: string, args: any[]) => {
      if (channel === 'local-db:sessions:get-many') await next.promise;
      return answer(device, channel, args);
    });
    tasks.set('a', { ...tasks.get('a')!, pinnedAt: null });
    await act(async () => { setMobileAuthOwner('someone-else'); });
    await show();
    expect(taskReads().length).toBeGreaterThan(1);
    expect(pills()).toEqual([]);
    await act(async () => next.resolve());
    expect(pills()).toEqual([]);
  });
});

describe('pinning from the topic list', () => {
  it('keeps pinned topics first even when read, then unread, then latest', async () => {
    topic('read-old', 1);
    topic('read-new', 8);
    topic('unread', 2, 1);
    topic('pin-old', 3, 9, day(1));
    topic('pin-new', 4, 0, day(2));
    await show();
    await press('companion.threadsButton');
    expect(rows()).toEqual(['pin-new', 'pin-old', 'unread', 'read-new', 'read-old']);
    expect(find('companion.topicPinned.pin-new')).not.toBeNull();
    expect(find('companion.topicPinned.unread')).toBeNull();
  });

  it('keeps the pin on a topic without a last message', async () => {
    topic('a', 1, 0, day(1));
    profile[0]!.lastMessagePreview = null;
    await show();
    await press('companion.threadsButton');
    expect(find('companion.topicPinned.a')).not.toBeNull();
  });

  it('reads each topic once when the list opens', async () => {
    for (let index = 0; index < 10; index += 1) topic(`t${index}`, index);
    await show();
    h.invoke.mockClear();
    await press('companion.threadsButton');
    expect(taskReads().flat().sort()).toEqual(profile.map(({ id }) => id).sort());
    expect(Math.max(...taskReads().map((chunk) => chunk.length))).toBeLessThanOrEqual(8);
  });

  it('moves the row at once, saves only the pin on the owning computer and orders by its time', async () => {
    topic('a', 1, 0, day(5));
    topic('b', 2);
    let reply!: (value: unknown) => void;
    ownerPin = () => new Promise((resolve) => { reply = resolve; });
    await show();
    await press('companion.threadsButton');
    await longPress('companion.topic.b');
    expect(find('menu.rename')).not.toBeNull();
    await press('menu.pin');
    expect(rows()).toEqual(['b', 'a']);
    expect(pills()).toEqual(['b', 'a']);
    expect(pinWrites()).toEqual([['mac', 'b', { pinnedAt: expect.any(String) }]]);
    tasks.set('b', { ...tasks.get('b')!, pinnedAt: day(4) });
    await act(async () => reply(tasks.get('b')));
    expect(rows()).toEqual(['a', 'b']);
    expect(pills()).toEqual(['a', 'b']);
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('puts the topic back and says so when saving fails', async () => {
    topic('a', 9);
    topic('b', 2);
    ownerPin = async () => { throw new Error('read only'); };
    await show();
    await press('companion.threadsButton');
    await choose('b', 'pin');
    expect(rows()).toEqual(['a', 'b']);
    expect(find('companion.pinnedTopics')).toBeNull();
    expect(h.alert).toHaveBeenCalledWith('devices.list.alert.actionFailed', 'read only');
  });

  it('ends on the last of two quick choices', async () => {
    topic('a', 1);
    const replies: Array<() => void> = [];
    ownerPin = (id, pinnedAt) => new Promise((resolve) => { replies.push(() => {
      tasks.set(id, { ...tasks.get(id)!, pinnedAt });
      resolve(tasks.get(id));
    }); });
    await show();
    await press('companion.threadsButton');
    await choose('a', 'pin');
    await choose('a', 'unpin');
    expect(pills()).toEqual([]);
    await act(async () => replies.shift()!());
    expect(pills()).toEqual([]);
    await act(async () => replies.shift()!());
    expect(pills()).toEqual([]);
    expect(pinWrites().map(([, , patch]) => (patch as { pinnedAt: string | null }).pinnedAt)).toEqual([expect.any(String), null]);
  });

  it('asks again when another device changed the pin before the reply arrived', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    topic('a', 1);
    h.storeRows.set('a', { id: 'a', pinnedAt: null });
    const held = holdPins();
    await show();
    await press('companion.threadsButton');
    await choose('a', 'pin');
    await push('a', { pinnedAt: day(2) });
    await push('a', { pinnedAt: null });
    expect(pills()).toEqual(['a']);
    const answer = h.invoke.getMockImplementation()!;
    let askedAgain = 0;
    h.invoke.mockImplementation((device: string, channel: string, args: any[]) => {
      if (channel !== 'local-db:sessions:get-many') return answer(device, channel, args);
      askedAgain += 1;
      return Promise.reject(new Error('read only'));
    });
    await act(async () => held.resolve({ ...tasks.get('a')!, pinnedAt: day(2) }));
    expect(pills()).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(askedAgain).toBeGreaterThan(0);
    expect(pills()).toEqual([]);
    expect(h.storeRows.get('a')).toMatchObject({ pinnedAt: null });
    expect(h.reseed).toHaveBeenCalledWith('mac');
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('drops a waiting choice when the account changes', async () => {
    topic('a', 1);
    let fail!: (error: Error) => void;
    ownerPin = () => new Promise((_resolve, reject) => { fail = reject; });
    await show();
    await press('companion.threadsButton');
    await choose('a', 'pin');
    expect(pills()).toEqual(['a']);
    await act(async () => { setMobileAuthOwner(`account-${++h.account}`); });
    await show();
    expect(pills()).toEqual([]);
    await act(async () => fail(new Error('late')));
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.reseed).not.toHaveBeenCalled();
  });
});

describe('the pin inside a topic', () => {
  const detail = (pinnedAt: string | null, online = true) =>
    el(CompanionThreadPin, { deviceId: 'mac', session: { id: 'a', pinnedAt }, online });
  const icon = () => find('companion.thread.pin')!.querySelector('[data-pin]')!.getAttribute('data-pin');

  it('switches directly and updates the main chat at the same time', async () => {
    topic('a', 1);
    const held = holdPins();
    await show(el('div', null, chat(), detail(null)));
    expect(icon()).toBe('outline');
    expect(find('companion.thread.pin')!.getAttribute('aria-label')).toBe('session.menu.pin');
    await press('companion.thread.pin');
    expect(icon()).toBe('filled');
    expect(find('companion.thread.pin')!.getAttribute('aria-label')).toBe('session.menu.unpin');
    expect(pills()).toEqual(['a']);
    expect(pinWrites()).toEqual([['mac', 'a', { pinnedAt: expect.any(String) }]]);
    await act(async () => held.resolve({ ...tasks.get('a')!, pinnedAt: day(2) }));
    expect(pills()).toEqual(['a']);
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('unpins with a single empty value and keeps the open topic in step with the computer', async () => {
    topic('a', 1, 0, day(1));
    h.storeRows.set('a', tasks.get('a')!);
    await show(detail(day(1)));
    await press('companion.thread.pin');
    expect(pinWrites()).toEqual([['mac', 'a', { pinnedAt: null }]]);
    expect(h.storeRows.get('a')).toMatchObject({ pinnedAt: null });
  });

  it('goes back to the saved pin with an error when the change fails', async () => {
    topic('a', 1, 0, day(1));
    ownerPin = async () => { throw new Error('read only'); };
    await show(detail(day(1)));
    await press('companion.thread.pin');
    expect(icon()).toBe('filled');
    expect(h.alert).toHaveBeenCalledWith('devices.list.alert.actionFailed', 'read only');
  });

  it('cannot be used while the computer is offline', async () => {
    await show(detail(null, false));
    expect(find('companion.thread.pin')!.disabled).toBe(true);
  });
});
