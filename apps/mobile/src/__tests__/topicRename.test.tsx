// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  invoke: vi.fn(), alert: vi.fn(), online: true, epoch: 1, focused: true,
  pushes: new Set<(device: string, channel: string, payload: unknown) => void>(),
  sheetClosed: undefined as (() => void) | undefined,
  push: vi.fn(),
  typed: undefined as string | undefined, account: 0,
}));

vi.mock('react-native', () => ({
  Alert: { alert: h.alert },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: 'android' },
  Pressable: ({ children, onPress, onLongPress, disabled, testID }: any) => el('button', {
    onClick: onPress, onContextMenu: onLongPress, disabled, 'data-testid': testID, 'data-can-long-press': String(Boolean(onLongPress)),
  }, typeof children === 'function' ? children({ pressed: false }) : children),
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  View: ({ children }: any) => el('div', null, children),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('lucide-react-native', () => ({ Pencil: () => null, MessageSquare: () => null }));
vi.mock('expo-router', async () => {
  const { useEffect: run } = await import('react');
  return { useFocusEffect: (fn: () => void) => run(fn, [fn]), useIsFocused: () => h.focused, useRouter: () => ({ push: h.push }) };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u' }, accountGeneration: h.account }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: h.online ? 'online' : 'offline', connectionEpoch: h.epoch,
    getPresenceAvailability: () => h.online, invoke: h.invoke }),
  subscribeRemoteBotChanges: (listener: (device: string, channel: string, payload: unknown) => void) => {
    h.pushes.add(listener);
    return () => { h.pushes.delete(listener); };
  },
}));
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: (error: Error) => error.message }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', null, children) }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/theme', () => ({
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
}));
vi.mock('@/theme/useReadingStyles', () => ({ useReadingThemedStyles: () => ({}) }));
vi.mock('@/session/HomeReadingRow', async () => ({ DimmingPressable: (await import('react-native')).Pressable }));
vi.mock('@/session/PendingOpenFill', () => ({ PendingOpenFill: () => null }));
vi.mock('@/session/CompanionListRow', () => ({ CompanionTime: () => null }));
vi.mock('@/session/HomeTeammateTasks', () => ({
  TaskRowAge: () => null, animateExpandToggle: vi.fn(), useTeammateTaskStyles: () => ({}),
}));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children, visible, onClosed }: any) => {
  h.sheetClosed = onClosed;
  return visible ? children : null;
} }));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({
  AnchoredPullDownMenu: ({ children, actions, open, onAction, onOpenChange }: any) => el('div', null, children,
    open ? actions.map((action: any) => el('button', {
      key: action.id, 'data-testid': `menu.${action.id}`, onClick: () => { onOpenChange(false); onAction(action.id); },
    }, action.title)) : null),
}));
vi.mock('@/session/RenameSessionModal', () => ({
  RenameSessionModal: ({ draft, onCancel, onConfirm, onGenerate, placeholder, saveLabel, title, visible }: any) => {
    return visible ? el('form', { 'data-testid': 'rename', 'data-draft': draft, 'data-generate': String(Boolean(onGenerate)), 'data-title': title, 'data-placeholder': placeholder, 'data-save-label': saveLabel },
      el('button', { type: 'button', 'data-testid': 'cancel', onClick: onCancel }),
      el('button', { type: 'button', 'data-testid': 'save', onClick: () => onConfirm(h.typed) })) : null;
  },
}));
const store = vi.hoisted(() => {
  type Rows = Map<string, { id: string; title: string }>;
  const rows: Rows = new Map();
  const otherRows: Rows = new Map();
  const on = (device: string) => device === 'mac' ? rows : otherRows;
  return { rows, otherRows, on, reseed: vi.fn(),
    upsert: vi.fn((device: string, _name: string, row: { id: string; title: string }) => { on(device).set(row.id, row); }) };
});
vi.mock('@/session/remoteSessionStore', async () => {
  const { createLatestWriteGuard, createPendingWriteTracker, createSessionWriteQueue } = await import('@/session/swipeRowRegistry');
  return {
    sessionMetaWriteGuard: createLatestWriteGuard(),
    sessionMetaWriteQueue: createSessionWriteQueue(),
    sessionPendingWrites: createPendingWriteTracker(),
    remoteSessionStore: {
      getSessions: () => [...new Map([...store.rows, ...store.otherRows]).values()],
      getDeviceSessions: (device: string) => [...store.on(device).values()],
      applySessionPatch: (device: string, id: string, patch: object) => {
        const row = store.on(device).get(id);
        if (row) store.on(device).set(id, { ...row, ...patch });
      },
      requestReseed: store.reseed,
      upsertDeviceSession: store.upsert,
    },
  };
});

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { CompanionThreadIndex } from '@/session/CompanionThreadIndex';
import { HomeCompanionThreads } from '@/session/HomeCompanionThreads';
import { remoteSessionStore, sessionMetaWriteGuard } from '@/session/remoteSessionStore';
import { clearRemoteCompanionQueryCache } from '@/session/useRemoteCompanionQuery';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
let titles: Record<string, string>;
let patchMeta: (id: string, patch: { title: string }) => Promise<unknown>;

const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const row = (title: string) => [...host.querySelectorAll('button')].find((node) => node.textContent?.startsWith(title));
const rowTitles = () => [...host.querySelectorAll('[data-can-long-press]')].map((node) => node.querySelector('span')?.textContent);
const threadRow = (id: string) => ({ id, role: 'thread', status: 'active', threadRoot: { rootSessionId: 'main', rootClientId: `root-${id}` } });
const index = (deviceId = 'mac', online = true) => el(CompanionThreadIndex, { deviceId, deviceName: 'Mac', botId: 'bot',
  sessions: [threadRow('a'), threadRow('b')], online, visible: true, onClose: () => undefined });
const home = (deviceId = 'mac') => el(HomeCompanionThreads, { deviceId, botId: 'bot', rootSessionId: 'main',
  hasTasks: false, active: true, refreshKey: 0, onOpen: () => undefined });
const show = (node: ReturnType<typeof el>) => act(async () => { root.render(node); });
const longPress = (title: string) => act(async () => { row(title)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
const press = (id: string) => act(async () => { find(id)!.click(); });
const push = (device: string, id: string, title: string) => act(async () => {
  for (const listener of h.pushes) listener(device, 'local-db:sessions:patched', { sessionId: id, patch: { title } });
});
async function rename(from: string, to: string) {
  await longPress(from);
  await press('menu.rename');
  h.typed = to;
  await press('save');
}
const writes = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  setMobileAuthOwner(`account-${++h.account}`);
  clearRemoteCompanionQueryCache();
  titles = { a: 'First', b: 'Second' };
  store.rows.clear();
  store.otherRows.clear();
  h.online = true;
  h.epoch = 1;
  h.typed = undefined;
  vi.clearAllMocks();
  patchMeta = async (id, patch) => { titles[id] = patch.title; return { id, title: patch.title }; };
  const task = (id: string) => ({ id, source: 'bot', status: 'active', title: titles[id], updatedAt: '2026-12-01T00:00:00Z' });
  h.invoke.mockImplementation(async (_device: string, channel: string, args: any[]) => {
    if (channel === 'local-db:sessions:get-many') return args[0].map(task);
    if (channel === 'local-db:sessions:get') return task(args[0]);
    if (channel === 'local-db:sessions:patch-meta') return patchMeta(args[0], args[1]);
    if (channel === 'local-db:bots:dm-thread:list') return [
      { sessionId: 'a', rootSessionId: 'main', rootClientId: 'root-a', replyCount: 1, createdAt: 1000 },
      { sessionId: 'b', rootSessionId: 'main', rootClientId: 'root-b', replyCount: 1, createdAt: 2000 },
    ];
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
  vi.useRealTimers();
});

describe.each([['companion topic list', index, ['First', 'Second'], ['Budget', 'Second']],
  ['home topic list', home, ['Second', 'First'], ['Second', 'Budget']]] as const)('renaming in the %s', (_name, list, before, after) => {
  it('saves the trimmed name on the owning computer without moving the row', async () => {
    store.rows.set('a', { id: 'a', title: 'First' });
    await show(list());
    expect(rowTitles()).toEqual(before);
    await longPress('First');
    expect(find('menu.rename')!.textContent).toBe('groupChat.thread.renameTopic');
    await press('menu.rename');
    expect(find('rename')!.dataset).toMatchObject({ draft: 'First', generate: 'false',
      title: 'groupChat.thread.renameTopicTitle', placeholder: 'groupChat.thread.renameTopicPlaceholder',
      saveLabel: 'devices.common.save' });
    h.typed = '  Budget ';
    await press('save');
    expect(writes()).toEqual([['mac', 'local-db:sessions:patch-meta', ['a', { title: 'Budget' }], expect.anything()]]);
    expect(rowTitles()).toEqual(after);
    expect(store.rows.get('a')!.title).toBe('Budget');
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(rowTitles()).toEqual(after);
  });

  it('shows a name changed on another device', async () => {
    await show(list());
    titles.a = 'Budget';
    await push('other-computer', 'a', 'Wrong');
    expect(rowTitles()).toEqual(before);
    await push('mac', 'a', 'Budget');
    expect(rowTitles()).toEqual(after);
  });
});

describe('topic names on the phone', () => {
  it('shows the new name while saving and restores the old one with the usual error when it fails', async () => {
    let fail!: (error: Error) => void;
    patchMeta = () => new Promise((_resolve, reject) => { fail = reject; });
    store.rows.set('a', { id: 'a', title: 'First' });
    await show(index());
    await rename('First', 'Budget');
    expect(rowTitles()).toEqual(['Budget', 'Second']);
    await act(async () => fail(new Error('read only')));
    expect(rowTitles()).toEqual(['First', 'Second']);
    expect(store.rows.get('a')!.title).toBe('First');
    expect(h.alert).toHaveBeenCalledWith('devices.list.alert.renameFailed', 'read only');
  });

  it.each([['blank', '   '], ['unchanged', ' First ']])('does not write a %s name', async (_kind, value) => {
    await show(index());
    await rename('First', value);
    expect(find('rename')).toBeNull();
    expect(writes()).toEqual([]);
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('does not write after cancelling and allows a duplicate name', async () => {
    await show(index());
    await longPress('First');
    await press('menu.rename');
    await press('cancel');
    expect(writes()).toEqual([]);
    await rename('First', 'Second');
    expect(writes()).toHaveLength(1);
    expect(rowTitles()).toEqual(['Second', 'Second']);
  });

  it('keeps the latest of two quick renames', async () => {
    const replies: Array<() => void> = [];
    patchMeta = (id, patch) => new Promise((resolve) => {
      replies.push(() => { titles[id] = patch.title; resolve({ id, title: patch.title }); });
    });
    await show(index());
    await rename('First', 'Draft');
    await rename('Draft', 'Final');
    expect(rowTitles()[0]).toBe('Final');
    await act(async () => replies.shift()!());
    expect(rowTitles()[0]).toBe('Final');
    await act(async () => replies.shift()!());
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(rowTitles()[0]).toBe('Final');
  });

  it.each([
    ['the last saved name', true, 'Draft'],
    ['the original name when neither was saved', false, 'First'],
  ])('falls back to %s when the second of two quick renames fails', async (_kind, firstSaved, expected) => {
    const replies: Array<(saved: boolean) => void> = [];
    patchMeta = (id, patch) => new Promise((resolve, reject) => {
      replies.push((saved) => {
        if (!saved) { reject(new Error('read only')); return; }
        titles[id] = patch.title;
        resolve({ id, title: patch.title });
      });
    });
    store.rows.set('a', { id: 'a', title: 'First' });
    await show(index());
    await rename('First', 'Draft');
    await rename('Draft', 'Final');
    await act(async () => replies.shift()!(firstSaved));
    expect(rowTitles()[0]).toBe('Final');
    await act(async () => replies.shift()!(false));
    expect(rowTitles()[0]).toBe(expected);
    expect(store.rows.get('a')!.title).toBe(expected);
  });

  it('keeps unread order, count and last message through a rename without opening the topic', async () => {
    const topics = [
      { ...threadRow('b'), unreadCount: 0, lastMessagePreview: 'Read reply', lastMessageAt: 2000 },
      { ...threadRow('a'), unreadCount: 3, lastMessagePreview: 'Latest reply', lastMessageAt: 1000 },
    ];
    const onClose = vi.fn();
    await show(el(CompanionThreadIndex, { deviceId: 'mac', deviceName: 'Mac', botId: 'bot', sessions: topics, online: true, visible: true, onClose }));
    expect(rowTitles()).toEqual(['First', 'Second']);
    await rename('First', 'Renamed');
    expect(rowTitles()).toEqual(['Renamed', 'Second']);
    expect(row('Renamed')!.textContent).toBe('Renamed3Latest reply');
    expect(onClose).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
    expect(new Set(h.invoke.mock.calls.map(([, channel]) => channel)))
      .toEqual(new Set(['local-db:sessions:get-many', 'local-db:sessions:patch-meta']));
  });

  it.each([
    ['the save finishes', 'Budget'],
    ['another device renames it again', 'Trip budget'],
  ])('opens a topic under its latest name when %s while the list closes', async (_event, latest) => {
    let finish!: () => void;
    patchMeta = (id, patch) => new Promise((resolve) => { finish = () => resolve({ id, title: patch.title }); });
    await show(index());
    await rename('First', 'Budget');
    await act(async () => { row('Budget')!.click(); });
    expect(store.rows.get('a')!.title).toBe('Budget');
    expect(h.push).not.toHaveBeenCalled();
    await act(async () => finish());
    if (latest !== 'Budget') {
      remoteSessionStore.applySessionPatch('mac', 'a', { title: latest });
      await push('mac', 'a', latest);
    }
    await act(async () => h.sheetClosed!());
    expect(h.push).toHaveBeenCalledOnce();
    expect(store.rows.get('a')!.title).toBe(latest);
  });

  it('opens a topic from home under the name on its row while it is still saving', async () => {
    let finish!: () => void;
    patchMeta = (id, patch) => new Promise((resolve) => { finish = () => resolve({ id, title: patch.title }); });
    const onOpen = vi.fn();
    await show(el(HomeCompanionThreads, { deviceId: 'mac', botId: 'bot', rootSessionId: 'main', hasTasks: false, active: true, refreshKey: 0, onOpen }));
    await rename('First', 'Budget');
    await act(async () => { row('Budget')!.click(); });
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'a', title: 'Budget' }), expect.objectContaining({ sessionId: 'a' }));
    await act(async () => finish());
  });

  it('restores the name from the computer that owns the topic when another has the same one', async () => {
    patchMeta = async () => { throw new Error('read only'); };
    store.rows.set('a', { id: 'a', title: 'First' });
    store.otherRows.set('a', { id: 'a', title: 'Name on the other computer' });
    await show(index());
    await rename('First', 'Budget');
    expect(store.rows.get('a')!.title).toBe('First');
    expect(store.otherRows.get('a')!.title).toBe('Name on the other computer');
  });

  it('marks a task read that overlaps a rename as out of date', async () => {
    let finish!: () => void;
    patchMeta = (id, patch) => new Promise((resolve) => { finish = () => resolve({ id, title: patch.title }); });
    await show(index());
    await rename('First', 'Budget');
    const read = sessionMetaWriteGuard.captureSnapshot('a', ['title']);
    expect(read.staleFields()).toEqual([]);
    await act(async () => finish());
    expect(read.staleFields()).toEqual(['title']);
  });

  it('does not reuse a read from before a rename when the list closes and reopens', async () => {
    await show(index());
    await show(el('div'));
    const normal = h.invoke.getMockImplementation()!;
    let finish!: () => void;
    h.invoke.mockImplementationOnce((_device: string, _channel: string, args: any[]) => new Promise((resolve) => {
      finish = () => resolve(args[0].map((id: string) => ({ id, source: 'bot', status: 'active', title: id === 'a' ? 'First' : 'Second' })));
    }));
    await show(index());
    await show(el('div'));
    titles.a = 'Renamed while closed';
    await push('mac', 'a', 'Renamed while closed');
    h.invoke.mockImplementation(normal);
    await show(index());
    await act(async () => finish());
    expect(rowTitles()).toEqual(['Renamed while closed', 'Second']);
  });

  it('ignores an older read that finishes after a newer name arrives', async () => {
    await show(index());
    let finish!: () => void;
    const normal = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((device: string, channel: string, args: any[]) => channel === 'local-db:sessions:get-many'
      ? new Promise((resolve) => { finish = () => resolve(args[0].map((id: string) => ({ id, source: 'bot', status: 'active', title: id === 'a' ? 'First' : 'Second' }))); })
      : normal(device, channel, args));
    h.epoch = 2;
    await show(index());
    await push('mac', 'a', 'Newer');
    await act(async () => finish());
    expect(rowTitles()[0]).toBe('Newer');
  });

  it('reopens the list with the new name before the computer answers', async () => {
    await show(index());
    await show(el('div'));
    await push('mac', 'a', 'Renamed while closed');
    h.invoke.mockImplementation(() => new Promise(() => undefined));
    await show(index());
    expect(rowTitles()[0]).toBe('Renamed while closed');
  });

  it('offers no rename while offline', async () => {
    await show(index());
    expect(row('First')!.dataset.canLongPress).toBe('true');
    h.online = false;
    await show(index());
    expect(row('First')!.dataset.canLongPress).toBe('false');
  });

  it('offers no rename while the companion page is offline', async () => {
    await show(index('mac', false));
    expect(row('First')!.dataset.canLongPress).toBe('false');
  });

  it('offers no rename in a shared task', async () => {
    await show(index(sharedTaskHostPeer('shared-task-1', 'mac')));
    expect(row('First')!.dataset.canLongPress).toBe('false');
  });

  it('keeps New Maker when a user renames a topic to it while treating an unrenamed draft as unnamed', async () => {
    const normal = h.invoke.getMockImplementation()!;
    let sourceA: 'default' | 'user' = 'default';
    titles.a = 'New Maker';
    h.invoke.mockImplementation(async (device: string, channel: string, args: any[]) => {
      if (channel === 'local-db:sessions:get-many') {
        return args[0].map((id: string) => ({
          id,
          source: 'bot',
          status: 'active',
          title: titles[id],
          titleSource: id === 'a' ? sourceA : 'auto',
          updatedAt: '2026-12-01T00:00:00Z',
        }));
      }
      if (channel === 'local-db:sessions:get') {
        const id = args[0] as string;
        return {
          id,
          source: 'bot',
          status: 'active',
          title: titles[id],
          titleSource: id === 'a' ? sourceA : 'auto',
          updatedAt: '2026-12-01T00:00:00Z',
        };
      }
      if (channel === 'local-db:sessions:patch-meta') {
        sourceA = 'user';
        titles[args[0]] = args[1].title;
        return { id: args[0], title: args[1].title, titleSource: 'user' };
      }
      return normal(device, channel, args);
    });
    await show(index());
    expect(rowTitles()).toEqual(['groupChat.thread.title', 'Second']);
    await rename('groupChat.thread.title', 'New Maker');
    expect(rowTitles()).toEqual(['New Maker', 'Second']);
    await act(async () => { row('New Maker')!.click(); });
    expect(store.rows.get('a')).toMatchObject({ id: 'a', title: 'New Maker', titleSource: 'user' });
  });
});
