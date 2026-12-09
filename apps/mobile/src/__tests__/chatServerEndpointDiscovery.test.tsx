// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBundledEndpointManifest } from '@cindy/maker-shared/client-endpoints';

const h = vi.hoisted(() => ({
  auth: { user: { id: 'phone-owner' }, accountGeneration: 1, apiFetch: vi.fn(), getAccessToken: vi.fn() },
  storage: new Map<string, string>(),
  history: new Map<string, string>(),
  sockets: [] as any[],
}));
vi.mock('expo-file-system', () => ({ Paths: { cache: { uri: 'file:///cache/' } } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'fixture-generation' }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => h.storage.get(key) ?? null,
  setItem: async (key: string, value: string) => { h.storage.set(key, value); },
  mergeItem: async (key: string, value: string) => {
    h.storage.set(key, JSON.stringify({ ...JSON.parse(h.storage.get(key) ?? '{}'), ...JSON.parse(value) }));
  },
  getAllKeys: async () => [...h.storage.keys()],
  removeItem: async (key: string) => { h.storage.delete(key); },
} }));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  files: async () => [...h.history.keys()], read: async (key: string) => h.history.get(key) ?? null,
  write: async (key: string, value: string) => { h.history.set(key, value); },
  remove: async (key: string) => { h.history.delete(key); },
}) }));
vi.mock('@/session/mobileDurableOutbox', async () => {
  const { createDurableOutbox } = await import('@/session/durableOutbox');
  const { default: storage } = await import('@react-native-async-storage/async-storage');
  return { mobileDurableOutbox: createDurableOutbox(storage) };
});
vi.mock('react-native', () => ({ AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } }));
vi.mock('expo-router', async () => { const { useEffect } = await import('react'); return { useIsFocused: () => true, useFocusEffect: (fn: any) => useEffect(fn, [fn]) }; });

const bases = { cn: 'https://hotfix.cindy.com.cn/cindy', global: 'https://hotfix.cindy.app/cindy' };
const texts = Object.fromEntries(Object.entries(bases).map(([region, base]) => [region,
  process.env.CINDY_CHAT_PUBLIC_MANIFEST_DIR
    ? readFileSync(join(process.env.CINDY_CHAT_PUBLIC_MANIFEST_DIR, `${region}.json`), 'utf8')
    : getBundledEndpointManifest(region as 'cn' | 'global', `${base}/endpoint.json`)!,
])) as Record<'cn' | 'global', string>;
const roomId = '00000000-0000-4000-8000-000000000001';
const self = '00000000-0000-4000-8000-000000000002';
const room = { id: roomId, kind: 'group', state: 'joined', name: 'Fixture', archived: false,
  revision: 1, head: '1', created_at: '2026-10-09', updated_at: '2026-10-09', response_mode: 'all', speaking_mode: 'auto' };
let root: Root | undefined;
let roster: any;
let group: any;
let api: ReturnType<typeof import('@/chat/useChatServer')['useChatClient']>;
let hooks: typeof import('@/chat/useChatServer');
function Probe() { api = hooks.useChatClient(); roster = hooks.useChatServerRoster(true); group = hooks.useChatServerGroup(roomId, true); return null; }
async function render() {
  const { setMobileAuthOwner, getMobileAuthOwner } = await import('@/auth/authOwnerGeneration');
  const { getActiveMobileSessionRealm } = await import('@/config/env');
  const { mobileDurableOutbox } = await import('@/session/mobileDurableOutbox');
  setMobileAuthOwner(h.auth.user.id, getActiveMobileSessionRealm());
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe)));
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  // reset-modules: each case reconstructs process-owned endpoint/realm startup caches.
  vi.resetModules(); vi.clearAllMocks(); h.storage.clear(); h.history.clear(); h.sockets = [];
  vi.stubGlobal('__DEV__', false);
  vi.stubEnv('EXPO_PUBLIC_CINDY_AUTH_REGION', 'global');
  vi.stubEnv('EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL', bases.global);
  vi.stubEnv('EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL', bases.cn);
  h.auth.user = { id: 'phone-owner' }; h.auth.accountGeneration = 1;
  h.auth.getAccessToken.mockImplementation(async () => `fixture-token:${h.auth.user.id}`);
  h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
    options.assertCurrent();
    if (path === '/v1/me') return { actor: { id: self, kind: 'human' } };
    if (path.startsWith('/v1/conversations?')) return [room];
    if (path.endsWith('/members')) return [];
    if (path.endsWith('/snapshot')) return { room, members: [], messages: [], cursor: '1' };
    if ((path.endsWith('/executions') || path.includes('/execution-failures?') || path.endsWith('/plans'))) return [];
    if (path.includes('/messages?')) return [];
    if (path.includes('/changes?')) return { head: '1', cursor: '1', changes: [], hasMore: false };
    if (options.method === 'POST') return { id: self };
    throw new Error('Unexpected fixture request');
  });
  vi.stubGlobal('WebSocket', class {
    readyState = 1; onopen?: Function; onmessage?: Function; onclose?: Function; onerror?: Function;
    send = vi.fn(); close = vi.fn();
    constructor(public url: string) { h.sockets.push(this); }
  });
});
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('keeps another topic execution in the real group hook for group-wide settings', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => texts.global })));
  const startup = await import('@/config/clientEndpointStartup');
  await startup.runStartupEndpointResolve();
  const rootId = '00000000-0000-4000-8000-000000000003';
  const sourceId = '00000000-0000-4000-8000-000000000004';
  const botId = '00000000-0000-4000-8000-000000000005';
  const executionId = '00000000-0000-4000-8000-000000000006';
  const request = h.auth.apiFetch.getMockImplementation()!;
  h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
    options.assertCurrent();
    if (path.endsWith('/snapshot')) return { room, cursor: '2', members: [], messages: [
      { id: sourceId, seq: '2', authorId: self, author: { kind: 'human', name: 'Me' },
        createdAt: '2026-10-09', deleted: false, threadRootId: rootId, content: [{ type: 'text', text: 'Request' }] },
    ] };
    if (path.endsWith('/executions')) return [{ id: executionId, bot_id: botId, requester_id: self,
      source_message_id: sourceId, epoch: 1, status: 'running' }];
    return request(path, options);
  });
  hooks = await import('@/chat/useChatServer'); await render();
  expect(group.state.kind).toBe('ready');
  expect(group.state.group.round.speakers).toMatchObject([{ botId, executionId, threadRootId: rootId }]);
});

it.each([1, 2])('restores acknowledgements for %i of two group failures after immediately leaving the chat', async seen => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => texts.global })));
  await (await import('@/config/clientEndpointStartup')).runStartupEndpointResolve();
  const request = h.auth.apiFetch.getMockImplementation()!;
  const at = '2026-10-09T12:00:00Z';
  const ids = ['run-a', 'run-b'];
  h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
    if (path.endsWith('/executions')) return ids.map(id => ({ id, epoch: 1, requester_id: self, status: 'failed', updated_at: at }));
    return request(path, options);
  });
  hooks = await import('@/chat/useChatServer');
  await render();
  const phase = () => roster.items[0]?.item.display.teammateActivity?.phase;
  expect(phase()).toBe('error');
  await act(async () => {
    for (const id of ids.slice(0, seen)) group.markFailureRead(`execution-failure:${id}:1`, Date.parse(at));
    root!.unmount();
  });
  const expected = seen === ids.length ? 'idle' : 'error';
  root = undefined;
  h.auth.user = { id: 'another-phone-owner' };
  h.auth.accountGeneration++;
  await render();
  expect(phase()).toBe('error');
  act(() => root!.unmount());
  root = undefined;
  h.auth.user = { id: 'phone-owner' };
  h.auth.accountGeneration++;
  h.auth.apiFetch.mockRejectedValue(new Error('Offline'));
  await render();
  expect(roster.error).toBeTruthy();
  expect(phase()).toBe(expected);
});

it('updates cached external badges in both directions after snapshot failure', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => texts.global })));
  await (await import('@/config/clientEndpointStartup')).runStartupEndpointResolve();
  const original = h.auth.apiFetch.getMockImplementation()!;
  let external = false;
  let failSnapshot = false;
  h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
    if (path.startsWith('/v1/conversations?')) return [{ ...room, external }];
    if (path.endsWith('/snapshot') && failSnapshot) throw new Error('Snapshot timed out');
    return original(path, options);
  });
  hooks = await import('@/chat/useChatServer');
  await render();
  const { peekCachedChatRoster, cacheChatRoster } = await import('@/device-link/remoteResourceCache');
  const row = roster.items[0];
  await cacheChatRoster(api.userId, api.realm, [{ ...row, item: { ...row.item,
    display: { ...row.item.display, preview: 'Cached preview' } } }], new Set([roomId]));
  failSnapshot = true;
  for (const next of [true, false]) {
    external = next;
    await act(async () => { await roster.refresh(); });
    expect(roster.error).toBe('CHAT_LIST_FAILED');
    const cached = peekCachedChatRoster(api.userId, api.realm)!.items[0]!;
    for (const row of [roster.items[0], cached]) {
      expect(row.item.display.badges?.[0]?.tone).toBe(next ? 'external' : undefined);
      expect(row.item.display.preview).toBe('Cached preview');
    }
  }
});

it.each(['cn', 'global'] as const)('release %s discovery feeds HTTP, WS and the phone owner identity', async region => {
  vi.stubEnv('EXPO_PUBLIC_CINDY_AUTH_REGION', region);
  vi.stubEnv('EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL', bases[region]);
  vi.stubEnv('EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL', bases[region === 'cn' ? 'global' : 'cn']);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => texts[region] })));
  const startup = await import('@/config/clientEndpointStartup');
  const env = await import('@/config/env');
  expect(() => env.getMobileEndpointForRealm(region, 'chatApiBaseUrl')).toThrow();
  expect(await startup.runStartupEndpointResolve()).toEqual({ ok: true, source: 'cdn' });
  hooks = await import('@/chat/useChatServer'); await render();
  const endpoint = JSON.parse(texts[region]).chatApiBaseUrl;
  expect(roster.items).toHaveLength(1); expect(group.state.kind).toBe('ready');
  expect(h.auth.apiFetch.mock.calls.every(([, options]) => options.baseUrl === endpoint)).toBe(true);
  expect(h.sockets.length).toBeGreaterThan(0);
  const ws = new URL(endpoint); ws.protocol = 'wss:'; ws.pathname = '/v1/ws';
  expect(h.sockets.every(socket => socket.url === ws.href)).toBe(true);
  await act(async () => h.sockets.forEach(socket => socket.onopen({})));
  expect(h.sockets[0].send).toHaveBeenCalledWith(JSON.stringify({ type: 'auth', token: 'fixture-token:phone-owner' }));
  await act(async () => {
    await group.act('send', { text: 'fixture', clientId: 'fixture-operation', mentions: { all: false, botIds: [] } });
    const { mobileDurableOutbox } = await import('@/session/mobileDurableOutbox');
    const { createChatOutboxDelivery } = await import('@/chat/chatOutbox');
    await createChatOutboxDelivery({ store: mobileDurableOutbox, client: api.client,
      current: api.current, canRun: () => true, accessLost: async () => {} }).run();
  });
  const sent = h.auth.apiFetch.mock.calls.find(([path, options]) => path.endsWith('/messages') && options.method === 'POST')!;
  expect(sent[1].body).toEqual({ operationId: 'fixture-operation', content: [{ type: 'text', text: 'fixture' }], mentions: [] });
  const token = 'A'.repeat(43), shareId = 'b'.repeat(32);
  const shareBase = env.getMobileEndpointForRealm(region, 'shareBaseUrl').replace(/\/$/, '');
  const link = `${shareBase}/chat-invite/${shareId}`;
  h.auth.apiFetch.mockResolvedValueOnce({ token, expiresAt: null, reusable: true })
    .mockResolvedValueOnce({ schemaVersion: 1, kind: 'chat-invite', includeAttribution: true, shareId, url: link });
  await expect(api.client.createInvite(roomId, self, 'invite-operation')).resolves.toEqual({ link, expiresAt: null, reusable: true });
  const shared = h.auth.apiFetch.mock.calls.find(([path]) => path === '/api/shares')!;
  expect(shared[1]).toMatchObject({ baseUrl: shareBase, method: 'POST', redirect: 'error',
    body: { kind: 'chat-invite', reference: roomId, token, actorId: self, region, authRealm: region, includeAttribution: true } });
  const controller = new AbortController();
  h.auth.apiFetch.mockImplementationOnce(async (_path, options) => {
    expect(options.signal).toBe(controller.signal);
    return { name: 'image.png', type: 'image/png', size: 1, url: 'https://media.example.invalid/image.png' };
  });
  await expect(group.media(self, controller.signal)).resolves.toMatchObject({ category: 'image', url: 'https://media.example.invalid/image.png' });
  const oldSockets = [...h.sockets];
  const other = region === 'cn' ? 'global' : 'cn';
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => texts[other] })));
  await env.loadMobileEndpointsForRealm(other); env.activateMobileSessionRealm(other);
  h.auth.user = { id: 'another-phone-owner' }; h.auth.accountGeneration++;
  h.auth.apiFetch.mockClear(); await render();
  expect(oldSockets.every(socket => socket.close.mock.calls.length > 0)).toBe(true);
  expect(h.auth.apiFetch.mock.calls.every(([, options]) => options.baseUrl === JSON.parse(texts[other]).chatApiBaseUrl)).toBe(true);
  await act(async () => h.sockets.filter(socket => !oldSockets.includes(socket)).forEach(socket => socket.onopen({})));
  expect(h.sockets.at(-1).send).toHaveBeenCalledWith(JSON.stringify({ type: 'auth', token: 'fixture-token:another-phone-owner' }));
  const editionShareBase = JSON.parse(texts[region]).shareBaseUrl.replace(/\/$/, '');
  const editionLink = `${editionShareBase}/chat-invite/${shareId}`;
  h.auth.apiFetch.mockResolvedValueOnce({ token, expiresAt: null, reusable: true })
    .mockResolvedValueOnce({ schemaVersion: 1, kind: 'chat-invite', includeAttribution: true, shareId, url: editionLink });
  await expect(api.client.createInvite(roomId, self, 'cross-realm-invite')).resolves.toMatchObject({ link: editionLink });
  const crossRealmShare = h.auth.apiFetch.mock.calls.findLast(([path]) => path === '/api/shares')!;
  expect(crossRealmShare[1]).toMatchObject({ baseUrl: editionShareBase, body: { region, authRealm: other } });
});

it('old cached discovery without chat reports configuration failure and retries the trusted source', async () => {
  vi.useFakeTimers();
  const sourceUrl = `${bases.global}/endpoint.json`;
  const old = JSON.parse(texts.global); delete old.chatApiBaseUrl;
  h.storage.set(`cindy.mobile.endpoint-manifest.v1.global.${encodeURIComponent(sourceUrl)}`, JSON.stringify({
    savedAt: '2026-10-09T00:00:00Z', sourceUrl, manifestText: JSON.stringify(old),
  }));
  const fetch = vi.fn().mockRejectedValue(new TypeError('offline')); vi.stubGlobal('fetch', fetch);
  const startup = await import('@/config/clientEndpointStartup');
  expect(await startup.runStartupEndpointResolve()).toEqual({ ok: true, source: 'cache' });
  hooks = await import('@/chat/useChatServer'); await render();
  expect(roster.error).toBe('CHAT_ENDPOINT_UNAVAILABLE');
  expect(group.state).toEqual({ kind: 'error', message: 'CHAT_ENDPOINT_UNAVAILABLE' });
  expect(h.auth.apiFetch).not.toHaveBeenCalled(); expect(h.sockets).toHaveLength(0);
  fetch.mockResolvedValue({ ok: true, text: async () => texts.global });
  await act(async () => { await roster.refresh(); group.reload(); });
  expect(roster.error).toBeNull(); expect(group.state.kind).toBe('ready');
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(h.sockets.length).toBeGreaterThan(0);
});

it('invalid discovered chat URL blocks startup; a corrected trusted manifest recovers', async () => {
  const manifest = JSON.parse(texts.global); manifest.chatApiBaseUrl = 'http://chat.example.invalid';
  const fetch = vi.fn(async () => ({ ok: true, text: async () => JSON.stringify(manifest) }));
  vi.stubGlobal('fetch', fetch);
  const startup = await import('@/config/clientEndpointStartup');
  expect(await startup.runStartupEndpointResolve()).toMatchObject({ ok: false });
  expect(h.auth.apiFetch).not.toHaveBeenCalled();
  manifest.chatApiBaseUrl = JSON.parse(texts.global).chatApiBaseUrl;
  expect(await startup.runStartupEndpointResolve()).toEqual({ ok: true, source: 'cdn' });
});

it('logs sanitized code and status when server group sync fails and marks the group offline', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => texts.global })));
  const startup = await import('@/config/clientEndpointStartup');
  await startup.runStartupEndpointResolve();
  const { setMobileDebugSink } = await import('@/debug/mobileDebugLog');
  const { ApiError } = await import('@/api/client');
  const logs: Array<{ level: string; scope: string; args: unknown[] }> = [];
  setMobileDebugSink((level, scope, args) => logs.push({ level, scope, args }));
  try {
    hooks = await import('@/chat/useChatServer');
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      options.assertCurrent();
      if (path.endsWith('/snapshot')) throw new ApiError('RATE_LIMITED', 429, 'sensitive server body for room');
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' } };
      if (path.startsWith('/v1/conversations?')) return [room];
      return [];
    });
    await render();
    expect(group.online).toBe(false);
    const record = logs.find(entry => entry.scope === 'recovery' && entry.args[0] === 'chat-group-sync-failed');
    expect(record).toBeDefined();
    expect(record?.level).toBe('warn');
    expect(record?.args[1]).toMatchObject({ code: 'RATE_LIMITED', status: 429, thread: false });
    expect(JSON.stringify(record)).not.toContain(roomId);
    expect(JSON.stringify(record)).not.toContain('sensitive server body');

    logs.length = 0;
    h.auth.apiFetch.mockImplementation(async (path: string, options: any) => {
      options.assertCurrent();
      if (path.endsWith('/snapshot')) throw new Error('raw private message content');
      if (path === '/v1/me') return { actor: { id: self, kind: 'human' } };
      if (path.startsWith('/v1/conversations?')) return [room];
      return [];
    });
    await act(async () => { group.reload(); });
    const sanitized = logs.find(entry => entry.scope === 'recovery' && entry.args[0] === 'chat-group-sync-failed');
    expect(sanitized?.args[1]).toMatchObject({ code: 'CHAT_READ_FAILED', thread: false });
    expect(JSON.stringify(sanitized)).not.toContain('raw private message');
  } finally {
    setMobileDebugSink(undefined);
  }
});
