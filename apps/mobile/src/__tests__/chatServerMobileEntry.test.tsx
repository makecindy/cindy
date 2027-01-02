// @vitest-environment jsdom
import { act, createElement, useEffect, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
const h = vi.hoisted(() => ({
  auth: { user: { id: 'owner' }, accountGeneration: 1, apiFetch: vi.fn(), getAccessToken: vi.fn(async () => 'fixture') },
  link: { status: 'offline', connectionEpoch: 1, presenceVersion: 1, invoke: vi.fn(), openLink: vi.fn(),
    getPresenceAvailability: (): boolean => false, onRemoteResourceChanged: () => () => {}, subscribe: vi.fn(), unsubscribe: vi.fn() },
  legacy: { items: [] as any[], loading: false, refreshing: false, error: null as string | null, isOnline: vi.fn(() => false), refresh: vi.fn() },
  targets: [] as { deviceId: string; deviceName: string }[],
  disk: new Map<string, string>(),
  history: new Map<string, string>(),
  historyWriteFails: false,
  focused: true,
  appState: 'active',
  foreground: new Set<(state: string) => void>(),
  put: vi.fn(async (..._args: unknown[]) => {}),
  backgroundBudgetMs: 25_000,
  bgWorkBegin: vi.fn(async (maxMs: number) => ({ budgetMs: Math.min(maxMs, h.backgroundBudgetMs), end: h.bgWorkEnd })),
  bgWorkEnd: vi.fn(),
}));
vi.mock('@/notifications/backgroundWork', () => ({
  beginBackgroundWork: (maxMs: number) => h.bgWorkBegin(maxMs),
}));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async (key: string) => h.history.get(key) ?? null,
  write: async (key: string, value: string) => { if (h.historyWriteFails) throw new Error('disk full'); h.history.set(key, value); },
  remove: async (key: string) => { h.history.delete(key); },
  files: async () => [...h.history.keys()],
}) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: vi.fn(async (key: string) => h.disk.get(key) ?? null), setItem: vi.fn(async (key: string, value: string) => { h.disk.set(key, value); }), removeItem: vi.fn(async (key: string) => { h.disk.delete(key); }), getAllKeys: vi.fn(async () => [...h.disk.keys()]), multiRemove: vi.fn(async (keys: string[]) => { keys.forEach(key => h.disk.delete(key)); }) } }));
vi.mock('@/session/mobileDurableOutbox', async () => {
  const { createDurableOutbox } = await import('@/session/durableOutbox');
  const { default: storage } = await import('@react-native-async-storage/async-storage');
  return { mobileDurableOutbox: createDurableOutbox(storage) };
});
vi.mock('expo-crypto', () => ({ randomUUID: () => 'fixture-operation-id' }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyBackgroundWork'
  ? { getForegroundState: async () => ({ appState: 'active', windowSceneState: 'foregroundActive' }) } : null }));
vi.mock('expo-file-system', () => ({ Directory: class {} }));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///fixtures/',
  deleteAsync: vi.fn(async () => {}),
  makeDirectoryAsync: vi.fn(async () => {}),
  copyAsync: vi.fn(async () => {}),
  getInfoAsync: async (uri: string) => ({ exists: true, isDirectory: false, size: uri.includes('/large/') ? 225 * 1024 ** 2 : uri.includes('/clip/') ? 90 * 1024 ** 2 : 42 }),
}));
vi.mock('@/session/mobileAttachmentUpload', () => ({ putMobileAttachmentUploadFromFile: (...args: unknown[]) => h.put(...args) }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, AppRegistry: {}, AppState: { get currentState() { return h.appState; }, addEventListener: (_: string, fn: (state: string) => void) => { h.foreground.add(fn); return { remove: () => h.foreground.delete(fn) }; } } }));
vi.mock('expo-router', async () => { const { useEffect } = await import('react'); return { useIsFocused: () => h.focused, useFocusEffect: (fn: any) => useEffect(() => h.focused ? fn() : undefined, [fn, h.focused]) }; });
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/config/env', () => ({ BUILD_AUTH_REGION: 'global', getActiveMobileSessionRealm: () => 'global', getMobileEndpointForRealm: () => 'https://chat.example.invalid', loadMobileEndpointsForRealm: vi.fn() }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/revokedDevicesStore', async importOriginal => ({
  ...await importOriginal<typeof import('@/device-link/revokedDevicesStore')>(),
  useRevokedDevices: () => new Set(),
}));
vi.mock('@/session/useRemoteResourceList', () => ({ useRemoteResourceList: () => h.legacy }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: String }));
import { useBotGroupChat } from '@/session/useBotGroupChat';
import { ApiError, apiFetchRaw } from '@/api/client';
import { useBotGroupRoster } from '@/session/useBotGroupRoster';
import { reconcileForegroundStateFromNative, resetAppForegroundStateForTests } from '@/platform/appForegroundState';
import { botGroupRoute } from '@/session/botGroupNavigation';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import { createDurableOutbox } from '@/session/durableOutbox';
import { chatErrorCode, createChatOutboxDelivery, enqueueChatMessage, pendingChatProjection } from '@/chat/chatOutbox';
import { CHAT_BACKGROUND_SEND_BUDGET_MS, useChatOutboxDelivery } from '@/chat/useChatOutboxDelivery';
import { beginOutboxBackgroundSend, endOutboxBackgroundSend, hasOutboxBackgroundSend } from '@/session/outboxBackgroundSend';
import { useChatClient } from '@/chat/useChatServer';
import { createChatServerClient } from '@/chat/chatServerClient';
import { forgetChatMessages } from '@/chat/chatMessageCache';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { cacheChatMessages, cacheChatThreadIndex, flushChatMessageCache, peekChatMessages, peekChatThreadIndex, readChatMessages, readChatThreadIndex } from '@/chat/chatMessageCache';
import { runMemoryPressureReleasers } from '@/session/memoryPressureRegistry';
import { isRemoteResourceUnread, clearRemoteResourceCache, markRemoteResourceRead, readCachedChatRoster } from '@/device-link/remoteResourceCache';
import { useBotGroupSettingsManagement } from '@/session/useBotGroupSettingsManagement';
import { clearMobileBotGroupSlowmodeCooldown, useMobileBotGroupSlowmodeCooldown } from '@/session/botGroupSlowmode';
import { configureNativeBackgroundUploadRuntime, type NativeBackgroundUploadOutcome } from '@/session/nativeBackgroundUpload';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { readOutboxUpload } from '@/session/outboxUploadProgress';
import { outboxUploadAdoptionKey, clearAdoptedInFlightUploadsForTests, registerAdoptedInFlightUpload } from '@/session/inFlightUploadAdoption';
import { incomingShareSlotOrder, type MobileAttachmentHandoffReleaseOptions } from '@/session/mobileLocalAttachmentUpload';
const id = '00000000-0000-4000-8000-000000000001';
const self = '00000000-0000-4000-8000-000000000002';
const room = { id, name: 'Discussion', kind: 'group', state: 'joined', revision: 1, archived: false,
  created_at: '2026-10-01', updated_at: '2026-10-09', response_mode: 'all', speaking_mode: 'auto' };
const host = { deviceId: '', deviceName: '' };
let root: Root | undefined;
let roster: ReturnType<typeof useBotGroupRoster>;
let chat: ReturnType<typeof useBotGroupChat>;
let showChat = false;
let threadRootId: string | undefined;
const timelineChanges = vi.fn();
function Probe() { roster = useBotGroupRoster(h.targets, !showChat); chat = useBotGroupChat(host, showChat ? id : '', threadRootId); useEffect(() => { timelineChanges(); }, [chat.state]); return null; }
async function render(Component: () => ReactElement | null = Probe) { root ??= createRoot(document.createElement('div')); await act(async () => root!.render(createElement(Component))); }
async function send(input: Record<string, unknown>) {
  await chat.act('send', input);
  const runner = createChatOutboxDelivery({ store: mobileDurableOutbox,
    client: createChatServerClient((path, method = 'GET', body) => h.auth.apiFetch(`/v1${path}`, { method, body, baseUrl: 'https://chat.example.invalid', assertCurrent() {} })),
    current: () => true, canRun: () => true, accessLost: forgetChatMessages });
  await runner.run();
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
function useLongestRetryWait() {
  const random = vi.spyOn(Math, 'random').mockReturnValue(1);
  onTestFinished(() => random.mockRestore());
}

beforeEach(async () => {
  h.historyWriteFails = false;
  h.focused = true;
  setMobileAuthOwner(null); peekChatMessages(id); await clearHistoryDisk();
  await clearRemoteResourceCache(); h.auth.user.id = 'owner';
  await mobileDurableOutbox.activate(''); h.disk.clear(); h.history.clear(); setMobileAuthOwner('owner');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  vi.clearAllMocks(); h.foreground.clear(); h.backgroundBudgetMs = 25_000; showChat = false; threadRootId = undefined; h.auth.accountGeneration = 1; h.legacy.items = []; h.targets = []; h.legacy.isOnline.mockReturnValue(false);
  h.put.mockImplementation(async () => {});
  vi.stubGlobal('WebSocket', class { close() {} });
  h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
    options.assertCurrent();
    if (path.startsWith('/v1/conversations?')) return [room];
    if (path === '/v1/me') return { actor: { id: self, kind: 'human' } };
    if (path.startsWith('/v1/changes?')) return { head: '1', cursor: '1', changes: [], hasMore: false };
    if (path.endsWith('/members')) return [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }];
    if (path.endsWith('/snapshot')) return { room, members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }], messages: [], cursor: '1' };
    if ((path.endsWith('/executions') || path.includes('/execution-failures?') || path.endsWith('/plans'))) return [];
    if (path.includes('/messages?')) return [{ id: self, seq: '9007199254740993', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Fixture message' }], createdAt: '2026-10-09', deleted: false, threadRootId: null }];
    if (path.endsWith('/messages')) return { id: self };
    throw new Error('Unexpected request');
  });
});
it.each(['roster', 'group'])('loads the %s when iOS confirms foreground after a background launch', async entry => {
  h.appState = 'background';
  showChat = entry === 'group';
  const close = vi.fn();
  const opened = vi.fn();
  vi.stubGlobal('WebSocket', class { constructor() { opened(); } close = close; });
  try {
    await render();
    expect(h.auth.apiFetch).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    await act(async () => {
      expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
    });
    expect(h.appState).toBe('background');
    if (showChat) {
      expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'Fixture message' }] } });
    } else {
      expect(roster.items.map(row => row.item.ref.id)).toEqual([id]);
      expect(h.auth.apiFetch.mock.calls.filter(([path]) => path.startsWith('/v1/conversations?'))).toHaveLength(1);
    }
    expect(opened).toHaveBeenCalledTimes(1);
    await act(async () => h.foreground.forEach(fn => fn('background')));
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    h.appState = 'active';
    resetAppForegroundStateForTests();
  }
});

it('keeps an unchanged direct group timeline stable across refresh and thread hydration', async () => {
  showChat = true; await render();
  const first = chat.state;
  timelineChanges.mockClear();
  for (let i = 0; i < 10; i++) await act(async () => { chat.reload(); });
  expect(timelineChanges).not.toHaveBeenCalled();
  expect(chat.state).toBe(first);
  expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'Fixture message' }] } });
  h.auth.apiFetch.mockRejectedValue({ status: 403 });
  await act(async () => { chat.reload(); });
  expect(chat.state.kind).toBe('missing');
});

it('publishes the first verified read when the server returns the restored disk snapshot unchanged', async () => {
  showChat = true;
  await render();
  await act(async () => { root!.unmount(); root = undefined; });
  setMobileAuthOwner(null); peekChatMessages(id); setMobileAuthOwner('owner');

  const original = h.auth.apiFetch.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    await gate;
    return original(path, options);
  });
  const committed = vi.fn();
  function ReadStatus() {
    const group = useBotGroupChat(host, id);
    useEffect(() => { committed(group.verified, group.state.kind); }, [group.verified, group.state.kind]);
    return null;
  }
  await render(ReadStatus);
  expect(committed).toHaveBeenLastCalledWith(false, 'ready');
  await act(async () => { release(); });
  expect(committed).toHaveBeenLastCalledWith(true, 'ready');
});

it('retains an old mention across a complete group refresh without writing the reply to the timeline cache', async () => {
  const rootId = '00000000-0000-4000-8000-000000000017';
  const mention = { id: '00000000-0000-4000-8000-000000000018', threadRootId: rootId, seq: '18',
    authorId: rootId, author: { kind: 'human', name: 'Member' }, createdAt: '2026-10-09',
    content: [{ type: 'text', text: 'Please confirm' }], deleted: false, mentions: [self] };
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages/' + rootId)) return { ...mention, id: rootId, seq: '17', threadRootId: null,
      mentions: [], replyCount: 1, content: [{ type: 'text', text: 'Earlier decision' }] };
    const result = await original(path, options);
    return path.endsWith('/snapshot') ? { ...result, reads: [] } : result;
  });
  showChat = true;
  await render();
  await act(async () => { chat.backfillThreads!([mention]); });
  const expected = { kind: 'ready', group: { threads: [expect.objectContaining({ rootId, mentionedMe: true })] } };
  expect(chat.state).toMatchObject(expected);
  await act(async () => { chat.reload(); });
  expect(chat.state).toMatchObject(expected);
  expect(peekChatMessages(id)?.page.cachedMessages?.map(message => message.id) ?? []).not.toContain(mention.id);
});

describe('opening a group the account already knows', () => {
  const requests = () => h.auth.apiFetch.mock.calls.map(([path]) => String(path).replace(`/v1/conversations/${id}`, '').replace(/\?.*/, ''));
  const roomReads = ['/executions', '/execution-failures', '/plans', '/messages', '/v1/actors'];
  beforeEach(() => {
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => path === '/v1/actors' ? [] : original(path, options));
  });
  function sockets() {
    const opened: Array<{ onmessage: ((event: { data: string }) => void) | null; send: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal('WebSocket', class {
      readyState = 1; onmessage = null; onopen = null; onclose = null; onerror = null;
      send = vi.fn(); close() {}
      constructor() { opened.push(this); }
    });
    return { opened, frame: async (value: unknown) => { await act(async () => { opened.at(-1)!.onmessage!({ data: JSON.stringify(value) }); }); } };
  }
  it('reuses other group history for an identified read without hiding a pending plan', async () => {
    const socket = sockets();
    const second = '00000000-0000-4000-8000-000000000099';
    const rooms = [room, { ...room, id: second }].map(entry => ({ ...entry, head: '1' }));
    const original = h.auth.apiFetch.getMockImplementation()!;
    let waiting = false;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.startsWith('/v1/conversations?')) return rooms;
      if (path.endsWith('/snapshot')) return {
        room: rooms.find(entry => path.includes(entry.id)), members: [], messages: [], cursor: '1',
        reads: [{ thread_key: 'main', read_seq: waiting ? '1' : '0' }],
      };
      if (waiting && path.includes(second) && path.endsWith('/plans')) return [{ status: 'waiting', creator_id: self }];
      return original(path, options);
    });
    await render();
    await socket.frame({ type: 'ready', actorId: self });
    h.auth.apiFetch.mockClear();
    waiting = true;
    await socket.frame({ type: 'changes', scope: 'actor:' + self, cursor: '2',
      changes: [{ type: 'read.changed', entityId: id, data: {} }] });
    const paths = h.auth.apiFetch.mock.calls.map(([path]) => decodeURIComponent(path));
    expect(paths.filter(path => path.includes('scope=conversation:' + second))).toHaveLength(0);
    expect(paths.some(path => path.endsWith('/' + id + '/snapshot'))).toBe(true);
    expect(roster.items.find(row => row.item.ref.id === second)?.item.display.teammateActivity?.phase).toBe('needs-interaction');
    expect(socket.opened.at(-1)!.send.mock.calls.some(([v]) => JSON.parse(v).cursor === '2')).toBe(true);
  });

  it.each(['actor', 'conversation'])('keeps group roster idle on failed executions while syncing main read through the %s subscription', async scope => {
    const socket = sockets();
    const failureAt = '2026-10-10T00:00:00Z';
    let readSeq = '1';
    let actorHead = '1';
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path.startsWith('/v1/conversation-list-state?')) return [];
      if (path.startsWith('/v1/changes?')) return { head: actorHead, cursor: actorHead, changes: [], hasMore: false };
      if (path.endsWith('/executions')) return [{ id, epoch: 1, source_message_id: self, bot_id: id, requester_id: self, status: 'failed', updated_at: failureAt }];
      const result = await original(path, options);
      return path.endsWith('/snapshot') ? { ...result, reads: [{ thread_key: 'main', read_seq: readSeq }] } : result;
    });
    await render();
    const activity = () => roster.items.find(row => row.item.ref.id === id)?.item.display.teammateActivity?.phase;
    expect(activity()).toBe('idle');
    showChat = true;
    await render();
    await socket.frame({ type: 'ready', actorId: self });
    expect(peekChatMessages(id)?.page.snapshot.reads?.find(read => read.thread_key === 'main')?.read_seq).toBe('1');
    const receive = (cursor: string, data: unknown) => socket.frame({ type: 'changes',
      scope: scope === 'actor' ? `actor:${self}` : `conversation:${id}`, cursor,
      changes: [{ type: 'read.changed', entityId: id, data }] });
    await receive('2', { readSeq: '1', threadRootId: null, muted: true, following: false });
    await receive('3', { readSeq: '2', threadRootId: self, muted: false, following: true });
    readSeq = '2'; actorHead = '4';
    await receive('4', { readSeq, threadRootId: null, muted: true, following: false });
    expect(peekChatMessages(id)?.page.snapshot.reads?.find(read => read.thread_key === 'main')?.read_seq).toBe('2');
    showChat = false;
    await render();
    await socket.frame({ type: 'ready', actorId: self });
    expect(activity()).toBe('idle');
  });
  it('keeps participation and refreshes links after editing a reply found only by backfill', async () => {
    const socket = sockets();
    const rootId = '00000000-0000-4000-8000-000000000017';
    const reply = { id: '00000000-0000-4000-8000-000000000018', threadRootId: rootId, seq: '18',
      authorId: self, author: { kind: 'human', name: 'Me' }, createdAt: '2026-10-09', deleted: false, revision: 1,
      content: [{ type: 'text', text: 'https://github.com/makecindy/cindy/issues/123' }] };
    const edited = { ...reply, revision: 2, content: [{ type: 'text', text: 'https://github.com/makecindy/cindy/pull/456' }] };
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.endsWith('/messages/' + reply.id)) return edited;
      if (path.endsWith('/messages/' + rootId)) return { ...reply, id: rootId, seq: '17', threadRootId: null,
        authorId: rootId, replyCount: 1, content: [{ type: 'text', text: 'Earlier discussion' }] };
      const result = await original(path, options);
      return path.endsWith('/snapshot') ? { ...result, reads: [] } : result;
    });
    showChat = true;
    await render();
    await socket.frame({ type: 'ready', actorId: self });
    const openIndex = () => act(async () => { chat.backfillThreads!([reply]); });
    const thread = () => chat.state.kind === 'ready' && chat.state.group.threads?.find(item => item.rootId === rootId);
    await openIndex();
    expect(thread()).toMatchObject({ participated: true, refs: [{ number: 123 }] });
    await socket.frame({ type: 'changes', scope: `conversation:${id}`, cursor: '2',
      changes: [{ type: 'message.updated', entityId: reply.id, data: {} }] });
    await openIndex();
    expect(thread()).toMatchObject({ participated: true, refs: [{ kind: 'pr', number: 456 }] });
    h.auth.apiFetch.mockClear();
    await openIndex();
    expect(requests()).toEqual([]);
    expect(peekChatMessages(id)?.page.cachedMessages?.map(message => message.id) ?? []).not.toContain(reply.id);

    showChat = false;
    await render();
    showChat = true;
    await render();
    expect(thread()).toMatchObject({ participated: true, refs: [{ kind: 'pr', number: 456 }] });
    h.auth.apiFetch.mockClear();
    await openIndex();
    expect(requests()).toEqual([]);
  });
  it('fills the cursor gap on mobile re-entry when offline messages push a new thread past the latest window', async () => {
    const socket = sockets();
    const oldRootId = '00000000-0000-4000-8000-000000000031';
    const gapRootId = '00000000-0000-4000-8000-000000000032';
    const makeMsg = (msgId: string, seq: number, text: string, threadRootId: string | null = null, replyCount = 0) => ({
      id: msgId, threadRootId, seq: String(seq), authorId: self, author: { kind: 'human', name: 'Me' },
      createdAt: `2026-10-09T00:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.000Z`,
      deleted: false, revision: 1, replyCount, content: [{ type: 'text', text }],
    });
    const oldRoot = makeMsg(oldRootId, 10, 'Initial thread', null, 1);
    const oldReply = makeMsg('00000000-0000-4000-8000-000000000033', 11, 'Initial reply', oldRootId);
    const gapRoot = makeMsg(gapRootId, 200, 'Offline gap thread', null, 1);
    const gapReply = makeMsg('00000000-0000-4000-8000-000000000034', 201, 'Offline gap reply', gapRootId);
    const window1 = Array.from({ length: 100 }, (_, i) => makeMsg(`00000000-0000-4000-8000-00000001${String(i).padStart(4, '0')}`, 51 + i, `m-${51 + i}`)).reverse();
    const window2 = Array.from({ length: 100 }, (_, i) => makeMsg(`00000000-0000-4000-8000-00000002${String(i).padStart(4, '0')}`, 251 + i, `m-${251 + i}`)).reverse();
    let phase: 1 | 2 = 1;
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.startsWith('/v1/changes?') && phase === 2 && path.includes(`scope=conversation:${id}`)) {
        return {
          head: '350', cursor: '350', hasMore: false,
          changes: [...window2].reverse().map(message => ({ seq: message.seq, type: 'message.created', entityId: message.id, data: { message } })),
        };
      }
      if (path.endsWith('/snapshot')) {
        const base = await original(path, options);
        return { ...base, messages: phase === 1 ? window1 : window2, cursor: phase === 1 ? '150' : '350', reads: [] };
      }
      if (path.includes('before=51')) return [oldReply, oldRoot];
      if (path.includes('before=251')) return [gapReply, gapRoot];
      if (path.includes(`threadRootId=${oldRootId}`)) return [oldReply];
      if (path.includes(`threadRootId=${gapRootId}`)) return [gapReply];
      if (path.endsWith(`/messages/${oldRootId}`)) return oldRoot;
      if (path.endsWith(`/messages/${gapRootId}`)) return gapRoot;
      if (path.includes('/messages?limit=100') || path.endsWith('/messages')) return phase === 1 ? window1 : window2;
      return original(path, options);
    });
    showChat = true;
    await render();
    await socket.frame({ type: 'ready', actorId: self });
    await act(async () => { chat.backfillThreads!(); });
    expect(chat.state.kind === 'ready' && chat.state.group.threads?.map(t => t.rootId)).toContain(oldRootId);

    showChat = false;
    await render();
    phase = 2;
    showChat = true;
    await render();
    await socket.frame({ type: 'ready', actorId: self });
    await act(async () => { chat.backfillThreads!(); });
    const ids = chat.state.kind === 'ready' ? chat.state.group.threads?.map(t => t.rootId) : [];
    expect(ids).toEqual(expect.arrayContaining([oldRootId, gapRootId]));
  });
  it('bounds mobile in-memory thread index cache by LRU and restores evicted rooms from disk', async () => {
    for (let i = 0; i < 10; i++) {
      const roomId = `00000000-0000-4000-8000-00000009${String(i).padStart(4, '0')}`;
      cacheChatThreadIndex(roomId, {
        version: 1, roomId, cursor: String(100 + i), revision: 'rev-1', mentionVersion: '',
        result: { messages: [], roots: {}, retryRoots: [], pendingEdits: new Set() },
      });
    }
    flushChatMessageCache();
    await new Promise(resolve => setTimeout(resolve, 20));
    const oldest = '00000000-0000-4000-8000-000000090000';
    const newest = '00000000-0000-4000-8000-000000090009';
    expect(peekChatThreadIndex(oldest)).toBeNull();
    expect(peekChatThreadIndex(newest)?.cursor).toBe('109');
    expect((await readChatThreadIndex(oldest))?.cursor).toBe('100');
  });
  it('prioritizes followed and newest read_seq threads when snapshot.reads exceeds the mobile hydrate cap', async () => {
    const socket = sockets();
    const other = '00000000-0000-4000-8000-000000000002';
    const filler = Array.from({ length: 100 }, (_, i) => ({
      id: `00000000-0000-4000-8000-0000007${String(i).padStart(5, '0')}`,
      seq: String(300 + i), authorId: other, author: { id: other, kind: 'human', name: 'Bob' },
      createdAt: '2026-10-01T00:00:00.000Z', deleted: false, threadRootId: null,
      content: [{ type: 'text', text: `Main ${i}` }],
    })).reverse();
    const staleReads = Array.from({ length: 42 }, (_, i) => ({
      thread_key: `00000000-0000-4000-8000-0000008${String(i).padStart(5, '0')}`,
      read_seq: String(10 + i),
      following: false,
    }));
    const newestFollowedId = '00000000-0000-4000-8000-000000899999';
    const newestReadRoot = {
      id: newestFollowedId, seq: '250', authorId: self, author: { id: self, kind: 'human', name: 'Me' },
      createdAt: '2026-10-01T00:00:00.000Z', deleted: false, threadRootId: null, replyCount: 1,
      content: [{ type: 'text', text: 'Newest followed topic' }],
    };
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.endsWith('/snapshot')) {
        const result = await original(path, options);
        return {
          ...result, cursor: '400', messages: filler,
          reads: [{ thread_key: 'main', read_seq: '400' }, ...staleReads, { thread_key: newestFollowedId, read_seq: '251', following: true }],
        };
      }
      if (path.includes(`/messages/${newestFollowedId}`)) return newestReadRoot;
      if (path.includes(`threadRootId=${newestFollowedId}`)) return [];
      if (path.includes('/messages/')) return { ...newestReadRoot, id: path.split('/').pop()!, seq: '10', authorId: other, content: [{ type: 'text', text: 'Old topic' }] };
      if (path.includes('before=')) return [];
      if (path.includes('/messages?')) return filler;
      return original(path, options);
    });
    showChat = true;
    await render();
    await socket.frame({ type: 'ready', actorId: self });
    await act(async () => { chat.backfillThreads!(); });
    const ids = chat.state.kind === 'ready' ? chat.state.group.threads?.map(t => t.rootId) : [];
    expect(ids).toContain(newestFollowedId);
  });

  it('uses server /threads pagination and skips client backfill when capabilities.groupThreadIndex is 1', async () => {
    const socket = sockets();
    const other = '00000000-0000-4000-8000-000000000002';
    const rootId = '00000000-0000-4000-8000-000000900001';
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/me') {
        return { actor: { id: self, kind: 'human', name: 'Me' }, capabilities: { groupThreadIndex: 1 } };
      }
      if (path.includes('/threads?')) {
        return {
          threads: [{
            replyCount: 3, lastReplySeq: '90', lastReplyAt: '2026-10-02T00:00:00.000Z',
            following: true, participated: false, mentionedMe: true,
            unread: { count: 2, mentioned: true, latestSeq: '90' },
            root: {
              id: rootId, seq: '10', authorId: other, author: { id: other, kind: 'human', name: 'Bob' },
              createdAt: '2026-10-01T00:00:00.000Z', deleted: false, threadRootId: null, replyCount: 3,
              content: [{ type: 'text', text: '服务端分页话题' }],
            },
            latestReply: {
              id: '00000000-0000-4000-8000-000000900002', seq: '90', authorId: other, author: { id: other, kind: 'human', name: 'Bob' },
              createdAt: '2026-10-02T00:00:00.000Z', deleted: false, threadRootId: rootId,
              content: [{ type: 'text', text: '最新回复' }],
            },
            lastMention: {
              id: '00000000-0000-4000-8000-000000900002', seq: '90', authorId: other, author: { id: other, kind: 'human', name: 'Bob' },
              createdAt: '2026-10-02T00:00:00.000Z', deleted: false, threadRootId: rootId,
              content: [{ type: 'text', text: '@Me 看看' }],
            },
            recentResponders: [{ id: '00000000-0000-4000-8000-000000900002', authorId: other, authorName: 'Bob' }],
            codeRefUrls: [],
          }],
          hasMore: true,
          nextBefore: '90',
        };
      }
      return original(path, options);
    });
    showChat = true;
    await render();
    await socket.frame({ type: 'ready', actorId: self });
    expect(chat.state).toMatchObject({ kind: 'ready', group: { supportsGroupThreadIndex: true } });

    h.auth.apiFetch.mockClear();
    await act(async () => { chat.backfillThreads!(); });
    expect(h.auth.apiFetch).not.toHaveBeenCalled();

    const page = await chat.listThreads!({ scope: 'mine', limit: 20 });
    expect(page).toMatchObject({
      hasMore: true,
      nextBefore: '90',
      threads: [expect.objectContaining({
        rootId,
        rootText: '服务端分页话题',
        replyCount: 3,
        following: true,
        mentionedMe: true,
        unread: { count: 2, mentioned: true, latest: 90 },
      })],
    });
    expect(requests().some(path => path.includes('/threads'))).toBe(true);
  });
  it('reuses the identity and the room the list just verified', async () => {
    await render();
    expect(roster.items).toHaveLength(1);
    h.auth.apiFetch.mockClear();
    showChat = true; await render();
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'Fixture message' }] } });
    expect(requests().sort()).toEqual(['/execution-failures', '/executions', '/messages', '/plans', '/v1/actors']);
  });
  it('lets the realtime handshake refresh personal metadata without re-reading an unchanged room', async () => {
    const socket = sockets();
    showChat = true; await render();
    h.auth.apiFetch.mockClear();
    await socket.frame({ type: 'ready', actorId: self });
    expect(socket.opened.at(-1)!.send.mock.calls.some(([body]) => JSON.parse(body).type === 'subscribe')).toBe(true);
    expect(requests()).toEqual(expect.arrayContaining(['/v1/changes', '/snapshot']));
    expect(requests().filter(path => roomReads.includes(path))).toEqual([]);
    expect(chat.state.kind).toBe('ready');
  });
  it('asks for the actor list again at the handshake when the first read of it failed', async () => {
    const socket = sockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let fail = true;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') { if (fail) throw new Error('offline'); return [{ id: self, kind: 'human', externalId: 'owner', name: 'Me', avatar: null }]; }
      return original(path, options);
    });
    showChat = true; await render();
    expect(chat.state.kind).toBe('ready');
    fail = false; h.auth.apiFetch.mockClear();
    await socket.frame({ type: 'ready', actorId: self });
    expect(requests().filter(path => path === '/v1/actors')).toHaveLength(1);
    h.auth.apiFetch.mockClear();
    await socket.frame({ type: 'changes', scope: `actor:${self}`, cursor: '2', changes: [{ type: 'read.changed', entityId: id,
      data: { readSeq: '0', threadRootId: null, following: false, muted: false } }] });
    expect(requests().filter(path => path === '/v1/actors')).toEqual([]);
  });
  it('re-reads the room when its cursor moved before the handshake', async () => {
    const socket = sockets();
    showChat = true; await render();
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => path.startsWith('/v1/changes?')
      ? { head: '2', cursor: '2', changes: [{ type: 'execution.changed', entityId: self }], hasMore: false } : original(path, options));
    h.auth.apiFetch.mockClear();
    await socket.frame({ type: 'ready', actorId: self });
    expect(requests()).toEqual(expect.arrayContaining(['/executions', '/execution-failures', '/plans']));
  });
  it('merges the reader\'s own position from its receipt and its event instead of downloading the room', async () => {
    const socket = sockets();
    const messages = ['6', '7'].map((seq, index) => ({ id: `00000000-0000-4000-8000-${String(index + 20).padStart(12, '0')}`, seq, authorId: id,
      author: { kind: 'human', name: 'Other' }, content: [{ type: 'text', text: 'hello' }], createdAt: '2026-10-09T10:00:00Z', deleted: false, threadRootId: null }));
    let notificationScope: 'all' | null = null;
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path.startsWith('/v1/conversation-list-state?')) return [];
      if (path.includes('/changes?')) return { head: '7', cursor: '7', changes: [], hasMore: false };
      if (path.endsWith('/read')) return { readSeq: options.body.readSeq, following: false, muted: false, markedUnread: false, notificationScope: null };
      if (path.includes('/messages?')) return messages;
      const value = await original(path, options);
      return path.endsWith('/snapshot') ? { ...value, room: { ...value.room, default_notification_scope: 'mentions' }, messages, cursor: '7', reads: [{ thread_key: 'main', read_seq: '6', notification_scope: notificationScope }] } : value;
    });
    showChat = true; await render();
    await socket.frame({ type: 'ready', actorId: self });
    const shown = () => chat.state.kind === 'ready' ? chat.state.group : undefined;
    const mainRead = () => peekChatMessages(id)?.page.snapshot.reads?.find(read => read.thread_key === 'main');
    expect(shown()?.notificationMode).toBe('mentions');
    h.auth.apiFetch.mockClear();
    await act(async () => { await chat.markRead!(messages.map(message => message.id)); });
    const event = (cursor: string, data: unknown) => socket.frame({ type: 'changes', scope: `actor:${self}`, cursor, changes: [{ type: 'read.changed', entityId: id, data }] });
    await event('3', { readSeq: '7', threadRootId: null, following: false, muted: false, markedUnread: false, notificationScope: null });
    expect(requests()).toEqual(['/read']);
    expect(mainRead()?.read_seq).toBe('7');
    await event('4', { readSeq: '7', threadRootId: null, following: false, muted: true, markedUnread: false, notificationScope: null });
    expect(requests()).toEqual(['/read']);
    expect(shown()?.notificationMode).toBe('none');
    expect(mainRead()).toMatchObject({ read_seq: '7', muted: true });
    await event('5', { readSeq: '7' });
    expect(requests()).toEqual(expect.arrayContaining(['/snapshot']));
    notificationScope = 'all';
    h.auth.apiFetch.mockClear();
    await socket.frame({ type: 'changes', scope: `actor:${self}`, cursor: '8',
      changes: [{ type: 'membership.changed', entityId: id, data: {} }] });
    expect(requests()).toContain('/snapshot');
    expect(shown()?.notificationMode).toBe('all');
  });
});

it('saves a refreshed page once after it is drawn, and at once when the outbox depends on it', async () => {
  const saved = (text: string) => [...h.history.values()].some(value => value.includes(text));
  const page = (text: string) => ({ version: 1 as const, self, actors: [], page: { snapshot: { room, members: [], messages: [], cursor: '1' } as never, before: null,
    messages: [{ id: self, seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text }], createdAt: '2026-10-09', deleted: false, threadRootId: null }] as never } });
  vi.useFakeTimers();
  try {
    const first = cacheChatMessages(id, page('first-draft'), true), second = cacheChatMessages(id, page('second-draft'), true);
    expect(peekChatMessages(id)?.page.messages[0].content[0].text).toBe('second-draft');
    await vi.advanceTimersByTimeAsync(399);
    expect([...h.history.keys()].filter(key => key !== 'index.json')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(saved('second-draft')).toBe(true);
    expect(saved('first-draft')).toBe(false);
    const waiting = cacheChatMessages(id, page('third-draft'), true);
    expect(await cacheChatMessages(id, page('confirmed'))).toBe(true);
    expect(await waiting).toBe(true);
    expect(saved('confirmed')).toBe(true);
    const leaving = cacheChatMessages(id, page('left-screen'), true);
    flushChatMessageCache();
    expect(await leaving).toBe(true);
    expect(saved('left-screen')).toBe(true);
  } finally { vi.useRealTimers(); }
});

it('shows the newest group Cindy value read online when direct settings reopen offline', async () => {
  const admin = { id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'admin', avatar: null };
  const original = h.auth.apiFetch.getMockImplementation()!;
  let offline = false;
  let server = { ...room, revision: 1, assistant: true };
  h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
    if (offline) throw new Error('NETWORK_ERROR');
    if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { groupAssistant: 1 }, groupAssistantActorId: '00000000-0000-4000-8000-000000000020' };
    if (path.endsWith('/members')) return [admin];
    if (path.endsWith('/snapshot')) return { room: server, members: [admin], messages: [], cursor: '1' };
    return original(path, options);
  });
  let open = false;
  let settings!: ReturnType<typeof useBotGroupSettingsManagement>;
  function Sheet({ group }: { group: Parameters<typeof useBotGroupSettingsManagement>[0] }) { settings = useBotGroupSettingsManagement(group, open); return null; }
  function Screen() { chat = useBotGroupChat(host, id); return chat.state.kind === 'ready' ? createElement(Sheet, { group: chat.state.group }) : null; }
  await render(Screen);
  await vi.waitFor(() => expect(chat.state).toMatchObject({ kind: 'ready', group: { revision: 1, assistantEnabled: true } }));
  server = { ...server, revision: 2, assistant: false };
  open = true; await render(Screen);
  await vi.waitFor(() => expect(settings?.ready).toBe(true));
  expect(settings).toMatchObject({ editable: true, group: { revision: 2, assistantEnabled: false } });
  expect(chat.state).toMatchObject({ group: { revision: 1, assistantEnabled: true } });
  open = false; await render(Screen);
  offline = true; open = true; await render(Screen);
  await vi.waitFor(() => expect(settings.reason).toBe('unavailable'));
  expect(settings).toMatchObject({ group: undefined, editable: false, shown: { supportsGroupAssistant: true, assistantEnabled: false } });
  await act(async () => { await expect(settings.act('set-assistant', { assistant: true })).rejects.toThrow('PERMISSION_DENIED'); });
  expect(h.auth.apiFetch.mock.calls.some(([, options]) => options.method === 'PATCH')).toBe(false);
});

it('shows the group Cindy value read by settings when the chat page is still a saved copy without capabilities', async () => {
  const admin = { id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'admin', avatar: null };
  const original = h.auth.apiFetch.getMockImplementation()!;
  const me = { actor: { id: self, kind: 'human' }, capabilities: { groupAssistant: 1 }, groupAssistantActorId: '00000000-0000-4000-8000-000000000020' };
  let offline = false;
  let server = { ...room, revision: 1, assistant: true };
  let identity: Promise<unknown> | undefined;
  let stall = false;
  h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
    if (offline) throw new Error('NETWORK_ERROR');
    if (path === '/v1/me') return identity ?? me;
    if (path.endsWith('/snapshot')) return { room: server, members: [admin], messages: [], cursor: '1' };
    if (stall) return new Promise(() => {});
    if (path.endsWith('/members')) return [admin];
    return original(path, options);
  });
  let open = false;
  let settings!: ReturnType<typeof useBotGroupSettingsManagement>;
  function Sheet({ group }: { group: Parameters<typeof useBotGroupSettingsManagement>[0] }) { settings = useBotGroupSettingsManagement(group, open); return null; }
  function Screen() { chat = useBotGroupChat(host, id); return chat.state.kind === 'ready' ? createElement(Sheet, { group: chat.state.group }) : null; }
  await render(Screen);
  await vi.waitFor(() => expect(chat.state).toMatchObject({ kind: 'ready', group: { revision: 1, assistantEnabled: true } }));
  await act(async () => { root!.unmount(); root = undefined; });
  setMobileAuthOwner(null); peekChatMessages(id); setMobileAuthOwner('owner');
  server = { ...server, revision: 2, assistant: false };
  let identified!: (value: unknown) => void;
  identity = new Promise(resolve => { identified = resolve; });
  stall = true;
  await render(Screen);
  await vi.waitFor(() => expect(chat.state).toMatchObject({ kind: 'ready', group: { revision: 1 } }));
  expect(chat.state.kind === 'ready' && chat.state.group.supportsGroupAssistant).not.toBe(true);
  await act(async () => { identified(me); identity = undefined; });
  open = true; await render(Screen);
  await vi.waitFor(() => expect(settings?.ready).toBe(true));
  expect(settings).toMatchObject({ editable: true, group: { revision: 2, assistantEnabled: false } });
  expect(chat.state.kind === 'ready' && chat.state.group.supportsGroupAssistant).not.toBe(true);
  open = false; await render(Screen);
  offline = true; open = true; await render(Screen);
  await vi.waitFor(() => expect(settings.reason).toBe('unavailable'));
  expect(settings).toMatchObject({ group: undefined, editable: false, shown: { supportsGroupAssistant: true, assistantEnabled: false } });
  await act(async () => { await expect(settings.act('set-assistant', { assistant: true })).rejects.toThrow('PERMISSION_DENIED'); });
  expect(h.auth.apiFetch.mock.calls.some(([, options]) => options.method === 'PATCH')).toBe(false);
});

it('reopens saved history offline from memory and disk, and purges it after membership loss', async () => {
  setMobileAuthOwner('owner'); showChat = true; await render();
  expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'Fixture message' }] } });
  await act(async () => { root!.unmount(); root = undefined; });
  const stalled: Array<(error: unknown) => void> = [];
  h.auth.apiFetch.mockImplementation(() => new Promise((_, reject) => { stalled.push(reject); }));
  await render();
  expect(chat.state.kind).toBe('ready');
  await act(async () => { root!.unmount(); root = undefined; });
  setMobileAuthOwner(null); peekChatMessages(id); setMobileAuthOwner('owner');
  await render();
  expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'Fixture message' }] } });
  h.auth.apiFetch.mockRejectedValue({ status: 403 });
  await act(async () => { stalled.splice(0).forEach(reject => reject(new Error('REQUEST_TIMEOUT'))); });
  expect(chat.state.kind).toBe('ready');
  await act(async () => { root!.unmount(); root = undefined; });
  await render();
  expect(chat.state.kind).toBe('missing');
  await act(async () => { root!.unmount(); root = undefined; });
  setMobileAuthOwner(null); peekChatMessages(id); setMobileAuthOwner('owner');
  h.auth.apiFetch.mockImplementation(() => new Promise(() => {}));
  await render();
  expect(chat.state.kind).toBe('loading');
});
it('does not show one account\'s saved group to another account', async () => {
  setMobileAuthOwner('owner'); showChat = true; await render();
  await act(async () => { root!.unmount(); root = undefined; });
  setMobileAuthOwner('other'); h.auth.user.id = 'other'; h.auth.accountGeneration++;
  h.auth.apiFetch.mockImplementation(() => new Promise(() => {}));
  await render();
  expect(chat.state.kind).toBe('loading');
});
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each([true, false])('sends a future skip only for an owned companion (owned=%s)', async owned => {
  const planId = '00000000-0000-4000-8000-000000000040';
  const companion = { id: '00000000-0000-4000-8000-000000000003', kind: 'bot', state: 'joined', name: 'Bot',
    ownerActorId: owned ? self : '00000000-0000-4000-8000-000000000004', ownerName: 'Owner', role: 'member', avatar: null };
  const plan = { id: planId, revision: 2, creator_id: self, organizer_id: companion.id, source_message_id: self,
    request_text: 'Talk', kind: 'talk', status: 'running', current_step: 0, supportsPendingSkip: true,
    activeExecution: { id: self, status: 'running' }, created_at: '2026-10-09', updated_at: '2026-10-09',
    steps: [0, 1].map(position => ({ position, botId: companion.id, botName: 'Bot', task: '', status: position === 0 ? 'running' : 'pending' })) };
  const writes: unknown[] = [];
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/snapshot')) {
      const snapshot = await original(path, options);
      return { ...snapshot, members: [...snapshot.members, companion] };
    }
    if (path.includes('/plans') && options.method === 'POST') { writes.push(options.body); return { ok: true }; }
    if (path.includes('/plans')) return [plan];
    return original(path, options);
  });
  showChat = true; await render();
  if (!owned) {
    await act(async () => { await expect(chat.act('plan-edit', { planId, expectedRevision: 2, action: 'skip', position: 1 })).rejects.toThrow('ROLE_REQUIRED'); });
    expect(writes).toEqual([]);
    return;
  }
  await act(async () => { await chat.act('plan-edit', { planId, expectedRevision: 2, action: 'skip', position: 1 }); });
  expect(writes).toEqual([expect.objectContaining({ expectedRevision: 2, action: 'skip', position: 1 })]);
  expect(writes[0]).not.toHaveProperty('executionId');
});

it.each(['receipt', 'leave', 'unmount', 'blur', 'refocus', 'blur-before-submit'])('handles a direct plan action across %s without a duplicate or stale write', async transition => {
  const planId = '00000000-0000-4000-8000-000000000040';
  let plan = { id: planId, revision: 2, creator_id: self, organizer_id: self, source_message_id: self,
    request_text: 'Build', kind: 'work', status: 'proposed', current_step: null as number | null,
    created_at: '2026-10-09', updated_at: '2026-10-09',
    steps: [{ position: 0, botId: self, botName: 'Builder', task: 'Build', status: 'pending' }] };
  let finish!: () => void;
  let writes = 0;
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const mutation = new Promise<void>(resolve => { finish = resolve; });
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.includes('/plans') && options.method === 'POST') {
      await mutation;
      if (transition === 'blur-before-submit') return apiFetchRaw(path, options);
      writes++;
      return { ok: true };
    }
    if (path.includes('/plans')) return [plan];
    return original(path, options);
  });
  showChat = true; await render();
  expect(chat.state).toMatchObject({ kind: 'ready', group: { plans: [{ id: planId, status: 'proposed' }] } });
  if (transition !== 'receipt' && transition !== 'blur-before-submit') {
    const loaded = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.endsWith('/snapshot')) await mutation;
      return loaded(path, options);
    });
  }
  let first!: Promise<unknown>;
  await act(async () => { first = chat.act('plan-start', { planId, expectedRevision: 2 }); });
  await act(async () => { await expect(chat.act('plan-start', { planId, expectedRevision: 2 })).rejects.toThrow('PLAN_OPEN'); });
  if (transition !== 'receipt') {
    await act(async () => {
      if (transition === 'unmount') { root!.unmount(); root = undefined; }
      else if (transition === 'blur' || transition === 'refocus' || transition === 'blur-before-submit') { h.focused = false; await render(); }
      else { showChat = false; await render(); }
    });
    if (transition === 'refocus') { h.focused = true; await render(); }
    await act(async () => {
      finish();
      await expect(first).rejects.toThrow(transition === 'blur-before-submit' ? 'Request cancelled' : 'OWNER_CHANGED');
    });
    expect(writes).toBe(0);
    if (transition !== 'blur-before-submit') {
      expect(h.auth.apiFetch.mock.calls.some(([path, options]) => path.includes('/plans/') && options.method === 'POST')).toBe(false);
    } else {
      expect(fetch).not.toHaveBeenCalled();
    }
    if (transition === 'refocus') {
      await act(async () => { await chat.act('plan-start', { planId, expectedRevision: 2 }); });
      expect(h.auth.apiFetch.mock.calls.filter(([path, options]) => path.includes('/plans/') && options.method === 'POST')).toHaveLength(1);
    }
    return;
  }
  plan = { ...plan, revision: 3, status: 'running', current_step: 0, steps: [{ ...plan.steps[0], status: 'running' }] };
  await act(async () => { finish(); await first; });
  expect(h.auth.apiFetch.mock.calls.filter(([path, options]) => path.includes('/plans/') && options.method === 'POST')).toHaveLength(1);
  expect(chat.state).toMatchObject({ kind: 'ready', group: { plans: [{ status: 'running' }] } });
  expect(h.link.invoke).not.toHaveBeenCalled();
});

it('rejects a stale step edit after refresh and sends the displayed revision on a new edit', async () => {
  const planId = '00000000-0000-4000-8000-000000000040';
  let plan = { id: planId, revision: 2, creator_id: self, organizer_id: self,
    status: 'proposed', current_step: null, created_at: '2026-10-09', updated_at: '2026-10-09',
    steps: [0, 1, 2].map(position => ({ position, botId: self, botName: 'Builder', task: 'Build', status: 'pending' })) };
  const original = h.auth.apiFetch.getMockImplementation()!;
  const writes: unknown[] = [];
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.includes('/plans') && options.method === 'POST') { writes.push(options.body); return { ok: true }; }
    if (path.includes('/plans')) return [plan];
    return original(path, options);
  });
  showChat = true; await render();
  const oldAct = chat.act;
  plan = { ...plan, revision: 3, steps: plan.steps.slice(1).map((step, position) => ({ ...step, position })) };
  await act(async () => { chat.reload(); });
  await act(async () => { await expect(oldAct('plan-edit', { planId, position: 0, action: 'remove', expectedRevision: 2 })).rejects.toThrow('REVISION_CONFLICT'); });
  expect(writes).toEqual([]);
  await act(async () => { await expect(chat.act('plan-start', { planId })).rejects.toThrow('REVISION_CONFLICT'); });
  await act(async () => { await chat.act('plan-start', { planId, expectedRevision: 3 }); });
  expect(writes).toEqual([expect.objectContaining({ expectedRevision: 3, action: 'start' })]);
});

it('keeps an older page when thread summary hydration finishes while it is loading', async () => {
  const initial = Array.from({ length: 100 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(300 - index).padStart(12, '0')}`, seq: String(300 - index),
    authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: `Message ${index}` }],
    createdAt: '2026-10-09', deleted: false, threadRootId: null, ...(index === 0 ? { replyCount: 2 } : {}),
  }));
  const older = { ...initial[0], id: '00000000-0000-4000-8000-000000000200', seq: '200', content: [{ type: 'text', text: 'Older page arrived' }] };
  let finishPreview!: (rows: unknown[]) => void;
  let finishOlder!: (rows: unknown[]) => void;
  const preview = new Promise<unknown[]>(resolve => { finishPreview = resolve; });
  const previousPage = new Promise<unknown[]>(resolve => { finishOlder = resolve; });
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation((path, options) => {
    if (path.endsWith('/snapshot')) return Promise.resolve({ room, members: [], messages: initial, cursor: '300' });
    if (path.startsWith('/v1/changes?')) return Promise.resolve({ head: '300', cursor: '300', changes: [], hasMore: false });
    if (path.includes('/messages?') && path.includes('threadRootId=')) return preview;
    if (path.includes('/messages?') && path.includes('before=')) return previousPage;
    if (path.includes('/messages?')) return Promise.resolve(initial);
    return original(path, options);
  });
  showChat = true; await render();
  expect(chat.state.kind).toBe('ready');
  let loading!: Promise<void>;
  await act(async () => { loading = chat.loadOlder!(); });
  expect(chat.loadingOlder).toBe(true);
  expect(chat.loadOlder!()).toBe(loading);
  await act(async () => { finishPreview([{ ...initial[0], id: '00000000-0000-4000-8000-000000000301', seq: '301', threadRootId: initial[0].id }]); });
  await act(async () => { finishOlder([older]); await loading; });
  expect(chat.state).toMatchObject({ kind: 'ready', group: { hasMoreBefore: false } });
  if (chat.state.kind !== 'ready') throw new Error('Expected paged group');
  expect(chat.state.group.messages.some(message => message.content === 'Older page arrived')).toBe(true);
  expect(chat.state.group.messages.find(message => message.id === initial[0].id)?.threadPreview?.replies)
    .toEqual(expect.arrayContaining([expect.objectContaining({ id: '00000000-0000-4000-8000-000000000301' })]));
  expect(chat.loadingOlder).toBe(false);
});

it.each([false, true])('settles following without losing a concurrent older page (pagination fails=%s)', async paginationFails => {
  const initial = Array.from({ length: 100 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(300 - index).padStart(12, '0')}`, seq: String(300 - index),
    authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: `Reply ${index}` }],
    createdAt: '2026-10-09', deleted: false, threadRootId: id,
  }));
  const older = { ...initial[0], id: '00000000-0000-4000-8000-000000000200', seq: '200', content: [{ type: 'text', text: 'Older reply arrived' }] };
  const threadRoot = { ...initial[0], id, seq: '1', threadRootId: null };
  let finishOlder!: (rows: unknown[]) => void;
  let failOlder!: (error: Error) => void;
  const previousPage = new Promise<unknown[]>((resolve, reject) => { finishOlder = resolve; failOlder = reject; });
  let following = true;
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation((path, options) => {
    if (path.endsWith('/snapshot')) return Promise.resolve({ room, members: [], messages: [], cursor: '300',
      reads: [{ thread_key: id, read_seq: '0', following }] });
    if (path.endsWith('/read')) { following = options.body.following; return Promise.resolve({ following }); }
    if (path.startsWith('/v1/changes?')) return Promise.resolve({ head: '300', cursor: '300', changes: [], hasMore: false });
    if (path.endsWith(`/messages/${id}`)) return Promise.resolve(threadRoot);
    if (path.includes('/messages?') && path.includes('before=')) return previousPage;
    if (path.includes('/messages?')) return Promise.resolve(initial);
    return original(path, options);
  });
  showChat = true; threadRootId = id; await render();
  let loading!: Promise<void>;
  let unfollowing!: Promise<boolean>;
  let loadResult!: Promise<unknown>;
  await act(async () => { loading = chat.loadOlder!(); loadResult = loading.catch(error => error); });
  await act(async () => { unfollowing = chat.followThread!(false); });
  expect(following).toBe(false);
  await act(async () => {
    if (paginationFails) failOlder(new Error('network unavailable'));
    else finishOlder([older]);
    await loadResult; await unfollowing;
  });
  expect(await loadResult).toEqual(paginationFails ? new Error('network unavailable') : undefined);
  expect(chat.state).toMatchObject({ kind: 'ready', group: { hasMoreBefore: paginationFails } });
  if (chat.state.kind !== 'ready') throw new Error('Expected paged thread');
  expect(chat.state.group.messages.some(message => message.content === 'Older reply arrived')).toBe(!paginationFails);
  expect(chat.threadMeta?.following).toBe(false);
  expect(chat.loadingOlder).toBe(false);
});

it('shows safe execution failures through the direct phone entry and removes them after retry', async () => {
  const original = h.auth.apiFetch.getMockImplementation()!;
  let status = 'failed';
  h.auth.apiFetch.mockImplementation(async (path, options) => (path.endsWith('/executions') || path.includes('/execution-failures?'))
    ? [{ id, source_message_id: self, bot_id: self, epoch: 1, status, failure_code: 'AUTH_REQUIRED', detail: { message: 'private diagnostic' } }]
    : original(path, options));
  showChat = true; await render();
  expect(chat.state.kind).toBe('ready');
  if (chat.state.kind !== 'ready') throw new Error('Expected ready group');
  expect(chat.state.group.messages).toHaveLength(2);
  expect(chat.state.group.messages[1]).toMatchObject({ id: `execution-failure:${id}:1`, runtimeFailureCode: 'AUTH_REQUIRED' });
  expect(chat.state.group.lastMessage?.preview).toBe('Fixture message');
  expect(JSON.stringify(chat.state.group)).not.toContain('private diagnostic');
  expect(h.link.invoke).not.toHaveBeenCalled();
  status = 'queued';
  await act(async () => { chat.reload(); });
  if (chat.state.kind !== 'ready') throw new Error('Expected ready group after retry');
  expect(chat.state.group.messages).toHaveLength(1);
});
it('lists and opens an existing joined server group with all computers and the relay offline', async () => {
  await render();
  expect(roster.items).toHaveLength(1);
  expect(botGroupRoute(roster.items[0].host, id)).toEqual({ pathname: '/companions/groups/[groupId]', params: { groupId: id } });
  showChat = true; await render();
  expect(chat.state).toMatchObject({ kind: 'ready', group: { id, messages: [{ content: 'Fixture message' }] } });
  expect(chat.online).toBe(true);
  expect(h.link.invoke).not.toHaveBeenCalled(); expect(h.link.openLink).not.toHaveBeenCalled();
  expect(h.auth.apiFetch.mock.calls.every(([, options]) => options.baseUrl === 'https://chat.example.invalid')).toBe(true);
  await act(async () => { await send({ text: 'hello', clientId: 'fixture-operation', mentions: { all: false, botIds: [] } }); });
  expect(h.auth.apiFetch).toHaveBeenCalledWith(`/v1/conversations/${id}/messages`, expect.objectContaining({ method: 'POST', body: { operationId: 'fixture-operation', content: [{ type: 'text', text: 'hello' }], mentions: [] } }));
});
it('skips chat re-renders when outbox rows change for other rooms or accounts', async () => {
  showChat = true;
  let renders = 0;
  function OutboxProbe() { renders += 1; chat = useBotGroupChat(host, id, threadRootId); return null; }
  await render(OutboxProbe);
  expect(chat.state).toMatchObject({ kind: 'ready', group: { id } });
  const account = getMobileAuthOwner().accountKey;
  const rendersBefore = renders;
  const pendingBefore = chat.pending;
  await act(async () => {
    await mobileDurableOutbox.activate('stranger-account');
    await enqueueChatMessage(mobileDurableOutbox, 'stranger-account', 'unrelated-room',
      { clientId: 'stranger-send', text: 'queued elsewhere', mentions: { all: false, botIds: [] } }, 0);
    await mobileDurableOutbox.activate(account);
    await enqueueChatMessage(mobileDurableOutbox, account, 'unrelated-room',
      { clientId: 'other-room-send', text: 'queued in another room', mentions: { all: false, botIds: [] } }, 0);
  });
  expect(renders).toBe(rendersBefore);
  expect(chat.pending).toBe(pendingBefore);
  expect(chat.pending).toHaveLength(0);
});
it('delivers a group message whose saved row lands after the app already left', async () => {
  const account = getMobileAuthOwner().accountKey;
  function Bridge() { useChatOutboxDelivery(account); return null; }
  const posts = () => h.auth.apiFetch.mock.calls.filter(([path, options]) =>
    path === `/v1/conversations/${id}/messages` && (options as any)?.method === 'POST');
  try {
    await render(Bridge);
    h.appState = 'background';
    await act(async () => h.foreground.forEach(fn => fn('background')));
    await act(async () => {
      await enqueueChatMessage(mobileDurableOutbox, account, id,
        { clientId: 'left-with-the-user', text: 'sent while leaving', mentions: { all: false, botIds: [] } }, 0);
    });
    for (let tick = 0; tick < 20 && posts().length === 0; tick++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    }
    expect(h.appState).toBe('background');
    expect(posts()).toHaveLength(1);
  } finally {
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
  }
});

it('keeps a queued group message unsent in the background when its window never opened', async () => {
  const account = getMobileAuthOwner().accountKey;
  const posts = () => h.auth.apiFetch.mock.calls.filter(([path, options]) =>
    path === `/v1/conversations/${id}/messages` && (options as any)?.method === 'POST');
  function Bridge() { useChatOutboxDelivery(account); return null; }
  try {
    await enqueueChatMessage(mobileDurableOutbox, account, id,
      { clientId: 'no-window', text: 'waits for the foreground', mentions: { all: false, botIds: [] } }, 0);
    h.appState = 'background';
    await render(Bridge);
    for (let tick = 0; tick < 10; tick++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(posts()).toHaveLength(0);
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
    for (let tick = 0; tick < 20 && posts().length === 0; tick++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    }
    expect(posts()).toHaveLength(1);
  } finally {
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
  }
});

it('does not retry a background chat send after its window closes', async () => {
  const account = getMobileAuthOwner().accountKey;
  h.backgroundBudgetMs = 60;
  const posts = () => h.auth.apiFetch.mock.calls.filter(([path, options]) =>
    path === `/v1/conversations/${id}/messages` && (options as any)?.method === 'POST');
  const original = h.auth.apiFetch.getMockImplementation()!;
  let rejectPosts = true;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path === `/v1/conversations/${id}/messages` && (options as any)?.method === 'POST' && rejectPosts) {
      throw Object.assign(new Error('TRY_LATER'), { status: 503 });
    }
    return original(path, options);
  });
  function Bridge() { useChatOutboxDelivery(account); return null; }
  try {
    await render(Bridge);
    h.appState = 'background';
    await act(async () => h.foreground.forEach(fn => fn('background')));
    await act(async () => {
      await enqueueChatMessage(mobileDurableOutbox, account, id,
        { clientId: 'background-failure', text: 'fails once', mentions: { all: false, botIds: [] } }, 0);
    });
    for (let tick = 0; tick < 20 && posts().length === 0; tick++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    }
    expect(posts()).toHaveLength(1);
    // real-wait: 窗口到期是投递路径里的真实定时器；只能真的等过 60ms 预算才能观察到「没有下一次」。
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
    expect(posts()).toHaveLength(1);
    rejectPosts = false;
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
    for (let tick = 0; tick < 20 && posts().length === 1; tick++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    }
    expect(posts().length).toBeGreaterThan(1);
  } finally {
    h.backgroundBudgetMs = 25_000;
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
  }
});

it('keeps a group message receipt that arrives after the background window closed', async () => {
  const account = getMobileAuthOwner().accountKey;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const operations: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path !== `/v1/conversations/${id}/messages` || (options as any)?.method !== 'POST') return original(path, options);
    const operationId = (options as any).body.operationId;
    operations.push(operationId);
    if (operationId === 'late-receipt') {
      if (operations.length > 1) throw Object.assign(new Error('Rejected'), { status: 422 });
      await held;
    }
    return original(path, options);
  });
  function Bridge() { useChatOutboxDelivery(account); return null; }
  try {
    for (const clientId of ['late-receipt', 'next-message']) await enqueueChatMessage(mobileDurableOutbox, account, id,
      { clientId, text: clientId, mentions: { all: false, botIds: [] } }, 0);
    await render(Bridge);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(operations).toEqual(['late-receipt']);
    h.appState = 'background';
    await act(async () => h.foreground.forEach(fn => fn('background')));
    await act(async () => { await vi.advanceTimersByTimeAsync(CHAT_BACKGROUND_SEND_BUDGET_MS + 1); });
    await act(async () => release());
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(operations).toEqual(['late-receipt', 'next-message']);
    expect(mobileDurableOutbox.getSnapshot().some(row => row.state === 'failed')).toBe(false);
  } finally {
    release();
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
  }
});

it('uploads all pending attachments in a background chat window without aborting on item replacement', async () => {
  const account = getMobileAuthOwner().accountKey;
  const mediaIds = ['00000000-0000-4000-8000-000000000901', '00000000-0000-4000-8000-000000000902'];
  let mediaSeq = 0;
  let releaseFirstPut!: () => void;
  const firstPutReady = new Promise<void>(resolve => { releaseFirstPut = resolve; });
  let firstPutStarted!: () => void;
  const waitFirstPutStarted = new Promise<void>(resolve => { firstPutStarted = resolve; });
  let firstSignal: AbortSignal | undefined;
  let putCount = 0;
  h.put.mockImplementation(async (...args: unknown[]) => {
    const call = ++putCount;
    if (call === 1) {
      firstSignal = (args[4] as { signal?: AbortSignal } | undefined)?.signal;
      firstPutStarted();
      await firstPutReady;
    }
  });
  const postedBodies: unknown[] = [];
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/media')) {
      const idx = mediaSeq++;
      if (idx === 1) await waitFirstPutStarted;
      return { id: mediaIds[idx], uploadUrl: `https://upload.example.invalid/${idx + 1}` };
    }
    if (path.endsWith('/complete')) return {};
    if (path.endsWith('/messages') && (options as any)?.method === 'POST') {
      postedBodies.push((options as any).body.content);
      return { id: '00000000-0000-4000-8000-000000000903', seq: '2', authorId: self, author: { kind: 'human', name: 'Me' },
        content: (options as any).body.content, createdAt: '2026-12-16T19:00:00Z', deleted: false, threadRootId: null };
    }
    return original(path, options);
  });
  const clientId = 'bg-multi-attachment-send';
  function Bridge() { useChatOutboxDelivery(account); return null; }
  try {
    await cacheChatMessages(id, {
      version: 1,
      page: {
        messages: [],
        snapshot: {
          room: room as any,
          members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }],
          messages: [],
          cursor: '1',
        },
        hasMore: false,
      } as any,
      self,
      actors: [],
    });
    await render(Bridge);
    h.appState = 'background';
    await act(async () => h.foreground.forEach(fn => fn('background')));
    h.bgWorkBegin.mockClear();
    h.bgWorkEnd.mockClear();
    await act(async () => {
      await enqueueChatMessage(mobileDurableOutbox, account, id, {
        clientId, text: 'two photos', mentions: { all: false, botIds: [] },
      }, 0, undefined, undefined, {
        item: buildOutboxItem({
          clientId, sessionId: id, text: 'two photos', permissionModeAtSend: 'default', readyAttachments: [],
          claimedUploads: [
            { localId: 'u0', failed: false, kind: 'image', name: 'first.jpg' },
            { localId: 'u1', failed: false, kind: 'image', name: 'second.jpg' },
          ],
        }),
        uploads: [
          { slot: 0, fileName: 'slot-0.jpg', kind: 'image', name: 'first.jpg', size: 12, mimeType: 'image/jpeg' },
          { slot: 1, fileName: 'slot-1.jpg', kind: 'image', name: 'second.jpg', size: 14, mimeType: 'image/jpeg' },
        ],
      });
    });
    await waitFirstPutStarted;
    await vi.waitFor(() => {
      const row = mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === clientId);
      expect(row?.item.attachmentSlots[1]?.id).toBe(mediaIds[1]);
    });
    expect(firstSignal?.aborted).toBe(false);
    expect(h.bgWorkBegin).toHaveBeenCalledTimes(1);
    expect(postedBodies).toHaveLength(0);
    await act(async () => { releaseFirstPut(); });
    await vi.waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]).toEqual([
      { type: 'text', text: 'two photos' },
      { type: 'media', mediaId: mediaIds[0], caption: 'first.jpg' },
      { type: 'media', mediaId: mediaIds[1], caption: 'second.jpg' },
    ]);
    await vi.waitFor(() => expect(mobileDurableOutbox.getSnapshot()).toEqual([]));
    expect(h.bgWorkEnd).toHaveBeenCalled();
  } finally {
    releaseFirstPut?.();
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
  }
});

it('completes remaining upload slots after transient canRun pause and leaves row clean when paused', async () => {
  const account = getMobileAuthOwner().accountKey;
  const clientId = 'transient-upload-pause';
  const posted: unknown[] = [];
  const client = createChatServerClient((path, method = 'GET', body) => {
    if (path.endsWith('/messages') && method === 'POST') {
      posted.push((body as any).content);
      return Promise.resolve({ id: '00000000-0000-4000-8000-000000000910', seq: '2', authorId: self,
        author: { kind: 'human', name: 'Me' }, content: (body as any).content,
        createdAt: '2026-12-16T19:00:00Z', deleted: false, threadRootId: null });
    }
    return h.auth.apiFetch(`/v1${path}`, { method, body, baseUrl: 'https://chat.example.invalid', assertCurrent() {} });
  });
  await enqueueChatMessage(mobileDurableOutbox, account, id, {
    clientId, text: 'four files', mentions: { all: false, botIds: [] },
  }, 0, undefined, undefined, {
    item: buildOutboxItem({
      clientId, sessionId: id, text: 'four files', permissionModeAtSend: 'default', readyAttachments: [],
      claimedUploads: [0, 1, 2, 3].map(slot => ({ localId: `u${slot}`, failed: false, kind: 'image' as const, name: `f${slot}.jpg` })),
    }),
    uploads: [0, 1, 2, 3].map(slot => ({
      slot, fileName: `slot-${slot}.jpg`, kind: 'image' as const, name: `f${slot}.jpg`, size: 10 + slot, mimeType: 'image/jpeg',
    })),
  });
  let allowRow = true;
  let uploadedCount = 0;
  let transientRecover = false;
  const onRetryScheduled = vi.fn();
  const runner = createChatOutboxDelivery({
    store: mobileDurableOutbox,
    client,
    current: () => true,
    canRun: row => {
      if (!row) return false;
      if (!allowRow && transientRecover) {
        transientRecover = false;
        allowRow = true;
        return true;
      }
      return allowRow;
    },
    upload: async (_roomId, upload) => {
      uploadedCount++;
      if (uploadedCount === 3) allowRow = false;
      return { id: `00000000-0000-4000-8000-00000000092${upload.slot}`, name: upload.name, size: upload.size, mimeType: 'image/jpeg', category: 'image', path: '', ext: '.jpg' };
    },
    onRetryScheduled,
    accessLost: forgetChatMessages,
  });
  await runner.send(true);
  expect(posted).toHaveLength(0);
  expect(onRetryScheduled).not.toHaveBeenCalled();
  const pausedRow = mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === clientId);
  expect(pausedRow?.state).toBe('queued');
  expect(pausedRow?.error).toBeUndefined();
  expect(pausedRow?.item.attachmentSlots.filter(Boolean)).toHaveLength(3);

  allowRow = true;
  await runner.send(true);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toEqual([
    { type: 'text', text: 'four files' },
    { type: 'media', mediaId: '00000000-0000-4000-8000-000000000920', caption: 'f0.jpg' },
    { type: 'media', mediaId: '00000000-0000-4000-8000-000000000921', caption: 'f1.jpg' },
    { type: 'media', mediaId: '00000000-0000-4000-8000-000000000922', caption: 'f2.jpg' },
    { type: 'media', mediaId: '00000000-0000-4000-8000-000000000923', caption: 'f3.jpg' },
  ]);

  const transientClientId = 'transient-flicker-upload';
  await enqueueChatMessage(mobileDurableOutbox, account, id, {
    clientId: transientClientId, text: 'flicker four files', mentions: { all: false, botIds: [] },
  }, 1, undefined, undefined, {
    item: buildOutboxItem({
      clientId: transientClientId, sessionId: id, text: 'flicker four files', permissionModeAtSend: 'default', readyAttachments: [],
      claimedUploads: [0, 1, 2, 3].map(slot => ({ localId: `t${slot}`, failed: false, kind: 'image' as const, name: `t${slot}.jpg` })),
    }),
    uploads: [0, 1, 2, 3].map(slot => ({
      slot, fileName: `slot-${slot}.jpg`, kind: 'image' as const, name: `t${slot}.jpg`, size: 20 + slot, mimeType: 'image/jpeg',
    })),
  });
  let workerFalseCalls = 0;
  let flickerUploaded = 0;
  const flickerRunner = createChatOutboxDelivery({
    store: mobileDurableOutbox,
    client,
    current: () => true,
    canRun: row => {
      if (!row) return false;
      if (flickerUploaded === 3 && workerFalseCalls < 3) {
        workerFalseCalls++;
        return false;
      }
      return true;
    },
    upload: async (_roomId, upload) => {
      flickerUploaded++;
      return { id: `00000000-0000-4000-8000-00000000095${upload.slot}`, name: upload.name, size: upload.size, mimeType: 'image/jpeg', category: 'image', path: '', ext: '.jpg' };
    },
    accessLost: forgetChatMessages,
  });
  await flickerRunner.send(true);
  expect(posted).toHaveLength(2);
  expect(posted[1]).toEqual([
    { type: 'text', text: 'flicker four files' },
    { type: 'media', mediaId: '00000000-0000-4000-8000-000000000950', caption: 't0.jpg' },
    { type: 'media', mediaId: '00000000-0000-4000-8000-000000000951', caption: 't1.jpg' },
    { type: 'media', mediaId: '00000000-0000-4000-8000-000000000952', caption: 't2.jpg' },
    { type: 'media', mediaId: '00000000-0000-4000-8000-000000000953', caption: 't3.jpg' },
  ]);
});

it('does not spin in pump when a room head lacks a background window while a later row has one', async () => {
  const account = getMobileAuthOwner().accountKey;
  const roomB = '00000000-0000-4000-8000-000000000099';
  const postedOrder: string[] = [];
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.startsWith('/v1/conversations?')) return [room, { ...room, id: roomB, name: 'Other' }];
    if (path.endsWith('/messages') && (options as any)?.method === 'POST') {
      postedOrder.push((options as any).body.operationId);
      return { id: `msg-${(options as any).body.operationId}`, seq: String(postedOrder.length + 1), authorId: self,
        author: { kind: 'human', name: 'Me' }, content: (options as any).body.content,
        createdAt: '2026-12-16T19:00:00Z', deleted: false, threadRootId: null };
    }
    return original(path, options);
  });
  await enqueueChatMessage(mobileDurableOutbox, account, id, {
    clientId: 'room-a-head-no-grant', text: 'first', mentions: { all: false, botIds: [] },
  }, 0);
  await enqueueChatMessage(mobileDurableOutbox, account, id, {
    clientId: 'room-a-tail-with-grant', text: 'second', mentions: { all: false, botIds: [] },
  }, 1);
  await enqueueChatMessage(mobileDurableOutbox, account, roomB, {
    clientId: 'room-b-with-grant', text: 'other room', mentions: { all: false, botIds: [] },
  }, 0);
  let foreground = false;
  const granted = new Set(['room-a-tail-with-grant', 'room-b-with-grant']);
  const client = createChatServerClient((path, method = 'GET', body) =>
    h.auth.apiFetch(`/v1${path}`, { method, body, baseUrl: 'https://chat.example.invalid', assertCurrent() {} }));
  const runner = createChatOutboxDelivery({
    store: mobileDurableOutbox,
    client,
    current: () => true,
    canRun: row => foreground || (row !== undefined && granted.has(row.item.clientId)),
    accessLost: forgetChatMessages,
  });
  await runner.send(true);
  expect(postedOrder).toEqual(['room-b-with-grant']);

  foreground = true;
  await runner.send(true);
  expect(postedOrder).toEqual(['room-b-with-grant', 'room-a-head-no-grant', 'room-a-tail-with-grant']);
});

it('releases per-row background grants on refusal, unmount, and isolates chat aborts from session grants', async () => {
  const account = getMobileAuthOwner().accountKey;
  const original = h.auth.apiFetch.getMockImplementation()!;
  let releaseHold!: () => void;
  let holdSignal: AbortSignal | undefined;
  let holdMode: 'refuse' | 'hold' = 'refuse';
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && (options as any)?.method === 'POST') {
      if (holdMode === 'refuse') throw Object.assign(new Error('TOPIC_LOCKED'), { status: 400 });
      holdSignal = (options as any).signal;
      await new Promise<void>(resolve => { releaseHold = resolve; });
      return { id: '00000000-0000-4000-8000-000000000930', seq: '2', authorId: self,
        author: { kind: 'human', name: 'Me' }, content: (options as any).body.content,
        createdAt: '2026-12-16T19:00:00Z', deleted: false, threadRootId: null };
    }
    return original(path, options);
  });
  function Bridge() { useChatOutboxDelivery(account); return null; }
  const sessionRecord = {
    version: 1 as const,
    accountId: account,
    deviceId: 'peer-device',
    createdAt: Date.now(),
    state: 'queued' as const,
    uploads: [],
    enqueueStarted: false,
    item: buildOutboxItem({
      clientId: 'non-chat-session-grant', sessionId: 'session-1', text: 'desktop msg',
      permissionModeAtSend: 'default', readyAttachments: [], claimedUploads: [],
    }),
  };
  let endSessionGrant: (() => void) | undefined;
  try {
    await render(Bridge);
    h.appState = 'background';
    await act(async () => h.foreground.forEach(fn => fn('background')));
    h.bgWorkBegin.mockClear();
    h.bgWorkEnd.mockClear();

    const refusedRow = await enqueueChatMessage(mobileDurableOutbox, account, id, {
      clientId: 'refused-releases-grant', text: 'locked', mentions: { all: false, botIds: [] },
    }, 0);
    await vi.waitFor(() => {
      const latest = mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'refused-releases-grant');
      expect(latest?.state).toBe('failed');
    });
    expect(hasOutboxBackgroundSend(refusedRow)).toBe(false);
    expect(h.bgWorkEnd).toHaveBeenCalled();
    await mobileDurableOutbox.remove(mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'refused-releases-grant')!);

    await mobileDurableOutbox.add(sessionRecord);
    endSessionGrant = beginOutboxBackgroundSend(sessionRecord, () => () => {}, async maxMs => ({ budgetMs: maxMs, end: () => {} }));
    expect(hasOutboxBackgroundSend(sessionRecord)).toBe(true);

    holdMode = 'hold';
    h.bgWorkEnd.mockClear();
    await act(async () => {
      await enqueueChatMessage(mobileDurableOutbox, account, id, {
        clientId: 'chat-isolated-from-session', text: 'in flight', mentions: { all: false, botIds: [] },
      }, 1);
    });
    await vi.waitFor(() => expect(holdSignal).toBeDefined());
    expect(holdSignal?.aborted).toBe(false);
    const inFlightRow = mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'chat-isolated-from-session')!;
    expect(hasOutboxBackgroundSend(inFlightRow)).toBe(true);

    endOutboxBackgroundSend(inFlightRow);
    expect(holdSignal?.aborted).toBe(true);
    releaseHold?.();
    await mobileDurableOutbox.remove(mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'chat-isolated-from-session')!);

    holdSignal = undefined;
    h.bgWorkEnd.mockClear();
    await act(async () => {
      await enqueueChatMessage(mobileDurableOutbox, account, id, {
        clientId: 'unmount-releases-grant', text: 'before unmount', mentions: { all: false, botIds: [] },
      }, 2);
    });
    await vi.waitFor(() => expect(holdSignal).toBeDefined());
    const unmountRow = mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'unmount-releases-grant')!;
    expect(hasOutboxBackgroundSend(unmountRow)).toBe(true);

    await act(async () => { root?.unmount(); root = undefined; });
    expect(hasOutboxBackgroundSend(unmountRow)).toBe(false);
    expect(h.bgWorkEnd).toHaveBeenCalled();
  } finally {
    releaseHold?.();
    endSessionGrant?.();
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
  }
});

it('opens a background window when retrying a failed chat message right after backgrounding', async () => {
  const account = getMobileAuthOwner().accountKey;
  let shouldRefuse = true;
  const posts = () => h.auth.apiFetch.mock.calls.filter(([path, options]) =>
    path === `/v1/conversations/${id}/messages` && (options as any)?.method === 'POST');
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && (options as any)?.method === 'POST') {
      if (shouldRefuse) throw Object.assign(new Error('TOPIC_LOCKED'), { status: 400 });
      return { id: '00000000-0000-4000-8000-000000000940', seq: '2', authorId: self,
        author: { kind: 'human', name: 'Me' }, content: (options as any).body.content,
        createdAt: '2026-12-16T19:00:00Z', deleted: false, threadRootId: null };
    }
    return original(path, options);
  });
  function Bridge() { useChatOutboxDelivery(account); return null; }
  try {
    await render(Bridge);
    await act(async () => {
      await enqueueChatMessage(mobileDurableOutbox, account, id, {
        clientId: 'retry-after-bg', text: 'retry me', mentions: { all: false, botIds: [] },
      }, 0);
    });
    await vi.waitFor(() => {
      expect(mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'retry-after-bg')?.state).toBe('failed');
    });
    expect(posts()).toHaveLength(1);

    shouldRefuse = false;
    h.appState = 'background';
    await act(async () => h.foreground.forEach(fn => fn('background')));
    const failedRow = mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'retry-after-bg')!;
    await act(async () => {
      await mobileDurableOutbox.update(failedRow, { state: 'queued', error: undefined });
    });
    await vi.waitFor(() => expect(posts()).toHaveLength(2));
    await vi.waitFor(() => {
      const confirming = mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'retry-after-bg');
      expect(confirming?.state).toBe('confirming');
      expect(confirming?.chat?.messageId).toBe('00000000-0000-4000-8000-000000000940');
    });
  } finally {
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
  }
});

it('aborts an in-flight background send when a longer shared background lease expires after the per-row window', async () => {
  const account = getMobileAuthOwner().accountKey;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let postSignal: AbortSignal | undefined;
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && (options as any)?.method === 'POST') {
      postSignal = (options as any).signal;
      return new Promise(() => undefined);
    }
    return original(path, options);
  });
  const originalBgBegin = h.bgWorkBegin.getMockImplementation()!;
  const budgets = [5_000, 15_000];
  h.bgWorkBegin.mockImplementation(async (maxMs: number) => {
    const budgetMs = budgets.shift() ?? maxMs;
    return { budgetMs: Math.min(maxMs, budgetMs), end: h.bgWorkEnd };
  });
  function Bridge() { useChatOutboxDelivery(account); return null; }
  try {
    await render(Bridge);
    await act(async () => {
      await enqueueChatMessage(mobileDurableOutbox, account, id, {
        clientId: 'bg-lease-outlasts-row-grant', text: 'stalled post', mentions: { all: false, botIds: [] },
      }, 0);
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(postSignal).toBeDefined();
    expect(postSignal?.aborted).toBe(false);
    const row = mobileDurableOutbox.getSnapshot().find(entry => entry.item.clientId === 'bg-lease-outlasts-row-grant')!;
    expect(hasOutboxBackgroundSend(row)).toBe(true);

    h.appState = 'background';
    await act(async () => {
      h.foreground.forEach(fn => fn('background'));
      await vi.advanceTimersByTimeAsync(4_500);
    });
    expect(hasOutboxBackgroundSend(row)).toBe(false);
    expect(postSignal?.aborted).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(postSignal?.aborted).toBe(true);
  } finally {
    h.bgWorkBegin.mockImplementation(originalBgBegin);
    h.appState = 'active';
    await act(async () => h.foreground.forEach(fn => fn('active')));
    vi.useRealTimers();
  }
});

it('keeps the account owner label when quoting from a direct phone entry', async () => {
  const botId = '00000000-0000-4000-8000-000000000003';
  const owner = { id: self, kind: 'human', state: 'joined', name: 'Nickname A', ownerActorId: self, ownerName: '', role: 'member', avatar: null };
  const bot = { ...owner, id: botId, kind: 'bot', name: 'Companion X', ownerName: 'Account B' };
  const message = { id: self, seq: '1', authorId: botId, author: { kind: 'bot', name: bot.name }, content: [{ type: 'text', text: 'Example' }],
    createdAt: '2026-10-09', deleted: false, threadRootId: null };
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/snapshot')) return { room: { ...room, kind: 'direct' }, members: [owner, bot], messages: [message], cursor: '1' };
    if (path.endsWith('/members')) return [owner, bot];
    if (path.endsWith('/messages/' + self)) return message;
    return original(path, options);
  });
  showChat = true; await render();
  expect(chat.state.kind).toBe('ready');
  await act(async () => { await send({ text: 'Agreed', clientId: 'direct-quote-scope', quote: { messageId: self }, mentions: { all: false, botIds: [] } }); });
  expect(h.auth.apiFetch).toHaveBeenCalledWith('/v1/conversations/' + id + '/messages', expect.objectContaining({ method: 'POST', body: expect.objectContaining({
    mentions: [botId], content: [expect.objectContaining({ data: expect.objectContaining({ authorName: 'Companion X' }) }), { type: 'text', text: 'Agreed' }],
  }) }));
});
it.each([
  ['standard', 'all'], ['standard', 'mentioned'], ['topic', 'all'], ['topic', 'mentioned'],
])('addresses replies in a %s group with %s response mode', async (chatMode, responseMode) => {
  const author = '00000000-0000-4000-8000-000000000003';
  const personal = '00000000-0000-4000-8000-000000000004';
  const member = { id: author, kind: 'bot', state: 'joined', name: 'Cindy', role: 'member', ownerActorId: null };
  const root = { id: self, seq: '1', authorId: author, author: { kind: 'bot', name: 'Cindy' },
    content: [{ type: 'text', text: 'Topic' }], createdAt: '2026-10-09', deleted: false, threadRootId: null };
  const replyId = '00000000-0000-4000-8000-000000000005';
  const quoted = { ...root, id: replyId, seq: '2', authorId: personal, threadRootId: self };
  const humanId = '00000000-0000-4000-8000-000000000006';
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    const members = [member, { ...member, id: personal, ownerActorId: self }];
    if (path.endsWith('/snapshot')) return { room: { ...room, chat_mode: chatMode, response_mode: responseMode }, members, messages: [root], cursor: '2' };
    if (path.endsWith('/messages/' + replyId)) return quoted;
    if (path.endsWith('/messages/' + humanId)) return { ...quoted, id: humanId, authorId: self, author: { name: 'Me', kind: 'human' } };
    if (path.endsWith('/members')) return members;
    if (path.includes('/messages?')) return [];
    if (path.endsWith('/messages/' + self)) return root;
    return original(path, options);
  });
  showChat = true; threadRootId = self; await render();
  const submit = (clientId: string, botIds: string[], quoteId?: string) => act(async () => {
    await send({ clientId, text: 'Please reply', mentions: { all: false, botIds }, ...(quoteId ? { quote: { messageId: quoteId } } : {}) });
  });
  await submit('plain-reply', []);
  await submit('directed-reply', [personal]);
  await submit('quoted-reply', [], replyId);
  await submit('quoted-reply-and-mentioned', [author], replyId);
  await submit('quoted-root-and-mentioned', [personal], self);
  await submit('quoted-human', [], humanId);
  const posts = h.auth.apiFetch.mock.calls.filter(([path, req]) => path.endsWith('/messages') && req.method === 'POST');
  expect(posts.map(([, { body }]) => [body.operationId, body.threadRootId, body.mentions])).toEqual([
    ['plain-reply', self, chatMode === 'topic' ? [] : [author]],
    ['directed-reply', self, [personal]],
    ['quoted-reply', self, [personal]], ['quoted-reply-and-mentioned', self, [author]],
    ['quoted-root-and-mentioned', self, [personal]], ['quoted-human', self, []],
  ]);
  expect(posts.map(([, { body }]) => body.replyToId)).toEqual([
    undefined, undefined, replyId, replyId, self, humanId,
  ]);
});

it.each(['standard', 'topic'])('does not infer the thread root author for a rich answer reply without an active source in a %s group', async chatMode => {
  const author = '00000000-0000-4000-8000-000000000003';
  const member = { id: author, kind: 'bot', state: 'joined', name: 'Cindy', role: 'member', ownerActorId: null };
  const root = { id: self, seq: '1', authorId: author, author: { kind: 'bot', name: 'Cindy' },
    content: [{ type: 'text', text: 'Topic' }], createdAt: '2026-10-09', deleted: false, threadRootId: null };
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/snapshot')) return { room: { ...room, chat_mode: chatMode }, members: [member], messages: [root], cursor: '2' };
    if (path.endsWith('/messages/' + self)) return root;
    if (path.endsWith('/members')) return [member];
    if (path.includes('/messages?')) return [];
    return original(path, options);
  });
  showChat = true; threadRootId = self; await render();
  await act(async () => {
    await send({ clientId: 'rich-answer-reply', text: '我选列表', mentions: { all: false, botIds: [] }, skipRootAuthorInference: true });
  });
  const posts = h.auth.apiFetch.mock.calls.filter(([path, req]) => path.endsWith('/messages') && req.method === 'POST');
  expect(posts.map(([, { body }]) => [body.threadRootId, body.mentions])).toEqual([[self, []]]);
});

it.each(['all', 'mentioned'])('confirms two topics in reverse order without switching their recipients in %s mode', async responseMode => {
  const firstRoot = '00000000-0000-4000-8000-000000000011';
  const secondRoot = '00000000-0000-4000-8000-000000000012';
  const firstReply = '00000000-0000-4000-8000-000000000013';
  const secondReply = '00000000-0000-4000-8000-000000000014';
  const members = ['00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000004'].map(id =>
    ({ id, kind: 'bot', state: 'joined', role: 'member', name: 'Companion' }));
  const roots = [firstRoot, secondRoot].map((id, index) => ({ id, seq: String(index + 1), threadRootId: null,
    authorId: members[index].id, author: { kind: 'bot', name: 'Companion' }, deleted: false, content: [], createdAt: '2026-10-09' }));
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/snapshot')) return { room: { ...room, chat_mode: 'topic', response_mode: responseMode }, members, messages: roots, cursor: '2' };
    if (path.endsWith('/members')) return members;
    if (path.includes('/messages?')) return [];
    const root = roots.find(message => path.endsWith('/messages/' + message.id));
    if (root) return root;
    if (path.endsWith('/messages') && options.method === 'POST') return { id: options.body.threadRootId === firstRoot ? firstReply : secondReply };
    return original(path, options);
  });
  showChat = true;
  for (const [rootId, recipient] of [[firstRoot, members[1].id], [secondRoot, members[0].id]]) {
    threadRootId = rootId;
    await render();
    await act(async () => { await send({ clientId: 'reply-' + rootId, text: 'Please check', mentions: { all: false, botIds: [recipient] } }); });
  }
  const pending = () => mobileDurableOutbox.getSnapshot().map(row => [row.chat?.messageId, row.chat?.body?.threadRootId, row.chat?.body?.mentions]);
  expect(pending()).toEqual([[firstReply, firstRoot, [members[1].id]], [secondReply, secondRoot, [members[0].id]]]);
  const { settleChatOutbox } = await import('@/chat/chatOutbox');
  await act(async () => { await settleChatOutbox(mobileDurableOutbox, id, new Set([secondReply])); });
  expect(pending()).toEqual([[firstReply, firstRoot, [members[1].id]]]);
  await act(async () => { await settleChatOutbox(mobileDurableOutbox, id, new Set([firstReply])); });
  expect(pending()).toEqual([]);
  const posts = h.auth.apiFetch.mock.calls.filter(([path, req]) => path.endsWith('/messages') && req.method === 'POST');
  expect(posts.map(([, { body }]) => [body.threadRootId, body.mentions])).toEqual([[firstRoot, [members[1].id]], [secondRoot, [members[0].id]]]);
});

it.each([
  { text: '', topic: false }, { text: 'look at this', topic: false },
  { text: '', topic: true }, { text: 'look at this', topic: true },
])('uploads and sends direct media with all computers offline, text=$text topic=$topic', async ({ text, topic }) => {
  const mediaId = '00000000-0000-4000-8000-000000000003';
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/media')) return { id: mediaId, uploadUrl: 'https://upload.example.invalid/signed' };
    if (path.endsWith('/complete')) return {};
    if (path.endsWith(`/messages/${self}`)) return (await original(`/v1/conversations/${id}/messages?limit=100`, options))[0];
    return original(path, options);
  });
  showChat = true; threadRootId = topic ? self : undefined; await render();
  expect(chat.state).toMatchObject({ kind: 'ready', group: { supportsAttachments: true } });
  const onProgress = vi.fn();
  const restartProgress = () => onProgress;
  const attachment = await chat.uploadAttachment!({ name: 'photo.jpg', mimeType: 'image/jpeg', size: 42 }, 'file:///photo', { token: 'fixture', onProgress, restartProgress });
  const input = { clientId: 'same-media-send', text, mentions: { all: false, botIds: [] }, attachments: [attachment] };
  await act(async () => { await send(input); });
  const posts = h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith('/messages'));
  expect(posts).toHaveLength(1);
  expect(posts[0][1].body).toEqual({ operationId: 'same-media-send', mentions: [],
    ...(topic ? { threadRootId: self } : {}),
    content: [...(text ? [{ type: 'text', text }] : []), { type: 'media', mediaId, caption: 'photo.jpg' }] });
  expect(h.put).toHaveBeenCalledWith('https://upload.example.invalid/signed', 'file:///photo', 'image/jpeg', {},
    { signal: undefined, sizeBytes: 42, onProgress, restartProgress, signedHeaders: { 'Content-Type': 'image/jpeg' }, assertCurrent: expect.any(Function) });
  expect(h.link.invoke).not.toHaveBeenCalled(); expect(h.link.openLink).not.toHaveBeenCalled();
});

it.each(['adopted', 'unclaimed', 'signed out'] as const)('handles an in-flight PUT after the group page unmounts (%s)', async disposition => {
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    options.assertCurrent();
    if (path.endsWith('/media')) return { id: self, uploadUrl: 'https://upload.example.invalid/signed' };
    if (path.endsWith('/complete')) return {};
    return original(path, options);
  });
  let releasePut!: () => void;
  h.put.mockImplementation(() => new Promise<void>(resolve => { releasePut = resolve; }));
  showChat = true; await render();
  let adopted = false;
  const upload = chat.uploadAttachment!({ name: 'a.pdf', size: 42 }, 'file:///picked', {
    token: 'fixture', isAdopted: () => adopted,
  });
  await vi.waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
  adopted = disposition !== 'unclaimed';
  await act(async () => { root!.unmount(); root = undefined; });
  if (disposition === 'signed out') setMobileAuthOwner(null);
  releasePut();
  if (disposition === 'adopted') await expect(upload).resolves.toMatchObject({ id: self });
  else await expect(upload).rejects.toThrow('OWNER_CHANGED');
  expect(h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith('/complete')))
    .toHaveLength(disposition === 'adopted' ? 1 : 0);
});

it.each(['before mount', 'after mount', 'near lease expiry'] as const)('delivers a restored native receipt while already backgrounded (%s)', async loadTime => {
  const account = getMobileAuthOwner().accountKey;
  const attachment = { name: 'photo.jpg', mimeType: 'image/jpeg', size: 42 };
  const transfer = { transferId: 'uploaded-in-background', kind: 'chat' as const, mediaId: id, roomId: id, mimeType: attachment.mimeType };
  const startUpload = vi.fn();
  const acknowledgeUpload = vi.fn(async () => {});
  const completesLate = loadTime === 'near lease expiry';
  let uploadComplete: ((outcome: NativeBackgroundUploadOutcome) => void) | undefined;
  let settleUpload!: (outcome: NativeBackgroundUploadOutcome) => void;
  const attachUpload = vi.fn(() => new Promise<NativeBackgroundUploadOutcome>(resolve => { settleUpload = resolve; }));
  let finishSeal!: () => void;
  const seal = vi.fn(() => new Promise<void>(resolve => { finishSeal = resolve; }));
  configureNativeBackgroundUploadRuntime({ platform: 'ios', native: {
    startUpload, acknowledgeUpload, attachUpload,
    getUploadResult: async transferId => ({ state: completesLate ? 'active' : 'completed', transferId, status: 200 }),
    addListener: vi.fn((event, listener) => {
      if (event === 'onUploadComplete') uploadComplete = listener;
      return { remove() {} };
    }),
  } });
  const original = h.auth.apiFetch.getMockImplementation()!;
  const post = vi.fn(async content => ({ id: self, seq: '2', authorId: self, content,
    author: { kind: 'human', name: 'Me' }, createdAt: '2026-11-26T01:01:00Z', deleted: false, threadRootId: null }));
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/complete')) return completesLate ? seal() : {};
    if (path.endsWith('/messages') && options.method === 'POST') return post(options.body.content);
    return original(path, options);
  });
  const clientId = 'restored-background-send';
  await enqueueChatMessage(mobileDurableOutbox, account, id, {
    clientId, text: '', mentions: { all: false, botIds: [] },
  }, 0, undefined, undefined, {
    item: buildOutboxItem({ clientId, sessionId: id, text: '', permissionModeAtSend: 'default', readyAttachments: [],
      claimedUploads: [{ localId: 'picked', failed: false, kind: 'image', name: attachment.name }] }),
    uploads: [{ ...attachment, slot: 0, fileName: 'slot-0.jpg', kind: 'image', pendingTransfer: transfer }],
  });
  await mobileDurableOutbox.activate('');
  const restore = () => mobileDurableOutbox.activate(account);
  function Delivery() { useChatOutboxDelivery(account); return null; }
  h.appState = 'background';
  try {
    if (completesLate) vi.useFakeTimers();
    if (loadTime !== 'after mount') await restore();
    await render(Delivery);
    if (loadTime === 'after mount') await act(restore);
    if (completesLate) {
      expect(attachUpload).toHaveBeenCalledOnce();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_900);
        const outcome = { transferId: transfer.transferId, status: 200 };
        uploadComplete!(outcome);
        settleUpload(outcome);
      });
      expect(seal).toHaveBeenCalledOnce();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
        finishSeal();
      });
    }
    await vi.waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith([
      { type: 'media', mediaId: id, caption: 'photo.jpg' },
    ]));
    expect(acknowledgeUpload).toHaveBeenCalledExactlyOnceWith(transfer.transferId);
    expect(startUpload).not.toHaveBeenCalled();
    expect(h.put).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    h.appState = 'active';
    configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
  }
});

it('clears a group when the upload prepare rejects its membership', async () => {
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/media')) throw Object.assign(new Error('NOT_MEMBER'), { status: 403 });
    return original(path, options);
  });
  showChat = true; await render();
  await act(async () => {
    await expect(chat.uploadAttachment!({ name: 'a.pdf', size: 42 }, 'file:///picked', { token: 'fixture' })).rejects.toMatchObject({ status: 403 });
  });
  expect(chat.state.kind).toBe('missing');
  expect(h.put).not.toHaveBeenCalled();
});

it('dismisses only the local receipt after restart without deleting history or replaying an uncertain send', async () => {
  const store = mobileDurableOutbox;
  const account = store.getAccountId();
  for (const clientId of ['posted', 'unknown']) {
    const row = await enqueueChatMessage(store, account, id, { clientId, text: 'same', mentions: { all: false, botIds: [] } }, 0);
    await store.update(row, { enqueueStarted: true, state: clientId === 'posted' ? 'confirming' : 'failed',
      chat: { ...row.chat!, messageId: clientId === 'posted' ? '00000000-0000-4000-8000-000000000099' : undefined } });
  }
  await store.activate('');
  await store.activate(account);
  showChat = true;
  await render();
  expect(chat.pending).toHaveLength(2);
  await act(async () => {
    await chat.pendingAction!('unknown', 'dismiss-receipt');
    await chat.pendingAction!('posted', 'dismiss-receipt');
  });
  expect(store.getSnapshot().map(r => [r.item.clientId, r.state])).toEqual([['unknown', 'failed']]);
  expect(h.auth.apiFetch.mock.calls.some(([path, options]) => path.includes('/messages') && options.method !== 'GET')).toBe(false);
  await act(async () => { await store.activate(''); await store.activate(account); });
  expect(store.getSnapshot().map(r => r.item.clientId)).toEqual(['unknown']);
});

it('rejects a 225 MiB video before handing its caption to the chat outbox', async () => {
  showChat = true;
  await render();
  const committed = vi.fn();
  await expect(chat.act('send', {
    clientId: 'large', text: 'keep this caption', mentions: { all: false, botIds: [] },
    pendingUploads: [{ localId: 'video', source: { kind: 'file', name: 'movie.mp4', mimeType: 'video/mp4',
      size: 225 * 1024 ** 2, uri: 'file:///movie.mp4' } }],
    onUploadsCommitted: committed,
  })).rejects.toThrow('ATTACHMENT_TOO_LARGE');
  expect(committed).not.toHaveBeenCalled();
  expect(mobileDurableOutbox.getSnapshot()).toHaveLength(0);
  expect(h.put).not.toHaveBeenCalled();
});

it.each(['cancel', 'send-after-cancel', 'retry', 'limited'] as const)('handles a queued video after a transient PUT failure (%s)', async action => {
  vi.useFakeTimers();
  const original = h.auth.apiFetch.getMockImplementation()!;
  const posts: Array<{ operationId: string; content: unknown[] }> = [];
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/media')) return { id, uploadUrl: 'https://upload.example.invalid/test' };
    if (path.endsWith('/complete')) return {};
    if (path.endsWith('/messages') && options.method === 'POST') {
      posts.push(options.body);
      return { id: options.body.operationId === 'clip' ? id : self };
    }
    const result = await original(path, options);
    if (action === 'retry' && path.endsWith('/snapshot')) return { ...result, room: { ...room, kind: 'direct' } };
    return result;
  });
  const total = 90 * 1024 ** 2;
  let late!: (loaded: number, total: number) => void;
  h.put.mockImplementationOnce(async (...args) => {
    late = (args[4] as { onProgress: typeof late }).onProgress;
    late(total / 2, total);
    if (action === 'limited') throw Object.assign(new Error('BUSY'), { status: 503, retryAt: Date.now() + 4000 });
    throw new Error('CONNECTION_LOST');
  });
  const account = getMobileAuthOwner().accountKey;
  function Mounted() {
    useChatOutboxDelivery(account);
    chat = useBotGroupChat(host, id);
    return null;
  }
  await render(Mounted);
  const mentions = { all: false, botIds: [] };
  await act(async () => {
    await chat.act('send', { clientId: 'clip', text: 'keep caption', mentions,
      pendingUploads: [{ localId: 'file', source: { kind: 'file', name: 'clip.mp4', mimeType: 'video/mp4',
        size: total, uri: 'file:///clip.mp4' } }] });
    if (action !== 'send-after-cancel') await chat.act('send', { clientId: 'next', text: 'follow up', mentions });
  });
  const head = mobileDurableOutbox.getSnapshot().find(row => row.item.clientId === 'clip')!;
  expect(head.chat?.input.text).toBe('keep caption');
  const key = outboxUploadAdoptionKey(head, 0);
  expect(posts).toHaveLength(0);
  expect(h.put).toHaveBeenCalledOnce();
  if (action === 'retry') {
    expect(head.chat?.input.conversationKind).toBe('direct');
    let observed;
    h.put.mockImplementationOnce(async (...args) => {
      const { onProgress } = args[4] as { onProgress: typeof late };
      onProgress(total / 4, total);
      late(total, total);
      observed = readOutboxUpload(key)?.bytes;
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(observed).toEqual({ loaded: total / 4, total });
    expect(posts[0]?.content).toEqual([{ type: 'text', text: 'keep caption' }, { type: 'media', mediaId: id, caption: 'clip.mp4' }]);
  } else {
    await act(async () => chat.pendingAction!('clip', 'cancel'));
    late(total, total);
    if (action === 'send-after-cancel') {
      await act(async () => { await chat.act('send', { clientId: 'next', text: 'follow up', mentions }); });
    }
    if (action === 'limited') {
      await act(async () => { await vi.advanceTimersByTimeAsync(3999); });
      expect(posts).toHaveLength(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    }
  }
  const expected = action === 'retry' ? ['clip', 'next'] : ['next'];
  expect(posts.map(row => row.operationId)).toEqual(expected);
  expect(readOutboxUpload(key)).toBeUndefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(posts.map(row => row.operationId)).toEqual(expected);
  expect(h.put).toHaveBeenCalledTimes(action === 'retry' ? 2 : 1);
});

it('aborts a slow chat outbox PUT and releases the next text even before the PUT settles', async () => {
  const original = h.auth.apiFetch.getMockImplementation()!;
  const sent = vi.fn();
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/media')) return { id, uploadUrl: 'https://upload.example.invalid/test' };
    if (path.endsWith('/messages') && options.method === 'POST') sent(options.body.content);
    return original(path, options);
  });
  let finish!: () => void;
  h.put.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const account = getMobileAuthOwner().accountKey;
  function Mounted() {
    useChatOutboxDelivery(account);
    chat = useBotGroupChat(host, id);
    return null;
  }
  await render(Mounted);
  const mentions = { all: false, botIds: [] };
  await act(async () => {
    await chat.act('send', { clientId: 'slow', text: 'caption', mentions,
      pendingUploads: [{ localId: 'video', source: { kind: 'file', name: 'movie.mp4', mimeType: 'video/mp4',
        size: 42, uri: 'file:///movie.mp4' } }] });
    await chat.act('send', { clientId: 'next', text: 'next', mentions });
  });
  expect(h.put).toHaveBeenCalledOnce();
  expect(chat.server && chat.pendingBlocker?.clientId).toBe('slow');
  const { signal, onProgress } = h.put.mock.calls[0]![4] as { signal: AbortSignal; onProgress(loaded: number, total: number): void };
  const key = outboxUploadAdoptionKey(mobileDurableOutbox.getSnapshot().find(row => row.item.clientId === 'slow')!, 0);
  expect(sent).not.toHaveBeenCalled();
  try {
    onProgress(21, 42);
    expect(readOutboxUpload(key)?.bytes).toEqual({ loaded: 21, total: 42 });
    await act(async () => chat.pendingAction!('slow', 'cancel'));
    onProgress(42, 42);
    expect(readOutboxUpload(key)).toBeUndefined();
    expect.soft(h.put.mock.calls[0]![4]).toMatchObject({ sizeBytes: 42, onProgress: expect.any(Function), restartProgress: expect.any(Function) });
    expect.soft(signal.aborted).toBe(true);
    expect(sent).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'next' }]);
  } finally {
    await act(async () => finish());
  }
  expect(sent).toHaveBeenCalledOnce();
  expect(h.auth.apiFetch.mock.calls.some(([path]) => path.endsWith('/complete'))).toBe(false);
});

it.each(['deliver', 'cancel'] as const)('publishes an already adopted attachment in share order (%s)', async disposition => {
  const firstId = '00000000-0000-4000-8000-000000000031';
  const secondId = '00000000-0000-4000-8000-000000000032';
  const image = { name: 'shared.jpg', mimeType: 'image/jpeg', size: 42, path: '', ext: '.jpg', category: 'image' as const };
  const first = { ...image, id: firstId, name: 'first.jpg' };
  const second = { ...image, id: secondId, name: 'second.jpg' };
  const sent = vi.fn();
  const abort = vi.fn();
  const discard = vi.fn();
  let completeLate!: (attachment: typeof first) => void;
  const upload = disposition === 'cancel'
    ? new Promise<typeof first>(resolve => { completeLate = resolve; })
    : Promise.resolve(first);
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && options.method === 'POST') {
      sent(options.body.content);
      return { id: self, seq: '2', authorId: self, author: { kind: 'human', name: 'Me' },
        content: options.body.content, createdAt: '2026-11-26T01:01:00Z', deleted: false, threadRootId: null };
    }
    return original(path, options);
  });
  const account = getMobileAuthOwner().accountKey;
  function Mounted() {
    useChatOutboxDelivery(account);
    chat = useBotGroupChat(host, id);
    return null;
  }
  const onUploadsCommitted = vi.fn((adopt?: MobileAttachmentHandoffReleaseOptions['adopt']) => {
    const target = adopt?.('first');
    expect(target).toBeDefined();
    registerAdoptedInFlightUpload(target!.key, target!.prefix, {
      promise: upload, abort, discard,
    });
  });
  const seen = vi.fn();
  const unsubscribe = mobileDurableOutbox.subscribe(() => {
    const row = mobileDurableOutbox.getSnapshot().find(candidate => candidate.item.clientId === 'share-order');
    if (row && !seen.mock.calls.length) seen(onUploadsCommitted.mock.calls.length);
  });
  try {
    await render(Mounted);
    const firstOrder = { batchId: 'share', index: 0 };
    await act(async () => {
      await chat.act('send', {
        clientId: 'share-order', text: '', mentions: { all: false, botIds: [] },
        attachments: [second],
        attachmentOrder: incomingShareSlotOrder([{ ...firstOrder, index: 1 }, firstOrder]),
        pendingUploads: [{ localId: 'first', source: { ...first, kind: 'image', uri: 'file:///picked.jpg', incomingShareOrder: firstOrder } }],
        onUploadsCommitted,
      });
    });
    expect(seen).toHaveBeenCalledExactlyOnceWith(1);
    if (disposition === 'cancel') {
      await act(async () => {
        await chat.act('send', { clientId: 'after-cancel', text: 'next', mentions: { all: false, botIds: [] } });
        await chat.pendingAction!('share-order', 'cancel');
      });
      expect(abort).toHaveBeenCalledOnce();
      expect(sent).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'next' }]);
      completeLate(first);
      await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith(first));
    } else {
      expect(sent).toHaveBeenCalledExactlyOnceWith([
        { type: 'media', mediaId: firstId, caption: 'first.jpg' },
        { type: 'media', mediaId: secondId, caption: 'second.jpg' },
      ]);
    }
    expect(h.put).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    clearAdoptedInFlightUploadsForTests();
  }
});

it('refuses a late PUT result after account changes before media completion', async () => {
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => path.endsWith('/media')
    ? { id: self, uploadUrl: 'https://upload.example.invalid/signed' } : original(path, options));
  h.put.mockImplementation(async () => { h.auth.accountGeneration++; await render(); });
  showChat = true; await render();
  const upload = chat.uploadAttachment!;
  await expect(upload({ name: 'a.pdf', size: 42 }, 'file:///picked', { token: 'fixture' })).rejects.toThrow('OWNER_CHANGED');
  expect(h.auth.apiFetch.mock.calls.some(([path]) => path.endsWith('/complete'))).toBe(false);
  expect(h.auth.apiFetch.mock.calls.some(([path]) => path.endsWith('/messages'))).toBe(false);
});

it.each(['group', 'direct'])('preserves explicit self only in groups and excludes the sender from broadcasts (%s)', async kind => {
  const other = '00000000-0000-4000-8000-000000000003';
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    const value = await original(path, options);
    if (path.endsWith('/members')) return [...value, { ...value[0], id: other, name: 'Other', ownerActorId: other }];
    return path.endsWith('/snapshot') ? { ...value, room: { ...value.room, kind }, members: [...value.members, { ...value.members[0], id: other, name: 'Other', ownerActorId: other }] } : value;
  });
  showChat = true; await render();
  for (const all of [false, true]) {
    await act(async () => { await send({ text: 'hello', clientId: `fixture-${all}`, mentions: { all, botIds: [self, other] } }); });
    expect(h.auth.apiFetch).toHaveBeenCalledWith(`/v1/conversations/${id}/messages`, expect.objectContaining({ method: 'POST', body: { operationId: `fixture-${all}`, content: [{ type: 'text', text: 'hello' }], mentions: kind === 'direct' ? [other] : [self, other] } }));
  }
  await act(async () => { await send({ text: 'hello', clientId: 'broadcast-only', mentions: { all: true, botIds: [] } }); });
  expect(h.auth.apiFetch).toHaveBeenCalledWith(`/v1/conversations/${id}/messages`, expect.objectContaining({ method: 'POST', body: { operationId: 'broadcast-only', content: [{ type: 'text', text: 'hello' }], mentions: [other] } }));
});
it.each([false, true])('acknowledges only displayed incoming messages with exact sequences (offline: %s)', async offline => {
  await clearRemoteResourceCache();
  const first = '9007199254740992', second = '9007199254740993';
  const messages = [first, second].map((seq, index) => ({ id: `00000000-0000-4000-8000-${String(index + 20).padStart(12, '0')}`, seq, authorId: id,
    author: { kind: 'human', name: 'Other' }, content: [{ type: 'text', text: 'hello' }],
    createdAt: '2026-10-09T10:00:00.123Z', deleted: false, threadRootId: null }));
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/read')) {
      if (offline) throw Object.assign(new Error('SERVICE_UNAVAILABLE'), { status: 503 });
      return { readSeq: options.body.readSeq };
    }
    if (path.includes('/messages?')) return messages;
    const value = await original(path, options);
    return path.endsWith('/snapshot') ? { ...value, messages, cursor: second, reads: [{ thread_key: 'main', read_seq: first }] } : value;
  });
  await render();
  const row = roster.items[0];
  const unread = () => isRemoteResourceUnread('owner', '', id, row.item.display.lastReplyAt, row.lastReplySequence);
  expect(unread()).toBe(true);
  showChat = true; await render();
  await act(async () => { await chat.markRead!([messages[0].id, 'unseen-id']); });
  expect(unread()).toBe(true);
  await act(async () => { await chat.markRead!([messages[0].id, messages[1].id]); });
  expect(unread()).toBe(false);
  expect(h.auth.apiFetch).toHaveBeenCalledWith(`/v1/conversations/${id}/read`, expect.objectContaining({
    method: 'POST', body: { operationId: `read-main:${id}:${second}`, readSeq: second },
  }));
  await act(async () => { await chat.markRead!([messages[0].id, messages[1].id]); });
  expect(h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith('/read'))).toHaveLength(1);
});
it.each(['periodic', 'reset', 'reconnect'] as const)('honors a rate-limited group read receipt during %s recovery', async trigger => {
  vi.useFakeTimers();
  useLongestRetryWait();
  const sockets: Array<{ onmessage: ((event: { data: string }) => void) | null; close(): void; send: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal('WebSocket', class {
    readyState = 1; onmessage = null; onopen = null; onclose: ((event: { code: number }) => void) | null = null; onerror = null;
    send = vi.fn();
    constructor() { sockets.push(this); }
    close() { this.onclose?.({ code: 1006 }); }
  });
  const frame = async (value: unknown) => {
    await act(async () => sockets.at(-1)!.onmessage!({ data: JSON.stringify(value) }));
  };
  const tick = async (ms: number) => { await act(async () => vi.advanceTimersByTimeAsync(ms)); };
  const readRequests = () => h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith('/read'));
  const original = h.auth.apiFetch.getMockImplementation()!;
  const retryAt = Date.now() + 65_000;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/read')) {
      if (Date.now() < retryAt) throw Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt });
      return { readSeq: options.body.readSeq };
    }
    const value = await original(path, options);
    if (path.endsWith('/snapshot')) return { ...value, reads: [{ thread_key: 'main', read_seq: '0' }] };
    return value;
  });

  showChat = true;
  await render();
  await frame({ type: 'ready', actorId: self });
  expect(sockets[0].send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
  await act(async () => { await chat.markRead!([self]); });
  expect(readRequests()).toHaveLength(1);

  if (trigger === 'reset') {
    await frame({ type: 'scope_error', scope: `conversation:${id}`, error: { code: 'RESET_REQUIRED', details: { head: '2' } } });
    expect(sockets[0].send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '2' }));
  } else if (trigger === 'reconnect') {
    await act(async () => sockets[0].close());
    await tick(1_000);
    expect(sockets).toHaveLength(2);
    await frame({ type: 'ready', actorId: self });
  }
  expect(readRequests()).toHaveLength(1);
  await tick(trigger === 'reconnect' ? 59_000 : 60_000);
  expect(readRequests()).toHaveLength(1);
  await tick(30_000);
  expect(readRequests()).toHaveLength(2);
  expect(readRequests()[1][1].body).toEqual(readRequests()[0][1].body);
});

it.each(['refresh', 'read-event', 'reconnect'] as const)('refreshes personal read metadata with an unchanged room head on %s', async trigger => {
  const sockets: Array<{ onmessage: ((event: { data: string }) => void) | null; send: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal('WebSocket', class {
    readyState = 1; onmessage = null; onopen = null; onclose = null; onerror = null;
    send = vi.fn(); close() {}
    constructor() { sockets.push(this); }
  });
  const frame = async (value: unknown) => { await act(async () => { sockets.at(-1)!.onmessage!({ data: JSON.stringify(value) }); }); };
  let readSeq = '0';
  const reply = { id: self, seq: '5', authorId: id, author: { kind: 'human', name: 'Other' },
    content: [{ type: 'text', text: 'reply' }], createdAt: '2026-10-09T10:00:00Z', deleted: false, threadRootId: id };
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.startsWith('/v1/conversations?')) return [{ ...room, head: '5' }];
    if (path.includes('/changes?')) return { head: '5', cursor: '5', changes: [], hasMore: false };
    const value = await original(path, options);
    return path.endsWith('/snapshot') ? { ...value, messages: [reply], cursor: '5', reads: [
      { thread_key: 'main', read_seq: '0' }, { thread_key: id, read_seq: readSeq, following: true },
    ] } : value;
  });
  await render();
  const unread = () => (roster.items[0].chatUnread?.threadCount ?? 0) > 0;
  expect(unread()).toBe(true);
  await frame({ type: 'ready', actorId: self });
  expect(sockets[0].send.mock.calls.some(([body]) => JSON.parse(body).type === 'subscribe')).toBe(true);
  readSeq = '5';
  if (trigger === 'refresh') await act(async () => { await roster.refresh(); });
  else if (trigger === 'read-event') await frame({ type: 'changes', scope: `actor:${self}`, cursor: '6',
    changes: [{ type: 'read.changed', entityId: id, data: {} }] });
  else {
    await act(async () => { for (const listener of h.foreground) listener('active'); });
    await frame({ type: 'ready', actorId: self });
  }
  expect(unread()).toBe(false);
});
it('resolves everyone using authorized members at send time instead of the displayed snapshot', async () => {
  const joined = '00000000-0000-4000-8000-000000000003';
  const invited = '00000000-0000-4000-8000-000000000004';
  const left = '00000000-0000-4000-8000-000000000005';
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/members')) {
      const [member] = await original(path, options);
      return [member, { ...member, id: joined, kind: 'human', name: 'New person' },
        { ...member, id: invited, state: 'invited' }, { ...member, id: left, state: 'left' }];
    }
    return original(path, options);
  });
  showChat = true; await render();
  await act(async () => { await send({ text: 'everyone', clientId: 'fixture-new-member', mentions: { all: true, botIds: [] } }); });
  expect(h.auth.apiFetch).toHaveBeenCalledWith(`/v1/conversations/${id}/messages`, expect.objectContaining({ method: 'POST', body: { operationId: 'fixture-new-member', content: [{ type: 'text', text: 'everyone' }], mentions: [joined] } }));
});

it.each([
  ['human', false], ['human', true], ['bot', false], ['bot', true],
] as const)('refuses any unavailable explicit %s target before sending (everyone=%s)', async (kind, all) => {
  const target = '00000000-0000-4000-8000-000000000003';
  const available = '00000000-0000-4000-8000-000000000004';
  const original = h.auth.apiFetch.getMockImplementation()!;
  let membership = 'joined';
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    const value = await original(path, options);
    const members = [{ id: target, kind, state: membership, name: 'Ann', ownerActorId: self, ownerName: '', role: 'member', avatar: null },
      { id: available, kind: 'bot', state: 'joined', name: 'Available', ownerActorId: self, ownerName: '', role: 'member', avatar: null }];
    if (path.endsWith('/members')) return [...value, ...members.filter(member => member.state !== 'missing')];
    return path.endsWith('/snapshot') ? { ...value, members: [...value.members, ...members] } : value;
  });
  showChat = true; await render();
  for (membership of ['left', 'removed', 'banned', 'invited', 'missing']) {
    for (const botIds of [[target], [available, target]]) {
      await act(async () => {
        await send({ text: '@Ann hello', clientId: 'fixture-stale-target', mentions: { all, botIds } });
        expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'failed', error: 'MENTION_UNAVAILABLE' });
        await mobileDurableOutbox.remove(mobileDurableOutbox.getSnapshot()[0]);
      });
      expect(chat.online).toBe(true);
      expect(chat.state.kind).toBe('ready');
      expect(h.auth.apiFetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
    }
  }
  await act(async () => {
    await send({ text: '@Available hello', clientId: 'fixture-reselected', mentions: { all, botIds: [available] } });
  });
  expect(h.auth.apiFetch).toHaveBeenCalledWith(`/v1/conversations/${id}/messages`, expect.objectContaining({
    method: 'POST', body: { operationId: 'fixture-reselected', content: [{ type: 'text', text: '@Available hello' }], mentions: [available] },
  }));
});

it('keeps REST sending available after the group WebSocket disconnects', async () => {
  vi.useFakeTimers();
  const sockets: any[] = [];
  vi.stubGlobal('WebSocket', class {
    readyState = 1; onclose?: Function;
    constructor() { sockets.push(this); }
    close() { this.onclose?.({}); }
  });
  showChat = true; await render();
  expect(chat.online).toBe(true);
  await act(async () => { sockets[0].close(); });
  expect(chat.online).toBe(true);
  await act(async () => { await send({ text: 'REST works', clientId: 'fixture-ws-offline', mentions: { all: false, botIds: [] } }); });
  expect(h.auth.apiFetch).toHaveBeenCalledWith(`/v1/conversations/${id}/messages`, expect.objectContaining({ method: 'POST' }));
  h.auth.apiFetch.mockRejectedValue(new Error('REST offline'));
  await act(async () => { chat.reload(); });
  expect(chat.online).toBe(false);
});

it.each([403, 404])('clears revoked access immediately when a send returns %s', async (status) => {
  showChat = true; await render();
  expect(chat.state.kind).toBe('ready');
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages')) throw Object.assign(new Error('NOT_MEMBER'), { status });
    return original(path, options);
  });
  await act(async () => {
    await send({ text: 'fixture', clientId: 'fixture-revoked', mentions: { all: false, botIds: [] } });
    expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'failed', suspended: true });
  });
  expect(chat.state.kind).toBe('missing');
  expect(chat.online).toBe(false);
  await expect(send({ text: 'again', clientId: 'fixture-no-page', mentions: { all: false, botIds: [] } })).rejects.toThrow('CHAT_READ_FAILED');
});
it.each([403, 404])('clears revoked access and cached room media when attachment authorization returns %s', async (status) => {
  showChat = true; await render();
  const { setCachedServerMedia, peekCachedServerMedia, chatServerMediaRoomEpoch } = await import('@/chat/chatServerMediaCache');
  setCachedServerMedia('owner:1', id, {
    id: self, name: 'photo.png', category: 'image', mimeType: 'image/png', size: 10,
    url: 'https://cdn.example.invalid/photo.png?sig=1', path: null,
  });
  const epochBefore = chatServerMediaRoomEpoch(id);
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.includes('/media/')) throw Object.assign(new Error('NOT_MEMBER'), { status });
    return original(path, options);
  });
  await act(async () => { await expect(chat.media!(self)).rejects.toMatchObject({ status }); });
  expect(chat.state.kind).toBe('missing');
  expect(chat.online).toBe(false);
  expect(peekCachedServerMedia('owner:1', id, self)).toBeNull();
  expect(chatServerMediaRoomEpoch(id)).toBeGreaterThan(epochBefore);
});
it('keeps authorized history when only the attachment is missing', async () => {
  showChat = true; await render();
  h.auth.apiFetch.mockRejectedValue(Object.assign(new Error('MEDIA_NOT_FOUND'), { status: 404, code: 'MEDIA_NOT_FOUND' }));
  await act(async () => { await expect(chat.media!(self)).rejects.toMatchObject({ code: 'MEDIA_NOT_FOUND' }); });
  expect(chat.state.kind).toBe('ready'); expect(chat.online).toBe(true);
});
it('clears access on everyone member-read rejection and ignores an older authorized history reply', async () => {
  showChat = true; await render();
  const original = h.auth.apiFetch.getMockImplementation()!;
  let finish!: () => void;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/members')) throw Object.assign(new Error('NOT_MEMBER'), { status: 403 });
    const value = await original(path, options);
    if (path.startsWith('/v1/changes?')) await new Promise<void>(resolve => { finish = resolve; });
    return value;
  });
  await act(async () => { chat.reload(); });
  await act(async () => {
    await send({ text: 'everyone', clientId: 'fixture-member-rejected', mentions: { all: true, botIds: [] } });
    expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'failed', suspended: true });
  });
  expect(chat.state.kind).toBe('missing');
  expect(h.auth.apiFetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
  await act(async () => { finish(); });
  expect(chat.state.kind).toBe('missing');
  h.auth.apiFetch.mockImplementation(original);
  await act(async () => { chat.reload(); });
  expect(chat.state.kind).toBe('ready');
});
it('deduplicates computer copies before the server roster discovers a new group', async () => {
  h.auth.accountGeneration++;
  h.targets = ['mac', 'pc'].map(deviceId => ({ deviceId, deviceName: deviceId }));
  h.legacy.isOnline.mockReturnValue(true);
  h.legacy.items = h.targets.map(host => ({ key: host.deviceId, host, item: {
    ref: { collectionId: 'bot-groups', kind: 'bot-group', id }, revision: '1', display: { title: 'Discussion' }, links: [],
  } }));
  const original = h.auth.apiFetch.getMockImplementation()!;
  let finish!: (rooms: typeof room[]) => void;
  const pending = new Promise<typeof room[]>(resolve => { finish = resolve; });
  h.auth.apiFetch.mockImplementation((path, options) => path.startsWith('/v1/conversations?') ? pending : original(path, options));
  await render();
  expect(roster.items.map(row => row.item.ref.id)).toEqual([id]);
  expect(roster.items[0].host.deviceId).toBe('mac');
  await act(async () => { finish([room]); });
  expect(roster.items.map(row => row.item.ref.id)).toEqual([id]);
  expect(roster.items[0].host.deviceId).toBe('');
});

it('deduplicates server copies from multiple computers while retaining a local legacy group', async () => {
  h.legacy.items = ['mac', 'pc'].map(deviceId => ({ key: deviceId, host: { deviceId, deviceName: deviceId }, item: { ref: { collectionId: 'bot-groups', kind: 'bot-group', id }, revision: '1', display: { title: 'Discussion' }, links: [{ rel: 'assistant-session', target: { kind: 'session', sessionId: 'assistant' } }] } }));
  h.legacy.isOnline.mockReturnValue(true);
  h.targets = ['mac', 'pc'].map(deviceId => ({ deviceId, deviceName: deviceId }));
  h.legacy.items.push({ ...h.legacy.items[0], key: 'local', item: { ...h.legacy.items[0].item, ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'old-local-group' } } });
  await render(); expect(roster.items.map(row => row.item.ref.id)).toEqual([id, 'old-local-group']);
  expect(roster.items[0].host.deviceId).toBe('');
  expect(roster.items[0].item.links.filter(link => link.rel === 'assistant-session').map(link => link.target)).toEqual([
    { kind: 'session', sessionId: 'mac::assistant' },
    { kind: 'session', sessionId: 'pc::assistant' },
  ]);
  h.auth.apiFetch.mockImplementation(async path => path === '/v1/me' ? { actor: { id: self, kind: 'human' } } : []);
  await act(async () => { await roster.refresh(); });
  expect(roster.items.map(row => row.item.ref.id)).toEqual(['old-local-group']);
});
it.each(['list', 'snapshot'] as const)('keeps an archived %s out on cold load, refresh and foreground, including old computer copies', async source => {
  const allowed = h.auth.apiFetch.getMockImplementation()!;
  const legacyHost = { deviceId: 'old-computer', deviceName: 'Old' };
  h.targets = [legacyHost]; h.legacy.isOnline.mockReturnValue(true);
  h.legacy.items = [{ host: legacyHost, item: { ref: { id, kind: 'bot-group', collectionId: 'bot-groups' } } }];
  let archived = true;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.startsWith('/v1/conversations?')) return [{ ...room, archived: source === 'list' && archived }];
    const value = await allowed(path, options);
    return path.endsWith('/snapshot') ? { ...value, room: { ...room, archived } } : value;
  });
  await render();
  expect(roster.items).toEqual([]);
  if (source === 'list') expect(h.auth.apiFetch.mock.calls.some(([path]) => path.endsWith('/snapshot'))).toBe(false);
  await act(async () => { await roster.refresh(); });
  await act(async () => h.foreground.forEach(fn => fn('active')));
  expect(roster.items).toEqual([]);
  archived = false;
  await act(async () => { await roster.refresh(); });
  expect(roster.items).toHaveLength(1);
  expect(roster.items[0].host.deviceId).toBe('');
  archived = true;
  await act(async () => { await roster.refresh(); });
  expect(roster.items).toEqual([]);
  h.auth.apiFetch.mockRejectedValue(new Error('offline'));
  await act(async () => { await roster.refresh(); });
  expect(roster.items).toEqual([]);
});
it('clears removed membership, exposes first-read failures and recovers on foreground', async () => {
  showChat = true; h.auth.apiFetch.mockRejectedValue(new Error('offline'));
  await render(); expect(chat.state.kind).toBe('error');
  h.auth.apiFetch.mockImplementation(async path => path === '/v1/me' ? { actor: { id: self, kind: 'human' } } : path.endsWith('/snapshot') ? { room, members: [], messages: [], cursor: '1' } : []);
  await act(async () => h.foreground.forEach(fn => fn('active')));
  expect(chat.state.kind).toBe('ready');
  h.auth.apiFetch.mockRejectedValue(Object.assign(new Error('NOT_MEMBER'), { status: 403 }));
  await act(async () => { chat.reload(); }); expect(chat.state.kind).toBe('missing');
});
it('ignores an old account response after switching accounts', async () => {
  let finish!: (value: unknown) => void;
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation((path, options) => path.startsWith('/v1/conversations?') ? new Promise(resolve => { finish = resolve; }) : original(path, options));
  await render(); h.auth.user.id = 'other'; h.auth.accountGeneration++; h.auth.apiFetch.mockResolvedValue([]); await render();
  await act(async () => finish([room])); expect(roster.items).toEqual([]);
});


it('does not restore unverified computer cache rows on a cold offline mount', async () => {
  h.targets = [{ deviceId: 'mac', deviceName: 'Mac' }];
  h.legacy.items = [{ key: 'cached', host: h.targets[0], item: { ref: { collectionId: 'bot-groups', kind: 'bot-group', id }, revision: '1', display: { title: 'Removed' }, links: [] } }];
  h.auth.apiFetch.mockImplementation(async path => path === '/v1/me' ? { actor: { id: self, kind: 'human' } } : []);
  await render(); expect(roster.items).toEqual([]);
});


it('rebuilds realtime after membership returns while the same group page remains open', async () => {
  vi.useFakeTimers();
  const sockets: any[] = [];
  vi.stubGlobal('WebSocket', class {
    readyState = 1; onopen?: Function; onmessage?: Function; onclose?: Function; onerror?: Function;
    send = vi.fn();
    constructor() { sockets.push(this); }
    close() { this.onclose?.({}); }
  });
  const receive = async (socket: any, value: unknown) => {
    await act(async () => { socket.onmessage({ data: JSON.stringify(value) }); });
  };
  showChat = true; await render();
  await receive(sockets[0], { type: 'ready', actorId: self });
  const allowed = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockRejectedValue(Object.assign(new Error('NOT_MEMBER'), { status: 403 }));
  await receive(sockets[0], { type: 'scope_error', scope: `conversation:${id}`, error: { code: 'NOT_MEMBER' } });
  expect(chat.state.kind).toBe('missing');
  h.auth.apiFetch.mockImplementation(allowed);
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(sockets).toHaveLength(2);
  await receive(sockets[1], { type: 'ready', actorId: self });
  expect(sockets[1].send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
  const previous = h.auth.apiFetch.mock.calls.length;
  await receive(sockets[1], { type: 'changes', scope: `conversation:${id}`, cursor: '2', changes: [] });
  expect(h.auth.apiFetch.mock.calls.length).toBeGreaterThan(previous);
  expect(chat.state.kind).toBe('ready');
});

it('exposes an actor-scope personal hide to the current screen and clears it after an account switch', async () => {
  vi.useFakeTimers();
  h.auth.accountGeneration = 105;
  const sockets: any[] = [];
  vi.stubGlobal('WebSocket', class {
    readyState = 1; onopen?: Function; onmessage?: Function; onclose?: Function; onerror?: Function;
    send = vi.fn();
    constructor() { sockets.push(this); }
    close() { this.onclose?.({}); }
  });
  const allowed = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
    if (path.startsWith('/v1/conversation-list-state?')) return [];
    if (path.startsWith('/v1/changes?scope=actor:')) return { head: '10' };
    return allowed(path, options);
  });
  showChat = true; await render();
  await act(async () => { sockets[0].onmessage({ data: JSON.stringify({ type: 'ready', actorId: self }) }); });
  expect(chat.listHidden).toBe(false);
  await act(async () => { sockets[0].onmessage({ data: JSON.stringify({ type: 'changes', scope: `actor:${self}`, cursor: '11', changes: [
    { type: 'conversation.list.changed', data: { conversationId: id, hidden: true, revision: 1 } },
  ] }) }); });
  expect(chat.state.kind).toBe('missing');
  expect(chat.listHidden).toBe(true);
  const { chatServerMediaRoomEpoch } = await import('@/chat/chatServerMediaCache');
  const hiddenEpoch = chatServerMediaRoomEpoch(id);
  await act(async () => { sockets[0].onmessage({ data: JSON.stringify({ type: 'changes', scope: `actor:${self}`, cursor: '12', changes: [
    { type: 'conversation.list.changed', data: { conversationId: '00000000-0000-4000-8000-000000000003', hidden: false, revision: 2 } },
  ] }) }); });
  expect(chatServerMediaRoomEpoch(id)).toBe(hiddenEpoch);
  expect(h.auth.apiFetch.mock.calls.some(([path, options]) => path.endsWith('/list-state') && options.method === 'POST')).toBe(false);
  h.auth.accountGeneration++;
  await render();
  expect(chat.listHidden).toBe(false);
});

it('supports direct leave, then personal removal independently without a readable snapshot', async () => {
  h.auth.accountGeneration = 101;
  const allowed = h.auth.apiFetch.getMockImplementation()!;
  let left = false;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    options.assertCurrent();
    if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { groupLifecycleVersion: 1, conversationListStateVersion: 1 } };
    if (path.startsWith('/v1/conversation-list-state?')) return [];
    if (path.endsWith('/members') && options.method === 'POST') { left = true; return { revision: 2 }; }
    if (path.endsWith('/list-state')) return { conversationId: id, hidden: true, revision: 1 };
    if (left && path.endsWith('/snapshot')) throw Object.assign(new Error('NOT_MEMBER'), { status: 403 });
    return allowed(path, options);
  });
  showChat = true; await render();
  expect(chat.state.kind).toBe('ready');
  expect(chat.state.kind === 'ready' && chat.state.group.supportsListRemoval).toBe(true);
  await act(async () => { await chat.act('leave'); });
  expect(chat.state.kind).toBe('missing');
  h.auth.apiFetch.mockClear();
  await act(async () => { await chat.act('hide'); });
  expect(h.auth.apiFetch.mock.calls.some(([path]) => path.endsWith('/snapshot'))).toBe(false);
  expect(h.auth.apiFetch.mock.calls.some(([path]) => path.endsWith('/list-state'))).toBe(true);
});
it('keeps a hidden room out of the roster even if an old server list and computer cache contain it', async () => {
  h.auth.accountGeneration = 102;
  const allowed = h.auth.apiFetch.getMockImplementation()!;
  const legacyHost = { deviceId: 'old-computer', deviceName: 'Old' };
  h.targets = [legacyHost]; h.legacy.isOnline.mockReturnValue(true);
  h.legacy.items = [{ host: legacyHost, item: { ref: { id, kind: 'bot-group', collectionId: 'bot-groups' } } }];
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
    if (path.startsWith('/v1/conversation-list-state?')) return [{ conversationId: id, hidden: true, revision: 4 }];
    return allowed(path, options);
  });
  await render();
  expect(roster.items).toEqual([]);
  expect(h.auth.apiFetch.mock.calls.some(([path]) => path.endsWith('/snapshot'))).toBe(false);
  expect(roster.error).toBeNull();
  await act(async () => { await roster.refresh(); });
  await act(async () => h.foreground.forEach(fn => fn('active')));
  expect(roster.items).toEqual([]);
});

it('merges a computer-confirmed personal removal without requiring direct server access or trusting stale room data', async () => {
  h.auth.accountGeneration = 103;
  h.link.status = 'online';
  h.link.subscribe.mockResolvedValue(undefined); h.link.unsubscribe.mockResolvedValue(undefined);
  h.link.getPresenceAvailability = () => true;
  h.auth.apiFetch.mockRejectedValue(new Error('Offline direct endpoint'));
  const target = { deviceId: 'computer', deviceName: 'Computer' };
  const resource = { ref: { id, collectionId: 'bot-groups', kind: 'bot-group' }, revision: '1', display: { title: 'Fixture' }, links: [],
    blocks: [{ id: 'chat', primitive: 'bot-group-chat', fallbackMarkdown: '', data: { id, name: 'Fixture', serverBacked: true,
      supportsListRemoval: true, members: [], messages: [], plans: [], round: { status: 'idle', speakers: [], canContinue: false } } }] };
  h.link.invoke.mockImplementation(async (_id, channel) => channel === 'maker:remote-resources:get' ? resource
    : { effects: [], result: { listState: { conversationId: id, hidden: true, revision: 7 } } });
  function RemoteProbe() { chat = useBotGroupChat(target, id); return null; }
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(RemoteProbe)));
  expect(chat.state.kind).toBe('ready');
  await act(async () => { await chat.act('hide'); });
  expect(chat.state.kind).toBe('missing');
  expect(h.auth.apiFetch).not.toHaveBeenCalled();
  expect(h.link.invoke.mock.calls.find(call => call[1] === 'maker:remote-resources:invoke')?.[2][0]).toMatchObject({ actionId: 'hide', resourceRef: { id } });
  await act(async () => root!.unmount()); root = undefined;
  h.targets = [target]; h.legacy.isOnline.mockReturnValue(true);
  h.legacy.items = [{ host: target, item: { ref: { id, kind: 'bot-group', collectionId: 'bot-groups' } } }];
  await render();
  expect(roster.items).toEqual([]);
  h.link.status = 'offline'; h.link.getPresenceAvailability = () => false;
});

it('restores group summaries and member avatars before HTTP, retains them offline, and replaces them authoritatively', async () => {
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    const value = await original(path, options);
    return path.endsWith('/snapshot') ? { ...value, members: [{ ...value.members[0], avatar: 'https://avatars.example.invalid/member.png' }], messages: [
      { id: 'message', seq: '8', authorId: 'other', author: { kind: 'human', name: 'Other' }, content: [{ type: 'text', text: 'Last discussion' }], createdAt: '2026-10-09', deleted: false, threadRootId: null },
    ] } : value;
  });
  await render();
  const saved = h.disk.get('cindy.remoteResources.v1.owner')!;
  act(() => root!.unmount()); root = undefined;
  await clearRemoteResourceCache(); h.disk.set('cindy.remoteResources.v1.owner', saved);
  h.auth.accountGeneration++;
  let reject!: (error: Error) => void;
  h.auth.apiFetch.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
  await render();
  expect(roster.items).toMatchObject([{ key: `chat:${id}`, item: { display: { preview: 'Last discussion' } }, groupMembers: [{ avatarUrl: 'https://avatars.example.invalid/member.png' }], lastReplySequence: '8' }]);
  await act(async () => reject(new Error('offline')));
  expect(roster.items[0].item.display.preview).toBe('Last discussion');
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/snapshot')) throw new Error('timeout');
    return original(path, options);
  });
  const links = roster.items[0].item.links;
  expect(links).not.toEqual([]);
  await act(async () => roster.refresh());
  expect(roster.items[0].item.display.preview).toBe('Last discussion');
  expect(roster.items[0].item.links).toEqual(links);
  expect((await readCachedChatRoster('owner', 'global'))?.items[0].item.links).toEqual(links);
  h.auth.apiFetch.mockImplementation(async (path, options) => path.startsWith('/v1/conversations?') ? [] : original(path, options));
  await act(async () => roster.refresh());
  expect(roster.items).toEqual([]);
  expect(await readCachedChatRoster('owner', 'global')).toEqual({ items: [], ids: [id] });
});
it('does not project a cached server group into another account or realm', async () => {
  await render();
  expect((await readCachedChatRoster('owner', 'global'))?.items).toHaveLength(1);
  expect(await readCachedChatRoster('owner', 'cn')).toBeNull();
  h.auth.user.id = 'other'; h.auth.accountGeneration++;
  h.auth.apiFetch.mockRejectedValue(new Error('offline'));
  await render();
  expect(roster.items).toEqual([]);
});

it('removes a saved roster row when opening the group confirms revoked membership', async () => {
  await render();
  expect((await readCachedChatRoster('owner', 'global'))?.items).toHaveLength(1);
  h.auth.apiFetch.mockRejectedValue(Object.assign(new Error('NOT_MEMBER'), { status: 403 }));
  showChat = true; await render();
  expect(chat.state.kind).toBe('missing');
  expect((await readCachedChatRoster('owner', 'global'))?.items).toEqual([]);
  act(() => root!.unmount()); root = undefined; showChat = false;
  h.auth.apiFetch.mockRejectedValue(new Error('offline'));
  await render();
  expect(roster.items).toEqual([]);
});

it.each(['missing', 'empty', 'read-error'] as const)('keeps initial loading correct with %s cache', async mode => {
  if (mode === 'empty') h.disk.set('cindy.remoteResources.v1.owner', JSON.stringify({ chatRosters: { global: { items: [], ids: [] } } }));
  if (mode === 'read-error') {
    const { default: storage } = await import('@react-native-async-storage/async-storage');
    vi.mocked(storage.getItem).mockRejectedValueOnce(new Error('read failed'));
  }
  const original = h.auth.apiFetch.getMockImplementation()!;
  let finish!: (rooms: typeof room[]) => void;
  h.auth.apiFetch.mockImplementation((path, options) => path.startsWith('/v1/conversations?')
    ? new Promise(resolve => { finish = resolve; }) : original(path, options));
  await render();
  expect(roster.items).toEqual([]);
  expect(roster.loading).toBe(mode !== 'empty');
  await act(async () => finish([]));
  expect(roster.loading).toBe(false);
});

it.each([
  { withMedia: false, topic: false }, { withMedia: true, topic: false }, { withMedia: true, topic: true },
])('persists the exact uncertain send across restart and never rebuilds its recipients (media=$withMedia topic=$topic)', async ({ withMedia, topic }) => {
  const storage = { getAllKeys: async () => [...h.disk.keys()], getItem: async (key: string) => h.disk.get(key) ?? null,
    setItem: async (key: string, value: string) => { h.disk.set(key, value); }, removeItem: async (key: string) => { h.disk.delete(key); } };
  const account = getMobileAuthOwner().accountKey;
  let store = createDurableOutbox(storage); await store.activate(account);
  const attachments = withMedia ? [{ id, name: 'report.pdf', path: '', ext: 'pdf', size: 42, mimeType: 'application/pdf', category: 'file' as const }] : [];
  await enqueueChatMessage(store, account, id, { clientId: 'lost-response', text: 'saved offline', mentions: { all: true, botIds: [] }, attachments,
    ...(topic ? { threadRootId: self } : {}) }, 1);
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'queued', item: { text: 'saved offline' } });
  const posted: unknown[] = [];
  let memberReads = 0;
  const client = createChatServerClient(async <T,>(path: string, method?: string, body?: unknown): Promise<T> => {
    if (path === '/me') return { actor: { id: self, kind: 'human' } } as T;
    if (path.endsWith('/members')) { memberReads++; return [{ id: self, kind: 'human', state: 'joined' }, { id, kind: 'human', state: 'joined' }] as T; }
    if (method === 'POST') { posted.push(body); if (posted.length === 1) throw new Error('response lost'); return { id: self } as T; }
    throw new Error('Unexpected request');
  });
  const delivery = () => createChatOutboxDelivery({ store, client, current: () => true, canRun: () => true, accessLost: async () => {} });
  await delivery().run();
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'queued', enqueueStarted: true, chat: { body: { operationId: 'lost-response', mentions: [id] } } });
  expect(posted[0]).toMatchObject({ content: [{ type: 'text', text: 'saved offline' }, ...(withMedia ? [{ type: 'media', mediaId: id, caption: 'report.pdf' }] : [])] });
  expect((posted[0] as { threadRootId?: string }).threadRootId).toBe(topic ? self : undefined);
  store = createDurableOutbox(storage); await store.activate(account);
  expect(store.getSnapshot()[0].chat?.input.attachments).toEqual(attachments);
  await delivery().run();
  expect(posted).toHaveLength(2); expect(posted[1]).toEqual(posted[0]); expect(memberReads).toBe(1);
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'confirming', chat: { messageId: self } });
  await store.activate('other-account'); expect(store.getSnapshot()).toEqual([]);
});

it.each(['identity', 'list', 'post', 'enqueue', 'history'])('drains the mounted outbox with a held %s request', async stage => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  h.auth.accountGeneration = 20 + ['identity', 'list', 'post', 'enqueue', 'history'].indexOf(stage);
  const account = getMobileAuthOwner().accountKey;
  const enqueue = (clientId: string) => enqueueChatMessage(mobileDurableOutbox, account, id,
    { clientId, text: clientId, mentions: { all: false, botIds: [] } }, 0);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const original = h.auth.apiFetch.getMockImplementation()!;
  const committed = new Map<string, unknown>();
  const attempts: { operationId: string }[] = [];
  let paused = false;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    const post = options.method === 'POST' && path.endsWith('/messages');
    if (post) {
      const body = options.body;
      attempts.push(body);
      committed.set(body.operationId, body);
    }
    if (!paused && (stage === 'identity' && path === '/v1/me'
      || stage === 'list' && path.includes('/conversation-list-state?')
      || stage === 'history' && path.endsWith('/snapshot')
      || (stage === 'enqueue' || stage === 'post') && post)) {
      paused = true;
      await held;
      if (stage === 'list') return [{ conversationId: id, revision: 100, hidden: true }];
      if (stage === 'post') throw new Error('lost response');
    }
    if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
    if (path.includes('/conversation-list-state?') || path.includes('/actors')) return [];
    return original(path, options);
  });
  await enqueue('first');
  if (stage === 'post') await enqueue('second');
  if (stage === 'history') {
    const first = mobileDurableOutbox.getSnapshot()[0];
    await mobileDurableOutbox.update(first, { state: 'confirming', chat: { ...first.chat!, messageId: self } });
  }
  function Bridge() { useChatOutboxDelivery(account); return null; }
  try {
    await render(Bridge);
    expect(paused).toBe(true);
    if (stage !== 'post') await act(async () => { await enqueue('second'); });
    if (stage === 'enqueue') release();
    else if (stage !== 'history') {
      for (const state of ['background', 'active']) {
        h.appState = state;
        await act(async () => h.foreground.forEach(fn => fn(state)));
      }
    }
    await act(async () => {});
    const expected = stage === 'history' ? ['second'] : ['first', 'second'];
    expect([...committed.keys()]).toEqual(expected);
    if (stage === 'post') {
      expect(attempts.map(body => body.operationId)).toEqual(['first', 'first', 'second']);
      expect(attempts[1]).toEqual(attempts[0]);
    }
    await act(async () => release());
    expect(attempts).toHaveLength(expected.length + Number(stage === 'post'));
    expect(mobileDurableOutbox.getSnapshot().every(row => !!row.chat?.messageId)).toBe(true);
    if (stage === 'list') {
      await act(async () => { await enqueue('after-stale-list'); });
      expect(attempts.at(-1)?.operationId).toBe('after-stale-list');
    }
  } finally {
    h.appState = 'active';
    await act(async () => release());
  }
});

it('does not retry a rate-limited POST when a later room settles during delivery', async () => {
  const store = mobileDurableOutbox;
  const account = store.getAccountId();
  const otherRoom = '00000000-0000-4000-8000-000000000003';
  const enqueue = (roomId: string, clientId: string) => enqueueChatMessage(store, account, roomId,
    { clientId, text: clientId, mentions: { all: false, botIds: [] } }, 0);
  await enqueue(id, 'rate-limited');
  await enqueue(otherRoom, 'already-posted');
  const saved = store.getSnapshot().find(row => row.item.clientId === 'already-posted')!;
  const confirmed = await store.update(saved, { state: 'confirming', chat: { ...saved.chat!, messageId: self } });
  let attempts = 0;
  const client = createChatServerClient(async <T,>(path: string, method?: string): Promise<T> => {
    if (path === '/me') return { actor: { id: self, kind: 'human' } } as T;
    if (method === 'POST') {
      if (++attempts === 1) await store.remove(confirmed);
      throw Object.assign(new Error('rate limited'), { status: 429 });
    }
    throw new Error('Unexpected request');
  });
  const runner = createChatOutboxDelivery({ store, client, current: () => true, canRun: () => true, accessLost: async () => {} });
  await runner.send(false);
  expect(attempts).toBe(1);
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'queued', enqueueStarted: true });
  await runner.send(false);
  expect(attempts).toBe(2);
});

it.each([
  ['INVALID_PARAMS', 400, true, 'group'], ['INVALID_ATTACHMENT', 400, true, 'group'], ['ATTACHMENT_TOO_LARGE', 413, true, 'group'],
  ['SLOWMODE_LIMITED', 429, false, 'group'], ['PERMISSION_DENIED', 403, false, 'group'], ['SERVICE_ERROR', 503, false, 'group'],
  ['INVALID_PARAMS', 400, false, 'direct'], ['INVALID_PARAMS', 400, false, 'uncertain'],
] as const)('only releases a prepared attachment head after a definitive content rejection (%s %s %s %s)', async (code, status, released, scenario) => {
  const storage = { getAllKeys: async () => [...h.disk.keys()], getItem: async (key: string) => h.disk.get(key) ?? null,
    setItem: async (key: string, value: string) => { h.disk.set(key, value); }, removeItem: async (key: string) => { h.disk.delete(key); } };
  const account = getMobileAuthOwner().accountKey;
  let store = createDurableOutbox(storage); await store.activate(account);
  const attachments = [{ id, name: 'report.pdf', path: '', ext: 'pdf', size: 42, mimeType: 'application/pdf', category: 'file' as const }];
  const enqueue = (clientId: string) => enqueueChatMessage(store, account, id, { clientId, text: clientId,
    mentions: { all: false, botIds: [] }, ...(scenario === 'direct' ? { conversationKind: 'direct' as const } : {}),
    ...(clientId === 'head' ? { attachments } : {}) }, 0);
  await enqueue('head'); await enqueue('next');
  const posted: string[] = [];
  const client = createChatServerClient(async <T,>(path: string, method?: string, body?: unknown): Promise<T> => {
    if (path === '/me') return { actor: { id: self, kind: 'human' } } as T;
    if (method !== 'POST') throw new Error('Unexpected ' + path);
    const { operationId } = body as { operationId: string };
    posted.push(operationId);
    if (scenario === 'uncertain' && posted.length === 1) throw new Error('response lost');
    if (operationId === 'head') throw new ApiError(code, status, 'refused');
    return { id: self } as T;
  });
  const deliver = () => createChatOutboxDelivery({ store, client, current: () => true, canRun: () => true, accessLost: async () => {} }).run();
  await deliver();
  if (scenario === 'uncertain') {
    await deliver();
    expect(posted).toEqual(['head', 'head']);
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: true });
    return;
  }
  expect(posted).toEqual(released ? ['head', 'next'] : ['head']);
  if (!released) return;
  store = createDurableOutbox(storage); await store.activate(account);
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: false, chat: { input: { attachments } } });
  await enqueue('later'); await deliver();
  expect(posted).toEqual(['head', 'next', 'later']);
});

it.each([false, true])('keeps a conflicted attachment head blocking the room after a later content rejection (reload: %s)', async reload => {
  showChat = true; await render();
  const original = h.auth.apiFetch.getMockImplementation()!;
  const posts: { operationId: string }[] = [];
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && options?.method === 'POST') {
      posts.push(options.body);
      if (posts.length === 1) throw new ApiError('OPERATION_CONFLICT', 409, 'conflict');
      if (options.body.operationId === 'head') throw new ApiError('INVALID_PARAMS', 400, 'refused');
    }
    return original(path, options);
  });
  const account = getMobileAuthOwner().accountKey;
  const attachments = [{ id, name: 'report.pdf', path: '', ext: 'pdf', size: 42, mimeType: 'application/pdf', category: 'file' as const }];
  const enqueue = (clientId: string, withAttachment = false) => enqueueChatMessage(mobileDurableOutbox, account, id,
    { clientId, text: clientId, mentions: { all: false, botIds: [] }, ...(withAttachment ? { attachments } : {}) }, 0);
  const client = createChatServerClient((path, method = 'GET', body) => h.auth.apiFetch(`/v1${path}`, { method, body, baseUrl: 'https://chat.example.invalid', assertCurrent() {} }));
  const deliver = () => createChatOutboxDelivery({ store: mobileDurableOutbox, client, current: () => true, canRun: () => true, accessLost: forgetChatMessages }).send(false);
  await act(async () => { await enqueue('head', true); await enqueue('next'); });
  await act(async () => { await deliver(); });
  expect(posts.map(post => post.operationId)).toEqual(['head']);
  expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: false });
  if (reload) await act(async () => { await mobileDurableOutbox.activate(''); await mobileDurableOutbox.activate(account); });
  await act(async () => { await chat.pendingAction!('head', 'retry'); });
  await act(async () => { await deliver(); });
  expect(posts.map(post => post.operationId)).toEqual(['head', 'head']);
  expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: false, chat: { operationConflict: true } });
  expect(mobileDurableOutbox.getSnapshot()[0]?.chat?.attachmentRejected).toBeUndefined();
  await act(async () => { await chat.pendingAction!('head', 'cancel'); });
  await act(async () => { await deliver(); });
  expect(posts.map(post => post.operationId)).toEqual(['head', 'head', 'next']);
});

it('cancels a conflicted attachment head and sends the next message once', async () => {
  showChat = true; await render();
  const original = h.auth.apiFetch.getMockImplementation()!;
  const posts: { operationId: string }[] = [];
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && options?.method === 'POST') {
      posts.push(options.body);
      if (posts.length === 1) throw new ApiError('OPERATION_CONFLICT', 409, 'conflict');
    }
    return original(path, options);
  });
  const account = getMobileAuthOwner().accountKey;
  const attachments = [{ id, name: 'report.pdf', path: '', ext: 'pdf', size: 42, mimeType: 'application/pdf', category: 'file' as const }];
  const enqueue = (clientId: string, withAttachment = false) => enqueueChatMessage(mobileDurableOutbox, account, id,
    { clientId, text: clientId, mentions: { all: false, botIds: [] }, ...(withAttachment ? { attachments } : {}) }, 0);
  const client = createChatServerClient((path, method = 'GET', body) => h.auth.apiFetch(`/v1${path}`, { method, body, baseUrl: 'https://chat.example.invalid', assertCurrent() {} }));
  const deliver = () => createChatOutboxDelivery({ store: mobileDurableOutbox, client, current: () => true, canRun: () => true, accessLost: forgetChatMessages }).send(false);
  await act(async () => { await enqueue('head', true); await enqueue('next'); });
  await act(async () => { await deliver(); });
  expect(posts.map(post => post.operationId)).toEqual(['head']);
  await act(async () => { await chat.pendingAction!('head', 'cancel'); });
  await act(async () => { await deliver(); });
  expect(posts.map(post => post.operationId)).toEqual(['head', 'next']);
  expect(mobileDurableOutbox.getSnapshot().some(row => row.item.clientId === 'head')).toBe(false);
});

it.each([false, true])('cancels a queued chat image during upload persistence without posting or restoring it (unmount: %s)', async unmount => {
  showChat = true;
  await render();
  const account = getMobileAuthOwner().accountKey;
  const clientId = 'cancel-image';
  const file = { name: 'photo.jpg', mimeType: 'image/jpeg', size: 42 };
  await act(async () => {
    await enqueueChatMessage(mobileDurableOutbox, account, id, {
      clientId, text: '', mentions: { all: false, botIds: [] },
    }, 0, undefined, undefined, {
      item: buildOutboxItem({ clientId, sessionId: id, text: '', permissionModeAtSend: 'default', readyAttachments: [],
        claimedUploads: [{ localId: 'picked', failed: false, kind: 'image', name: file.name }] }),
      uploads: [{ ...file, slot: 0, fileName: 'slot-0.jpg', kind: 'image' }],
    });
  });
  expect(chat.pending?.[0]).toMatchObject({ state: 'queued', enqueueStarted: false });
  const { default: storage } = await import('@react-native-async-storage/async-storage');
  let cancellation: Promise<unknown> | undefined;
  vi.mocked(storage.setItem).mockImplementationOnce(async (key, value) => {
    if (JSON.parse(value).item?.attachmentSlots[0]) {
      cancellation = chat.pendingAction!(clientId, 'cancel').catch(error => error);
      if (unmount) { root!.unmount(); root = undefined; }
    }
    h.disk.set(key, value);
  });
  const client = createChatServerClient((path, method = 'GET', body) => h.auth.apiFetch(`/v1${path}`, { method, body, assertCurrent() {} }));
  const runner = createChatOutboxDelivery({ store: mobileDurableOutbox, client, current: () => true,
    canRun: () => true, accessLost: forgetChatMessages,
    upload: async () => ({ ...file, id: self, ext: '.jpg', category: 'image', path: '' }) });
  await act(async () => {
    await runner.send(false);
    expect(cancellation).toBeDefined();
    expect.soft(await cancellation).toBeUndefined();
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(account);
    await runner.send(true);
  });
  expect.soft(h.auth.apiFetch.mock.calls.filter(([path, options]) => path.endsWith('/messages') && options?.method === 'POST')).toHaveLength(0);
  expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
});

it.each([400, 403])('can cancel a definitely refused %s send after reload and unblock the next message', async status => {
  showChat = true; await render();
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && options?.method === 'POST') throw Object.assign(new Error('Rejected'), { status });
    return original(path, options);
  });
  await act(async () => { await send({ text: 'rejected', clientId: 'rejected-first', mentions: { all: false, botIds: [] } }); });
  expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: false });
  h.auth.apiFetch.mockImplementation(original);
  await act(async () => { chat.reload(); });
  const account = getMobileAuthOwner().accountKey;
  await act(async () => { await mobileDurableOutbox.activate(''); await mobileDurableOutbox.activate(account); });
  await act(async () => { await chat.pendingAction!('rejected-first', 'cancel'); });
  expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
  await act(async () => { await send({ text: 'next', clientId: 'after-cancel', mentions: { all: false, botIds: [] } }); });
  expect(h.auth.apiFetch.mock.calls.filter(([path, options]) => path.endsWith('/messages') && options?.method === 'POST'
    && options.body.operationId === 'after-cancel')).toHaveLength(1);
  expect(mobileDurableOutbox.getSnapshot().some(row => row.item.clientId === 'rejected-first')).toBe(false);
});

it('keeps an uncertain send frozen and uncancellable when a later attempt is rejected', async () => {
  showChat = true; await render();
  const original = h.auth.apiFetch.getMockImplementation()!;
  let attempt = 0;
  const posted: unknown[] = [];
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && options?.method === 'POST') {
      posted.push(options.body); attempt++;
      if (attempt === 1) throw new Error('response lost');
      throw Object.assign(new Error('Rejected later'), { status: 400 });
    }
    return original(path, options);
  });
  await act(async () => { await send({ text: 'uncertain', clientId: 'uncertain-first', mentions: { all: false, botIds: [] } }); });
  await act(async () => {
    await expect(chat.pendingAction!('uncertain-first', 'cancel')).rejects.toThrow('MESSAGE_ALREADY_SENDING');
    const client = createChatServerClient((path, method = 'GET', body) => h.auth.apiFetch(`/v1${path}`, { method, body, assertCurrent() {} }));
    await createChatOutboxDelivery({ store: mobileDurableOutbox, client, current: () => true, canRun: () => true, accessLost: forgetChatMessages }).run();
  });
  expect(posted).toHaveLength(2); expect(posted[1]).toEqual(posted[0]);
  expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'failed', enqueueStarted: true });
  await expect(chat.pendingAction!('uncertain-first', 'cancel')).rejects.toThrow('MESSAGE_ALREADY_SENDING');
});

it('locates a blocked room across threads and drains in order only after the original retry gets a receipt', async () => {
  const account = getMobileAuthOwner().accountKey;
  const otherRoom = '00000000-0000-4000-8000-000000000003';
  const original = h.auth.apiFetch.getMockImplementation()!;
  const posts: { operationId: string }[] = [];
  let accepted = false;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith('/messages') && options?.method === 'POST') {
      posts.push(options.body);
      if (posts.length === 1) throw new Error('response lost');
      if (options.body.operationId === 'first' && !accepted) throw Object.assign(new Error('Rejected later'), { status: 400 });
      return { id: `receipt-${options.body.operationId}` };
    }
    return original(path, options);
  });
  const enqueue = (clientId: string, roomId = id, thread?: string) => enqueueChatMessage(mobileDurableOutbox, account, roomId,
    { clientId, text: 'Fixture message', threadRootId: thread, mentions: { all: false, botIds: [] } }, 0);
  const client = createChatServerClient((path, method = 'GET', body) => h.auth.apiFetch(`/v1${path}`, { method, body, assertCurrent() {} }));
  const runner = createChatOutboxDelivery({ store: mobileDurableOutbox, client, current: () => true, canRun: () => true, accessLost: forgetChatMessages });
  await enqueue('first');
  await runner.send(false);
  await enqueue('second');
  await enqueue('reply', id, self);
  await runner.send(false);
  expect(posts).toEqual([posts[0], posts[0]]);
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(account);
  function Mounted() {
    useChatOutboxDelivery(account);
    chat = useBotGroupChat(host, id, threadRootId);
    return null;
  }
  threadRootId = self;
  await render(Mounted);
  expect(chat.pending.map(row => row.item.clientId)).toEqual(['reply']);
  expect(chat.server && chat.pendingBlocker).toEqual({ clientId: 'first', threadRootId: undefined });
  await act(async () => { await enqueue('independent', otherRoom); });
  expect(posts.map(post => post.operationId)).toEqual(['first', 'first', 'independent']);
  threadRootId = undefined;
  await render(Mounted);
  expect(chat.pending.map(row => row.item.clientId)).toEqual(['first', 'second']);
  await act(async () => { await chat.pendingAction!('first', 'retry'); });
  expect(posts[3]).toEqual(posts[0]);
  expect(chat.pending[0]).toMatchObject({ state: 'failed', enqueueStarted: true });
  await expect(chat.pendingAction!('first', 'cancel')).rejects.toThrow('MESSAGE_ALREADY_SENDING');
  accepted = true;
  await act(async () => { await chat.pendingAction!('first', 'retry'); });
  expect(posts[4]).toEqual(posts[0]);
  expect(posts.map(post => post.operationId)).toEqual(['first', 'first', 'independent', 'first', 'first', 'second', 'reply']);
  expect(chat.server && chat.pendingBlocker).toBeUndefined();
  expect(mobileDurableOutbox.getSnapshot().every(row => row.chat?.messageId)).toBe(true);
});


it('keeps main history in memory and on disk when only the thread root is missing', async () => {
  showChat = true; await render();
  expect(peekChatMessages(id)?.page.messages[0]?.id).toBe(self);
  await act(async () => { root!.unmount(); root = undefined; });
  const original = h.auth.apiFetch.getMockImplementation()!;
  const replyId = '00000000-0000-4000-8000-000000000003';
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (path.endsWith(`/messages/${self}`)) throw { status: 404, code: 'MESSAGE_NOT_FOUND' };
    if (path.includes('/messages?') && path.includes(`threadRootId=${self}`)) return [{
      id: replyId, seq: '9007199254740994', authorId: self, author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text: 'Still authorized reply' }], createdAt: '2026-10-09', deleted: false, threadRootId: self,
    }];
    return original(path, options);
  });
  threadRootId = self; await render();
  expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ id: replyId, content: 'Still authorized reply' }] } });
  expect(peekChatMessages(id)?.page.messages[0]?.id).toBe(self);
  expect(peekChatMessages(id, self)?.page.messages.map(message => message.id)).toEqual([replyId]);
  await act(async () => { root!.unmount(); root = undefined; });
  setMobileAuthOwner(null); peekChatMessages(id); setMobileAuthOwner('owner');
  expect((await readChatMessages(id))?.page.messages[0]?.id).toBe(self);
});

it.each([
  { thread: true, status: 403, code: 'MESSAGE_NOT_FOUND' },
  { thread: true, status: 404, code: 'CONVERSATION_NOT_FOUND' },
  { thread: true, status: 404, code: 'OTHER_NOT_FOUND' },
  { thread: false, status: 404, code: 'MESSAGE_NOT_FOUND' },
])('still clears room history for $status/$code outside an exact missing thread root (thread=$thread)', async ({ thread, status, code }) => {
  showChat = true; await render();
  expect(peekChatMessages(id)).not.toBeNull();
  await act(async () => { root!.unmount(); root = undefined; });
  const original = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path, options) => {
    if (thread ? path.endsWith(`/messages/${self}`) : path.startsWith('/v1/changes?')) throw { status, code };
    if (path.includes('/messages?') && path.includes(`threadRootId=${self}`)) return [];
    return original(path, options);
  });
  threadRootId = thread ? self : undefined; await render();
  if (!thread) await act(async () => h.foreground.forEach(fn => fn('active')));
  expect(chat.state.kind).toBe('missing');
  expect(peekChatMessages(id)).toBeNull();
  expect(peekChatMessages(id, self)).toBeNull();
  await act(async () => { root!.unmount(); root = undefined; });
  setMobileAuthOwner(null); peekChatMessages(id); setMobileAuthOwner('owner');
  expect(await readChatMessages(id)).toBeNull();
});

it('restores a failed share after restart, keeps its body, and does not block later replies', async () => {
  const { settleChatOutbox } = await import('@/chat/chatOutbox');
  const storage = { getAllKeys: async () => [...h.disk.keys()], getItem: async (key: string) => h.disk.get(key) ?? null,
    setItem: async (key: string, value: string) => { h.disk.set(key, value); }, removeItem: async (key: string) => { h.disk.delete(key); } };
  const account = getMobileAuthOwner().accountKey;
  let store = createDurableOutbox(storage); await store.activate(account);
  const replyId = '00000000-0000-4000-8000-000000000020';
  const shareId = '00000000-0000-4000-8000-000000000021';
  const bodies: unknown[] = [];
  let fail = true;
  const client = { personalList: { hidden: () => false }, syncListState: async () => {},
    members: async () => [], me: async () => self, actors: async () => [],
    send: vi.fn(async (_room, input, durable) => { await durable.save({ operationId: input.clientId, content: [], mentions: [] }); return { id: replyId }; }),
    shareToMain: vi.fn(async (_room, source, root, durable) => {
      expect(source).toBe(replyId); expect(root).toBe(self);
      const body = durable.body ?? { operationId: `thread-share:${source}`, content: [], mentions: [self] };
      if (!durable.body) await durable.save(body);
      bodies.push(body); if (fail) throw new Error('offline'); return { messageId: shareId, alreadyShared: false };
    }),
    load: async () => ({ snapshot: { room, members: [], messages: [], cursor: '1' }, messages: [], before: null }),
  } as any;
  const runner = () => createChatOutboxDelivery({ store, client, current: () => true, canRun: () => true, accessLost: async () => {} });
  await enqueueChatMessage(store, account, id, { clientId: 'topic-and-main', text: 'reply', threadRootId: self,
    mentions: { all: false, botIds: [] }, alsoSendToMain: true }, 0);
  await runner().run();
  expect(client.shareToMain).not.toHaveBeenCalled();
  await runner().run();
  await settleChatOutbox(store, id, new Set([replyId]));
  expect(store.getSnapshot()[0].chat).toMatchObject({ messageId: replyId, shareToMain: { state: 'failed' } });
  await enqueueChatMessage(store, account, id, { clientId: 'later-reply', text: 'later', threadRootId: self, mentions: { all: false, botIds: [] } }, 1);
  await runner().run();
  expect(client.send).toHaveBeenCalledTimes(2);
  store = createDurableOutbox(storage); await store.activate(account);
  const row = store.getSnapshot().find(row => row.item.clientId === 'topic-and-main')!;
  await store.update(row, { chat: { ...row.chat!, shareToMain: { ...row.chat!.shareToMain!, state: 'pending' } } });
  fail = false;
  await runner().run();
  expect(client.send).toHaveBeenCalledTimes(2);
  expect(bodies[1]).toEqual(bodies[0]);
  expect(store.getSnapshot().find(row => row.item.clientId === 'topic-and-main')?.chat?.shareToMain)
    .toMatchObject({ state: 'sent', messageId: shareId });
});

it.each([false, true])('recovers an off-window share after restart without resending (already shared=%s)', async alreadyShared => {
  const storage = { getAllKeys: async () => [...h.disk.keys()], getItem: async (key: string) => h.disk.get(key) ?? null,
    setItem: async (key: string, value: string) => { h.disk.set(key, value); }, removeItem: async (key: string) => { h.disk.delete(key); } };
  const account = getMobileAuthOwner().accountKey;
  let store = createDurableOutbox(storage); await store.activate(account);
  const replyId = '00000000-0000-4000-8000-000000000041', shareId = '00000000-0000-4000-8000-000000000042';
  const reply = { id: replyId, seq: '41', authorId: self, author: { kind: 'human', name: 'Me' },
    content: [{ type: 'text', text: alreadyShared ? 'Edited after desktop share' : 'Reply' }], createdAt: '2026-10-29', deleted: false, threadRootId: self };
  const shared = { ...reply, id: shareId, seq: '42', threadRootId: null, content: [{ type: 'card', namespace: 'cindy.thread-share', schemaRevision: 1,
    data: { messageId: replyId, threadRootId: self }, fallback: '' }] };
  await enqueueChatMessage(store, account, id, { clientId: 'confirmed-share', text: 'Reply', threadRootId: self,
    mentions: { all: false, botIds: [] }, alsoSendToMain: true }, 0);
  const row = store.getSnapshot()[0];
  await store.update(row, { state: 'confirming', enqueueStarted: true,
    chat: { ...row.chat!, messageId: replyId, shareToMain: alreadyShared ? { state: 'pending' } : { state: 'sent', messageId: shareId } } });
  store = createDurableOutbox(storage); await store.activate(account);
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') {
      if (alreadyShared) throw Object.assign(new Error('OPERATION_CONFLICT'), { code: 'OPERATION_CONFLICT', status: 409 });
      throw new Error('Must not resend');
    }
    if (path === '/me') return { actor: { id: self, kind: 'human' } };
    if (path.endsWith('/snapshot')) return { room, members: [], messages: [], cursor: '200' };
    if (path.includes('/messages?')) return [reply];
    if (path.endsWith(`/messages/${self}`)) return { ...reply, id: self, seq: '1', threadRootId: null };
    if (path.endsWith(`/messages/${replyId}`)) return reply;
    if (path.endsWith(`/messages/${shareId}`)) return shared;
    return [];
  });
  const client = createChatServerClient(request as any);
  const runner = () => createChatOutboxDelivery({ store, client, current: () => true, canRun: () => true, accessLost: async () => {} });
  h.historyWriteFails = !alreadyShared;
  await runner().run();
  expect(store.getSnapshot()).toHaveLength(1);
  expect(store.getSnapshot()[0].chat?.shareToMain).toMatchObject({ state: 'sent', messageId: alreadyShared ? null : shareId });
  const acknowledgedRequests = request.mock.calls.length;
  store = createDurableOutbox(storage); await store.activate(account);
  h.historyWriteFails = false;
  await runner().run();
  if (alreadyShared) {
    expect(store.getSnapshot()[0].chat?.shareToMain).toMatchObject({ state: 'sent', messageId: null });
    expect(request).toHaveBeenCalledTimes(acknowledgedRequests);
  } else expect(store.getSnapshot()).toEqual([]);
  const requests = request.mock.calls.length;
  await runner().run(); expect(request).toHaveBeenCalledTimes(requests);
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(alreadyShared ? 1 : 0);
  setMobileAuthOwner(null); peekChatMessages(id); setMobileAuthOwner('owner');
  const saved = (await readChatMessages(id, self))!.page;
  expect(alreadyShared ? saved.messages : saved.snapshot.messages).toContainEqual(alreadyShared ? reply : shared);
});

describe('mobile slowmode sent scope', () => {
  const postedId = '00000000-0000-4000-8000-000000000030';
  const topicRoom = { ...room, chat_mode: 'topic', slowmode_seconds: 60, topic_post_slowmode_seconds: 30 };
  const members = [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }];

  function topicApi(overrides: (path: string, options: any) => unknown) {
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      const custom = overrides(path, options);
      if (custom !== undefined) return custom;
      if (path.startsWith('/v1/conversations?')) return [topicRoom];
      if (path.endsWith('/snapshot')) return { room: topicRoom, members, messages: [], cursor: '1' };
      return original(path, options);
    });
  }

  async function sendUntitledTopic(clientId: string, overrides: (path: string, options: any) => unknown) {
    topicApi(overrides);
    clearMobileBotGroupSlowmodeCooldown(id);
    let messageCooldown: ReturnType<typeof useMobileBotGroupSlowmodeCooldown> | undefined;
    let topicCooldown: ReturnType<typeof useMobileBotGroupSlowmodeCooldown> | undefined;
    function SlowmodeProbe() {
      roster = useBotGroupRoster(h.targets, !showChat);
      chat = useBotGroupChat(host, showChat ? id : '', threadRootId);
      useEffect(() => { timelineChanges(); }, [chat.state]);
      messageCooldown = useMobileBotGroupSlowmodeCooldown({ groupId: id, scope: 'message', intervalSeconds: 60 });
      topicCooldown = useMobileBotGroupSlowmodeCooldown({ groupId: id, scope: 'topic_post', intervalSeconds: 30 });
      return null;
    }
    showChat = true;
    await render(SlowmodeProbe);
    expect(chat.state.kind).toBe('ready');
    await act(async () => { await send({ text: '无标题的话题', clientId, mentions: { all: false, botIds: [] } }); });
    return {
      message: () => messageCooldown,
      topic: () => topicCooldown,
    };
  }

  it('records an untitled topic post in the topic_post bucket so topic replies are not cooled down', async () => {
    try {
      const cooldown = await sendUntitledTopic('untitled-topic', (path, options) =>
        path.endsWith('/messages') && options?.method === 'POST' ? { id: postedId, seq: '1' } : undefined);
      expect(cooldown.message()).toMatchObject({ active: false, remainingMs: 0 });
      expect(cooldown.topic()?.active).toBe(true);
    } finally {
      await act(async () => { clearMobileBotGroupSlowmodeCooldown(id); });
    }
  });

  it('records a scope-less slowmode rejection for an untitled topic post in the topic_post bucket', async () => {
    const retryAt = Date.now() + 45_000;
    try {
      const cooldown = await sendUntitledTopic('untitled-topic-limited', (path, options) => {
        if (path.endsWith('/messages') && options?.method === 'POST') {
          throw Object.assign(new Error('SLOWMODE_LIMITED'), { status: 429, retryAt, details: {} });
        }
        return undefined;
      });
      expect(cooldown.message()).toMatchObject({ active: false, remainingMs: 0 });
      expect(cooldown.topic()?.active).toBe(true);
      expect(cooldown.topic()?.remainingMs).toBeGreaterThan(40_000);
    } finally {
      await act(async () => { clearMobileBotGroupSlowmodeCooldown(id); });
    }
  });
});

describe('two-stage topic delivery boundaries', () => {
  const reply = '00000000-0000-4000-8000-000000000031';
  const shared = '00000000-0000-4000-8000-000000000032';
  async function setup() {
    const storage = { getAllKeys: async () => [...h.disk.keys()], getItem: async (key: string) => h.disk.get(key) ?? null,
      setItem: async (key: string, value: string) => { h.disk.set(key, value); }, removeItem: async (key: string) => { h.disk.delete(key); } };
    const account = getMobileAuthOwner().accountKey;
    const store = createDurableOutbox(storage); await store.activate(account);
    const client = { personalList: { hidden: () => false }, syncListState: async () => {}, members: async () => [], me: async () => self, actors: async () => [],
      send: vi.fn(async (_room, input, durable) => { await durable.save(durable.body ?? { operationId: input.clientId, content: [], mentions: [] }); return { id: reply }; }),
      shareToMain: vi.fn(async (_room, _reply, _root, durable) => {
        await durable.save(durable.body ?? { operationId: `thread-share:${reply}`, content: [], mentions: [self] });
        return { messageId: shared, alreadyShared: false };
      }), load: async () => ({ snapshot: { room, members: [], messages: [], cursor: '1' }, messages: [], before: null }),
    } as any;
    const accessLost = vi.fn(async () => {});
    const runner = createChatOutboxDelivery({ store, client, current: () => true, canRun: () => true, accessLost });
    await enqueueChatMessage(store, account, id, { clientId: 'both', text: 'reply', threadRootId: self,
      mentions: { all: false, botIds: [] }, alsoSendToMain: true }, 0);
    return { storage, account, store, client, runner, accessLost };
  }
  it('never starts the share from an unknown reply outcome and coalesces duplicate wakeups', async () => {
    const { store, client, runner } = await setup();
    const send = client.send.getMockImplementation();
    client.send.mockImplementationOnce(async (...args: unknown[]) => { await send(...args); throw new Error('lost response'); });
    await Promise.all([runner.run(), runner.run()]);
    expect(client.send).toHaveBeenCalledTimes(1); expect(client.shareToMain).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0].chat?.messageId).toBeUndefined();
    await runner.run(); await Promise.all([runner.run(), runner.run()]);
    expect(client.send).toHaveBeenCalledTimes(2); expect(client.shareToMain).toHaveBeenCalledTimes(1);
    expect(client.send.mock.calls[1][2].body).toEqual(client.send.mock.calls[0][2].body ?? { operationId: 'both', content: [], mentions: [] });
  });
  it('recovers the persisted post body after a process stops before its receipt, and settles only once represented', async () => {
    const { storage, account, store, client, runner } = await setup();
    await runner.run();
    const row = store.getSnapshot()[0];
    const body = { operationId: `thread-share:${reply}`, content: [], mentions: [self] };
    await store.update(row, { chat: { ...row.chat!, shareToMain: { state: 'pending', body } } });
    const restored = createDurableOutbox(storage); await restored.activate(account);
    const resumed = createChatOutboxDelivery({ store: restored, client, current: () => true, canRun: () => true, accessLost: async () => {} });
    await resumed.run();
    expect(client.send).toHaveBeenCalledTimes(1); expect(client.shareToMain.mock.calls[0][3].body).toEqual(body);
    const { settleChatOutbox } = await import('@/chat/chatOutbox');
    await settleChatOutbox(restored, id, new Set([reply])); expect(restored.getSnapshot()).toHaveLength(1);
    await settleChatOutbox(restored, id, new Set([reply]), new Set([reply])); expect(restored.getSnapshot()).toHaveLength(0);
  });
  it.each([
    ['TOPIC_POST_FORBIDDEN', 403, false],
    ['THREAD_SHARE_FORBIDDEN', 403, false],
    ['ALL_HUMANS_MENTION_FORBIDDEN', 403, false],
    ['ALL_BOTS_MENTION_DISABLED', 403, false],
    ['TOPIC_LOCK_FORBIDDEN', 403, false],
    ['TOPIC_RENAME_FORBIDDEN', 403, false],
    ['TOPIC_LOCKED', 403, false],
    ['TOPIC_ROOT_DELETED', 404, false],
    ['QUOTE_UNAVAILABLE', 404, false],
    ['MENTION_UNAVAILABLE', 404, false],
    ['ATTACHMENT_UNAVAILABLE', 404, false],
    ['MEDIA_NOT_FOUND', 404, false],
    ['SHARE_UNAVAILABLE', 404, false],
    ['NOT_MEMBER', 403, true],
    ['CONVERSATION_NOT_FOUND', 403, true],
    ['HTTP_403', 403, true],
    ['HTTP_404', 404, true],
  ] as const)('treats a %s (%i) as losing the room only when membership is gone (%s)', async (code, status, lost) => {
    const { store, client, runner, accessLost } = await setup();
    client.send.mockRejectedValueOnce(new ApiError(code, status, 'refused'));
    await runner.run();
    expect(accessLost).toHaveBeenCalledTimes(lost ? 1 : 0);
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', error: code });
    expect(Boolean(store.getSnapshot()[0].suspended)).toBe(lost);
  });

  it('classifies structured and wrapped SLOWMODE_LIMITED rejections without retry backoff and records cooldown', async () => {
    const retryAt = Date.now() + 30_000;
    const onRetryScheduled = vi.fn();
    let latestCooldown: ReturnType<typeof useMobileBotGroupSlowmodeCooldown> | undefined;
    function CooldownProbe() {
      latestCooldown = useMobileBotGroupSlowmodeCooldown({ groupId: id, scope: 'message', intervalSeconds: 30 });
      return null;
    }
    try {
      await render(CooldownProbe);
      expect(chatErrorCode(new ApiError('SLOWMODE_LIMITED', 429, 'Slowmode active'))).toBe('SLOWMODE_LIMITED');
      expect(chatErrorCode(Object.assign(new Error('Request failed: SLOWMODE_LIMITED'), { status: 429, code: 'HTTP_429' }))).toBe('SLOWMODE_LIMITED');
      expect(chatErrorCode(new ApiError('INVALID_PARAMS', 409, 'Failed with TOPIC_LOCKED'))).toBe('TOPIC_LOCKED');

      const { store, client } = await setup();
      const runner = createChatOutboxDelivery({
        store,
        client: client as never,
        current: () => true,
        canRun: () => true,
        accessLost: async () => {},
        onRetryScheduled,
      });
      client.send.mockRejectedValueOnce(new ApiError('SLOWMODE_LIMITED', 429, 'Slowmode active', { scope: 'message', retryAt }, retryAt));
      await act(async () => {
        await runner.run();
      });
      expect(onRetryScheduled).not.toHaveBeenCalled();
      expect(store.getSnapshot()[0]).toMatchObject({ state: 'failed', error: 'SLOWMODE_LIMITED' });
      expect(latestCooldown?.active).toBe(true);
      expect(latestCooldown?.remainingMs).toBeGreaterThan(20_000);
    } finally {
      await act(async () => { clearMobileBotGroupSlowmodeCooldown(id); });
    }
  });

  it('marks a refused share to the main chat unavailable and keeps sending later messages', async () => {
    const { store, client, runner, accessLost, account } = await setup();
    client.shareToMain.mockRejectedValueOnce(new ApiError('THREAD_SHARE_FORBIDDEN', 403, 'refused'));
    await runner.run(); await runner.run();
    expect(client.shareToMain).toHaveBeenCalledOnce();
    expect(accessLost).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0].chat?.shareToMain).toMatchObject({ state: 'unavailable', error: 'SHARE_UNAVAILABLE' });
    await enqueueChatMessage(store, account, id, { clientId: 'next', text: 'next', mentions: { all: false, botIds: [] } }, 0);
    await runner.run();
    expect(client.send.mock.calls.map((call: unknown[]) => (call[1] as { clientId: string }).clientId)).toEqual(['both', 'next']);
  });

  it('keeps a TOPIC_LOCKED share to the main chat failed and retryable without losing room access', async () => {
    const { store, client, runner, accessLost } = await setup();
    client.shareToMain.mockRejectedValueOnce(new ApiError('TOPIC_LOCKED', 403, 'locked'));
    await runner.run(); await runner.run();
    expect(client.shareToMain).toHaveBeenCalledOnce();
    expect(accessLost).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0].chat?.shareToMain).toMatchObject({ state: 'failed', error: 'THREAD_SHARE_FAILED' });
    expect(store.getSnapshot()[0].suspended).toBeFalsy();
  });

  it('does not adopt a late share receipt into another account', async () => {
    const { store, client, runner } = await setup(); await runner.run();
    client.shareToMain.mockImplementationOnce(async (_room: string, _reply: string, _root: string, durable: any) => {
      await durable.save({ operationId: `thread-share:${reply}`, content: [], mentions: [self] });
      await store.activate('global:other'); return { messageId: shared, alreadyShared: false };
    });
    await runner.run(); expect(store.getSnapshot()).toEqual([]);
    await runner.run(); expect(client.shareToMain).toHaveBeenCalledTimes(1);
  });
  it.each(['MESSAGE_NOT_FOUND', 'CONVERSATION_NOT_FOUND'])('scopes a share receipt lookup rejection: %s', async code => {
    const { store, client, runner, accessLost } = await setup();
    await runner.run();
    const row = store.getSnapshot()[0];
    await store.update(row, { chat: { ...row.chat!, shareToMain: { state: 'sent', messageId: shared } } });
    client.message = vi.fn(async () => { throw Object.assign(new Error(code), { status: 404, code }); });
    await enqueueChatMessage(store, store.getAccountId(), id, { clientId: 'next-draft', text: 'Next',
      mentions: { all: false, botIds: [] } }, 0);
    await runner.run();
    if (code === 'MESSAGE_NOT_FOUND') {
      expect(accessLost).not.toHaveBeenCalled();
      expect(store.getSnapshot()[0].chat?.shareToMain).toMatchObject({ state: 'unavailable', messageId: shared });
      expect(store.getSnapshot().some(record => record.suspended)).toBe(false);
      expect(client.send).toHaveBeenCalledTimes(2);
      expect(peekChatMessages(id)).not.toBeNull();
      await runner.run();
      expect(client.message).toHaveBeenCalledTimes(1);
      expect(client.shareToMain).not.toHaveBeenCalled();
    } else {
      expect(accessLost).toHaveBeenCalledWith(id);
      expect(store.getSnapshot().every(record => record.suspended)).toBe(true);
      expect(client.send).toHaveBeenCalledTimes(1);
    }
  });
  it.each([false, true])('keeps source unavailability local but permanently stops room revocation (room=%s)', async roomLost => {
    const { store, client, runner, accessLost } = await setup(); await runner.run();
    client.shareToMain.mockRejectedValue(roomLost ? Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 403 }) : new Error('SHARE_UNAVAILABLE'));
    await runner.run(); const row = store.getSnapshot()[0];
    if (roomLost) { expect(row.suspended).toBe(true); expect(accessLost).toHaveBeenCalledWith(id); }
    else { expect(row.chat?.shareToMain?.state).toBe('unavailable'); expect(accessLost).not.toHaveBeenCalled(); }
    await runner.run(); expect(client.shareToMain).toHaveBeenCalledTimes(1);
    if (roomLost) {
      await enqueueChatMessage(store, store.getAccountId(), id, { clientId: 'after-rejoin', text: 'Explicit new reply', threadRootId: self,
        mentions: { all: false, botIds: [] } }, 0);
      await runner.run(); expect(client.send).toHaveBeenCalledTimes(2); expect(client.shareToMain).toHaveBeenCalledTimes(1);
    }
  });
});

describe('incremental mobile group sync and 429 resilience', () => {
  function fakeSockets() {
    const opened: Array<{
      readyState: number;
      onmessage: ((event: { data: string }) => void) | null;
      onopen: ((event: unknown) => void) | null;
      onclose: ((event: unknown) => void) | null;
      onerror: ((event: unknown) => void) | null;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    vi.stubGlobal('WebSocket', class {
      readyState = 1; onmessage = null; onopen = null; onclose = null; onerror = null;
      send = vi.fn();
      close = vi.fn(() => { this.readyState = 3; (this.onclose as ((e: unknown) => void) | null)?.({}); });
      constructor() { opened.push(this); }
    });
    const deliver = async (ws: (typeof opened)[number], payload: unknown) => {
      await act(async () => {
        ws.onmessage?.({ data: JSON.stringify(payload) });
        for (let tick = 0; tick < 12; tick++) await Promise.resolve();
      });
    };
    return { opened, deliver };
  }

  it.each([25_000, 29_000, 30_000, 35_000, 60_000])('keeps a ready group socket while the initial history read takes %sms', async delay => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    const waiting = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.endsWith('/snapshot')) {
        waiting();
        await gate;
      }
      return original(path, options);
    });
    showChat = true;
    try {
      await render();
      const ws = opened[0]!;
      expect(opened).toHaveLength(1);
      expect(waiting).toHaveBeenCalled();
      await act(async () => { ws.onopen?.({}); });
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'auth', token: 'fixture' }));
      await deliver(ws, { type: 'ready', actorId: self });
      expect(ws.send.mock.calls.some(([text]) => JSON.parse(text).type === 'subscribe')).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      await act(async () => { release(); });
      expect(opened).toEqual([ws]);
      expect(ws.close).not.toHaveBeenCalled();
      expect(ws.send.mock.calls.filter(([text]) => JSON.parse(text).type === 'subscribe')).toEqual([
        [JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' })],
      ]);
      expect(chat.state.kind).toBe('ready');
      expect(chat.verified).toBe(true);
    } finally { release(); }
  });

  it('keeps the socket for serial ready-time requests whose total exceeds 30s but each is below the API deadline', async () => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let ready = false;
    const stages: string[] = [];
    const delay = () => new Promise<void>(resolve => setTimeout(resolve, 17_000));
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path.startsWith('/v1/conversation-list-state?')) return [];
      if (path.startsWith('/v1/changes?scope=actor:')) {
        stages.push('actor-head');
        await delay();
        return { head: '5' };
      }
      if (ready && path.endsWith('/snapshot') && !stages.includes('snapshot')) {
        stages.push('snapshot');
        await delay();
      }
      return original(path, options);
    });
    const tick = async (ms: number) => { await act(async () => vi.advanceTimersByTimeAsync(ms)); };
    showChat = true; await render();
    expect(chat.verified).toBe(true);
    ready = true;
    const ws = opened[0]!;
    await deliver(ws, { type: 'ready', actorId: self });
    expect(stages).toEqual(['actor-head']);
    await tick(17_000);
    expect(stages).toEqual(['actor-head', 'snapshot']);
    await tick(13_000);
    expect(opened).toHaveLength(1);
    expect(ws.close).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
    await tick(4_000);
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${self}`, after: '5' }));
    expect(ws.close).not.toHaveBeenCalled();
    expect(chat.verified).toBe(true);
  });

  it('recovers a hung ready actor-head request at the deadline without accepting its late response', async () => {
    vi.useFakeTimers();
    useLongestRetryWait();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path.startsWith('/v1/conversation-list-state?')) return [];
      if (path.startsWith('/v1/changes?scope=actor:')) {
        if (++attempts === 1) { await gate; return { head: '3' }; }
        return { head: '5' };
      }
      return original(path, options);
    });
    const tick = async (ms: number) => { await act(async () => vi.advanceTimersByTimeAsync(ms)); };
    showChat = true;
    try {
      await render();
      const old = opened[0]!;
      await deliver(old, { type: 'ready', actorId: self });
      expect(attempts).toBe(1);
      await tick(119_999);
      expect(opened).toHaveLength(1);
      expect(old.close).not.toHaveBeenCalled();
      await tick(1);
      expect(old.close).toHaveBeenCalledOnce();
      await tick(999);
      expect(opened).toHaveLength(1);
      await tick(1);
      expect(opened).toHaveLength(2);
      const next = opened[1]!;
      await deliver(next, { type: 'ready', actorId: self });
      expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
      expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${self}`, after: '5' }));
      expect(chat.verified).toBe(true);
      const reads = h.auth.apiFetch.mock.calls.length;
      await act(async () => { release(); });
      expect(old.send).not.toHaveBeenCalled();
      expect(h.auth.apiFetch.mock.calls).toHaveLength(reads);
    } finally { release(); }
  });

  it('recovers after the initial history HTTP request reaches the API deadline', async () => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let snapshots = 0;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.endsWith('/snapshot') && ++snapshots === 1) {
        await new Promise<void>(resolve => setTimeout(resolve, 20_000));
        throw new Error('REQUEST_TIMEOUT');
      }
      return original(path, options);
    });
    showChat = true; await render();
    const ws = opened[0]!;
    await deliver(ws, { type: 'ready', actorId: self });
    expect(snapshots).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(19_999));
    expect(ws.send).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(snapshots).toBeGreaterThan(1);
    expect(opened).toHaveLength(1);
    expect(ws.close).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
    expect(chat.verified).toBe(true);
  });

  it('replaces a hung ready-time metadata read and never projects its retired execution', async () => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let executions = 0;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.endsWith('/executions') && ++executions === 1) {
        await gate;
        return [{ id: 'retired-execution', source_message_id: self, bot_id: self, requester_id: self, status: 'running' }];
      }
      return original(path, options);
    });
    showChat = true;
    try {
      await render();
      const old = opened[0]!;
      await deliver(old, { type: 'ready', actorId: self });
      expect(executions).toBe(1);
      await act(async () => vi.advanceTimersByTimeAsync(121_000));
      expect(old.close).toHaveBeenCalledOnce();
      expect(opened).toHaveLength(2);
      const next = opened[1]!;
      await deliver(next, { type: 'ready', actorId: self });
      expect(executions).toBeGreaterThan(1);
      expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
      expect(chat.state).toMatchObject({ kind: 'ready', group: { round: { status: 'idle', speakers: [] } } });
      expect(chat.verified).toBe(true);
      await act(async () => release());
      expect(old.send).not.toHaveBeenCalled();
      expect(chat.state).toMatchObject({ kind: 'ready', group: { round: { status: 'idle', speakers: [] } } });
    } finally { release(); }
  });

  it('recovers the subscription when an abandoned serialized history read eventually releases', async () => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let snapshots = 0;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (!path.endsWith('/snapshot')) return original(path, options);
      const value = await original(path, options);
      const first = ++snapshots === 1;
      if (first) await gate;
      return { ...value, room: { ...value.room, name: first ? 'Retired snapshot' : 'Recovered snapshot' } };
    });
    showChat = true;
    try {
      await render();
      const old = opened[0]!;
      await deliver(old, { type: 'ready', actorId: self });
      expect(snapshots).toBe(1);
      await act(async () => vi.advanceTimersByTimeAsync(121_000));
      expect(old.close).toHaveBeenCalledOnce();
      expect(opened).toHaveLength(2);
      const next = opened[1]!;
      await deliver(next, { type: 'ready', actorId: self });
      expect(next.send).not.toHaveBeenCalled();
      await act(async () => release());
      expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
      expect(old.send).not.toHaveBeenCalled();
      expect(chat.state).toMatchObject({ kind: 'ready', group: { name: 'Recovered snapshot' } });
    } finally { release(); }
  });

  it.each([503, 429])('recovers a failed ready actor-head request without bypassing Retry-After for %s', async status => {
    vi.useFakeTimers();
    useLongestRetryWait();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    const retryDelay = status === 429 ? 65_000 : 1_000;
    const retryAt = Date.now() + retryDelay;
    let attempts = 0;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path.startsWith('/v1/conversation-list-state?')) return [];
      if (path.startsWith('/v1/changes?scope=actor:')) {
        if (++attempts === 1) throw Object.assign(new Error('SYNC_FAILED'), { status, ...(status === 429 ? { retryAt } : {}) });
        return { head: '5' };
      }
      return original(path, options);
    });
    showChat = true; await render();
    const old = opened[0]!;
    await deliver(old, { type: 'ready', actorId: self });
    expect(attempts).toBe(1);
    expect(old.close).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(retryDelay - 1));
    expect(opened).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const next = opened[1]!;
    expect(opened).toHaveLength(2);
    await deliver(next, { type: 'ready', actorId: self });
    expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
    expect(next.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${self}`, after: '5' }));
    expect(chat.verified).toBe(true);
  });

  it.each(['room', 'list'] as const)('reconnects the %s at once when the app returns to the foreground during a service restart wait', async surface => {
    vi.useFakeTimers();
    useLongestRetryWait();
    const { opened, deliver } = fakeSockets();
    const tick = async (ms: number) => { await act(async () => vi.advanceTimersByTimeAsync(ms)); };
    const appState = async (state: 'background' | 'active') => {
      await act(async () => { h.appState = state; for (const listener of [...h.foreground]) listener(state); });
      await tick(0);
    };
    showChat = surface === 'room'; await render();
    const count = opened.length;
    const dropped = opened.at(-1)!;
    await deliver(dropped, { type: 'ready', actorId: self });
    await tick(12_000);
    await act(async () => { dropped.onclose!({ code: 1012 }); });
    await tick(2_000);
    await appState('background');
    await tick(1_000);
    expect(opened).toHaveLength(count);
    await appState('active');
    expect(opened).toHaveLength(count + 1);
    await deliver(opened.at(-1)!, { type: 'ready', actorId: self });
    await tick(10_000);
    expect(opened).toHaveLength(count + 1);
  });

  it('reconnects on a real close and preserves exponential retries through consecutive failed sockets', async () => {
    vi.useFakeTimers();
    useLongestRetryWait();
    const { opened, deliver } = fakeSockets();
    const tick = async (ms: number) => { await act(async () => vi.advanceTimersByTimeAsync(ms)); };
    showChat = true; await render();
    const first = opened[0]!;
    await deliver(first, { type: 'ready', actorId: self });
    expect(first.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
    for (const retryDelay of [1_000, 2_000, 4_000]) {
      const count = opened.length;
      await act(async () => { opened.at(-1)!.close(); });
      await tick(retryDelay - 1);
      expect(opened).toHaveLength(count);
      await tick(1);
      expect(opened).toHaveLength(count + 1);
    }
    const recovered = opened.at(-1)!;
    await deliver(recovered, { type: 'ready', actorId: self });
    expect(recovered.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
    expect(chat.verified).toBe(true);
    const count = opened.length;
    await tick(30_000);
    expect(opened).toHaveLength(count);
    expect(recovered.close).not.toHaveBeenCalled();
  });

  it('refreshes group HTTP history during repeated socket failures without restarting socket backoff', async () => {
    vi.useFakeTimers();
    useLongestRetryWait();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let roomName = room.name;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      const value = await original(path, options);
      return path.endsWith('/snapshot') ? { ...value, room: { ...value.room, name: roomName } } : value;
    });
    const tick = async (ms: number) => { await act(async () => vi.advanceTimersByTimeAsync(ms)); };
    showChat = true; await render();
    await deliver(opened[0]!, { type: 'ready', actorId: self });
    await tick(500);
    for (const retryDelay of [1_000, 2_000, 4_000, 8_000]) {
      await act(async () => opened.at(-1)!.close());
      await tick(retryDelay);
    }
    expect(opened).toHaveLength(5);
    await act(async () => opened.at(-1)!.close());
    roomName = 'HTTP remained healthy';
    await tick(14_500);
    expect(chat.state).toMatchObject({ kind: 'ready', group: { name: roomName } });
    expect(opened).toHaveLength(5);
    await tick(499);
    expect(opened).toHaveLength(5);
    await tick(1);
    expect(opened).toHaveLength(6);
    await deliver(opened[5]!, { type: 'ready', actorId: self });
    expect(opened[5]!.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
    expect(chat.verified).toBe(true);
  });

  it.each(['room', 'account', 'background', 'unmount'] as const)('cancels a slow ready callback on %s and ignores its late result', async transition => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    const otherRoomId = '00000000-0000-4000-8000-000000000099';
    let groupId = id;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let actorHeadReads = 0;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path.startsWith('/v1/conversation-list-state?')) return [];
      if (path.startsWith('/v1/changes?scope=actor:')) {
        if (++actorHeadReads === 1) await gate;
        return { head: '5' };
      }
      const value = await original(path, options);
      if (path === `/v1/conversations/${otherRoomId}/snapshot`) return { ...value, room: { ...value.room, id: otherRoomId, name: 'Other room' } };
      return value;
    });
    function GroupProbe() { chat = useBotGroupChat(host, groupId); return null; }
    const foreground = async (state: string) => {
      h.appState = state;
      await act(async () => h.foreground.forEach(fn => fn(state)));
    };
    try {
      showChat = true; await render(GroupProbe);
      const old = opened[0]!;
      await deliver(old, { type: 'ready', actorId: self });
      expect(actorHeadReads).toBe(1);
      if (transition === 'room') { groupId = otherRoomId; await render(GroupProbe); }
      else if (transition === 'account') {
        h.auth.user.id = 'other'; h.auth.accountGeneration++; setMobileAuthOwner('other');
        await render(GroupProbe);
      } else if (transition === 'background') await foreground('background');
      else { await act(async () => root!.unmount()); root = undefined; }
      expect(old.close).toHaveBeenCalledOnce();
      if (transition === 'background' || transition === 'unmount') {
        await act(async () => vi.advanceTimersByTimeAsync(121_000));
        expect(opened).toHaveLength(1);
        if (transition === 'background') await foreground('active');
      }
      if (transition !== 'unmount') {
        expect(opened).toHaveLength(2);
        await deliver(opened[1]!, { type: 'ready', actorId: self });
        expect(opened[1]!.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${groupId}`, after: '1' }));
        expect(chat.state).toMatchObject({ kind: 'ready', group: { id: groupId } });
      }
      const requestsBeforeRelease = h.auth.apiFetch.mock.calls.length;
      await act(async () => release());
      expect(old.send.mock.calls.some(([body]) => JSON.parse(body).type === 'subscribe')).toBe(false);
      expect(opened).toHaveLength(transition === 'unmount' ? 1 : 2);
      expect(h.auth.apiFetch.mock.calls).toHaveLength(requestsBeforeRelease);
    } finally {
      release();
      h.appState = 'active';
    }
  });

  it.each([0, 60_000])('subscribes after a %i ms group sync, applies contiguous WS messages without HTTP and ACKs after commit', async delay => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const msg1 = { id: self, seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'First' }], createdAt: '2026-11-26T01:00:00Z', deleted: false, threadRootId: null };
    const msg2Id = '00000000-0000-4000-8000-000000000202';
    const msg2 = { id: msg2Id, seq: '2', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Live push' }], createdAt: '2026-11-26T01:01:00Z', deleted: false, threadRootId: null };
    const original = h.auth.apiFetch.getMockImplementation()!;
    let gate: Promise<void> | undefined;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.endsWith('/snapshot')) {
        await gate;
        return { ...await original(path, options), messages: [msg1] };
      }
      if (path.includes('/messages?')) return [msg1];
      return original(path, options);
    });
    showChat = true; await render();
    const ws = opened.at(-1)!;
    h.auth.apiFetch.mockClear();
    let release!: () => void;
    gate = new Promise<void>(resolve => { release = resolve; });
    const snapshots = () => h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith('/snapshot'));
    await deliver(ws, { type: 'ready', actorId: self });
    expect(snapshots()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
    expect(opened).toHaveLength(1);
    expect(ws.close).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
    await act(async () => { release(); });
    expect(snapshots()).toHaveLength(1);
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));

    h.auth.apiFetch.mockClear();
    ws.send.mockClear();
    await deliver(ws, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor: '2',
      changes: [{ type: 'message.created', entityId: msg2Id, data: { message: msg2 } }],
    });
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'First' }, { content: 'Live push' }] } });
    expect(h.auth.apiFetch).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'ack', scope: `conversation:${id}`, cursor: '2' }));
    expect(ws.close).not.toHaveBeenCalled();
  });

  function mockActorHead(readHead: () => Promise<string>) {
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path.startsWith('/v1/conversation-list-state?')) return [];
      if (path.startsWith('/v1/changes?scope=actor:')) return { head: await readHead() };
      return original(path, options);
    });
  }

  it.each(['disconnect', 'blur', 'account', 'background'])('discards a late group handshake after %s', async transition => {
    vi.useFakeTimers();
    useLongestRetryWait();
    const { opened, deliver } = fakeSockets();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const readHead = vi.fn(async () => '8').mockImplementationOnce(async () => { await gate; return '7'; });
    mockActorHead(readHead);
    showChat = true; await render();
    const ws = opened[0]!;
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    await deliver(ws, { type: 'ready', actorId: self });
    expect(readHead).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(18_000); });
    expect(ws.close).not.toHaveBeenCalled();
    if (transition === 'disconnect') {
      await act(async () => { ws.close(); await vi.advanceTimersByTimeAsync(999); });
      expect(opened).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    } else if (transition === 'background') {
      await act(async () => {
        for (const state of ['background', 'active']) {
          h.appState = state;
          for (const listener of h.foreground) listener(state);
        }
      });
    } else {
      if (transition === 'blur') h.focused = false;
      else h.auth.accountGeneration++;
      await render();
    }
    expect(ws.close).toHaveBeenCalledOnce();
    if (transition !== 'blur') {
      await deliver(opened[1]!, { type: 'ready', actorId: self });
      expect(opened[1]!.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${self}`, after: '8' }));
    }
    h.auth.apiFetch.mockClear();
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(60_000); });
    expect(ws.send).not.toHaveBeenCalled();
    expect(h.auth.apiFetch).not.toHaveBeenCalled();
    expect(opened).toHaveLength(transition === 'blur' ? 1 : 2);
  });

  it.each([7_000, 29_000])('times out an unready group socket and respects a %i ms handshake retry delay', async wait => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const readHead = vi.fn(async () => '8');
    mockActorHead(readHead);
    showChat = true; await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(opened[0]!.close).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    readHead.mockRejectedValueOnce({ status: 429, retryAt: Date.now() + wait });
    await deliver(opened[1]!, { type: 'ready', actorId: self });
    expect(opened[1]!.close).toHaveBeenCalledOnce();
    h.auth.apiFetch.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(wait - 1); });
    expect(opened).toHaveLength(2);
    expect(h.auth.apiFetch).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await deliver(opened[2]!, { type: 'ready', actorId: self });
    expect(opened[2]!.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '1' }));
  });

  it('shows fresh messages immediately on open and degrades secondary 429 metadata without 30s stall, while still enforcing 403 revocation', async () => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const msg1 = { id: self, seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Old msg' }], createdAt: '2026-11-26T01:00:00Z', deleted: false, threadRootId: null };
    const msg2Id = '00000000-0000-4000-8000-000000000203';
    const msg2 = { id: msg2Id, seq: '2', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Fresh from list' }], createdAt: '2026-11-26T01:02:00Z', deleted: false, threadRootId: null };
    let cursor = '2';
    let serverMessages = [msg2, msg1];
    let executionsError: unknown = Object.assign(new Error('RATE_LIMITED'), { status: 429, code: 'RATE_LIMITED', retryAt: Date.now() + 2_000 });
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.startsWith('/v1/conversations?')) return [{ ...room, head: cursor }];
      if (path.endsWith('/snapshot')) return { room: { ...room, head: cursor }, members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }], messages: serverMessages, cursor };
      if (path.includes('/messages?')) return serverMessages;
      if (path.startsWith('/v1/changes?')) return { head: cursor, cursor, changes: [], hasMore: false };
      if (path.endsWith('/executions') && executionsError) throw executionsError;
      return original(path, options);
    });
    await render();
    expect(roster.items).toHaveLength(1);
    showChat = true; await render();
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'Old msg' }, { content: 'Fresh from list' }] } });
    expect(chat.online).toBe(true);
    expect(chat.verified).toBe(true);
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `conversation:${id}`, after: '2' }));
    const msg3Id = '00000000-0000-4000-8000-000000000204';
    const msg3 = { id: msg3Id, seq: '3', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'During cooldown' }], createdAt: '2026-11-26T01:03:00Z', deleted: false, threadRootId: null };
    cursor = '3';
    serverMessages = [msg3, msg2, msg1];
    h.auth.apiFetch.mockClear();
    await deliver(ws, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor: '3',
      changes: [{ type: 'message.created', entityId: msg3Id, data: { message: msg3 } }],
    });
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'Old msg' }, { content: 'Fresh from list' }, { content: 'During cooldown' }] } });
    expect(h.auth.apiFetch).not.toHaveBeenCalled();
    expect(chat.verified).toBe(true);
    executionsError = null;
    h.auth.apiFetch.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_500); });
    expect(h.auth.apiFetch.mock.calls.some(([path]) => String(path).endsWith('/executions'))).toBe(true);
    executionsError = Object.assign(new Error('NOT_MEMBER'), { status: 403, code: 'NOT_MEMBER' });
    await act(async () => { chat.reload(); await vi.advanceTimersByTimeAsync(50); });
    expect(chat.state.kind).toBe('missing');
    expect(chat.verified).toBe(false);
  });

  it('re-authorizes and wipes cache when WS delivers membership.changed followed by 403', async () => {
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let revoked = false;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (revoked) throw Object.assign(new Error('NOT_MEMBER'), { status: 403, code: 'NOT_MEMBER' });
      if (path === '/v1/actors') return [];
      return original(path, options);
    });
    showChat = true; await render();
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });
    expect(chat.state.kind).toBe('ready');
    revoked = true;
    await deliver(ws, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor: '2',
      changes: [{ type: 'membership.changed', entityId: self, data: {} }],
    });
    expect(chat.state.kind).toBe('missing');
    expect(peekChatMessages(id)).toBeNull();
  });

  it('finishes a slow roster scan while the socket waits to subscribe across poll ticks', async () => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.endsWith('/snapshot')) await gate;
      return original(path, options);
    });
    await render();
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(roster.loading).toBe(true);
    await act(async () => { release(); });
    expect(roster.loading).toBe(false);
    expect(roster.items).toHaveLength(1);
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${self}`, after: '1' }));
    expect(h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith('/snapshot'))).toHaveLength(1);
  });

  it.each(['retry', 'blur'])('only publishes an in-flight roster scan while still focused after %s', async transition => {
    vi.useFakeTimers();
    fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path.startsWith('/v1/conversations?')) {
        if (++attempts > 1) throw new Error('OFFLINE');
        await gate;
      }
      return original(path, options);
    });
    await render();
    expect(attempts).toBe(1);
    if (transition === 'blur') { h.focused = false; await render(); }
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); release(); });
    expect(attempts).toBe(transition === 'retry' ? 2 : 1);
    expect(roster.items).toHaveLength(transition === 'retry' ? 1 : 0);
  });

  it.each(['list', 'snapshot'])('recovers missed reads for unchanged rooms after a rate-limited %s on reconnect', async limitedRequest => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    const rooms = Array.from({ length: 5 }, (_, i) => ({ ...room, id: id.slice(0, -1) + (i + 3), head: '2' }));
    const last = rooms.at(-1)!;
    const unread = () => roster.items.find(row => row.item.ref.id === last.id)?.chatUnread?.count;
    let actorHead = '1';
    let limited = false;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      const list = path.startsWith('/v1/conversations?');
      if (limited && (limitedRequest === 'list' ? list : path.endsWith('/snapshot'))) {
        throw Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + 35_000 });
      }
      if (list) return rooms;
      if (path.startsWith('/v1/changes?scope=actor:')) return { head: actorHead };
      if (path.endsWith('/snapshot')) {
        return {
          room: rooms.find(entry => path.includes(entry.id)), members: [], cursor: '2',
          messages: [{ id: self, seq: '2', authorId: id, author: { kind: 'human', name: 'Other' },
            content: [{ type: 'text', text: 'Hello' }], createdAt: '2026-10-09', deleted: false, threadRootId: null }],
          reads: [{ thread_key: 'main', read_seq: actorHead }],
        };
      }
      return original(path, options);
    });
    await render();
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });
    expect(unread()).toBe(1);
    await act(async () => { ws.close(); await vi.advanceTimersByTimeAsync(1_000); });
    actorHead = '2';
    limited = true;
    await deliver(opened.at(-1)!, { type: 'ready', actorId: self });
    expect(roster.error).toBe('CHAT_LIST_FAILED');
    limited = false;
    h.auth.apiFetch.mockClear();
    const lastReads = () => h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith(`/${last.id}/snapshot`));
    await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
    expect(lastReads()).toHaveLength(0);
    expect(unread()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(lastReads()).toHaveLength(1);
    expect(unread()).toBe(0);
    expect(roster.error).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(lastReads()).toHaveLength(1);
  });

  it('deduplicates roster focus+connected sweeps and stops fan-out when 429 cooldown activates', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const { opened, deliver } = fakeSockets();
    const rooms = Array.from({ length: 10 }, (_, idx) => ({
      ...room,
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      name: `Group ${idx + 1}`,
      head: '1',
    }));
    let rateLimited = false;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      options.assertCurrent();
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' } };
      if (path.startsWith('/v1/conversations?')) return rooms;
      if (path.startsWith('/v1/changes?')) {
        if (rateLimited && path.startsWith('/v1/changes?scope=conversation:')) {
          throw Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + 31 * 86_400_000 });
        }
        return { head: '1', cursor: '1', changes: [], hasMore: false };
      }
      const snapMatch = path.match(/^\/v1\/conversations\/([^/]+)\/snapshot$/);
      if (snapMatch) {
        const idx = rooms.findIndex(r => r.id === snapMatch[1]);
        return { room: rooms[idx]!, members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }], messages: [], cursor: '1' };
      }
      if (path.endsWith('/executions') || path.endsWith('/plans')) return [];
      throw new Error(`Unexpected path: ${path}`);
    });
    await render();
    expect(roster.items).toHaveLength(10);
    const snapshotCallsAfterFocus = h.auth.apiFetch.mock.calls.filter(([p]) => String(p).endsWith('/snapshot')).length;
    expect(snapshotCallsAfterFocus).toBe(10);

    h.auth.apiFetch.mockClear();
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });
    expect(h.auth.apiFetch.mock.calls.filter(([p]) => String(p).endsWith('/snapshot'))).toHaveLength(0);
    expect(h.auth.apiFetch.mock.calls.filter(([p]) => String(p).endsWith('/executions'))).toHaveLength(0);

    rooms.forEach(r => { r.head = '2'; });
    rateLimited = true;
    h.auth.apiFetch.mockClear();
    await deliver(ws, { type: 'changes', scope: `actor:${self}`, cursor: '2', changes: [{ type: 'conversation.updated', entityId: rooms[0]!.id, data: {} }] });
    const roomReads = () => h.auth.apiFetch.mock.calls.filter(([path]) =>
      String(path).startsWith('/v1/changes?scope=conversation:') || String(path).endsWith('/snapshot'));
    expect(roomReads()).toHaveLength(4);
    expect(roster.items).toHaveLength(10);

    rateLimited = false;
    rooms.forEach(r => { r.head = '3'; });
    h.auth.apiFetch.mockClear();
    const change = { type: 'conversation.updated', entityId: rooms[0]!.id, data: {} };
    vi.setSystemTime(start + 599_999);
    await deliver(ws, { type: 'changes', scope: `actor:${self}`, cursor: '3', changes: [change] });
    expect(roomReads()).toHaveLength(0);
    vi.setSystemTime(start + 600_000);
    await deliver(ws, { type: 'changes', scope: `actor:${self}`, cursor: '4', changes: [change] });
    expect(roomReads()).toHaveLength(10);
  });

  it('preserves WS-pushed messages committed while a slower full load is still awaiting secondary metadata', async () => {
    const { opened, deliver } = fakeSockets();
    const msg1 = { id: self, seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'First' }], createdAt: '2026-11-26T01:00:00Z', deleted: false, threadRootId: null };
    const msg2Id = '00000000-0000-4000-8000-000000000302';
    const msg2 = { id: msg2Id, seq: '2', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Arrived mid-load' }], createdAt: '2026-11-26T01:01:00Z', deleted: false, threadRootId: null };
    let holdExecutions = false;
    let releaseExecutions: (() => void) | null = null;
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.endsWith('/snapshot')) return { room, members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }], messages: [msg1], cursor: '1' };
      if (path.includes('/messages?')) return [msg1];
      if (path.startsWith('/v1/changes?')) return { head: '1', cursor: '1', changes: [], hasMore: false };
      if (path.endsWith('/executions') && holdExecutions) {
        await new Promise<void>(resolve => { releaseExecutions = resolve; });
        return [];
      }
      return original(path, options);
    });
    showChat = true; await render();
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'First' }] } });

    holdExecutions = true;
    await act(async () => { chat.reload(); for (let tick = 0; tick < 8; tick++) await Promise.resolve(); });
    expect(releaseExecutions).not.toBeNull();
    await deliver(ws, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor: '2',
      changes: [{ type: 'message.created', entityId: msg2Id, data: { message: msg2 } }],
    });
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'First' }, { content: 'Arrived mid-load' }] } });

    await act(async () => { releaseExecutions?.(); for (let tick = 0; tick < 12; tick++) await Promise.resolve(); });
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'First' }, { content: 'Arrived mid-load' }] } });
  });

  it.each([false, true])('recovers an execution change after a stale read finishes (cooldown extended: %s)', async extended => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const original = h.auth.apiFetch.getMockImplementation()!;
    let holdPlans = false;
    let releasePlans: (() => void) | undefined;
    let failed = false;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') {
        if (holdPlans) throw Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + 6_000 });
        return [];
      }
      if (holdPlans && path.endsWith('/plans')) await new Promise<void>(resolve => { releasePlans = resolve; });
      if (path.includes('/media/')) throw Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt: Date.now() + 5_000 });
      if (failed && path.includes('/execution-failures?')) {
        return [{ id, source_message_id: self, bot_id: self, epoch: 1, status: 'failed', failure_code: 'AUTH_REQUIRED' }];
      }
      return original(path, options);
    });
    showChat = true; await render();
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });
    holdPlans = true;
    await act(async () => { chat.reload(); });
    expect(releasePlans).toBeDefined();
    h.auth.apiFetch.mockClear();
    failed = true;
    await deliver(ws, { type: 'changes', scope: `conversation:${id}`, cursor: '2',
      changes: [{ type: 'execution.changed', entityId: id, data: {} }] });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    holdPlans = false;
    await act(async () => { releasePlans!(); });
    if (extended) await act(async () => { await expect(chat.media!(self)).rejects.toMatchObject({ status: 429 }); });
    await act(async () => { await vi.advanceTimersByTimeAsync((extended ? 5_000 : 1_000) - 1); });
    expect(h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith('/executions'))).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [
      { content: 'Fixture message' }, { runtimeFailureCode: 'AUTH_REQUIRED' },
    ] } });
    expect(h.auth.apiFetch.mock.calls.filter(([path]) => path.endsWith('/executions'))).toHaveLength(1);
  });

  it.each([
    ['6', 6_000],
    ['2678400', 600_000],
    ['Sat, 26 Dec 2026 04:00:00 GMT', 600_000],
  ] as const)('respects a bounded Retry-After %s while live messages arrive and resumes metadata reads', async (header, waitMs) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T04:00:00Z'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }), {
      status: 429, headers: { 'Retry-After': header },
    })));
    const { opened, deliver } = fakeSockets();
    const msg1 = { id: self, seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Working' }], createdAt: '2026-11-26T01:00:00Z', deleted: false, threadRootId: null };
    const msg2Id = '00000000-0000-4000-8000-000000000303';
    const msg2 = { id: msg2Id, seq: '2', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Second while cooling down' }], createdAt: '2026-11-26T01:01:00Z', deleted: false, threadRootId: null };
    const runningExec = [{ id: 'exec-1', source_message_id: self, bot_id: 'bot-1', status: 'running', error_message: null }];
    let execPhase: 'running' | 'rate-limit' | 'idle' = 'running';
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.endsWith('/snapshot')) return { room, members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }], messages: [msg1], cursor: '1' };
      if (path.includes('/messages?')) return [msg1];
      if (path.startsWith('/v1/changes?')) return { head: '1', cursor: '1', changes: [], hasMore: false };
      if (path.endsWith('/executions')) {
        if (execPhase === 'running') return runningExec;
        if (execPhase === 'rate-limit') return apiFetchRaw(path, { baseUrl: 'https://chat.example.invalid' });
        return [];
      }
      return original(path, options);
    });
    showChat = true; await render();
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });

    const timer = vi.spyOn(globalThis, 'setTimeout');
    execPhase = 'rate-limit';
    await act(async () => { chat.reload(); for (let tick = 0; tick < 12; tick++) await Promise.resolve(); });

    const waits = timer.mock.calls.map(([, delay]) => delay ?? 0);
    timer.mockRestore();
    expect(waits).toContain(waitMs);
    expect(Math.max(...waits)).toBeLessThanOrEqual(600_000);

    h.auth.apiFetch.mockClear();
    await deliver(ws, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor: '2',
      changes: [{ type: 'message.created', entityId: msg2Id, data: { message: msg2 } }],
    });
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ content: 'Working' }, { content: 'Second while cooling down' }] } });
    expect(h.auth.apiFetch).not.toHaveBeenCalled();

    execPhase = 'idle';
    await act(async () => { await vi.advanceTimersByTimeAsync(waitMs - 1); });
    expect(h.auth.apiFetch.mock.calls.some(([path]) => String(path).endsWith('/executions'))).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(h.auth.apiFetch.mock.calls.some(([path]) => String(path).endsWith('/executions'))).toBe(true);
  });

  it('keeps metadataIncomplete across skipped push-message reads and revokes immediately on 403 without waiting for slow sibling metadata', async () => {
    vi.useFakeTimers();
    const { opened, deliver } = fakeSockets();
    const msg1 = { id: self, seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Root' }], createdAt: '2026-11-26T01:00:00Z', deleted: false, threadRootId: null };
    const replyId = '00000000-0000-4000-8000-000000000304';
    const reply = { id: replyId, seq: '2', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Thread reply' }], createdAt: '2026-11-26T01:01:00Z', deleted: false, threadRootId: self };
    let execMode: '429' | 'ok' | '403' = '429';
    let hangPlans = false;
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.endsWith('/snapshot')) return { room, members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }], messages: [msg1], cursor: '1' };
      if (path.includes('/messages?')) return [msg1];
      if (path.startsWith('/v1/changes?')) return { head: '1', cursor: '1', changes: [], hasMore: false };
      if (path.endsWith('/executions')) {
        if (execMode === '429') throw Object.assign(new Error('RATE_LIMITED'), { status: 429, code: 'RATE_LIMITED', retryAt: Date.now() + 4_000 });
        if (execMode === '403') throw Object.assign(new Error('NOT_MEMBER'), { status: 403, code: 'NOT_MEMBER' });
        return [];
      }
      if (path.includes('/plans') && hangPlans) {
        return await new Promise<never>(() => {});
      }
      return original(path, options);
    });
    showChat = true; await render();
    const ws = opened.at(-1)!;
    await deliver(ws, { type: 'ready', actorId: self });

    await deliver(ws, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor: '2',
      changes: [{ type: 'message.created', entityId: replyId, data: { message: reply } }],
    });
    execMode = 'ok';
    h.auth.apiFetch.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_500); });
    expect(h.auth.apiFetch.mock.calls.some(([path]) => String(path).endsWith('/executions'))).toBe(true);

    execMode = '403';
    hangPlans = true;
    await act(async () => { chat.reload(); for (let tick = 0; tick < 12; tick++) await Promise.resolve(); });
    expect(chat.state.kind).toBe('missing');
  });

  it('invalidates the 30s local snapshot cache and holds verified=false until a push notification refresh completes', async () => {
    const msg1 = { id: '00000000-0000-4000-8000-000000000301', seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Earlier' }], createdAt: '2026-12-02T01:00:00Z', deleted: false, threadRootId: null };
    const msg2 = { id: '00000000-0000-4000-8000-000000000302', seq: '2', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Pushed while away' }], createdAt: '2026-12-02T01:01:00Z', deleted: false, threadRootId: null };
    const msg3 = { id: '00000000-0000-4000-8000-000000000303', seq: '3', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Second push while open' }], createdAt: '2026-12-02T01:02:00Z', deleted: false, threadRootId: null };
    let cursor = '1';
    let serverMessages = [msg1];
    let gate: { promise: Promise<void>; resolve: () => void } | null = null;
    const defer = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => { resolve = r; });
      return { promise, resolve };
    };
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.startsWith('/v1/conversations?')) return [{ ...room, head: cursor }];
      if (path.startsWith('/v1/changes?')) {
        if (gate) await gate.promise;
        const after = new URL(`https://x${path}`).searchParams.get('after') ?? '0';
        const newer = serverMessages.filter(m => BigInt(m.seq) > BigInt(after)).reverse();
        return {
          head: cursor,
          cursor,
          changes: newer.map(m => ({ type: 'message.created', entityId: m.id, data: { message: m } })),
          hasMore: false,
        };
      }
      if (path.endsWith('/snapshot')) {
        if (gate) await gate.promise;
        return { room: { ...room, head: cursor }, members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }], messages: serverMessages, cursor };
      }
      if (path.includes('/messages?')) return serverMessages;
      return original(path, options);
    });

    await render();
    expect(roster.items).toHaveLength(1);

    cursor = '2';
    serverMessages = [msg2, msg1];
    gate = defer();
    let notifKey: string | undefined = 'id:push-1';
    function NotifProbe() {
      chat = useBotGroupChat(host, id, undefined, notifKey);
      return null;
    }
    await render(NotifProbe);

    expect(chat.state.kind).toBe('ready');
    expect(chat.verified).toBe(false);

    gate.resolve();
    gate = null;
    await act(async () => { for (let tick = 0; tick < 12; tick++) await Promise.resolve(); });
    expect(chat.verified).toBe(true);
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ id: msg1.id }, { id: msg2.id }] } });

    cursor = '3';
    serverMessages = [msg3, msg2, msg1];
    gate = defer();
    notifKey = 'id:push-2';
    await render(NotifProbe);

    expect(chat.verified).toBe(false);

    gate.resolve();
    gate = null;
    await act(async () => { for (let tick = 0; tick < 12; tick++) await Promise.resolve(); });
    expect(chat.verified).toBe(true);
    expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ id: msg1.id }, { id: msg2.id }, { id: msg3.id }] } });
  });

  it('syncs live edits, deletions, reactions, and in-flight updates for unread reading window messages', async () => {
    const sockets: any[] = [];
    vi.stubGlobal('WebSocket', class {
      readyState = 1; onopen?: Function; onmessage?: Function; onclose?: Function; onerror?: Function;
      send = vi.fn();
      constructor() { sockets.push(this); }
      close() { this.onclose?.({}); }
    });
    const receive = async (socket: any, value: unknown) => {
      await act(async () => {
        socket.onmessage({ data: JSON.stringify(value) });
        for (let tick = 0; tick < 12; tick++) await Promise.resolve();
      });
    };
    const makeMsg = (seq: number, text: string, extra: Record<string, unknown> = {}) => ({
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      seq: String(seq),
      revision: 1,
      authorId: self,
      author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text }],
      createdAt: `2026-12-02T01:00:${String(seq % 60).padStart(2, '0')}Z`,
      deleted: false,
      threadRootId: null,
      reactions: [],
      ...extra,
    });
    const tailMessages = Array.from({ length: 100 }, (_, i) => makeMsg(1200 - i, `Tail ${1200 - i}`));
    const readingMessages = Array.from({ length: 50 }, (_, i) => makeMsg(201 + i, `Unread ${201 + i}`));
    const msg201Id = readingMessages[0]!.id;
    const msg202Id = readingMessages[1]!.id;
    let cursor = '1200';
    let msg201Reactions: Array<{ emoji: string; count: number; me: boolean }> = [];
    let releasePlans!: () => void;
    let gatePlans = true;
    const plansGate = new Promise<void>(resolve => { releasePlans = resolve; });
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.startsWith('/v1/conversations?')) return [{ ...room, head: cursor }];
      if (path.startsWith('/v1/changes?')) return { head: cursor, cursor, changes: [], hasMore: false };
      if (path.endsWith('/snapshot')) {
        return {
          room: { ...room, head: cursor },
          members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }],
          messages: tailMessages,
          cursor,
        };
      }
      if (path.includes('/messages?')) {
        const params = new URL(`https://x${path}`).searchParams;
        if (params.get('after') === '200') return readingMessages;
        if (params.get('limit') === '1' && params.get('before') === '202') {
          return [{ ...readingMessages[0]!, revision: 2, content: [{ type: 'text', text: 'Edited in flight' }], reactions: msg201Reactions }];
        }
        return tailMessages;
      }
      if (path.includes('/plans') && gatePlans && path.includes('ids=') === false && sockets.length > 0 && chat?.state.kind === 'ready') {
        await plansGate;
        return [];
      }
      if (path.includes('/plans')) return [];
      if (path.includes('/executions') || path.includes('/execution-failures')) return [];
      return original(path, options);
    });

    showChat = true;
    await render();
    expect(chat.state.kind).toBe('ready');
    expect(sockets.length).toBeGreaterThan(0);
    const roomSocket = sockets[sockets.length - 1];
    await receive(roomSocket, { type: 'ready', actorId: self });
    expect(chat.loadReadingPage).toBeDefined();

    let readingPromise!: ReturnType<NonNullable<typeof chat.loadReadingPage>>;
    await act(async () => {
      readingPromise = chat.loadReadingPage!('200', 'after');
      for (let tick = 0; tick < 4; tick++) await Promise.resolve();
    });
    cursor = '1201';
    const edited201 = makeMsg(201, 'Edited in flight', { revision: 2 });
    await receive(roomSocket, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor,
      changes: [{ type: 'message.updated', entityId: msg201Id, data: { message: edited201 } }],
    });
    gatePlans = false;
    releasePlans();
    const readingResult = await readingPromise;
    expect(readingResult.messages.find(m => m.id === msg201Id)?.content).toBe('Edited in flight');

    cursor = '1202';
    const deleted202 = makeMsg(202, '', { revision: 2, deleted: true });
    await receive(roomSocket, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor,
      changes: [{ type: 'message.deleted', entityId: msg202Id, data: { message: deleted202 } }],
    });
    expect(chat.state.kind).toBe('ready');
    if (chat.state.kind === 'ready') {
      expect(chat.state.group.messages.some(m => m.id === msg202Id)).toBe(false);
      expect(chat.state.group.messageUpdates?.find(m => m.id === msg202Id)?.deleted).toBe(true);
    }

    cursor = '1203';
    msg201Reactions = [{ emoji: '🔥', count: 1, me: true }];
    await receive(roomSocket, {
      type: 'changes',
      scope: `conversation:${id}`,
      cursor,
      changes: [{ type: 'reaction.changed', entityId: msg201Id, data: { message: { ...edited201, reactions: undefined } } }],
    });
    expect(chat.state.kind).toBe('ready');
    if (chat.state.kind === 'ready') {
      expect(chat.state.group.messageUpdates?.find(m => m.id === msg201Id)?.reactions).toEqual(msg201Reactions);
    }
  });
});

describe('foreground group send fast path, concurrency, and backoff', () => {
  it('leaves no five-second chat scan running for an empty outbox', async () => {
    vi.useFakeTimers();
    const account = getMobileAuthOwner().accountKey;
    function Delivery() { useChatOutboxDelivery(account); return null; }
    const scan = vi.spyOn(mobileDurableOutbox, 'getSnapshot');
    try {
      await render(Delivery);
      scan.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(scan).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['compact', 'full'] as const)('projects a %s POST receipt immediately and settles with zero post-send read storm or sensitive log fields', async receiptMode => {
    const { setMobileDebugSink } = await import('@/debug/mobileDebugLog');
    const { serializeMobileDebugRecord } = await import('@/debug/mobileDebugRecord');
    const logs: string[] = [];
    setMobileDebugSink((level, scope, args) => { logs.push(serializeMobileDebugRecord(level, scope, args)); });
    const msg1 = { id: self, seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Existing' }], createdAt: '2026-11-26T01:00:00Z', deleted: false, threadRootId: null };
    const sentId = '00000000-0000-4000-8000-000000000401';
    const secretText = 'foreground-secret-message-text';
    const postedMsg = { id: sentId, seq: '2', revision: 1, authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: secretText }], createdAt: '2026-11-26T01:01:00Z', deleted: false, threadRootId: null };
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.endsWith('/snapshot')) return { room, members: [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }], messages: [msg1], cursor: '1' };
      if (path.includes('/messages?')) return [msg1];
      if (path.endsWith('/messages') && options?.method === 'POST') {
        return receiptMode === 'compact' ? { id: sentId, seq: '2', revision: 1 } : postedMsg;
      }
      return original(path, options);
    });
    const account = getMobileAuthOwner().accountKey;
    function Mounted() {
      useChatOutboxDelivery(account);
      chat = useBotGroupChat(host, id);
      return null;
    }
    try {
      await render(Mounted);
      expect(chat.state).toMatchObject({ kind: 'ready', group: { messages: [{ id: self }] } });
      h.auth.apiFetch.mockClear();
      logs.length = 0;

      await act(async () => {
        await chat.act('send', { clientId: 'fg-direct-1', text: secretText, mentions: { all: false, botIds: [] } });
        for (let tick = 0; tick < 30; tick++) await Promise.resolve();
      });

      expect(chat.state).toMatchObject({
        kind: 'ready',
        group: { messages: [{ id: self }, { id: sentId, content: secretText }] },
      });
      expect(mobileDurableOutbox.getSnapshot()).toEqual([]);

      const calls = h.auth.apiFetch.mock.calls.map(([path, opts]) => `${opts?.method ?? 'GET'} ${path}`);
      expect(calls).toEqual([`POST /v1/conversations/${id}/messages`]);

      const sendLog = logs.find(line => line.includes('chat-outbox-send'));
      expect(sendLog).toBeDefined();
      expect(sendLog).toContain('"directConfirm":true');
      expect(sendLog).not.toContain(secretText);
      expect(sendLog).not.toContain(id);
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('does not lose a confirmed POST to a late refresh at the same change cursor', async () => {
    const account = getMobileAuthOwner().accountKey;
    const sentId = '00000000-0000-4000-8000-000000000410';
    const original = h.auth.apiFetch.getMockImplementation()!;
    let readPage = false;
    let holdActors = false;
    let releaseActors = () => {};
    const actorWait = new Promise<void>(resolve => { releaseActors = resolve; });
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') {
        if (holdActors) await actorWait;
        return [];
      }
      if (path.endsWith('/snapshot') && holdActors) readPage = true;
      if (path.endsWith('/messages') && options?.method === 'POST') return { id: sentId, seq: '9007199254740994', revision: 1 };
      return original(path, options);
    });
    function Mounted() {
      useChatOutboxDelivery(account);
      chat = useBotGroupChat(host, id);
      return null;
    }
    try {
      await render(Mounted);
      holdActors = true;
      await act(async () => { chat.reload(); });
      expect(readPage).toBe(true);
      await act(async () => {
        await chat.act('send', { clientId: 'post-during-refresh', text: 'Keep this message', mentions: { all: false, botIds: [] } });
      });
      const expected = { kind: 'ready', group: { messages: [{ id: self }, { id: sentId }] } };
      expect(chat.state).toMatchObject(expected);
      expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
      holdActors = false;
      await act(async () => { releaseActors(); });
      expect(chat.state).toMatchObject(expected);
      expect(peekChatMessages(id)?.page.snapshot.cursor).toBe('1');
      expect(peekChatMessages(id)?.page.messages.map(message => message.id)).toContain(sentId);
      await act(async () => { flushChatMessageCache(); });
      const historyPages = [...h.history.entries()].filter(([name]) => name.startsWith('view-'))
        .map(([, value]) => JSON.parse(value)).filter(value => value.page?.snapshot.room.id === id);
      expect(historyPages).toHaveLength(1);
      expect(historyPages[0].page.messages.map((message: { id: string }) => message.id)).toContain(sentId);
    } finally { releaseActors(); }
  });

  it('fetches /members only once for a combined mention+quote send and aborts pre-POST reads on background', async () => {
    const botId = '00000000-0000-4000-8000-000000000402';
    const quotedId = '00000000-0000-4000-8000-000000000403';
    const sentId = '00000000-0000-4000-8000-000000000404';
    const members = [
      { id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null },
      { id: botId, kind: 'bot', state: 'joined', name: 'Helper', ownerActorId: self, ownerName: 'Me', role: 'member', avatar: null },
    ];
    const quotedMsg = { id: quotedId, seq: '1', authorId: botId, author: { kind: 'bot', name: 'Helper' }, content: [{ type: 'text', text: 'Original' }], createdAt: '2026-11-26T01:00:00Z', deleted: false, threadRootId: null };
    let memberReads = 0;
    let holdNextMembers = false;
    let heldSignal: AbortSignal | undefined;
    let releaseMembers: (() => void) | undefined;
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path, options) => {
      if (path === '/v1/actors') return [];
      if (path.endsWith('/snapshot')) return { room, members, messages: [quotedMsg], cursor: '1' };
      if (path.includes('/messages?')) return [quotedMsg];
      if (path.endsWith('/members')) {
        memberReads++;
        if (holdNextMembers) {
          holdNextMembers = false;
          heldSignal = options?.signal;
          await new Promise<void>(resolve => { releaseMembers = resolve; });
        }
        return members;
      }
      if (path.endsWith(`/messages/${quotedId}`)) return quotedMsg;
      if (path.endsWith('/messages') && options?.method === 'POST') {
        return { id: sentId, seq: '2', authorId: self, author: { kind: 'human', name: 'Me' }, content: options.body.content, createdAt: '2026-11-26T01:01:00Z', deleted: false, threadRootId: null };
      }
      return original(path, options);
    });
    const account = getMobileAuthOwner().accountKey;
    function Mounted() {
      useChatOutboxDelivery(account);
      chat = useBotGroupChat(host, id);
      return null;
    }
    try {
      await render(Mounted);
      memberReads = 0;
      await act(async () => {
        await chat.act('send', {
          clientId: 'mention-and-quote',
          text: '@Helper check this',
          mentions: { all: false, botIds: [botId] },
          quote: { messageId: quotedId, authorKind: 'bot', authorName: 'Helper', text: 'Original' },
        });
        for (let tick = 0; tick < 30; tick++) await Promise.resolve();
      });
      expect(memberReads).toBe(1);
      expect(mobileDurableOutbox.getSnapshot()).toEqual([]);

      h.backgroundBudgetMs = 0;
      holdNextMembers = true;
      await act(async () => {
        await enqueueChatMessage(mobileDurableOutbox, account, id, {
          clientId: 'abort-on-bg',
          text: '@Helper ping',
          mentions: { all: false, botIds: [botId] },
        }, 0);
        for (let tick = 0; tick < 6; tick++) await Promise.resolve();
      });
      expect(heldSignal).toBeDefined();
      expect(heldSignal?.aborted).toBe(false);

      h.appState = 'background';
      await act(async () => { h.foreground.forEach(fn => fn('background')); });
      expect(heldSignal?.aborted).toBe(true);
      expect(h.bgWorkBegin).toHaveBeenCalled();
      expect(h.bgWorkEnd).toHaveBeenCalled();

      await act(async () => {
        releaseMembers?.();
        for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      });
      expect(mobileDurableOutbox.getSnapshot()).toEqual([
        expect.objectContaining({ item: expect.objectContaining({ clientId: 'abort-on-bg' }) }),
      ]);

      h.appState = 'active';
      await act(async () => {
        h.foreground.forEach(fn => fn('active'));
        for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      });
      expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
    } finally {
      h.backgroundBudgetMs = 25_000;
      h.appState = 'active';
      releaseMembers?.();
    }
  });

  it.each([429, 503])('preserves FIFO and honors Retry-After on %s without delaying an unrelated transient retry', async statusWithRetryAfter => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T04:00:00Z'));
    const { setMobileDebugSink } = await import('@/debug/mobileDebugLog');
    const { serializeMobileDebugRecord } = await import('@/debug/mobileDebugRecord');
    const logs: string[] = [];
    setMobileDebugSink((level, scope, args) => { logs.push(serializeMobileDebugRecord(level, scope, args)); });
    const store = mobileDurableOutbox;
    const account = store.getAccountId();
    const roomA = '00000000-0000-4000-8000-000000000501';
    const roomB = '00000000-0000-4000-8000-000000000502';
    const roomC = '00000000-0000-4000-8000-000000000503';
    const roomD = '00000000-0000-4000-8000-000000000504';
    let releaseA!: () => void;
    const roomBOrder: string[] = [];
    let roomCAttempts = 0;
    let roomDAttempts = 0;
    let scheduledTimer: ReturnType<typeof setTimeout> | undefined;
    let scheduledDue = 0;
    const client = {
      personalList: { hidden: () => false },
      syncListState: vi.fn(async () => {}),
      members: vi.fn(async () => []),
      me: vi.fn(async () => self),
      actors: vi.fn(async () => []),
      load: vi.fn(async () => ({ snapshot: { room, members: [], messages: [], cursor: '1' }, messages: [], before: null })),
      send: vi.fn(async (targetRoom: string, input: { clientId: string }) => {
        if (targetRoom === roomA) {
          await new Promise<void>(resolve => { releaseA = resolve; });
          return { id: '00000000-0000-4000-8000-000000000601' };
        }
        if (targetRoom === roomB) {
          roomBOrder.push(`start:${input.clientId}`);
          await Promise.resolve();
          roomBOrder.push(`end:${input.clientId}`);
          return { id: input.clientId === 'b1' ? '00000000-0000-4000-8000-000000000602' : '00000000-0000-4000-8000-000000000603' };
        }
        if (targetRoom === roomC) {
          if (++roomCAttempts === 1) throw Object.assign(new Error('UPSTREAM_BUSY'), { status: 503 });
          return { id: '00000000-0000-4000-8000-000000000604' };
        }
        if (targetRoom === roomD) {
          if (++roomDAttempts === 1) throw Object.assign(new Error(statusWithRetryAfter === 429 ? 'RATE_LIMITED' : 'UPSTREAM_BUSY'), {
            status: statusWithRetryAfter, retryAt: Date.now() + 4_000,
          });
          return { id: '00000000-0000-4000-8000-000000000605' };
        }
        throw new Error('unexpected room');
      }),
    } as any;
    const runner = createChatOutboxDelivery({
      store,
      client,
      current: () => true,
      canRun: () => true,
      respectBackoff: true,
      onRetryScheduled: waitMs => {
        const due = Date.now() + Math.max(0, waitMs);
        if (scheduledTimer && scheduledDue <= due) return;
        if (scheduledTimer) clearTimeout(scheduledTimer);
        scheduledDue = due;
        scheduledTimer = setTimeout(() => {
          scheduledTimer = undefined;
          scheduledDue = 0;
          void runner.send(false);
        }, Math.max(0, waitMs));
      },
      accessLost: async () => {},
    });
    try {
      await enqueueChatMessage(store, account, roomA, { clientId: 'a1', text: 'slow room', mentions: { all: false, botIds: [] } }, 0);
      await enqueueChatMessage(store, account, roomB, { clientId: 'b1', text: 'fast 1', mentions: { all: false, botIds: [] } }, 0);
      await enqueueChatMessage(store, account, roomB, { clientId: 'b2', text: 'fast 2', mentions: { all: false, botIds: [] } }, 1);
      await enqueueChatMessage(store, account, roomC, { clientId: 'c1', text: 'secret-503-body', mentions: { all: false, botIds: [] } }, 0);
      await enqueueChatMessage(store, account, roomD, { clientId: 'd1', text: 'secret-429-body', mentions: { all: false, botIds: [] } }, 0);

      const batch = runner.send(false);
      for (let tick = 0; tick < 40; tick++) await Promise.resolve();

      expect(roomBOrder).toEqual(['start:b1', 'end:b1', 'start:b2', 'end:b2']);
      expect(roomCAttempts).toBe(1);
      expect(roomDAttempts).toBe(1);

      const failLogs = logs.filter(line => line.includes('chat-outbox-send-failed')).join('\n');
      expect(failLogs).toContain('"status":503');
      expect(failLogs).toContain('"status":' + statusWithRetryAfter);
      expect(failLogs).not.toContain('secret-503-body');
      expect(failLogs).not.toContain('secret-429-body');
      expect(failLogs).not.toContain(roomC);
      expect(failLogs).not.toContain(roomD);

      await vi.advanceTimersByTimeAsync(499);
      expect(roomCAttempts).toBe(1);
      expect(roomDAttempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(roomCAttempts).toBe(2);
      expect(roomDAttempts).toBe(1);

      await vi.advanceTimersByTimeAsync(3_499);
      expect(roomDAttempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(roomDAttempts).toBe(2);
      releaseA();
      await batch;
    } finally {
      releaseA?.();
      if (scheduledTimer) clearTimeout(scheduledTimer);
      setMobileDebugSink(undefined);
    }
  });

  it.each([false, true])('parks a cooling room without spinning (account cooldown: %s)', async accountCooling => {
    vi.useFakeTimers();
    const store = mobileDurableOutbox;
    const account = store.getAccountId();
    const second = '00000000-0000-4000-8000-000000000507';
    let retryAt = 0;
    let probes = 0;
    let release = () => {};
    const slow = new Promise<void>(resolve => { release = resolve; });
    const client = createChatServerClient(async <T,>(path: string, method = 'GET') => {
      if (path === '/me') return { actor: { id: self, kind: 'human' } } as T;
      if (method === 'GET') return [] as T;
      if (path.includes(second)) {
        await slow;
        return { id: self } as T;
      }
      if (!retryAt) {
        retryAt = Date.now() + 4_000;
        throw Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAt });
      }
      return { id: self } as T;
    });
    const post = vi.spyOn(client, 'send');
    const runner = createChatOutboxDelivery({ store, client, current: () => true,
      canRun: () => ++probes < 100, respectBackoff: true,
      rateLimitRemainingMs: () => accountCooling ? Math.max(0, retryAt - Date.now()) : 0, accessLost: async () => {} });
    const input = { clientId: 'first', text: 'message', mentions: { all: false, botIds: [] } };
    try {
      await enqueueChatMessage(store, account, id, input, 0);
      await runner.send(false);
      await enqueueChatMessage(store, account, second, { ...input, clientId: 'second' }, 0);
      const next = runner.send(true);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(probes).toBeLessThan(100);
      expect(post.mock.calls.map(([roomId]) => roomId)).toEqual(accountCooling ? [id] : [id, second]);
      await vi.advanceTimersByTimeAsync(1);
      const resumed = runner.send(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(post.mock.calls.map(([roomId]) => roomId)).toEqual(accountCooling ? [id, id, second] : [id, second, id]);
      release();
      await Promise.all([next, resumed]);
    } finally { release(); }
  });

  it.each(['newer page', 'revocation'] as const)('does not overwrite %s when receipt persistence finishes late', async duringWrite => {
    const store = mobileDurableOutbox;
    const account = store.getAccountId();
    const first = { id: self, seq: '1', revision: 1, authorId: self, author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text: 'First' }], createdAt: '2026-11-26T01:00:00Z', deleted: false, threadRootId: null };
    const sentId = '00000000-0000-4000-8000-000000000508';
    const pushed = { ...first, id: '00000000-0000-4000-8000-000000000509', seq: '3' };
    const cache = { version: 1 as const, self, actors: [], page: {
      snapshot: { room: { ...room, response_mode: 'all' as const, speaking_mode: 'auto' as const }, members: [], messages: [first], cursor: '1' }, messages: [first], before: null,
    } };
    await cacheChatMessages(id, cache);
    let release = () => {};
    let entered = () => {};
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const update = store.update.bind(store);
    const spy = vi.spyOn(store, 'update').mockImplementation(async (row, patch) => {
      const saved = await update(row, patch);
      if (patch.state === 'confirming') { entered(); await waiting; }
      return saved;
    });
    const client = createChatServerClient(async <T,>(path: string, method = 'GET') => {
      if (path === '/me') return { actor: { id: self, kind: 'human' } } as T;
      if (method === 'POST') return { id: sentId, seq: '2', revision: 1 } as T;
      throw new Error('Unexpected history request');
    });
    const onPosted = vi.fn(() => store.getSnapshot()[0]?.chat?.messageId);
    const runner = createChatOutboxDelivery({ store, client, current: () => true, canRun: () => true, accessLost: forgetChatMessages, onPosted });
    await enqueueChatMessage(store, account, id, { clientId: 'held-receipt', text: 'Sent', mentions: { all: false, botIds: [] } }, 0);
    const sending = runner.send(false);
    try {
      await writing;
      expect(onPosted).not.toHaveBeenCalled();
      const projection = pendingChatProjection(store.getSnapshot()[0]!);
      expect(projection).toBeDefined();
      if (duringWrite === 'revocation') await forgetChatMessages(id);
      else await cacheChatMessages(id, { ...cache, page: {
        ...cache.page, snapshot: { ...cache.page.snapshot, cursor: '3' }, messages: [pushed, first],
      } });
      release();
      await sending;
      await projection;
      const value = await readChatMessages(id);
      expect(onPosted).toHaveBeenCalledTimes(duringWrite === 'revocation' ? 0 : 1);
      if (duringWrite === 'newer page') expect(onPosted).toHaveReturnedWith(sentId);
      if (duringWrite === 'revocation') {
        expect(value).toBeNull();
        expect([...h.history.keys()].filter(key => key !== 'index.json')).toEqual([]);
      } else {
        expect(value?.page.messages.map(message => message.id)).toEqual([pushed.id, sentId, self]);
        expect(value?.page.snapshot.cursor).toBe('3');
        expect(store.getSnapshot()).toEqual([]);
      }
    } finally { release(); spy.mockRestore(); }
  });

  it('recovers cleanly after an empty send pass without wedging subsequent sends', async () => {
    const store = mobileDurableOutbox;
    const account = store.getAccountId();
    const client = {
      personalList: { hidden: () => false },
      syncListState: vi.fn(async () => {}),
      members: vi.fn(async () => []),
      me: vi.fn(async () => self),
      actors: vi.fn(async () => []),
      load: vi.fn(async () => ({ snapshot: { room, members: [], messages: [], cursor: '1' }, messages: [], before: null })),
      send: vi.fn(async () => ({ id: '00000000-0000-4000-8000-000000000606' })),
    } as any;
    const runner = createChatOutboxDelivery({ store, client, current: () => true, canRun: () => true, accessLost: async () => {} });

    await runner.send(false);
    await enqueueChatMessage(store, account, id, { clientId: 'after-empty', text: 'hello', mentions: { all: false, botIds: [] } }, 0);
    await runner.send(false);
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it('stops only the active thread round from inside a topic view', async () => {
    const rootId = '00000000-0000-4000-8000-000000000701';
    const replyId = '00000000-0000-4000-8000-000000000702';
    const otherRootId = '00000000-0000-4000-8000-000000000703';
    const otherReplyId = '00000000-0000-4000-8000-000000000704';
    const assistantId = '00000000-0000-4000-8000-000000000705';
    const threadExecId = '00000000-0000-4000-8000-000000000706';
    const mainExecId = '00000000-0000-4000-8000-000000000707';
    const otherThreadExecId = '00000000-0000-4000-8000-000000000708';
    const members = [
      { id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null },
      { id: assistantId, kind: 'bot', assistant: true, state: 'joined', name: 'Cindy', ownerActorId: '', ownerName: '', role: 'member', avatar: null },
    ];
    const rootMsg = { id: rootId, seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Topic root' }], createdAt: '2026-10-09', deleted: false, threadRootId: null };
    const replyMsg = { ...rootMsg, id: replyId, seq: '2', threadRootId: rootId };
    const otherReplyMsg = { ...rootMsg, id: otherReplyId, seq: '3', threadRootId: otherRootId };
    const stopPosts: string[] = [];
    let planReads = 0;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      options.assertCurrent();
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' } };
      if (path.endsWith('/snapshot')) return { room, members, messages: [rootMsg, replyMsg, otherReplyMsg], cursor: '3' };
      if (path.endsWith(`/messages/${rootId}`)) return rootMsg;
      if (path.includes('/messages?')) return [replyMsg];
      if (path.endsWith('/plans')) { planReads++; return []; }
      if (path.includes('/execution-failures?')) return [];
      if (path.endsWith('/executions')) return [
        { id: threadExecId, bot_id: assistantId, requester_id: self, source_message_id: replyId, target_thread_root_id: rootId, epoch: 2, status: 'running' },
        { id: mainExecId, bot_id: assistantId, requester_id: self, source_message_id: rootId, target_thread_root_id: null, epoch: 1, status: 'running' },
        { id: otherThreadExecId, bot_id: assistantId, requester_id: self, source_message_id: otherReplyId, target_thread_root_id: otherRootId, epoch: 1, status: 'running' },
      ];
      if (options.method === 'POST' && path.includes('/executions/') && path.endsWith('/control?runEpoch=2')) {
        stopPosts.push(path);
        return {};
      }
      if (options.method === 'POST') { stopPosts.push(path); return {}; }
      return [];
    });
    showChat = true;
    threadRootId = rootId;
    await render();
    await act(async () => { await chat.act('stop'); });
    expect(stopPosts).toEqual([`/v1/conversations/${id}/executions/${threadExecId}/control?runEpoch=2`]);
    expect(planReads).toBe(0);

    h.focused = false;
    await render();
    await expect(chat.act('stop')).rejects.toThrow('OWNER_CHANGED');
  });

  it('evicts idle group history caches under memory pressure while keeping the mounted group room intact', async () => {
    const idleRoomId = '00000000-0000-4000-8000-000000000799';
    const idleRoom = { ...room, id: idleRoomId, name: 'Idle Group' };
    const members = [{ id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null }];
    const activeMsg = { id: '00000000-0000-4000-8000-000000000791', seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Active msg' }], createdAt: '2026-10-09', deleted: false, threadRootId: null };
    const idleMsg = { id: '00000000-0000-4000-8000-000000000792', seq: '1', authorId: self, author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Idle msg' }], createdAt: '2026-10-09', deleted: false, threadRootId: null };
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      options.assertCurrent();
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' } };
      if (path === `/v1/conversations/${id}/snapshot`) return { room, members, messages: [activeMsg], cursor: '1' };
      if (path === `/v1/conversations/${idleRoomId}/snapshot`) return { room: idleRoom, members, messages: [idleMsg], cursor: '1' };
      if (path.includes('/messages?')) return path.includes(id) ? [activeMsg] : [idleMsg];
      if (path.endsWith('/plans') || path.includes('/execution-failures?') || path.endsWith('/executions')) return [];
      return [];
    });

    let activeRoomId = idleRoomId;
    let clientApi!: ReturnType<typeof useChatClient>;
    function SwitchingProbe() {
      clientApi = useChatClient();
      chat = useBotGroupChat(host, activeRoomId);
      return null;
    }

    await render(SwitchingProbe);
    await flushChatMessageCache();
    expect(peekChatMessages(idleRoomId)).not.toBeNull();
    expect(clientApi.client.peekSnapshot(idleRoomId)).toBeDefined();

    activeRoomId = id;
    await render(SwitchingProbe);
    await flushChatMessageCache();
    expect(peekChatMessages(id)).not.toBeNull();
    expect(clientApi.client.peekSnapshot(id)).toBeDefined();

    runMemoryPressureReleasers();

    expect(peekChatMessages(id)).not.toBeNull();
    expect(clientApi.client.peekSnapshot(id)).toBeDefined();
    expect(peekChatMessages(idleRoomId)).toBeNull();
    expect(clientApi.client.peekSnapshot(idleRoomId)).toBeUndefined();
    expect(chat.state.kind).toBe('ready');
  });

  it('shows other members reactions on snapshot-covered topic replies when opening a group topic', async () => {
    const otherMemberId = '00000000-0000-4000-8000-000000000801';
    const rootId = '00000000-0000-4000-8000-000000000802';
    const replyId = '00000000-0000-4000-8000-000000000803';
    const members = [
      { id: self, kind: 'human', state: 'joined', name: 'Me', ownerActorId: self, ownerName: '', role: 'member', avatar: null },
      { id: otherMemberId, kind: 'human', state: 'joined', name: 'Alex', ownerActorId: otherMemberId, ownerName: '', role: 'member', avatar: null },
    ];
    const rootMsg = {
      id: rootId,
      seq: '1',
      authorId: self,
      author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text: 'Topic root' }],
      createdAt: '2026-12-20T01:00:00Z',
      deleted: false,
      threadRootId: null,
    };
    const replyMsg = {
      id: replyId,
      seq: '2',
      authorId: otherMemberId,
      author: { kind: 'human', name: 'Alex' },
      content: [{ type: 'text', text: 'Reply inside topic' }],
      createdAt: '2026-12-20T01:01:00Z',
      deleted: false,
      threadRootId: rootId,
    };
    const threadPageRequests: string[] = [];
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      options.assertCurrent();
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' } };
      if (path === '/v1/actors') return [];
      if (path.endsWith('/snapshot')) {
        return {
          room,
          members,
          messages: [replyMsg, rootMsg],
          reactions: [{ message_id: replyId, emoji: '👍', count: 1, me: false }],
          cursor: '2',
        };
      }
      if (path === `/v1/conversations/${id}/messages?limit=100`) {
        return [{ ...rootMsg, replyCount: 1, reactions: [] }];
      }
      if (path === `/v1/conversations/${id}/messages/${rootId}`) {
        return { ...rootMsg, replyCount: 1, reactions: [] };
      }
      if (path.includes('/messages?') && path.includes(`threadRootId=${rootId}`)) {
        threadPageRequests.push(path);
        return [{ ...replyMsg, reactions: [{ emoji: '👍', count: 1, me: false }] }];
      }
      if (path.includes('/changes?')) return { cursor: '2', changes: [] };
      if (path.endsWith('/plans') || path.includes('/execution-failures?') || path.endsWith('/executions')) return [];
      return [];
    });

    showChat = true;
    threadRootId = undefined;
    await render();
    await vi.waitFor(() => {
      expect(chat.state.kind).toBe('ready');
      expect(chat.state.kind === 'ready' && chat.state.group.messages.some(message => message.id === rootId)).toBe(true);
    });

    threadRootId = rootId;
    await render();
    await vi.waitFor(() => {
      expect(chat.state.kind).toBe('ready');
      expect(chat.state.kind === 'ready' && chat.state.group.messages.some(message => message.id === replyId)).toBe(true);
    });

    expect(threadPageRequests).toEqual([]);
    expect(chat.state.kind).toBe('ready');
    if (chat.state.kind === 'ready') {
      const renderedReply = chat.state.group.messages.find(message => message.id === replyId);
      expect(renderedReply?.reactions).toEqual([{ emoji: '👍', count: 1, me: false }]);
    }
  });

  it('skips executions and plans on 30s poll for unchanged idle groups while keeping non-idle groups refreshed', async () => {
    vi.useFakeTimers();
    try {
      const activeId = '00000000-0000-4000-8000-000000000812';
      const activeRoom = { ...room, id: activeId, name: 'Active Group', head: '2' };
      const idleRoom = { ...room, head: '1' };
      const original = h.auth.apiFetch.getMockImplementation()!;
      const sockets: Array<{ onmessage: ((event: { data: string }) => void) | null; send: ReturnType<typeof vi.fn> }> = [];
      vi.stubGlobal('WebSocket', class {
        readyState = 1; onmessage = null; onopen = null; onclose = null; onerror = null;
        send = vi.fn(); close() {}
        constructor() { sockets.push(this); }
      });
      h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
        if (path.startsWith('/v1/conversations?')) return [idleRoom, activeRoom];
        if (path === `/v1/conversations/${id}/snapshot`) return { room: idleRoom, members: [], messages: [], cursor: '1', reads: [] };
        if (path === `/v1/conversations/${activeId}/snapshot`) return { room: activeRoom, members: [], messages: [], cursor: '2', reads: [] };
        if (path === `/v1/conversations/${activeId}/executions`) {
          return [{ id: '00000000-0000-4000-8000-000000000813', epoch: 1, source_message_id: self, bot_id: activeId, requester_id: self, status: 'needs_input' }];
        }
        return original(path, options);
      });
      await render();
      await act(async () => { sockets.at(-1)!.onmessage!({ data: JSON.stringify({ type: 'ready', actorId: self }) }); });
      h.auth.apiFetch.mockClear();

      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      const paths = h.auth.apiFetch.mock.calls.map(([path]) => String(path));
      expect(paths.some(path => path.includes(`/${id}/executions`) || path.includes(`/${id}/plans`))).toBe(false);
      expect(paths.some(path => path.includes(`/${activeId}/executions`))).toBe(true);
      expect(paths.some(path => path.includes(`/${activeId}/plans`))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves fresher live snapshot metadata when slower disk cache resolves at the same cursor', async () => {
    const memberA = { id: self, kind: 'human' as const, state: 'joined' as const, name: 'Me', ownerActorId: self, ownerName: '', role: 'owner' as const, avatar: null };
    const memberB = { id: '00000000-0000-4000-8000-000000000822', kind: 'human' as const, state: 'joined' as const, name: 'Peer', ownerActorId: '00000000-0000-4000-8000-000000000822', ownerName: '', role: 'member' as const, avatar: null };
    const msg = { id: '00000000-0000-4000-8000-000000000821', seq: '5', authorId: self, author: { kind: 'human' as const, name: 'Me' }, content: [{ type: 'text' as const, text: 'Hi' }], createdAt: '2026-10-09', deleted: false, threadRootId: null };
    const typedRoom = { ...room, kind: 'group' as const, state: 'joined' as const, response_mode: 'all' as const, speaking_mode: 'auto' as const, head: '5' };
    const staleSnap = { room: typedRoom, members: [memberA], messages: [msg], cursor: '5', reads: [] };
    const freshSnap = { room: typedRoom, members: [memberA, memberB], messages: [msg], cursor: '5', reads: [] };

    await cacheChatMessages(id, { version: 1, self, actors: [], page: { snapshot: staleSnap, messages: [msg], before: null } }, true);
    await flushChatMessageCache();
    runMemoryPressureReleasers();
    expect(peekChatMessages(id)).toBeNull();

    let releaseLoad!: () => void;
    const loadGate = new Promise<void>(resolve => { releaseLoad = resolve; });
    const original = h.auth.apiFetch.getMockImplementation()!;
    let firstSnap = true;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      if (path.startsWith('/v1/conversations?')) return [{ ...room, head: '5' }];
      if (path === `/v1/conversations/${id}/snapshot`) {
        if (!firstSnap) await loadGate;
        firstSnap = false;
        return freshSnap;
      }
      if (path.startsWith(`/v1/conversations/${id}/messages?`)) {
        await loadGate;
        return [msg];
      }
      return original(path, options);
    });

    await render();
    showChat = true;
    await render();
    expect(chat.state.kind).toBe('ready');
    if (chat.state.kind === 'ready') expect(chat.state.group.members).toHaveLength(2);
    releaseLoad();
    await render();
  });

  it('keeps a restored hidden group when /conversations finishes before /conversation-list-state', async () => {
    h.auth.accountGeneration = 106;
    let hidden = true;
    let listRevision = 1;
    let holdListState: Promise<void> | null = null;
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path.startsWith('/v1/conversation-list-state?')) {
        if (holdListState) await holdListState;
        return [{ conversationId: id, hidden, revision: listRevision }];
      }
      if (path.startsWith('/v1/conversations?')) return [{ ...room, head: '1' }];
      return original(path, options);
    });

    await render();
    expect(roster.items).toHaveLength(0);

    hidden = false;
    listRevision += 1;
    let releaseListState!: () => void;
    holdListState = new Promise<void>(resolve => { releaseListState = resolve; });
    h.auth.apiFetch.mockClear();
    let refreshDone!: Promise<void>;
    await act(async () => { refreshDone = roster.refresh(); });
    await vi.waitFor(() => {
      expect(h.auth.apiFetch.mock.calls.some(([path]) => String(path).startsWith('/v1/conversations?'))).toBe(true);
    });
    releaseListState();
    await act(async () => { await refreshDone; });
    expect(roster.items.map(row => row.item.ref.id)).toEqual([id]);
  });

  it('retries failed activity reads on the 30s poll instead of treating undefined activity as idle', async () => {
    vi.useFakeTimers();
    try {
      const original = h.auth.apiFetch.getMockImplementation()!;
      const sockets: Array<{ onmessage: ((event: { data: string }) => void) | null; send: ReturnType<typeof vi.fn> }> = [];
      vi.stubGlobal('WebSocket', class {
        readyState = 1; onmessage = null; onopen = null; onclose = null; onerror = null;
        send = vi.fn(); close() {}
        constructor() { sockets.push(this); }
      });
      let failPlans = true;
      h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
        if (path.startsWith('/v1/conversations?')) return [{ ...room, head: '1' }];
        if (path === `/v1/conversations/${id}/snapshot`) return { room: { ...room, head: '1' }, members: [], messages: [], cursor: '1', reads: [] };
        if (path === `/v1/conversations/${id}/plans`) {
          if (failPlans) throw new Error('TEMP_UNAVAILABLE');
          return [{ status: 'waiting', creator_id: self }];
        }
        return original(path, options);
      });
      await render();
      await act(async () => { sockets.at(-1)!.onmessage!({ data: JSON.stringify({ type: 'ready', actorId: self }) }); });
      expect(roster.items.find(row => row.item.ref.id === id)?.item.display.teammateActivity).toBeUndefined();

      failPlans = false;
      h.auth.apiFetch.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
      });
      expect(roster.items.find(row => row.item.ref.id === id)?.item.display.teammateActivity?.phase).toBe('needs-interaction');
    } finally {
      vi.useRealTimers();
    }
  });

  it('excludes access-lost and archived rooms from intermediate progressive roster updates', async () => {
    const rooms = Array.from({ length: 5 }, (_, idx) => ({
      ...room,
      id: `00000000-0000-4000-8000-${String(860 + idx).padStart(12, '0')}`,
      name: `Progressive Group ${idx + 1}`,
      head: '1',
      updated_at: `2026-10-09T00:00:0${5 - idx}Z`,
    }));
    let releaseSecondBatch!: () => void;
    const holdSecondBatch = new Promise<void>(resolve => { releaseSecondBatch = resolve; });
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      if (path.startsWith('/v1/conversations?')) return rooms;
      if (path === `/v1/conversations/${rooms[0]!.id}/snapshot`) {
        throw Object.assign(new Error('FORBIDDEN'), { status: 403 });
      }
      if (path === `/v1/conversations/${rooms[1]!.id}/snapshot`) {
        return { room: { ...rooms[1]!, archived: true }, members: [], messages: [], cursor: '1', reads: [] };
      }
      if (path === `/v1/conversations/${rooms[4]!.id}/snapshot`) {
        await holdSecondBatch;
        return { room: rooms[4]!, members: [], messages: [], cursor: '1', reads: [] };
      }
      const match = path.match(/^\/v1\/conversations\/([^/]+)\/snapshot$/);
      if (match) {
        const target = rooms.find(candidate => candidate.id === match[1])!;
        return { room: target, members: [], messages: [], cursor: '1', reads: [] };
      }
      return original(path, options);
    });

    await render();
    await vi.waitFor(() => {
      expect(roster.items.map(row => row.item.ref.id)).toEqual([rooms[2]!.id, rooms[3]!.id, rooms[4]!.id]);
    });

    await act(async () => {
      releaseSecondBatch();
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    });
    expect(roster.items.map(row => row.item.ref.id)).toEqual([rooms[2]!.id, rooms[3]!.id, rooms[4]!.id]);
  });

  it('discovers a group joined between focus and websocket ready without re-reading unchanged rooms', async () => {
    const joinedId = '00000000-0000-4000-8000-000000000841';
    const joinedRoom = { ...room, id: joinedId, name: 'Joined Group', head: '1' };
    let listRooms = [{ ...room, head: '1' }];
    const sockets: Array<{ onmessage: ((event: { data: string }) => void) | null; send: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal('WebSocket', class {
      readyState = 1; onmessage = null; onopen = null; onclose = null; onerror = null;
      send = vi.fn(); close() {}
      constructor() { sockets.push(this); }
    });
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      if (path.startsWith('/v1/conversations?')) return listRooms;
      if (path === `/v1/conversations/${id}/snapshot`) return { room: { ...room, head: '1' }, members: [], messages: [], cursor: '1', reads: [] };
      if (path === `/v1/conversations/${joinedId}/snapshot`) return { room: joinedRoom, members: [], messages: [], cursor: '1', reads: [] };
      return original(path, options);
    });

    await render();
    expect(roster.items.map(row => row.item.ref.id)).toEqual([id]);

    listRooms = [{ ...room, head: '1' }, joinedRoom];
    h.auth.apiFetch.mockClear();
    await act(async () => {
      sockets.at(-1)!.onmessage!({ data: JSON.stringify({ type: 'ready', actorId: self }) });
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(roster.items.map(row => row.item.ref.id)).toEqual([id, joinedId]);
    });
    const paths = h.auth.apiFetch.mock.calls.map(([path]) => String(path));
    expect(paths.some(path => path.includes(`/${id}/snapshot`) || path.includes(`/${id}/executions`))).toBe(false);
    expect(paths.some(path => path.includes(`/${joinedId}/snapshot`))).toBe(true);
  });

  it('waits for prefetched activity requests to settle before starting the next batch when snapshots fail', async () => {
    const rooms = Array.from({ length: 5 }, (_, idx) => ({
      ...room,
      id: `00000000-0000-4000-8000-${String(850 + idx).padStart(12, '0')}`,
      name: `Batch Group ${idx + 1}`,
      head: '1',
      updated_at: `2026-10-09T00:00:0${5 - idx}Z`,
    }));
    let releaseFirstBatchActivity!: () => void;
    const holdFirstBatchActivity = new Promise<void>(resolve => { releaseFirstBatchActivity = resolve; });
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      if (path.startsWith('/v1/conversations?')) return rooms;
      if (path.endsWith('/snapshot')) {
        throw Object.assign(new Error('SNAPSHOT_DOWN'), { status: 500 });
      }
      if (path === `/v1/conversations/${rooms[0]!.id}/executions`) {
        await holdFirstBatchActivity;
        return [];
      }
      return original(path, options);
    });

    await render();
    await vi.waitFor(() => {
      expect(h.auth.apiFetch.mock.calls.some(([path]) => path === `/v1/conversations/${rooms[0]!.id}/executions`)).toBe(true);
    });
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    expect(h.auth.apiFetch.mock.calls.some(([path]) => String(path).includes(rooms[4]!.id))).toBe(false);

    await act(async () => {
      releaseFirstBatchActivity();
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(h.auth.apiFetch.mock.calls.some(([path]) => path === `/v1/conversations/${rooms[4]!.id}/snapshot`)).toBe(true);
    });
  });
});
