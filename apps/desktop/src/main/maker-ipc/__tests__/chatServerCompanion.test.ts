import * as presetAvatar from '../../companionPresetAvatar.js';
import * as publicUpload from '../../ossPublicUpload.js';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { applyActorChangedEvent, type Actor } from '../chatServerGroupCore.js';
const fixture = vi.hoisted(() => ({ handle: vi.fn(), token: 'isolated-test-token', refresh: vi.fn(async () => true),
  profiles: [] as unknown[], savedProfiles: null as unknown[] | null,
  capabilitiesJson: '{}', sockets: [] as import('ws').WebSocket[], fetch: vi.fn<typeof fetch>() }));
vi.mock('../../authManager.js', () => ({ getAccessToken: () => fixture.token, refresh: fixture.refresh }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://chat.cindy.app' }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: vi.fn(async () => []), download: vi.fn(async () => ({ id: sourceId, category: 'image', name: 'a.png', mimeType: 'image/png', size: 12, url: 'cindy-media://image', path: null })) }) }));
vi.mock('../chatServerWorkspaces.js', () => ({ chatServerWorkspaces: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/isolated' }, net: { fetch: fixture.fetch } }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      readFileSync: () => { throw Object.assign(new Error('No owner-local settings in fixture'), { code: 'ENOENT' }); },
      existsSync: () => false,
    },
    existsSync: () => true, readFileSync: () => '{"baseUrl":"http://127.0.0.1:3018","auth":"cindy"}',
  };
});
vi.mock('../botGroupChatService.js', () => ({ readPersistedReplyText: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {
  select: () => ({ from: () => ({
    where: () => Object.assign(Promise.resolve(fixture.profiles), { limit: async () => [{ id: 'existing-local-group' }] }),
    innerJoin: () => ({ where: (condition: import('drizzle-orm').SQL) => ({ limit: async () => [{
      profile: (fixture.savedProfiles ?? fixture.profiles).find(p => (p as { id: string }).id === new SQLiteSyncDialect().sqlToQuery(condition).params[0]),
      capabilitiesJson: fixture.capabilitiesJson,
    }] }) }),
  }) }),
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
} }) }));
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events');
  return { request: (url: string, options: { method: string; headers: Record<string, string> }, callback: (response: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), {
      end: (data?: string) => {
        const target = new URL(url);
        void Promise.resolve().then(() => fixture.handle(target.pathname.slice(3) + (target.pathname === '/v1/preferences' ? '' : target.search), options.method,
          data ? JSON.parse(data) : undefined, options.headers['X-Chat-Actor']))
          .then(result => {
            const response = Object.assign(new EventEmitter(), { statusCode: result?.status ?? 200, headers: {} });
            callback(response);
            response.emit('data', Buffer.from(typeof result?.rawBody === 'string' ? result.rawBody : JSON.stringify(result?.body ?? {})));
            response.emit('end');
          }, error => req.emit('error', error));
      },
      destroy: (error: Error) => req.emit('error', error),
    });
    return req;
  } };
});
vi.mock('node:https', async () => ({ request: (await import('node:http')).request }));
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    static OPEN = 1; readyState = 0; send = vi.fn();
    constructor() { super(); fixture.sockets.push(this as unknown as import('ws').WebSocket); }
    close() { this.emit('close'); }
  } };
});
import { withChatServer } from '../chatServer.js';
import * as blobs from '../../cindy-media/blobStore.desktop.js';
import { publishCompanionActorProfile } from '../../companion-cloud/actorProfile.js';
import { signalBotProfilesChanged } from '../botProfilesChangedSignal.js';
import { createCompanionHomeRegistry } from '../../companion-cloud/homes.js';
import { createCompanionCloudState } from '../../companion-cloud/state.js';
import { activeCompanionCloud, type CompanionCloudHost } from '../../companion-cloud/runtime.js';
import { fakeApi, fakeLocal } from '../../companion-cloud/__tests__/fakes.js';
import * as chatRoom from '../../companion-cloud/room.js';
import type { ChatHistoryState } from '@cindy/maker-shared/chat-history';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';

const selfId = '30000000-0000-4000-8000-000000000001';
const botActor = '20000000-0000-4000-8000-000000000001';
const roomId = '10000000-0000-4000-8000-000000000001';
const sourceId = '50000000-0000-4000-8000-000000000001';
const execution = { id: '40000000-0000-4000-8000-000000000001', conversation_id: roomId, source_message_id: sourceId,
  bot_id: botActor, requester_id: selfId, context_seq: '1', epoch: 1, status: 'running', access_mode: 'owner', access_revision: 1 };

describe('Chat Server cloud companions', () => {
  let service: BotGroupChatService;
  let deps: BotGroupChatServiceDeps;
  let host: CompanionCloudHost & { deliverToCanonical: ReturnType<typeof vi.fn> };
  let info: ReturnType<typeof vi.fn>;
  let me: Record<string, unknown>;
  let home: string | null;
  let patch: (body: unknown) => { status?: number; body: unknown };
  let claimed: boolean;
  let directMembers: Array<{ id: string; state: string }>;
  const calls = (route: string, method?: string) => fixture.handle.mock.calls.filter(([r, m]) => r === route && (!method || m === method));

  function respond(route: string, method: string, body: unknown) {
    if (route === '/me') return { body: me };
    if (route === '/actors' && method === 'GET') return { body: [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: home }] };
    if (route === `/actors/${botActor}` && method === 'PATCH') return patch(body);
    if (route === '/executions/claim') { const next = claimed ? null : execution; claimed = true; return { body: { execution: next } }; }
    if (route === `/conversations/${roomId}/snapshot`) return { body: { room: { id: roomId, kind: 'direct', name: 'Mia', revision: 1 }, members: directMembers, messages: [], cursor: '1' } };
    if (route === `/conversations/${roomId}/messages/${sourceId}`) return { body: { id: sourceId, seq: '1', authorId: selfId, author: { kind: 'human', name: 'Me' },
      deleted: false, threadRootId: null, createdAt: '2026-10-13T00:00:00Z', content: [{ type: 'text', text: 'hi' }, { type: 'media', mediaId: sourceId, caption: 'a.png' }] } };
    if (route === '/preferences') return { body: [] };
    return { body: {} };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-10-13T00:00:00Z'));
    vi.stubEnv('XDT_ISOLATED', '1');
    fixture.profiles = [{ id: 'local-bot', displayName: 'Mia', avatar: null, status: 'active' }];
    fixture.sockets = [];
    fixture.token = 'isolated-test-token';
    fixture.refresh.mockReset().mockResolvedValue(true);
    fixture.fetch.mockReset();
    fixture.capabilitiesJson = '{}';
    fixture.savedProfiles = null;
    me = { actor: { id: selfId }, deviceId: 'desk-1', capabilities: { companionHome: true, directRoomClaim: true } };
    home = null; claimed = false;
    directMembers = [{ id: selfId, state: 'joined' }, { id: botActor, state: 'joined' }];
    patch = () => { home = 'desk-1'; return { body: { id: botActor, homeDeviceId: 'desk-1' } }; };
    fixture.handle.mockImplementation((route, method, body) => respond(route, method, body));
    const files = new Map<string, string>();
    host = {
      homes: createCompanionHomeRegistry(),
      openState: (_endpoint, _human, current) => createCompanionCloudState({ filePath: 'state.json', current,
        io: { read: path => files.get(path) ?? null, write: (path, contents) => { files.set(path, contents); } } }),
      readValues: async () => [], canonicalSession: async () => null, rowsAfter: async () => [], latestRows: async () => [],
      deliverToCanonical: vi.fn(async () => ({ ok: true as const })),
    };
    info = vi.fn();
    deps = { ensureLane: vi.fn(), abortLane: vi.fn(async () => {}), dispatch: vi.fn(), companionCloud: host, log: { info, warn: vi.fn() } } as unknown as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
  });
  afterEach(() => { service.dispose(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.clearAllMocks(); vi.restoreAllMocks(); });

  it('fetches one transcript page on demand, reuses cached pages, and revalidates changes after TTL', async () => {
    claimed = true;
    const scans = vi.spyOn(chatRoom, 'readAllRoomMessages');
    const saved = new Map<string, ChatHistoryState>();
    deps.chatHistoryStore = () => ({
      read: async room => structuredClone(saved.get(room)),
      write: async (room, state) => { if (state) saved.set(room, structuredClone(state)); else saved.delete(room); },
    });
    const message = (seq: number, text = `text ${seq}`) => ({ id: `m${seq}`, seq: String(seq), authorId: selfId,
      createdAt: new Date(seq * 1000).toISOString(), content: [{ type: 'text', text }] });
    let cursor = '1', mode: 'same' | 'edit' | 'reset' | 'forbidden' = 'same';
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/conversations') return { body: { id: roomId } };
      if (route.endsWith('/snapshot')) return { body: { room: { id: roomId, kind: 'direct' }, messages: [], cursor } };
      if (route.includes('/messages?')) {
        const before = Number(new URL(`https://fixture${route}`).searchParams.get('before') ?? 111);
        return { body: Array.from({ length: 110 }, (_, i) => message(110 - i, mode === 'reset' ? 'reset' : undefined))
          .filter(m => Number(m.seq) < before).slice(0, 100) };
      }
      if (route.startsWith('/changes?')) {
        if (mode === 'forbidden') return { status: 403, body: { error: { code: 'FORBIDDEN' } } };
        if (mode === 'reset') return { status: 409, body: { error: { code: 'RESET_REQUIRED' } } };
        return { body: { cursor, changes: mode === 'edit' ? [{ type: 'message.updated', data: { message: { ...message(1, 'edited'), revision: 2 } } }] : [] } };
      }
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    const runtime = activeCompanionCloud()!;
    const first = await runtime.transcript('local-bot');
    const reads = () => fixture.handle.mock.calls.filter(([route]) => route.startsWith('/changes?') || route.includes('/messages?')).length;
    expect(first.messages).toHaveLength(100);
    expect(first.nextBefore).toBe('11');
    expect(reads()).toBe(1);
    expect(scans).not.toHaveBeenCalled();

    const second = await runtime.transcript('local-bot', first.nextBefore);
    expect(second.messages).toHaveLength(10);
    expect(second.nextBefore).toBeUndefined();
    expect(reads()).toBe(2);

    expect((await runtime.transcript('local-bot', first.nextBefore)).messages).toHaveLength(10);
    expect(reads()).toBe(2);

    cursor = '2'; mode = 'edit'; vi.setSystemTime(Date.now() + 31_000);
    expect((await runtime.transcript('local-bot', first.nextBefore)).messages[0]!.text).toBe('edited');
    expect(reads()).toBe(3);
    expect(scans).not.toHaveBeenCalled();
    cursor = '3'; mode = 'reset'; vi.setSystemTime(Date.now() + 31_000);
    expect((await runtime.transcript('local-bot', first.nextBefore)).messages[0]!.text).toBe('reset');
    mode = 'forbidden'; vi.setSystemTime(Date.now() + 31_000);
    await expect(runtime.transcript('local-bot', first.nextBefore)).rejects.toThrow('FORBIDDEN');
  });

  it('claims an empty home for this computer once', async () => {
    claimed = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls(`/actors/${botActor}`, 'PATCH').map(call => call[2])).toEqual([{ homeDeviceId: 'desk-1', expectedHomeDeviceId: null }]);
    expect(host.homes.snapshot()).toMatchObject({ enabled: true, selfDeviceId: 'desk-1', humanActorId: selfId,
      actors: [{ id: botActor, externalId: 'local-bot', homeDeviceId: 'desk-1' }] });
    expect(host.homes.isHomeHere('local-bot')).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(1);
    expect(calls('/executions/claim').length).toBeGreaterThan(1);
  });

  it('stops later home registrations when a home request restricts background work', async () => {
    const other = '20000000-0000-4000-8000-000000000002';
    fixture.profiles.push({ id: 'other-bot', displayName: 'Other', avatar: null, status: 'active' });
    claimed = true;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') return { body: [
        { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: null },
        { id: other, kind: 'bot', externalId: 'other-bot', name: 'Other', homeDeviceId: null },
      ] };
      if (route === `/actors/${botActor}` && method === 'PATCH') return { status: 429, body: { error: { code: 'RATE_LIMITED' } } };
      if (route === `/actors/${other}` && method === 'PATCH') return { body: { id: other, homeDeviceId: 'desk-1' } };
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(1);
    expect(calls(`/actors/${other}`, 'PATCH')).toHaveLength(0);
    expect(calls('/executions/claim')).toHaveLength(0);
  });

  it.each([401, 429])('stops fallback profile writes after a background %s', async status => {
    const other = '20000000-0000-4000-8000-000000000002';
    home = 'desk-1'; claimed = true;
    fixture.capabilitiesJson = JSON.stringify({ cloudAvatarFallback: true });
    fixture.refresh.mockResolvedValue(false);
    fixture.profiles = [
      { id: 'local-bot', displayName: 'Mia renamed', avatar: '🤖', status: 'active' },
      { id: 'other-bot', displayName: 'Other renamed', avatar: '🤖', status: 'active' },
    ];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') return { body: [
        { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', avatar: 'https://cdn.example/mia.png', homeDeviceId: home },
        { id: other, kind: 'bot', externalId: 'other-bot', name: 'Other', avatar: 'https://cdn.example/other.png', homeDeviceId: home },
      ] };
      if (route === `/actors/${botActor}/profile` && method === 'POST') return { status, body: {
        error: { code: status === 401 ? 'TOKEN_EXPIRED' : 'RATE_LIMITED' },
      } };
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(1);
    expect(calls(`/actors/${other}/profile`, 'POST')).toHaveLength(0);
    expect(calls('/executions/claim')).toHaveLength(0);
  });

  it('gates installation discovery after another companion home was rate limited', async () => {
    const other = '20000000-0000-4000-8000-000000000002';
    host.installationId = () => 'this-install';
    fixture.profiles.push({ id: 'other-bot', displayName: 'Other', avatar: null, status: 'active' });
    claimed = true;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') return { body: [
        { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: null },
        { id: other, kind: 'bot', externalId: 'other-bot', name: 'Other', homeDeviceId: 'desk-1' },
      ] };
      if (route === `/actors/${botActor}` && method === 'PATCH') return { status: 429, body: { error: { code: 'RATE_LIMITED' } } };
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(1);
    expect(calls('/preferences')).toHaveLength(0);
    expect(calls('/executions/claim')).toHaveLength(0);
  });

  it('observes installation read limits before another in-flight installation writes its ownership', async () => {
    const other = '20000000-0000-4000-8000-000000000002';
    host.installationId = () => 'this-install'; home = 'desk-1'; claimed = true;
    fixture.profiles.push({ id: 'other-bot', displayName: 'Other', avatar: null, status: 'active' });
    let finish!: (value: unknown) => void;
    fixture.handle.mockImplementation((route, method, body, actor) => {
      if (route === '/actors' && method === 'GET') return { body: [
        { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: home },
        { id: other, kind: 'bot', externalId: 'other-bot', name: 'Other', homeDeviceId: home },
      ] };
      if (route === '/preferences' && method === 'GET') return actor === botActor
        ? { status: 429, body: { error: { code: 'RATE_LIMITED' } } }
        : new Promise(resolve => { finish = resolve; });
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls('/preferences', 'GET')).toHaveLength(2);
    finish({ body: [] }); await vi.advanceTimersByTimeAsync(0);
    expect(calls('/preferences', 'POST')).toHaveLength(0);
    expect(calls('/executions/claim')).toHaveLength(0);
  });

  it.each([false, true])('replays every installation check after shared renewal (late 401 after token rotation: %s)', async late => {
    const other = '20000000-0000-4000-8000-000000000002';
    host.installationId = () => 'this-install'; home = 'desk-1'; claimed = true;
    fixture.profiles.push({ id: 'other-bot', displayName: 'Other', avatar: null, status: 'active' });
    let renewed = false, finish!: (value: boolean) => void;
    let finishResponse!: (value: unknown) => void;
    fixture.refresh.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    fixture.handle.mockImplementation((route, method, body, actor) => {
      if (route === '/actors' && method === 'GET') return { body: [
        { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: home },
        { id: other, kind: 'bot', externalId: 'other-bot', name: 'Other', homeDeviceId: home },
      ] };
      if (route === '/preferences' && method === 'GET' && !renewed) return late && actor === other
        ? new Promise(resolve => { finishResponse = resolve; })
        : { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } };
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls('/preferences', 'GET')).toHaveLength(2);
    expect(fixture.refresh).toHaveBeenCalledOnce();
    fixture.token = 'renewed-test-token';
    if (late) {
      finishResponse({ status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls('/preferences', 'GET')).toHaveLength(2);
    }
    renewed = true; finish(true); await vi.advanceTimersByTimeAsync(0);
    for (const id of [botActor, other]) {
      const requests = calls('/preferences').filter(([, , , actor]) => actor === id);
      expect(requests.map(([, method]) => method)).toEqual(['GET', 'GET', 'POST', 'GET']);
      expect(requests[2]?.[2]).toMatchObject({ key: 'companion.install.v1' });
    }
    expect(activeCompanionCloud()!.installConfirmed('local-bot')).toBe(true);
    expect(activeCompanionCloud()!.installConfirmed('other-bot')).toBe(true);
  });

  it.each(['handover', 'create', 'members', 'organizer'] as const)('lets explicit %s wait for shared renewal and finish registration', async action => {
    home = 'desk-1'; claimed = true;
    const profile = { key: 'companion.profile.v1', value: { name: 'Mia', description: '', soul: '', user: '', systemPrompt: '' } };
    if (action === 'handover') host.readValues = async () => [profile];
    host.listDevices = async () => [{ deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null,
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }];
    let expired = false, finish!: (value: boolean) => void;
    fixture.refresh.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    fixture.handle.mockImplementation((route, method, body) => {
      if (expired && (route === '/me' || route === '/executions/claim')) return { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } };
      if (action === 'handover' && route === '/preferences' && method === 'GET') return { body: [{ ...profile, revision: 1 }] };
      if (route === '/conversations' && method === 'POST') return { body: { id: roomId } };
      if (action !== 'handover' && route === `/conversations/${roomId}/snapshot`) return { body: {
        room: { id: roomId, kind: 'group', name: 'Group', revision: 1, state: 'joined', response_mode: 'all', speaking_mode: 'auto', archived: false },
        members: [{ id: selfId, kind: 'human', name: 'Me', state: 'joined', role: 'owner', ownerActorId: selfId },
          { id: botActor, kind: 'bot', name: 'Mia', state: 'joined', role: 'member', ownerActorId: selfId }], messages: [], cursor: '1',
      } };
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(0);
    expired = true;
    socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '9',
      changes: [{ type: 'work.available', data: { work: [{ botId: botActor, conversationId: roomId }] } }] }));
    await vi.advanceTimersByTimeAsync(250);
    expect(fixture.refresh).toHaveBeenCalledOnce();
    if (action !== 'handover') signalBotProfilesChanged();
    let settled = false;
    const pending = action === 'handover' ? activeCompanionCloud()!.transfer('local-bot', 'laptop')
      : action === 'create' ? service.createGroup({ name: 'New group', botIds: ['local-bot'] })
      : action === 'members' ? service.setMembers({ groupId: roomId, botIds: ['local-bot'] })
      : service.updateGroup({ groupId: roomId, organizerBotId: 'local-bot' });
    const completed = pending.then(value => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expired = false; fixture.token = 'renewed-test-token'; finish(true);
    const result = await completed;
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    if (action === 'handover') expect(calls(`/actors/${botActor}`, 'PATCH').at(-1)?.[2]).toMatchObject({ homeDeviceId: 'laptop', expectedHomeDeviceId: 'desk-1' });
  });

  it('continues an explicit action when the background registration it joined was deferred', async () => {
    home = 'desk-1'; claimed = true;
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(0);
    let finish!: (value: unknown) => void, held = false;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/me' && !held) { held = true; return new Promise(resolve => { finish = resolve; }); }
      if (route === '/executions/claim') return { status: 429, body: { error: { code: 'RATE_LIMITED' } } };
      if (route === '/conversations' && method === 'POST') return { body: { id: roomId } };
      return respond(route, method, body);
    });
    signalBotProfilesChanged(); await vi.advanceTimersByTimeAsync(2000);
    expect(held).toBe(true);
    socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '9',
      changes: [{ type: 'work.available', data: { work: [{ botId: botActor, conversationId: roomId }] } }] }));
    await vi.advanceTimersByTimeAsync(250);
    const created = service.createGroup({ name: 'New group', botIds: ['local-bot'] });
    finish({ body: me });
    expect(await created).toMatchObject({ ok: true, groupId: roomId });
  });

  it('keeps an existing installation confirmation when a local auth hold defers its recheck and an in-flight claim succeeds', async () => {
    const other = '20000000-0000-4000-8000-000000000002';
    host.installationId = () => 'this-install'; home = 'desk-1'; claimed = true;
    fixture.profiles.push({ id: 'other-bot', displayName: 'Other', avatar: null, status: 'active' });
    const actors = [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: home },
      { id: other, kind: 'bot', externalId: 'other-bot', name: 'Other', homeDeviceId: home }];
    let armed = false, actorsHeld = false;
    let finishActors!: (value: unknown) => void, finishClaim!: (value: unknown) => void, finishRefresh!: (value: boolean) => void;
    fixture.refresh.mockImplementation(() => new Promise(resolve => { finishRefresh = resolve; }));
    fixture.handle.mockImplementation((route, method, body, actor) => {
      if (route === '/actors' && method === 'GET') {
        if (armed && !actorsHeld) { actorsHeld = true; return new Promise(resolve => { finishActors = resolve; }); }
        return { body: actors };
      }
      if (route === '/preferences' && method === 'GET') return { body: [{ key: 'companion.install.v1', revision: 1,
        value: { installationId: 'this-install', deviceId: 'desk-1' } }] };
      if (armed && route === '/executions/claim') return actor === botActor
        ? new Promise(resolve => { finishClaim = resolve; }) : { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } };
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(119_000);
    expect(activeCompanionCloud()!.installConfirmed('local-bot')).toBe(true);
    const wake = (botId: string) => socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '9',
      changes: [{ type: 'work.available', data: { work: [{ botId, conversationId: roomId }] } }] }));
    armed = true; wake(botActor); await vi.advanceTimersByTimeAsync(1000);
    expect(actorsHeld).toBe(true);
    wake(other); await vi.advanceTimersByTimeAsync(250);
    expect(fixture.refresh).toHaveBeenCalledOnce();
    finishActors({ body: actors }); await vi.advanceTimersByTimeAsync(0);
    finishClaim({ body: { execution } }); await vi.advanceTimersByTimeAsync(0);
    expect(activeCompanionCloud()!.installConfirmed('local-bot')).toBe(true);
    expect(host.deliverToCanonical).toHaveBeenCalledOnce();
    armed = false; fixture.token = 'renewed-test-token'; finishRefresh(true); await vi.advanceTimersByTimeAsync(0);
  });

  it('drops the previous owner\'s companion homes as soon as the service is touched after an account switch', async () => {
    service.dispose();
    let owner = 'a';
    deps = { ...deps, captureOwnerScope: () => owner, isOwnerScopeCurrent: (scope: unknown) => scope === owner } as unknown as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    claimed = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.homes.snapshot().actors).toHaveLength(1);
    owner = 'b';
    void service.chatServer;
    expect(host.homes.snapshot().actors).toEqual([]);
  });

  it('claims nothing while the home could not be registered yet', async () => {
    claimed = true;
    patch = () => ({ status: 503, body: { error: { code: 'UNAVAILABLE' } } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls(`/actors/${botActor}`, 'PATCH').length).toBeGreaterThan(0);
    expect(calls('/executions/claim')).toHaveLength(0);
    patch = () => { home = 'desk-1'; return { body: { id: botActor, homeDeviceId: 'desk-1' } }; };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls('/executions/claim')).toHaveLength(0);
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(32_000);
    expect(calls('/executions/claim').length).toBeGreaterThan(0);
  });

  it('adopts another computer as home and stops claiming its work', async () => {
    patch = () => { home = 'laptop'; return { status: 409, body: { error: { code: 'HOME_DEVICE_CONFLICT', details: { homeDeviceId: 'laptop' } } } }; };
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.homes.homeOf('local-bot')).toBe('laptop');
    expect(host.homes.isHomeHere('local-bot')).toBe(false);
    expect(host.homes.snapshot().demotedBotIds).toEqual(['local-bot']);
    expect(host.homes.isShadowed('local-bot')).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls('/executions/claim')).toHaveLength(0);
  });

  it('re-reads companion homes before claiming after an owner event reset', async () => {
    claimed = true;
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(host.homes.isHomeHere('local-bot')).toBe(true);
    home = 'laptop';
    const before = calls('/executions/claim').length;
    socket.emit('message', JSON.stringify({ type: 'scope_error', scope: `actor:${selfId}`, error: { code: 'RESET_REQUIRED', details: { head: '42' } } }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.homes.homeOf('local-bot')).toBe('laptop');
    expect(calls('/executions/claim')).toHaveLength(before);
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${selfId}`, after: '42' }));
  });

  it.each(['missing', 'corrupt', 'write-failed'])(
    'preserves the cloud avatar after restart with %s sync bookkeeping', async failure => {
    service.dispose();
    fixture.capabilitiesJson = JSON.stringify({ cloudAvatarFallback: true });
    host = {
      ...host,
      openState: (_endpoint, _human, current) => {
        const state = createCompanionCloudState({ filePath: 'state.json', current,
          io: { read: () => failure === 'corrupt' ? 'not json' : null, write: () => {
            if (failure === 'write-failed') throw new Error('disk full');
          } } });
        return state;
      },
    } as typeof host;
    deps = { ...deps, companionCloud: host } as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    fixture.profiles = [{ id: 'local-bot', displayName: 'Old local copy', avatar: '🦊', status: 'active' }];
    fixture.savedProfiles = [{ id: 'local-bot', displayName: 'Mia (renamed)', avatar: '🤖', status: 'active' }];
    home = 'desk-1';
    claimed = true;
    fixture.handle.mockImplementation((route, method, body) => route === '/actors' && method === 'GET'
      ? { body: [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', avatar: 'https://cdn.example/old.png', avatarSource: 'cloud', homeDeviceId: 'desk-1' }] }
      : respond(route, method, body));
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls(`/actors/${botActor}/profile`, 'POST').map(call => call[2])).toEqual([
      { name: 'Mia (renamed)', avatar: 'https://cdn.example/old.png', avatarSource: 'cloud' },
    ]);
    fixture.capabilitiesJson = '{}';
    fixture.handle.mockClear();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(calls(`/actors/${botActor}/profile`, 'POST').map(call => call[2])).toContainEqual(
      { name: 'Mia (renamed)', avatar: '🤖', avatarSource: null },
    );
  });

  it('publishes the live black cat after chat registration advertises support', async () => {
    vi.spyOn(presetAvatar, 'readLiveBlackCatPortrait').mockResolvedValue(undefined);
    const avatar = 'cindy://avatar/live/blackcat';
    const cloudAvatar = 'https://cdn.example/old.png';
    const name = 'Mia renamed';
    fixture.profiles = [{ id: 'local-bot', displayName: name, avatar, status: 'active' }];
    home = 'desk-1';
    claimed = true;
    fixture.handle.mockImplementation((route, method, body) => route === '/actors' && method === 'GET'
      ? { body: [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', avatar: cloudAvatar, homeDeviceId: home }] }
      : respond(route, method, body));
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls(`/actors/${botActor}/profile`, 'POST').map(call => call[2])).toEqual([{ name, avatar: cloudAvatar, avatarSource: null }]);

    me = { ...me, capabilities: { companionHome: true, directRoomClaim: true, companionLiveBlackCatAvatar: 1 } };
    fixture.handle.mockClear();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(calls(`/actors/${botActor}/profile`, 'POST').map(call => call[2])).toContainEqual({ name, avatar, avatarSource: null });
  });

  it('publishes each companion\'s name on its own, so one broken avatar never blocks the others', async () => {
    const broken = '60000000-0000-4000-8000-0000000000b2';
    fixture.profiles = [{ id: 'broken-bot', displayName: 'Bad', avatar: 'cindy-media://missing', status: 'active' },
      { id: 'local-bot', displayName: 'Mia (renamed)', avatar: null, status: 'active' }];
    home = 'desk-1'; claimed = true;
    fixture.handle.mockImplementation((route, method, body) => route === '/actors' && method === 'GET'
      ? { body: [{ id: broken, kind: 'bot', externalId: 'broken-bot', name: 'Bad', homeDeviceId: 'desk-1' },
        { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' }] }
      : respond(route, method, body));
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls(`/actors/${botActor}/profile`, 'POST').map(call => call[2])).toEqual([expect.objectContaining({ name: 'Mia (renamed)' })]);
    expect(calls(`/actors/${broken}/profile`, 'POST')).toHaveLength(0);
  });

  it.each(['presign', 'put'] as const)('publishes the rename but keeps the home until %s succeeds', async stage => {
    home = 'desk-1'; claimed = true;
    const profile = { key: 'companion.profile.v1', value: { name: 'Renamed', description: '', soul: '', user: '', systemPrompt: '' } };
    host.readValues = async () => [profile];
    host.listDevices = async () => [{ deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null,
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }];
    renameWithLocalAvatar();
    const upload = vi.spyOn(publicUpload, 'uploadPublicAsset').mockResolvedValue({ ok: false, stage, status: 503, code: 'private details' });
    const actor = { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: home };
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/preferences' && method === 'GET') return { body: [{ ...profile, revision: 1 }] };
      if (route === '/actors' && method === 'GET') return { body: [actor] };
      if (route === `/actors/${botActor}/profile`) Object.assign(actor, body);
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(actor.name).toBe('Renamed');
    const runtime = activeCompanionCloud()!;
    expect(await runtime.transfer('local-bot', 'laptop')).toEqual({ ok: false, code: 'FAILED' });
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(0);
    expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(1);
    expect(vi.mocked(deps.log!.warn).mock.calls.filter(([name]) => name.includes('avatar') || name.includes('hand-over stopped'))).toEqual([
      ['Companion avatar sync failed', { stage, code: 'AVATAR_UPLOAD_FAILED' }],
    ]);
    upload.mockResolvedValue({ ok: true, key: 'avatar', publicUrl: 'https://cdn.example/new.png' });
    expect(await runtime.transfer('local-bot', 'laptop')).toEqual({ ok: true });
    expect(actor).toMatchObject({ avatar: 'https://cdn.example/new.png' });
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(1);
  });

  function renameWithLocalAvatar() {
    home = 'desk-1'; claimed = true;
    const profile = { id: 'local-bot', displayName: 'Renamed', avatar: 'cindy-media://new.gif', status: 'active' };
    fixture.profiles = [profile];
    vi.spyOn(blobs, 'readFile').mockResolvedValue({ buffer: Buffer.from('GIF89a'), mimeType: 'image/gif' });
    return profile;
  }

  it('publishes a rename once across upload failures, blocks handover and retries only the pending avatar', async () => {
    const profile = renameWithLocalAvatar();
    const old = { avatar: 'https://cdn.example/old.png', avatarSource: 'old-source' };
    const cloud = { id: botActor, kind: 'bot', externalId: profile.id, homeDeviceId: home, name: 'Mia', ...old };
    const route = `/actors/${botActor}/profile`;
    const posts = () => calls(route, 'POST').map(call => call[2]);
    const preference = { key: 'companion.profile.v1', value: { name: profile.displayName, description: '', soul: '', user: '', systemPrompt: '' } };
    host.readValues = async () => [preference];
    host.listDevices = async () => [{ deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null,
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }];
    fixture.handle.mockImplementation((path, method, body) => {
      if (path === '/actors' && method === 'GET') return { body: [cloud] };
      if (path === '/preferences' && method === 'GET') return { body: [{ ...preference, revision: 1 }] };
      if (path === route && method === 'POST') Object.assign(cloud, body);
      return respond(path, method, body);
    });
    fixture.fetch.mockImplementation(async () => Response.json({}, { status: 422 }));
    await vi.advanceTimersByTimeAsync(2000);
    const renamed = { name: profile.displayName, ...old };
    expect(posts()).toEqual([renamed]);
    const attempts = fixture.fetch.mock.calls.length;
    await expect(activeCompanionCloud()!.transfer(profile.id, 'laptop')).resolves.toEqual({ ok: false, code: 'FAILED' });
    expect(fixture.fetch.mock.calls.length).toBeGreaterThan(attempts);
    expect(posts()).toEqual([renamed]);
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(0);
    const publicUrl = 'https://cdn.example/new.gif';
    fixture.fetch.mockResolvedValueOnce(Response.json({ putUrl: 'https://cdn.example/put', publicUrl, key: 'new' }))
      .mockResolvedValueOnce(new Response());
    await vi.advanceTimersByTimeAsync(65_000);
    expect(posts()).toEqual([renamed, { name: profile.displayName, avatar: publicUrl,
      avatarSource: createHash('sha256').update(profile.avatar).digest('hex') }]);
    const uploads = fixture.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(65_000);
    expect(fixture.fetch).toHaveBeenCalledTimes(uploads);
    expect(posts()).toHaveLength(2);
  });

  it.each(['owner', 'home', 'disabled', 'paused', 'name', 'local-only'])('does not publish a stale rename when %s changes during a failed upload', async change => {
    let owner = 'a';
    service.dispose();
    home = 'desk-1'; claimed = true;
    deps = { ...deps, captureOwnerScope: () => owner, isOwnerScopeCurrent: (scope: unknown) => scope === owner } as unknown as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    host.writeCloudSync = vi.fn(async () => undefined);
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    const profile = renameWithLocalAvatar();
    const upload = Promise.withResolvers<Response>();
    fixture.fetch.mockReturnValue(upload.promise);
    signalBotProfilesChanged();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(fixture.fetch).toHaveBeenCalledOnce();
    let switching;
    if (change === 'owner') owner = 'b';
    if (change === 'paused') fixture.savedProfiles = [{ ...profile, status: 'paused' }];
    if (change === 'name') fixture.savedProfiles = [{ ...profile, displayName: 'Newer' }];
    if (change === 'local-only') switching = activeCompanionCloud()!.setCloudSync(profile.id, false);
    if (change === 'home' || change === 'disabled') {
      if (change === 'home') home = 'laptop';
      const data = change === 'home' ? { homeDeviceId: home } : { disabled: true };
      fixture.handle.mockImplementation((route, method, body) => route === '/actors' && method === 'GET'
        ? { body: [{ id: botActor, kind: 'bot', externalId: profile.id, name: 'Mia', homeDeviceId: home, ...data }] }
        : respond(route, method, body));
      socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '2',
        changes: [{ type: 'actor.changed', entityId: botActor, data }] }));
    }
    await vi.advanceTimersByTimeAsync(0);
    upload.resolve(Response.json({}, { status: 422 }));
    await vi.advanceTimersByTimeAsync(0);
    if (switching) await expect(switching).resolves.toEqual({ ok: true });
    expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(0);
  });

  it.each(['home', 'paused', 'name'])('does not replay a rename when %s changes during token renewal', async change => {
    home = 'desk-1'; claimed = true;
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    const profile = renameWithLocalAvatar();
    fixture.fetch.mockImplementation(async () => Response.json({}, { status: 422 }));
    const route = `/actors/${botActor}/profile`;
    let cloudName = 'Mia';
    fixture.handle.mockImplementation((path, method, body) => {
      if (path === '/actors' && method === 'GET') return { body: [
        { id: botActor, kind: 'bot', externalId: profile.id, name: cloudName, homeDeviceId: home },
      ] };
      if (path === route && method === 'POST') {
        if (body.name === profile.displayName) return { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } };
        cloudName = body.name;
      }
      return respond(path, method, body);
    });
    fixture.refresh.mockImplementation(async () => {
      if (change === 'home') {
        home = 'laptop';
        socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '2',
          changes: [{ type: 'actor.changed', entityId: botActor, data: { homeDeviceId: home } }] }));
      } else {
        fixture.savedProfiles = [change === 'paused' ? { ...profile, status: 'paused' } : { ...profile, displayName: 'Newer' }];
        signalBotProfilesChanged();
      }
      fixture.token = 'refreshed-token';
      return true;
    });
    signalBotProfilesChanged();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(fixture.refresh).toHaveBeenCalledOnce();
    expect(calls(route, 'POST').map(call => call[2].name)).toEqual(change === 'name'
      ? [profile.displayName, 'Newer'] : [profile.displayName]);
  });

  it('propagates profile rejection without advancing the actor or treating access errors as upload failures', async () => {
    const profile = renameWithLocalAvatar();
    const actor = { id: botActor, name: 'Mia', avatar: null, avatarSource: null };
    let rejected = true;
    const { api } = fakeApi(() => { if (rejected) throw new Error('PROFILE_REJECTED'); });
    const uploadAvatar = vi.fn().mockRejectedValueOnce(new Error('NOT_HOME')).mockRejectedValue(new Error('AVATAR_UPLOAD_FAILED'));
    const publish = () => publishCompanionActorProfile({ actor, profile, api, keepCloudAvatar: false, assertCurrent() {},
      readAvatar: blobs.readFile, uploadAvatar });
    await expect(publish()).rejects.toThrow('NOT_HOME');
    expect(api).not.toHaveBeenCalled();
    await expect(publish()).rejects.toThrow('PROFILE_REJECTED');
    expect(api).toHaveBeenCalledWith(`/actors/${botActor}/profile`, 'POST', { name: profile.displayName, avatar: null, avatarSource: null });
    expect(actor).toEqual({ id: botActor, name: 'Mia', avatar: null, avatarSource: null });
    rejected = false;
    await expect(publish()).rejects.toThrow('AVATAR_UPLOAD_FAILED');
    expect(actor).toEqual({ id: botActor, name: profile.displayName, avatar: null, avatarSource: null });
    await expect(publish()).rejects.toThrow('AVATAR_UPLOAD_FAILED');
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('publishes the name only from the home, after the home is known', async () => {
    fixture.profiles = [{ id: 'local-bot', displayName: 'Mia (renamed)', avatar: null, status: 'active' }];
    claimed = true;
    await vi.advanceTimersByTimeAsync(2000);
    const order = fixture.handle.mock.calls.map(([route, method]) => `${method} ${route}`);
    expect(order.indexOf(`POST /actors/${botActor}/profile`)).toBeGreaterThan(order.indexOf(`PATCH /actors/${botActor}`));
  });

  it('drains an in-flight profile publication and skips later publications for companions switching off', async () => {
    const secondActor = '60000000-0000-4000-8000-0000000000b2';
    const publication = Promise.withResolvers<{ body: object }>();
    host.writeCloudSync = vi.fn(async () => undefined);
    fixture.profiles = [{ id: 'local-bot', displayName: 'Mia renamed', avatar: null, status: 'active' },
      { id: 'later-bot', displayName: 'Later renamed', avatar: null, status: 'active' }];
    home = 'desk-1'; claimed = true;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') return { body: [
        ...respond(route, method, body).body as object[],
        { id: secondActor, kind: 'bot', externalId: 'later-bot', name: 'Later', homeDeviceId: home },
      ] };
      if (route === `/actors/${botActor}/profile`) return publication.promise;
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(1);
    const runtime = activeCompanionCloud()!;
    const first = runtime.setCloudSync('local-bot', false);
    const second = runtime.setCloudSync('later-bot', false);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.writeCloudSync).not.toHaveBeenCalled();
    publication.resolve({ body: {} });
    await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(calls(`/actors/${secondActor}/profile`, 'POST')).toHaveLength(0);
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(1);
    expect(calls(`/actors/${secondActor}`, 'PATCH')).toHaveLength(1);
  });

  it('never publishes the name or avatar from a copy whose home is another computer', async () => {
    fixture.profiles = [{ id: 'local-bot', displayName: 'Mia (stale copy)', avatar: null, status: 'active' }];
    home = 'laptop';
    claimed = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls(`/actors/${botActor}/profile`)).toHaveLength(0);
    expect(host.homes.isShadowed('local-bot')).toBe(true);
  });

  it('never publishes the name or avatar from an installation not confirmed as the home one', async () => {
    service.dispose();
    host = { ...host, homes: createCompanionHomeRegistry(), installationId: () => 'install-b' } as typeof host;
    deps = { ...deps, companionCloud: host } as BotGroupChatServiceDeps;
    home = 'desk-1';
    fixture.profiles = [{ id: 'local-bot', displayName: 'Mia (other install)', avatar: null, status: 'active' }];
    fixture.handle.mockImplementation((route, method, body) => route === '/preferences' && method === 'GET'
      ? { body: [{ key: 'companion.install.v1', value: { installationId: 'install-a', deviceId: 'desk-1' }, revision: 1 }] }
      : respond(route, method, body));
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    claimed = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls(`/actors/${botActor}/profile`)).toHaveLength(0);
    expect(calls('/executions/claim')).toHaveLength(0);
  });

  it('keeps a demoted copy shadowed from the persisted list before the server answers', async () => {
    service.dispose();
    const persisted = { ids: ['local-bot'] };
    host = { ...host, homes: createCompanionHomeRegistry(),
      shadows: { read: () => persisted.ids, write: (ids: string[]) => { persisted.ids = ids; } } } as typeof host;
    deps = { ...deps, companionCloud: host } as BotGroupChatServiceDeps;
    fixture.handle.mockImplementation(() => { throw new Error('server unreachable'); });
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    await vi.advanceTimersByTimeAsync(4000);
    expect(host.homes.isShadowed('local-bot')).toBe(true);
    expect(host.homes.snapshot()).toMatchObject({ enabled: false, demotedBotIds: ['local-bot'] });
  });

  it('retries saving the demotion until it reaches the disk', async () => {
    service.dispose();
    const writes: string[][] = [];
    let failing = true;
    host = { ...host, homes: createCompanionHomeRegistry(), shadows: { read: () => [], write: (ids: string[]) => {
      writes.push(ids);
      if (failing) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    } } } as typeof host;
    deps = { ...deps, companionCloud: host } as BotGroupChatServiceDeps;
    patch = () => { home = 'laptop'; return { status: 409, body: { error: { code: 'HOME_DEVICE_CONFLICT', details: { homeDeviceId: 'laptop' } } } }; };
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.homes.isShadowed('local-bot')).toBe(true);
    expect(writes).toContainEqual(['local-bot']);
    failing = false;
    const attempts = writes.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(writes.length).toBeGreaterThan(attempts);
    expect(writes.at(-1)).toEqual(['local-bot']);
    const saved = writes.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(writes).toHaveLength(saved);
  });

  it('stays inert on a server without companion homes', async () => {
    me = { actor: { id: selfId } };
    claimed = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fixture.handle.mock.calls.filter(([route, method]) => route.startsWith('/actors/') && method === 'PATCH')).toHaveLength(0);
    expect(calls('/preferences')).toHaveLength(0);
    expect(host.homes.snapshot().enabled).toBe(false);
    expect(host.homes.isHomeHere('local-bot')).toBe(true);
  });

  it('delivers a 1:1 room message to the canonical Session and completes without content', async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('/executions/claim')[0]![2]).toMatchObject({ directRoomVersion: 1, accessPolicyVersion: 1, planVersion: 1 });
    expect(host.deliverToCanonical).toHaveBeenCalledWith('local-bot', 'hi\n[附件: a.png]', `chat-direct:${execution.id}:${sourceId}`, [expect.objectContaining({ name: 'a.png', url: 'cindy-media://image' })]);
    expect(deps.ensureLane).not.toHaveBeenCalled();
    expect(deps.dispatch).not.toHaveBeenCalled();
    const results = fixture.handle.mock.calls.filter(([route, , body]) => route === `/conversations/${roomId}/executions/${execution.id}`
      && ['complete', 'fail'].includes(body?.action));
    expect(results).toHaveLength(1);
    expect(results[0]![2]).toMatchObject({ action: 'complete', continueDiscussion: false });
    expect(results[0]![2]).not.toHaveProperty('content');
    expect(results[0]![3]).toBe(botActor);
    expect(info.mock.calls.filter(([text]) => text === 'Group execution completed without a reply')).toEqual([]);
  });

  it('preserves direct-room completion when the canonical task accepts during cancellation', async () => {
    const canonical = Promise.withResolvers<void>();
    const cancellation = Promise.withResolvers<void>();
    const trace: string[] = [];
    host.deliverToCanonical.mockImplementation(async () => {
      trace.push('deliver');
      await canonical.promise;
      return { ok: true as const };
    });
    fixture.handle.mockImplementation(async (route, method, body) => {
      if (body?.action === 'heartbeat' && trace.includes('deliver')) {
        trace.push('stop requested');
        return { status: 409, body: { error: { code: 'STOP_REQUESTED' } } };
      }
      if (body?.action === 'cancel') {
        trace.push('cancel');
        await cancellation.promise;
      }
      if (body?.action === 'complete' || body?.action === 'fail') trace.push(body.action);
      return respond(route, method, body);
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(trace).toEqual(['deliver']);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(trace).toEqual(['deliver', 'stop requested', 'cancel']);
    canonical.resolve();
    await vi.advanceTimersByTimeAsync(0);
    cancellation.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(trace).toEqual(['deliver', 'stop requested', 'cancel', 'complete']);
    const result = calls(`/conversations/${roomId}/executions/${execution.id}`).find(([, , body]) => body?.action === 'complete');
    expect(result?.[2]).toMatchObject({ operationId: `chat:${execution.id}:${execution.epoch}:complete`, continueDiscussion: false });
    expect(result?.[2]).not.toHaveProperty('content');
    expect(host.deliverToCanonical).toHaveBeenCalledOnce();
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it('claims without directRoomVersion from a server that does not offer the capability', async () => {
    me = { ...me, capabilities: { companionHome: true } };
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('/executions/claim').length).toBeGreaterThan(0);
    for (const call of calls('/executions/claim')) expect(call[2]).not.toHaveProperty('directRoomVersion');
  });

  it('never declares 1:1 room work from a copy that cannot hand it to the main task', async () => {
    me = { ...me, capabilities: { directRoomClaim: true } };
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('/executions/claim').length).toBeGreaterThan(0);
    for (const call of calls('/executions/claim')) expect(call[2]).not.toHaveProperty('directRoomVersion');
  });

  it('never treats someone else\'s 1:1 room as the companion\'s own room', async () => {
    directMembers = [{ id: selfId, state: 'joined' }, { id: '60000000-0000-4000-8000-000000000009', state: 'joined' }];
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.deliverToCanonical).not.toHaveBeenCalled();
    expect(deps.ensureLane).not.toHaveBeenCalled();
    const results = fixture.handle.mock.calls.filter(([route, , body]) => route === `/conversations/${roomId}/executions/${execution.id}`
      && ['complete', 'fail'].includes(body?.action));
    expect(results.map(call => call[2].action)).toEqual(['fail']);
  });

  it('fails the execution with a short reason when the main task does not accept it', async () => {
    host.deliverToCanonical.mockResolvedValue({ ok: false, errorCode: 'TARGET_BOT_INACTIVE' });
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(0);
    const results = fixture.handle.mock.calls.filter(([route, , body]) => route === `/conversations/${roomId}/executions/${execution.id}`
      && ['complete', 'fail'].includes(body?.action));
    expect(results.map(call => call[2].action)).toEqual(['fail']);
    expect(typeof results[0]![2].detail).toBe('string');
  });

  it('re-reads homes immediately when the actor stream reports a move', async () => {
    claimed = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.homes.homeOf('local-bot')).toBe('desk-1');
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    home = 'laptop';
    const before = calls('/me').length;
    socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '2',
      changes: [{ type: 'actor.changed', entityId: botActor, data: { homeDeviceId: 'laptop' } }] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('/me').length).toBe(before + 1);
    expect(host.homes.homeOf('local-bot')).toBe('laptop');
  });

  it('clears cached deleteDisposition on actor.changed with disabled=false even when legacy replicas omit deleteDisposition', () => {
    const actors: Actor[] = [
      { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Local', homeDeviceId: null, disabled: true, deleteDisposition: 'purge' },
    ];
    expect(applyActorChangedEvent(actors, {
      entityId: botActor,
      data: { homeDeviceId: 'desk-1', disabled: false },
    })).toBe(true);
    expect(actors[0]).toMatchObject({ homeDeviceId: 'desk-1', disabled: false, deleteDisposition: null });

    expect(applyActorChangedEvent(actors, {
      entityId: botActor,
      data: { homeDeviceId: null, disabled: true, deleteDisposition: 'keep_project' },
    })).toBe(true);
    expect(actors[0]).toMatchObject({ homeDeviceId: null, disabled: true, deleteDisposition: 'keep_project' });

    expect(applyActorChangedEvent(actors, {
      entityId: botActor,
      data: { homeDeviceId: null, disabled: true },
    })).toBe(true);
    expect(actors[0]).toMatchObject({ homeDeviceId: null, disabled: true, deleteDisposition: 'keep_project' });
  });

  it('aborts a 401-retried cloud clear write when installation ownership changes during token refresh', async () => {
    service.dispose();
    let owner = 'install-a';
    let tombstoneAttempts = 0;
    const state = createCompanionCloudState({ filePath: '<fixture>', io: { read: () => null, write: () => undefined } });
    state.update('local-bot', botActor, entry => { entry.roomId = roomId; entry.cloudClear = { stage: 'values' }; });
    host = {
      ...host,
      homes: createCompanionHomeRegistry(),
      openState: () => state,
      materializer: fakeLocal().host,
      installationId: () => 'install-a',
      writeCloudSync: vi.fn(async () => undefined),
    } as typeof host;
    deps = { ...deps, companionCloud: host } as BotGroupChatServiceDeps;
    home = 'desk-1';
    claimed = true;
    fixture.profiles = [];
    fixture.refresh.mockImplementation(async () => {
      owner = 'install-b';
      await activeCompanionCloud()!.takeOver('local-bot');
      fixture.token = 'refreshed-token';
      return true;
    });
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/preferences' && method === 'GET') {
        return {
          body: [
            { key: 'companion.install.v1', value: { installationId: owner, deviceId: 'desk-1' }, revision: owner === 'install-a' ? 1 : 2 },
            { key: 'companion.profile.v1', value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' }, revision: 2 },
          ],
        };
      }
      if (route === '/preferences' && method === 'POST') {
        const payload = body as { key?: string; value?: unknown };
        if (payload.value === null) {
          tombstoneAttempts += 1;
          if (tombstoneAttempts === 1) {
            return { status: 401, body: { error: { code: 'INVALID_TOKEN' } } };
          }
        }
        return { body: { revision: 3 } };
      }
      return respond(route, method, body);
    });
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fixture.refresh).toHaveBeenCalledOnce();
    expect(tombstoneAttempts).toBe(1);
    const patches = calls(`/actors/${botActor}`, 'PATCH').map(([, , body]) => (body as { disabled?: boolean }).disabled);
    expect(patches).not.toContain(true);
    expect(state.bot('local-bot')?.cloudClear).toBeUndefined();
    expect(host.homes.isShadowed('local-bot')).toBe(true);
  });

  it('skips disable PATCH and backs off for 60s when full GET /preferences returns non-JSON 200 during values clear', async () => {
    service.dispose();
    let preferenceReads = 0;
    const state = createCompanionCloudState({ filePath: '<fixture>', io: { read: () => null, write: () => undefined } });
    host = {
      ...host,
      homes: createCompanionHomeRegistry(),
      openState: () => state,
      installationId: () => 'install-a',
      writeCloudSync: vi.fn(async () => undefined),
    } as typeof host;
    deps = { ...deps, companionCloud: host } as BotGroupChatServiceDeps;
    home = 'desk-1';
    claimed = true;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/preferences' && method === 'GET') {
        preferenceReads += 1;
        if (preferenceReads === 3) {
          return { status: 200, rawBody: '<html>invalid-json</html>' };
        }
        return {
          body: [
            { key: 'companion.install.v1', value: { installationId: 'install-a', deviceId: 'desk-1' }, revision: 1 },
          ],
        };
      }
      if (route === '/conversations') return { body: { id: roomId } };
      return respond(route, method, body);
    });
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    await vi.advanceTimersByTimeAsync(2000);
    expect(preferenceReads).toBe(1);
    expect(activeCompanionCloud()!.installConfirmed('local-bot', botActor)).toBe(true);

    expect(await activeCompanionCloud()!.setCloudSync('local-bot', false, { clearCloud: true })).toEqual({ ok: true });
    expect(preferenceReads).toBe(3);
    expect(activeCompanionCloud()!.installConfirmed('local-bot', botActor)).toBe(false);
    const patches = calls(`/actors/${botActor}`, 'PATCH').map(([, , body]) => (body as { disabled?: boolean }).disabled);
    expect(patches).toEqual([false]);
    expect(state.bot('local-bot')?.cloudClear).toEqual({ stage: 'values', disablePending: true });

    await vi.advanceTimersByTimeAsync(30_000);
    await activeCompanionCloud()!.reconcile([{ id: 'local-bot', status: 'active' }]);
    expect(preferenceReads).toBe(3);
  });
});
