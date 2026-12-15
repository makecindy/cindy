// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(), media: vi.fn(),
  accountGeneration: 1, focused: true,
  appState: { currentState: 'active', listeners: new Set<(state: string) => void>() },
  listeners: new Set<(deviceId: string, payload: { collectionId: string; resourceRefs?: { id: string; kind: string; collectionId: string }[] }) => void>(),
  link: {
    status: 'online', connectionEpoch: 1, presenceVersion: 1,
    getPresenceAvailability: vi.fn(() => true as boolean | null),
    invoke: vi.fn(), openLink: vi.fn(async () => undefined),
    subscribe: vi.fn(async () => undefined), unsubscribe: vi.fn(async () => undefined),
    onRemoteResourceChanged: vi.fn(),
  },
}));
vi.mock('react-native', () => ({ AppState: { get currentState() { return h.appState.currentState; }, addEventListener: (_: string, callback: (state: string) => void) => { h.appState.listeners.add(callback); return { remove: () => h.appState.listeners.delete(callback) }; } } }));
vi.mock('expo-router', async () => { const { useEffect } = await import('react'); return { useFocusEffect: (effect: () => void) => useEffect(() => h.focused ? effect() : undefined, [effect, h.focused]) }; });
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'owner' }, accountGeneration: h.accountGeneration }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/session/remoteReadReplay', () => ({
  getMobilePendingRemoteReadDevices: () => [],
  publishMobileReplayedScheduleReads: vi.fn(),
  replayMobilePendingRemoteReadsForDevice: vi.fn(async () => {}),
  subscribeMobileRemoteReadsQueued: () => () => {},
}));
vi.mock('@/session/scheduleIndex', () => ({ invalidateScheduleIndexForDevice: vi.fn(), loadSharedSessionScheduleIndex: vi.fn() }));
vi.mock('@/chat/useChatServer', () => ({ useChatServerGroup: () => ({ isListHidden: () => false, acceptListState: async () => {}, media: h.media }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  subscribeMobileAuthOwner: () => () => {},
  getMobileAuthOwner: () => ({ accountId: 'owner', generation: h.accountGeneration }),
  isMobileAuthOwnerCurrent: (owner: { generation: number }) => owner.generation === h.accountGeneration,
}));
vi.mock('@/session/remoteHistoryDiskCache', () => ({
  historyDiskAuthority: (device: string, group: string) => {
    const generation = h.accountGeneration;
    return { key: `${generation}:${device}:${group}`, current: () => generation === h.accountGeneration };
  },
  readConversationDisk: vi.fn(async (authority: { key: string }, valid: (value: unknown) => boolean) => {
    const value = h.disk.get(authority.key); return valid(value) ? value : null;
  }),
  writeConversationDisk: async (authority: { key: string }, value: unknown) => { h.disk.set(authority.key, value); return true; },
  clearHistoryDisk: async () => { h.disk.clear(); },
}));
vi.mock('@/device-link/remoteStatus', async () => ({ formatRemoteError: (await import('@cindy/maker-shared/device-link-contract')).formatRemoteError }));

import { useBotGroupChat } from '@/session/useBotGroupChat';
import { useMobileRemoteReadRecovery } from '@/session/useMobileRemoteReadRecovery';
import { localNetworkStore } from '@/device-link/localNetworkStatus';
import { readConversationDisk } from '@/session/remoteHistoryDiskCache';
import { botGroupViewTopic } from '@cindy/device-link';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = { deviceId: 'mac', deviceName: 'Mac' };
const groupData = (name: string) => ({
  id: 'g1', name, members: [{ botId: 'mimi', name: '咪咪', avatar: '', avatarColor: '', status: 'active' }],
  messages: [], plans: [], round: { status: 'idle', speakers: [], canContinue: false },
});
const resource = (name: string) => ({
  ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' }, revision: name, display: { title: name }, links: [],
  blocks: [{ id: 'chat', primitive: 'bot-group-chat', fallbackMarkdown: '', data: groupData(name) }],
});
let root: Root | undefined;
let result: ReturnType<typeof useBotGroupChat>;
function Probe() { result = useBotGroupChat(host, 'g1'); return null; }
async function render() { root ??= createRoot(document.createElement('div')); await act(async () => root!.render(createElement(Probe))); }
const reads = () => h.link.invoke.mock.calls.filter((call) => call[1] === 'maker:remote-resources:get');
const readWrites = () => h.link.invoke.mock.calls.filter(call => call[1] === 'maker:remote-resources:invoke' && call[2][0].actionId === 'read');
function RecoveryProbe() {
  useMobileRemoteReadRecovery(h.link.invoke, readyGeneration, `${h.accountGeneration}:${h.link.connectionEpoch}`, h.link.openLink);
  return null;
}
function readyGeneration(deviceId: string) {
  return deviceId === 'mac' && h.link.getPresenceAvailability() ? `${h.accountGeneration}:${h.link.connectionEpoch}` : undefined;
}
async function renderRecovery() {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(RecoveryProbe)));
}
async function push(payload: Parameters<typeof h.listeners extends Set<infer L> ? L : never>[1], deviceId = 'mac') {
  await act(async () => {
    h.listeners.forEach((listener) => listener(deviceId, payload));
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
}

beforeEach(() => {
  localNetworkStore.update();
  h.focused = true; h.accountGeneration++; h.disk.clear(); h.appState.currentState = 'active'; h.appState.listeners.clear();
  vi.clearAllMocks(); h.listeners.clear(); h.link.status = 'online';
  h.link.getPresenceAvailability.mockReturnValue(true);
  h.link.onRemoteResourceChanged.mockImplementation((listener) => { h.listeners.add(listener); return () => h.listeners.delete(listener); });
  h.link.invoke.mockImplementation(async (_deviceId: string, channel: string) => channel === 'maker:remote-resources:get' ? resource('官网') : { effects: [] });
});
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.useRealTimers(); });

it('reads the group with the chat primitive and follows its change pushes', async () => {
  await render();
  expect(result.state).toMatchObject({ kind: 'ready', group: { id: 'g1', name: '官网' } });
  expect(reads()[0]![2][0]).toMatchObject({ ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' } });
  expect(reads()[0]![2][0].client.primitives).toContain('bot-group-chat');
  expect(h.link.subscribe).toHaveBeenCalledWith(expect.stringMatching(/^bot-group:g1:focus:/), 'mac', ['sessions']);
  expect(result.online).toBe(true);

  h.link.invoke.mockImplementation(async () => resource('新名字'));
  await push({ collectionId: 'bot-groups', resourceRefs: [{ collectionId: 'bot-groups', kind: 'bot-group', id: 'other' }] });
  await push({ collectionId: 'teammates' });
  await push({ collectionId: 'bot-groups' }, 'pc');
  expect(reads()).toHaveLength(1);
  await act(async () => {
    for (let index = 0; index < 3; index += 1) h.listeners.forEach((listener) => listener('mac', { collectionId: 'bot-groups', resourceRefs: [{ collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' }] }));
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(reads()).toHaveLength(2);
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '新名字' } });
});

it('exposes server media only after a current read-only group detail is verified', async () => {
  let resolveRead!: (snapshot: unknown) => void;
  h.link.invoke.mockImplementation((_, channel) => channel === 'maker:remote-resources:get'
    ? new Promise(resolve => { resolveRead = resolve; }) : Promise.resolve({ effects: [] }));
  await render();
  expect(result.media).toBeUndefined();
  expect(h.media).not.toHaveBeenCalled();
  const snapshot = resource('Cloud group');
  snapshot.blocks[0]!.primitive = 'bot-group-chat-read-only';
  Object.assign(snapshot.blocks[0]!.data, { serverBacked: true, supportsGroupExecution: false });
  await act(async () => { resolveRead(snapshot); });
  expect(result.media).toBe(h.media);
  expect(result.verified).toBe(true);
  expect(h.media).not.toHaveBeenCalled();
  h.link.getPresenceAvailability.mockReturnValue(false);
  await render();
  expect(result.media).toBeUndefined();
});

it.each([
  null,
  'http://cdn.example.com/group.png',
  'https://user:pass@cdn.example.com/group.png',
  'not-a-url',
])('keeps the group picture from the computer and drops it on refresh with %s', async replacement => {
  const picture = 'https://cdn.example.com/group.png';
  let avatarUrl: string | null = picture;
  h.link.invoke.mockImplementation(async () => {
    const snapshot = resource('Cloud group');
    snapshot.blocks[0]!.primitive = 'bot-group-chat-read-only';
    Object.assign(snapshot.blocks[0]!.data, { serverBacked: true, avatarUrl });
    return snapshot;
  });
  await render();
  expect(result.state).toMatchObject({ kind: 'ready', group: { avatarUrl: picture } });

  avatarUrl = replacement;
  await push({ collectionId: 'bot-groups' });
  expect(reads()).toHaveLength(2);
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: 'Cloud group' } });
  expect(result.state).not.toHaveProperty('group.avatarUrl');
});

it('reads back the group assistant after a remote write', async () => {
  let enabled = true;
  h.link.invoke.mockImplementation(async (device, channel, args) => {
    expect(device).toBe(host.deviceId);
    const snapshot = resource('Room');
    if (channel === 'maker:remote-resources:get') {
      expect(args[0].ref.id).toBe('g1');
      Object.assign(snapshot.blocks[0].data, { supportsGroupAssistant: true, assistantEnabled: enabled, supportsAssistantManagement: true });
      return snapshot;
    }
    expect(args[0]).toMatchObject({ actionId: 'set-assistant', resourceRef: { id: 'g1' }, input: { assistant: false, expectedRevision: 5 } });
    enabled = false;
    return { effects: [] };
  });
  await render();
  expect(result.state).toMatchObject({ kind: 'ready', group: { assistantEnabled: true } });
  await act(async () => { await result.act('set-assistant', { assistant: false, expectedRevision: 5 }); });
  expect(result.state).toMatchObject({ kind: 'ready', group: { assistantEnabled: false } });
});

it('reopens a saved legacy group while the computer read remains pending', async () => {
  await render();
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '官网' } });
  expect(result.verified).toBe(true);
  act(() => root?.unmount()); root = undefined;
  h.link.invoke.mockReturnValue(new Promise(() => {}));
  await render();
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '官网' } });
  expect(result.verified).toBe(false);
});

it('reuses the warm group without reading an older disk snapshot', async () => {
  await render();
  act(() => root?.unmount()); root = undefined;
  for (const key of h.disk.keys()) h.disk.set(key, resource('older disk snapshot'));
  vi.mocked(readConversationDisk).mockClear();
  h.link.invoke.mockReturnValue(new Promise(() => {}));
  await render();
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '官网' } });
  expect(readConversationDisk).not.toHaveBeenCalled();
});

it('keeps equal group snapshots stable and shares unchanged timeline data after a metadata update', async () => {
  vi.useFakeTimers();
  await render();
  const first = result.state;
  for (let i = 0; i < 10; i++) await pushRecovery();
  expect(reads()).toHaveLength(11);
  expect(result.state).toBe(first);
  h.link.invoke.mockImplementation(async () => resource('新名字'));
  await pushRecovery();
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '新名字' } });
  if (first.kind === 'ready' && result.state.kind === 'ready') {
    expect(result.state.group.messages).toBe(first.group.messages);
    expect(result.state.group.members).toBe(first.group.members);
  }
});

it('keeps the conversation on a failed re-read, and reports a missing group', async () => {
  await render();
  h.link.invoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
  await push({ collectionId: 'bot-groups' });
  expect(result.state.kind).toBe('ready');
  h.link.invoke.mockRejectedValue(Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' }));
  await push({ collectionId: 'bot-groups' });
  expect(result.state.kind).toBe('missing');
});

it('shows an error when the first read fails or the data is unreadable', async () => {
  h.link.invoke.mockResolvedValue({ ...resource('x'), blocks: [{ id: 'chat', primitive: 'markdown', fallbackMarkdown: 'x' }] });
  await render();
  expect(result.state.kind).toBe('error');
});

it('runs actions on the group and re-reads after success and refusal', async () => {
  await render();
  await act(async () => { await result.act('plan-start', { planId: 'p1' }); });
  const invokeCall = h.link.invoke.mock.calls.find((call) => call[1] === 'maker:remote-resources:invoke')!;
  expect(invokeCall[2][0]).toMatchObject({
    collectionId: 'bot-groups', actionId: 'plan-start', input: { planId: 'p1' },
    resourceRef: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' },
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(reads()).toHaveLength(2);
  h.link.invoke.mockImplementation(async (_deviceId: string, channel: string) => {
    if (channel === 'maker:remote-resources:invoke') throw Object.assign(new Error('PLAN_CLOSED'), { code: 'INVALID_PARAMS' });
    return resource('官网');
  });
  await act(async () => { await expect(result.act('plan-continue', { planId: 'p1' })).rejects.toThrow('PLAN_CLOSED'); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(reads()).toHaveLength(3);
});

it('treats a computer known to be offline as unavailable for actions and distinguishes confirmed hostOffline from phone network loss', async () => {
  h.link.getPresenceAvailability.mockReturnValue(false);
  await render();
  expect(result.online).toBe(false);
  expect(result.hostOffline).toBe(true);

  act(() => localNetworkStore.update({ type: 'NONE', isConnected: false }));
  await render();
  expect(result.online).toBe(false);
  expect(result.hostOffline).toBe(false);

  act(() => localNetworkStore.update({ type: 'WIFI', isConnected: true }));
  h.link.status = 'connecting';
  await render();
  expect(result.online).toBe(false);
  expect(result.hostOffline).toBe(false);
});

it('forwards only the measured message to a read-capable host without a re-read loop', async () => {
  const row = (id: string, sequence: number) => ({ id, sequence, kind: 'message', authorKind: 'user', isSelf: false, authorBotId: 'mimi',
    authorName: '咪咪', content: id, mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: sequence });
  const data = { ...groupData('官网'), serverBacked: true, supportsReadReceipts: true, messages: [row('seen', 1), row('newer-unseen', 2)] };
  h.link.invoke.mockImplementation(async (_deviceId: string, channel: string) => channel === 'maker:remote-resources:get'
    ? { ...resource('官网'), blocks: [{ id: 'chat', primitive: 'bot-group-chat', fallbackMarkdown: '', data }] } : { effects: [] });
  await render();
  expect(result.state).toMatchObject({ kind: 'ready', group: { messages: [expect.objectContaining({ isSelf: false }), expect.objectContaining({ isSelf: false })] } });
  await act(async () => { await result.markRead!(['seen']); });
  const request = h.link.invoke.mock.calls.find(call => call[1] === 'maker:remote-resources:invoke')!;
  expect(request[2][0]).toMatchObject({ actionId: 'read', input: { messageId: 'seen' } });
  expect(reads()).toHaveLength(1);
});

it.each(['receipt', 'local'])('replays a %s read after leaving the group without reopening it', async kind => {
  const snapshot = resource('Room');
  Object.assign(snapshot.blocks[0]!.data, {
    supportsReadReceipts: kind === 'receipt', supportsLocalReadSync: kind === 'local',
    messages: [{ id: 'seen', sequence: 1, kind: 'message', authorKind: 'user', content: 'seen', createdAt: 10 }],
  });
  let failed = true;
  h.link.invoke.mockImplementation(async (_device, channel, _args, options) => {
    options?.preSend?.();
    if (channel === 'maker:remote-resources:get') return snapshot;
    if (failed) throw new Error('[NOT_CONNECTED] disconnected');
    return { effects: [] };
  });
  await render();
  await act(async () => { await result.markRead!(['seen']); });
  expect(readWrites()).toHaveLength(1);
  act(() => root!.unmount()); root = undefined;
  h.link.getPresenceAvailability.mockReturnValue(false);
  await renderRecovery();
  expect(readWrites()).toHaveLength(1);
  failed = false;
  h.link.getPresenceAvailability.mockReturnValue(true); h.link.connectionEpoch++;
  await renderRecovery();
  expect(readWrites()).toHaveLength(2);
  expect(readWrites()[1]![2][0]).toMatchObject({ actionId: 'read', resourceRef: { id: 'g1' },
    input: kind === 'local' ? { at: 10 } : { messageId: 'seen' } });
  expect(reads()).toHaveLength(1);
  h.link.connectionEpoch++;
  await renderRecovery();
  expect(readWrites()).toHaveLength(2);
});

it('reopens a restarted host link before replaying a read after leaving the group', async () => {
  const snapshot = resource('Room');
  Object.assign(snapshot.blocks[0]!.data, {
    supportsReadReceipts: true,
    messages: [{ id: 'seen', sequence: 1, kind: 'message', authorKind: 'user', content: 'seen', createdAt: 10 }],
  });
  let available = false;
  let linked = true;
  const sent: unknown[] = [];
  h.link.openLink.mockImplementation(async () => { if (available) linked = true; });
  h.link.invoke.mockImplementation(async (_device, channel, args, options) => {
    options?.preSend?.();
    if (channel === 'maker:remote-resources:get') return snapshot;
    if (!available) throw new Error('[NOT_CONNECTED] host restarting');
    if (!linked) throw new Error('[LINK_NOT_OPEN] host closed the link');
    sent.push(args[0].input);
    return { effects: [] };
  });
  await render();
  await act(async () => { await result.markRead!(['seen']); });
  act(() => root!.unmount()); root = undefined;
  linked = false;
  h.link.getPresenceAvailability.mockReturnValue(false);
  await renderRecovery();
  available = true;
  h.link.getPresenceAvailability.mockReturnValue(true);
  h.link.connectionEpoch++;
  await renderRecovery();
  expect(sent).toEqual([{ messageId: 'seen' }]);
  expect(reads()).toHaveLength(1);
});

async function pushRecovery() {
  await act(async () => {
    h.listeners.forEach(listener => listener('mac', { collectionId: 'bot-groups' }));
    await vi.advanceTimersByTimeAsync(150);
  });
}

it.each(['[REQUEST_TIMEOUT] timed out', '[SERVICE_ERROR] temporarily unavailable'])('recovers a failed refresh without another push: %s', async message => {
  vi.useFakeTimers();
  await render();
  h.link.invoke.mockRejectedValueOnce(new Error(message)).mockResolvedValue(resource('已完成 · 结果已送达'));
  await pushRecovery();
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '官网' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '已完成 · 结果已送达' } });
  const count = reads().length;
  await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
  expect(reads()).toHaveLength(count);
});

it('keeps first-read and permanent failures manual, and cancels recovery after NOT_FOUND', async () => {
  vi.useFakeTimers();
  h.link.invoke.mockRejectedValue(new Error('[REQUEST_TIMEOUT] timed out'));
  await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(result.state.kind).toBe('error'); expect(reads()).toHaveLength(1);
  h.link.invoke.mockResolvedValue(resource('官网'));
  await act(async () => { result.reload(); });
  h.link.invoke.mockRejectedValue(new Error('[PERMISSION_DENIED] denied'));
  await pushRecovery();
  const count = reads().length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(reads()).toHaveLength(count);
  h.link.invoke.mockRejectedValue(new Error('[REQUEST_TIMEOUT] timed out'));
  await pushRecovery();
  h.link.invoke.mockRejectedValue(new Error('NOT_FOUND'));
  await pushRecovery();
  expect(result.state.kind).toBe('missing');
  const missingCount = reads().length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(reads()).toHaveLength(missingCount);
});

it('does not recover off-screen or in the background, and resumes on foreground', async () => {
  vi.useFakeTimers();
  await render();
  h.link.invoke.mockRejectedValue(new Error('[REQUEST_TIMEOUT] timed out'));
  await pushRecovery();
  h.focused = false; await render();
  const count = reads().length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(reads()).toHaveLength(count);
  h.focused = true; await render();
  await act(async () => { h.appState.currentState = 'background'; h.appState.listeners.forEach(fn => fn('background')); });
  const backgroundCount = reads().length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(reads()).toHaveLength(backgroundCount);
  h.link.invoke.mockResolvedValue(resource('已完成'));
  await act(async () => { h.appState.currentState = 'active'; h.appState.listeners.forEach(fn => fn('active')); });
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '已完成' } });
});

it('holds on-device group interest through a quiet interval and releases on background and blur', async () => {
  vi.useFakeTimers();
  await render();
  const topic = botGroupViewTopic('g1');
  const viewCalls = (calls: unknown[][]) => calls.filter(call => (call[2] as string[]).includes(topic));
  expect(viewCalls(h.link.subscribe.mock.calls)).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(120_001); });
  expect(reads()).toHaveLength(1);
  expect(viewCalls(h.link.unsubscribe.mock.calls)).toHaveLength(0);

  await act(async () => { h.appState.currentState = 'background'; h.appState.listeners.forEach(fn => fn('background')); });
  expect(viewCalls(h.link.unsubscribe.mock.calls)).toHaveLength(1);
  await act(async () => { h.appState.currentState = 'active'; h.appState.listeners.forEach(fn => fn('active')); });
  expect(viewCalls(h.link.subscribe.mock.calls)).toHaveLength(2);
  h.focused = false; await render();
  expect(viewCalls(h.link.unsubscribe.mock.calls)).toHaveLength(2);
});

it('forgets the previous owner recovery and stops reading after unmount', async () => {
  vi.useFakeTimers();
  await render();
  h.link.invoke.mockRejectedValue(new Error('[REQUEST_TIMEOUT] timed out'));
  await pushRecovery();
  h.accountGeneration++; await render();
  const count = reads().length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(result.state.kind).toBe('error'); expect(reads()).toHaveLength(count);
  h.link.invoke.mockResolvedValue(resource('新账号'));
  await act(async () => { result.reload(); });
  h.link.invoke.mockRejectedValue(new Error('[REQUEST_TIMEOUT] timed out'));
  await pushRecovery();
  act(() => root!.unmount()); root = undefined;
  const unmountedCount = reads().length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(reads()).toHaveLength(unmountedCount);
});

it('recovers when a queued refresh fails before the first successful state commits', async () => {
  vi.useFakeTimers();
  let finish!: (value: ReturnType<typeof resource>) => void;
  h.link.invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error('[REQUEST_TIMEOUT] timed out')).mockResolvedValue(resource('最终结果'));
  await render();
  await act(async () => { result.reload(); finish(resource('官网')); });
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '官网' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(result.state).toMatchObject({ kind: 'ready', group: { name: '最终结果' } });
});

function delayedGroupCache() {
  let finish!: (snapshot: ReturnType<typeof resource>) => void;
  vi.mocked(readConversationDisk).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  return () => act(async () => { finish(resource('Saved')); });
}

it.each(['[REQUEST_TIMEOUT] timeout', '[HOST_NOT_READY] starting'])(
  'retries a transient host failure when the saved group appears after %s', async error => {
    vi.useFakeTimers();
    const showCache = delayedGroupCache();
    const updated = resource('Updated');
    Object.assign(updated.blocks[0]!.data, { messages: [
      { id: 'recent', sequence: 2, kind: 'message', authorKind: 'user', content: 'Done', createdAt: 2 },
    ] });
    h.link.invoke.mockRejectedValueOnce(new Error(error)).mockResolvedValue(updated);
    await render();
    expect(result.state.kind).toBe('error');
    await act(async () => { await vi.advanceTimersByTimeAsync(error.includes('HOST_NOT_READY') ? 35_000 : 50); });
    expect(reads()).toHaveLength(1);
    await showCache();
    expect(result.state).toMatchObject({ kind: 'ready', group: { name: 'Saved' } });
    expect(result.verified).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(reads()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(result.state).toMatchObject({ kind: 'ready', group: { messages: [{ id: 'recent' }] } });
    expect(result.verified).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(reads()).toHaveLength(2);
    expect(readWrites()).toHaveLength(0);
  },
);

it.each(['permanent', 'missing', 'account', 'switching', 'background', 'blur', 'refreshed'] as const)(
  'does not schedule a late cached group recovery after %s', async mode => {
    vi.useFakeTimers();
    const showCache = delayedGroupCache();
    const error = mode === 'permanent' ? '[INVALID_PARAMS] invalid'
      : mode === 'missing' ? '[NOT_FOUND] gone' : '[SERVICE_ERROR] unavailable';
    h.link.invoke.mockRejectedValueOnce(new Error(error));
    await render();
    if (mode === 'account') { h.accountGeneration++; await render(); }
    if (mode === 'background') act(() => {
      h.appState.currentState = 'background';
      h.appState.listeners.forEach(fn => fn('background'));
    });
    if (mode === 'blur') { h.focused = false; await render(); }
    if (mode === 'refreshed') await act(async () => { result.reload(); });
    const before = reads().length;
    await showCache();
    if (mode === 'switching') h.accountGeneration++;
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(reads()).toHaveLength(before);
    if (mode === 'missing') expect(result.state.kind).toBe('missing');
    if (mode === 'account' || mode === 'refreshed') expect(result.verified).toBe(true);
  },
);
