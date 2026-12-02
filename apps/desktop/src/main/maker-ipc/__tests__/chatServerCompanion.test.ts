import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
const fixture = vi.hoisted(() => ({ handle: vi.fn(), token: 'isolated-test-token', refresh: vi.fn(async () => true),
  profiles: [] as unknown[], savedProfiles: null as unknown[] | null,
  capabilitiesJson: '{}', sockets: [] as import('ws').WebSocket[],
  mediaApi: null as import('../chatServerMigration.js').ChatApi | null }));
vi.mock('../../authManager.js', () => ({ getAccessToken: () => fixture.token, refresh: fixture.refresh }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://chat.cindy.app' }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: (api: import('../chatServerMigration.js').ChatApi) => {
  fixture.mediaApi = api;
  return { upload: vi.fn(async () => []), download: vi.fn(async () => ({ id: sourceId, category: 'image', name: 'a.png', mimeType: 'image/png', size: 12, url: 'cindy-media://image', path: null })) };
} }));
vi.mock('../chatServerWorkspaces.js', () => ({ chatServerWorkspaces: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/isolated' } }));
vi.mock('node:fs', () => ({ existsSync: () => true, readFileSync: () => '{"baseUrl":"http://127.0.0.1:3018","auth":"cindy"}' }));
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
            response.emit('data', Buffer.from(JSON.stringify(result?.body ?? {})));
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
import { createChatMediaCore } from '../chatServerMediaCore.js';
import { signalBotProfilesChanged } from '../botProfilesChangedSignal.js';
import { createCompanionHomeRegistry } from '../../companion-cloud/homes.js';
import { createCompanionCloudState } from '../../companion-cloud/state.js';
import { activeCompanionCloud, type CompanionCloudHost } from '../../companion-cloud/runtime.js';
import * as chatRoom from '../../companion-cloud/room.js';
import * as ossPublicUpload from '../../ossPublicUpload.js';
import * as blobStore from '../../cindy-media/blobStore.desktop.js';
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
    deps = { ensureLane: vi.fn(), abortLane: vi.fn(async () => {}), dispatch: vi.fn(), companionCloud: host } as unknown as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
  });
  afterEach(() => { service.dispose(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.clearAllMocks(); vi.restoreAllMocks(); });

  // PR #7242, unit: production transcript paging must reuse a scan, but still
  // observe delta edits, reset and revoked access. Existing room tests bypassed this injection.
  it('reuses a checked transcript for older pages and revalidates changes before reusing it', async () => {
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
    const initialReads = reads();
    expect((await runtime.transcript('local-bot', first.nextBefore)).messages).toHaveLength(10);
    expect(reads()).toBe(initialReads);
    expect(scans).toHaveBeenCalledTimes(1);

    cursor = '2'; mode = 'edit'; vi.setSystemTime(Date.now() + 31_000);
    expect((await runtime.transcript('local-bot', first.nextBefore)).messages[0]!.text).toBe('edited');
    expect(reads()).toBe(initialReads + 1);
    expect(scans).toHaveBeenCalledTimes(2);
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

  // PR #7919 / chat-work-polling.md: the fallback-avatar branch must honor the same
  // background gate as ordinary profile writes. Existing avatar tests only covered success.
  // Unit: two renamed fallback profiles; the first restriction must stop the second HTTP write.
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
    expect(calls('/preferences', 'GET')).toHaveLength(2); // both sent before the restriction arrived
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
    // Once each claim succeeds, the immediate first snapshot pass also reads upload
    // revisions. Assert each install still replays exactly once before that extra read.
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
    // A hand-over requires the real, complete profile snapshot after renewal, not an empty fixture.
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
    // Registration is retried by the 60s actor refresh, not the former 5s cadence.
    // A failed home registration must still fence claims throughout that interval.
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
    // The local copy is demoted: hidden from the roster, no routines, no uploads.
    expect(host.homes.snapshot().demotedBotIds).toEqual(['local-bot']);
    expect(host.homes.isShadowed('local-bot')).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls('/executions/claim')).toHaveLength(0);
  });

  // A reset skips the compacted actor.changed that announced a home move; the server only emits
  // it for home changes. Re-read before claiming from the new head, not after the 60s refresh.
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

  // #6897: the profile survives a lost/corrupt sync file and an unsuccessful bookkeeping write.
  // Exercise real registration and the outbound actor payload, not a cached flag alone.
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
    // Reconciliation can replace the initially read roster before publication.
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
    // A deliberate portable avatar with no fallback provenance remains publishable.
    fixture.capabilitiesJson = '{}';
    fixture.handle.mockClear();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(calls(`/actors/${botActor}/profile`, 'POST').map(call => call[2])).toContainEqual(
      { name: 'Mia (renamed)', avatar: '🤖', avatarSource: null },
    );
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

  it('publishes the name only from the home, after the home is known', async () => {
    fixture.profiles = [{ id: 'local-bot', displayName: 'Mia (renamed)', avatar: null, status: 'active' }];
    claimed = true;
    await vi.advanceTimersByTimeAsync(2000);
    const order = fixture.handle.mock.calls.map(([route, method]) => `${method} ${route}`);
    expect(order.indexOf(`POST /actors/${botActor}/profile`)).toBeGreaterThan(order.indexOf(`PATCH /actors/${botActor}`));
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
    // The other Cindy installation on this computer runs the companion.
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
    // Hidden right away even though the list could not be saved.
    expect(host.homes.isShadowed('local-bot')).toBe(true);
    expect(writes).toContainEqual(['local-bot']);
    failing = false;
    const attempts = writes.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(writes.length).toBeGreaterThan(attempts);
    expect(writes.at(-1)).toEqual(['local-bot']);
    // Saved: not written again while unchanged.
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
    // The server only hands 1:1 room work to a claim that declares it can run it.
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
  });

  // PR #14263 / cloud-companions.md §4, unit: after the irreversible hand-off
  // has started, a lease stop and its in-flight receipt do not change the
  // Desktop completion payload. Existing tests only deliver without that race.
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

  // #11999 review (zqchris, P1), unit tier through Desktop withChatServer:
  // when syncActorProfiles refreshes /actors during an old-actor hand-over and receives a
  // replacement actor for the same botId, it must not publish profile updates to either actor.
  it('does not publish profile to replacement or old actor when /actors returns replacement during hand-over', async () => {
    const replacementActor = '20000000-0000-4000-8000-000000000099';
    claimed = true;
    home = 'desk-1';
    host.isBotBusy = async () => false;
    host.stopBotTurns = async () => undefined;
    host.receiveCompanionVersion = async () => 6;
    host.listDevices = async () => [
      { deviceId: 'desk-1', name: 'Desk', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(0);

    // Local displayName & avatar changed and server /actors now returns a replacement actor for local-bot.
    const readAvatarSpy = vi.spyOn(blobStore, 'readFile').mockResolvedValue({ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' });
    const uploadAvatarSpy = vi.spyOn(ossPublicUpload, 'uploadPublicAsset').mockResolvedValue({ ok: true, publicUrl: 'https://cdn.example/avatar.png', key: 'avatar/1' });
    fixture.profiles = [{ id: 'local-bot', displayName: 'Mia Renamed', avatar: 'cindy-media://blobs/replacement-avatar.png', status: 'active' }];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') {
        return { body: [{ id: replacementActor, kind: 'bot', externalId: 'local-bot', name: 'Replacement Old', homeDeviceId: 'desk-1' }] };
      }
      return respond(route, method, body);
    });

    const result = await companion!.transfer('local-bot', 'laptop', {
      profileCorrection: { actorId: botActor, version: 'v1', values: { identitySource: 'trimmed' } },
    });
    expect(result).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
    expect(readAvatarSpy).not.toHaveBeenCalled();
    expect(uploadAvatarSpy).not.toHaveBeenCalled();
    expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(0);
    expect(calls(`/actors/${replacementActor}/profile`, 'POST')).toHaveLength(0);
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(0);
    expect(calls(`/actors/${replacementActor}`, 'PATCH')).toHaveLength(0);
  });

  // #11999 review (zqchris, P1), unit tier through Desktop withChatServer:
  // when hand-over refreshes /actors and receives an unowned replacement (homeDeviceId: null)
  // or the target botId has disappeared from /actors, the hand-over refresh must neither POST
  // /actors to create a new companion nor PATCH /actors/:id to claim the unowned replacement.
  it.each(['unowned-replacement', 'target-disappeared'] as const)(
    'does not create or claim an actor when /actors returns %s during old-actor hand-over',
    async serverState => {
      const replacementActor = '20000000-0000-4000-8000-000000000099';
      claimed = true;
      home = 'desk-1';
      host.isBotBusy = async () => false;
      host.stopBotTurns = async () => undefined;
      host.receiveCompanionVersion = async () => 6;
      host.listDevices = async () => [
        { deviceId: 'desk-1', name: 'Desk', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ];
      await vi.advanceTimersByTimeAsync(2000);
      const companion = activeCompanionCloud();
      expect(companion).not.toBeNull();
      const createActorCallsBefore = calls('/actors', 'POST').length;

      fixture.profiles = [{ id: 'local-bot', displayName: 'Mia Renamed', avatar: null, status: 'active' }];
      fixture.handle.mockImplementation((route, method, body) => {
        if (route === '/actors' && method === 'GET') {
          return {
            body: serverState === 'unowned-replacement'
              ? [{ id: replacementActor, kind: 'bot', externalId: 'local-bot', name: 'Replacement', homeDeviceId: null }]
              : [],
          };
        }
        return respond(route, method, body);
      });

      const result = await companion!.transfer('local-bot', 'laptop', {
        profileCorrection: { actorId: botActor, version: 'v1', values: { identitySource: 'trimmed' } },
      });
      expect(result).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
      expect(calls('/actors', 'POST')).toHaveLength(createActorCallsBefore);
      expect(calls(`/actors/${replacementActor}`, 'PATCH')).toHaveLength(0);
      expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(0);
      expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(0);
      expect(calls(`/actors/${replacementActor}/profile`, 'POST')).toHaveLength(0);
    },
  );

  // #11999 review (zqchris, P1), unit tier through Desktop withChatServer + createChatMediaCore:
  // when a write receives a refreshable 401 and actor binding changes while token refresh is in
  // flight, refreshing the token must not replay the write (neither media /complete nor profile POST).
  it('blocks HTTP 401 refresh replay of media /complete and profile POST when actor rebinds during refresh', async () => {
    const replacementActor = '20000000-0000-4000-8000-000000000099';
    claimed = true;
    home = 'desk-1';
    host.isBotBusy = async () => false;
    host.stopBotTurns = async () => undefined;
    host.receiveCompanionVersion = async () => 6;
    host.listDevices = async () => [
      { deviceId: 'desk-1', name: 'Desk', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    expect(fixture.mediaApi).not.toBeNull();

    // Part A: media /complete hits 401, actor rebinds while refresh is pending -> no second /complete POST.
    let stillBound = true;
    let releaseMediaRefresh!: (ok: boolean) => void;
    let notifyMediaRefresh!: () => void;
    const mediaRefreshStarted = new Promise<void>(resolve => { notifyMediaRefresh = resolve; });
    fixture.refresh.mockImplementationOnce(() => {
      notifyMediaRefresh();
      return new Promise<boolean>(resolve => { releaseMediaRefresh = resolve; });
    });
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === `/conversations/${roomId}/media` && method === 'POST') {
        return { body: { id: 'media-1', uploadUrl: 'https://upload.example/m1' } };
      }
      if (route === `/conversations/${roomId}/media/media-1/complete` && method === 'POST') {
        if (calls(route, 'POST').length === 1) {
          return { status: 401, body: { error: { code: 'INVALID_TOKEN' } } };
        }
        return { body: { ok: true } };
      }
      return respond(route, method, body);
    });
    const mediaCore = createChatMediaCore({
      fetch: async () => new Response(null, { status: 200 }),
      readMedia: async () => ({ buffer: Buffer.from('hello') }),
      supportedMime: () => true,
      cacheGeneration: () => 0,
      captureCacheValidity: () => () => undefined,
      isTransientGetTransportReset: () => false,
      persistentImageCache: () => null,
    }, fixture.mediaApi!, () => true, 'http://127.0.0.1:3018');

    const pendingUpload = mediaCore.upload(
      roomId,
      'skill-file:abc',
      [{ id: 'f1', name: 'a.txt', category: 'file', mimeType: 'text/plain', size: 5, url: null, path: null, readBytes: async () => Buffer.from('hello') }],
      selfId,
      () => { if (!stillBound) throw new Error('NOT_HOME'); },
    );
    await mediaRefreshStarted;
    stillBound = false;
    fixture.token = 'refreshed-token-1';
    releaseMediaRefresh(true);
    await expect(pendingUpload).rejects.toThrow('NOT_HOME');
    expect(calls(`/conversations/${roomId}/media/media-1/complete`, 'POST')).toHaveLength(1);

    // Part B: profile POST hits 401 during hand-over, bot rebinds while refresh is pending -> no second profile POST.
    await vi.advanceTimersByTimeAsync(61_000); // clear CHAT_AUTH_RETRY_MS (60s) cooldown
    fixture.profiles = [{ id: 'local-bot', displayName: 'Mia Renamed', avatar: null, status: 'active' }];
    let releaseProfileRefresh!: (ok: boolean) => void;
    let notifyProfileRefresh!: () => void;
    const profileRefreshStarted = new Promise<void>(resolve => { notifyProfileRefresh = resolve; });
    fixture.refresh.mockImplementationOnce(() => {
      notifyProfileRefresh();
      return new Promise<boolean>(resolve => { releaseProfileRefresh = resolve; });
    });
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === `/actors/${botActor}/profile` && method === 'POST') {
        if (calls(route, 'POST').length === 1) {
          return { status: 401, body: { error: { code: 'INVALID_TOKEN' } } };
        }
        return { body: { ok: true } };
      }
      return respond(route, method, body);
    });

    const pendingTransfer = companion!.transfer('local-bot', 'laptop', {
      profileCorrection: { actorId: botActor, version: 'v1', values: { identitySource: 'trimmed' } },
    });
    await profileRefreshStarted;
    // Rebind local-bot to replacementActor in state while refresh is pending.
    companion!.state.update('local-bot', replacementActor, entry => { entry.roomId = 'room-replacement'; });
    fixture.token = 'refreshed-token-2';
    releaseProfileRefresh(true);
    expect(await pendingTransfer).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
    expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(1);
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(0);
  });

  // #11999 review (zqchris, 2026-12-01T21:00Z P1), unit tier through Desktop withChatServer:
  // when pre-hand-over checks pass, final ownership PATCH fails, and the recovery refresh reads
  // an unowned replacement or missing target, the recovery refresh must remain read-only for the
  // hand-over target (no actor creation, no home claim, no profile publish).
  it.each(['unowned-replacement', 'target-disappeared'] as const)(
    'keeps final PATCH failure recovery refresh read-only when /actors returns %s',
    async serverState => {
      const replacementActor = '20000000-0000-4000-8000-000000000099';
      const profileRow = {
        key: 'companion.profile.v1',
        value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' },
        revision: 1,
      };
      claimed = true;
      home = 'desk-1';
      host.isBotBusy = async () => false;
      host.stopBotTurns = async () => undefined;
      host.receiveCompanionVersion = async () => 6;
      host.readValues = async () => [{ key: profileRow.key, value: profileRow.value }];
      host.listDevices = async () => [
        { deviceId: 'desk-1', name: 'Desk', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true },
        { deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ];
      await vi.advanceTimersByTimeAsync(2000);
      const companion = activeCompanionCloud();
      expect(companion).not.toBeNull();
      const createActorCallsBefore = calls('/actors', 'POST').length;

      const readAvatarSpy = vi.spyOn(blobStore, 'readFile').mockResolvedValue({ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' });
      const uploadAvatarSpy = vi.spyOn(ossPublicUpload, 'uploadPublicAsset').mockResolvedValue({ ok: true, publicUrl: 'https://cdn.example/avatar.png', key: 'avatar/1' });
      let patchFailed = false;
      let recoveryActorsReads = 0;
      fixture.handle.mockImplementation((route, method, body) => {
        if (route === '/preferences' && method === 'GET') {
          return { body: [profileRow] };
        }
        if (route === `/actors/${botActor}` && method === 'PATCH') {
          patchFailed = true;
          fixture.profiles = [{ id: 'local-bot', displayName: 'Mia Renamed', avatar: 'cindy-media://blobs/replacement-avatar.png', status: 'active' }];
          return { status: 500, body: { error: { code: 'INTERNAL_ERROR' } } };
        }
        if (route === '/actors' && method === 'GET' && patchFailed) {
          recoveryActorsReads++;
          return {
            body: serverState === 'unowned-replacement'
              ? [{ id: replacementActor, kind: 'bot', externalId: 'local-bot', name: 'Replacement', homeDeviceId: null }]
              : [],
          };
        }
        return respond(route, method, body);
      });

      const result = await companion!.transfer('local-bot', 'laptop');
      expect(result).toEqual({ ok: false, code: 'OFFLINE' });
      expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(1);
      expect(recoveryActorsReads).toBeGreaterThanOrEqual(1);
      expect(calls('/actors', 'POST')).toHaveLength(createActorCallsBefore);
      expect(calls(`/actors/${replacementActor}`, 'PATCH')).toHaveLength(0);
      expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(0);
      expect(calls(`/actors/${replacementActor}/profile`, 'POST')).toHaveLength(0);
      expect(readAvatarSpy).not.toHaveBeenCalled();
      expect(uploadAvatarSpy).not.toHaveBeenCalled();
    },
  );

  // #11999 review (zqchris, 2026-12-01T21:00Z P1), unit tier through Desktop withChatServer:
  // when final ownership PATCH fails (lost reply) after committing on the server, the read-only
  // recovery reread must still confirm the new cloud home and demote the original actor locally.
  it('still confirms committed cloud home and demotes locally on final PATCH failure recovery reread', async () => {
    const profileRow = {
      key: 'companion.profile.v1',
      value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' },
      revision: 1,
    };
    claimed = true;
    home = 'desk-1';
    host.isBotBusy = async () => false;
    host.stopBotTurns = async () => undefined;
    host.receiveCompanionVersion = async () => 6;
    host.readValues = async () => [{ key: profileRow.key, value: profileRow.value }];
    host.listDevices = async () => [
      { deviceId: 'desk-1', name: 'Desk', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    const createActorCallsBefore = calls('/actors', 'POST').length;

    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/preferences' && method === 'GET') {
        return { body: [profileRow] };
      }
      if (route === `/actors/${botActor}` && method === 'PATCH') {
        // Server committed the move to laptop, but the HTTP reply failed.
        home = 'laptop';
        return { status: 500, body: { error: { code: 'INTERNAL_ERROR' } } };
      }
      return respond(route, method, body);
    });

    const result = await companion!.transfer('local-bot', 'laptop');
    expect(result).toEqual({ ok: false, code: 'OFFLINE' });
    expect(calls(`/actors/${botActor}`, 'PATCH')).toHaveLength(1);
    expect(host.homes.homeOf('local-bot')).toBe('laptop');
    expect(companion!.isShadowed('local-bot')).toBe(true);
    expect(calls('/actors', 'POST')).toHaveLength(createActorCallsBefore);
    expect(calls(`/actors/${botActor}/profile`, 'POST')).toHaveLength(0);
  });

  // #11999 review audit (handOver -> flush -> uploader 409 -> onLostHome -> refresh):
  // when uploader hits a 409 conflict during hand-over and confirmHome sees an unowned replacement,
  // the background refresh triggered by onLostHome must not create, claim, or publish profile.
  it('keeps uploader onLostHome refresh read-only when /actors returns unowned replacement during hand-over', async () => {
    const replacementActor = '20000000-0000-4000-8000-000000000099';
    claimed = true;
    home = 'desk-1';
    host.isBotBusy = async () => false;
    host.stopBotTurns = async () => undefined;
    host.receiveCompanionVersion = async () => 6;
    host.listDevices = async () => [
      { deviceId: 'desk-1', name: 'Desk', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    const createActorCallsBefore = calls('/actors', 'POST').length;

    host.readValues = async () => [{
      key: 'companion.profile.v1',
      value: { name: 'Mia', description: 'updated', soul: '', systemPrompt: '', user: '' },
    }];
    let conflictTriggered = false;
    let actorsReadsAfterConflict = 0;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/preferences' && method === 'POST') {
        conflictTriggered = true;
        fixture.profiles = [{ id: 'local-bot', displayName: 'Mia Renamed', avatar: null, status: 'active' }];
        return { status: 409, body: { error: { code: 'REVISION_CONFLICT', details: { revision: 2 } } } };
      }
      if (route === '/actors' && method === 'GET' && conflictTriggered) {
        actorsReadsAfterConflict++;
        return { body: [{ id: replacementActor, kind: 'bot', externalId: 'local-bot', name: 'Replacement', homeDeviceId: null }] };
      }
      return respond(route, method, body);
    });

    const result = await companion!.transfer('local-bot', 'laptop');
    expect(result.ok).toBe(false);
    // Let the fire-and-forget onLostHome background refresh settle.
    await vi.advanceTimersByTimeAsync(0);
    expect(actorsReadsAfterConflict).toBeGreaterThanOrEqual(2);
    expect(calls('/actors', 'POST')).toHaveLength(createActorCallsBefore);
    expect(calls(`/actors/${replacementActor}`, 'PATCH')).toHaveLength(0);
    expect(calls(`/actors/${replacementActor}/profile`, 'POST')).toHaveLength(0);
  });

  // #11999 review audit (concurrent WS actor.changed while handOver PATCH is in flight):
  // a background refresh fired by WS actor.changed while handOver is active must also stay
  // read-only for the hand-over target (no actor creation, no claim, no profile publish).
  it('keeps concurrent WS actor.changed refresh read-only while hand-over PATCH is in flight', async () => {
    const replacementActor = '20000000-0000-4000-8000-000000000099';
    const profileRow = {
      key: 'companion.profile.v1',
      value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' },
      revision: 1,
    };
    claimed = true;
    home = 'desk-1';
    host.isBotBusy = async () => false;
    host.stopBotTurns = async () => undefined;
    host.receiveCompanionVersion = async () => 6;
    host.readValues = async () => [{ key: profileRow.key, value: profileRow.value }];
    host.listDevices = async () => [
      { deviceId: 'desk-1', name: 'Desk', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true },
      { deviceId: 'laptop', name: 'Laptop', platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
    ];
    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    const createActorCallsBefore = calls('/actors', 'POST').length;

    let patchStarted!: () => void;
    const onPatchStarted = new Promise<void>(resolve => { patchStarted = resolve; });
    let releasePatch!: (reply: { status?: number; body: unknown }) => void;
    let swapped = false;
    let wsActorsReads = 0;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/preferences' && method === 'GET') return { body: [profileRow] };
      if (route === `/actors/${botActor}` && method === 'PATCH') {
        swapped = true;
        fixture.profiles = [{ id: 'local-bot', displayName: 'Mia Renamed', avatar: null, status: 'active' }];
        patchStarted();
        return new Promise(resolve => { releasePatch = resolve; });
      }
      if (route === '/actors' && method === 'GET' && swapped) {
        wsActorsReads++;
        return { body: [{ id: replacementActor, kind: 'bot', externalId: 'local-bot', name: 'Replacement', homeDeviceId: null }] };
      }
      return respond(route, method, body);
    });

    const pendingTransfer = companion!.transfer('local-bot', 'laptop');
    await onPatchStarted;
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: replacementActor, data: { homeDeviceId: null } }],
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(wsActorsReads).toBeGreaterThanOrEqual(1);
    releasePatch({ status: 500, body: { error: { code: 'INTERNAL_ERROR' } } });
    expect(await pendingTransfer).toEqual({ ok: false, code: 'OFFLINE' });
    expect(calls('/actors', 'POST')).toHaveLength(createActorCallsBefore);
    expect(calls(`/actors/${replacementActor}`, 'PATCH')).toHaveLength(0);
    expect(calls(`/actors/${replacementActor}/profile`, 'POST')).toHaveLength(0);
  });

  // #11999 review (zqchris, 2026-12-01T22:45Z P1-1), unit tier through Desktop withChatServer:
  // when an in-flight Desktop register/reconcile pass is paused inside retireLocalCopy(Y) and a
  // WS actor.changed invalidation arrives because X was replaced by a live actor, the invalidation
  // must synchronously revoke the old pass's write authority so resuming retireLocalCopy(Y) never
  // archives or demotes X, and the subsequent fresh pass activates the replacement actor.
  it('revokes in-flight Desktop reconcile authority synchronously on WS actor.changed so replacement X is not archived', async () => {
    const actorY = '20000000-0000-4000-8000-000000000022';
    const replacementX = '20000000-0000-4000-8000-000000000099';
    claimed = true;
    home = 'desk-1';
    let serverActors: Array<{ id: string; kind: string; externalId: string; name: string; homeDeviceId: string | null; disabled?: boolean }> = [
      { id: actorY, kind: 'bot', externalId: 'bot-y', name: 'Y', homeDeviceId: 'desk-1' },
      { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' },
    ];
    fixture.profiles = [
      { id: 'bot-y', displayName: 'Y', avatar: null, status: 'active' },
      { id: 'local-bot', displayName: 'Mia', avatar: null, status: 'active' },
    ];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') return { body: serverActors };
      return respond(route, method, body);
    });

    let notifyArchiveY!: () => void;
    const archiveYStarted = new Promise<void>(resolve => { notifyArchiveY = resolve; });
    let releaseArchiveY!: () => void;
    const archivedBots: string[] = [];
    const postArchiveCallbacks: string[] = [];
    host.retireLocalCopy = async (botId, isStillCurrent) => {
      if (!isStillCurrent()) throw new Error('OWNER_CHANGED');
      archivedBots.push(botId);
      if (botId === 'bot-y') {
        notifyArchiveY();
        await new Promise<void>(resolve => { releaseArchiveY = resolve; });
      }
      if (isStillCurrent()) postArchiveCallbacks.push(botId);
    };

    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));

    // Trigger refresh #1 where both Y and old X are disabled.
    serverActors = [
      { id: actorY, kind: 'bot', externalId: 'bot-y', name: 'Y', homeDeviceId: null, disabled: true },
      { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: null, disabled: true },
    ];
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: actorY }],
    }));
    await archiveYStarted;

    // While pass #1 is paused archiving Y, server replaces local-bot with active replacementX and emits actor.changed.
    serverActors = [
      { id: replacementX, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' },
    ];
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '3',
      changes: [{ type: 'actor.changed', entityId: replacementX }],
    }));

    // Resume Y's archive: pass #1 must abort immediately without archiving local-bot, then pass #2 refreshes replacementX.
    releaseArchiveY();
    await vi.advanceTimersByTimeAsync(0);

    expect(archivedBots).toEqual(['bot-y']);
    expect(postArchiveCallbacks).toEqual([]);
    expect(companion!.isShadowed('local-bot')).toBe(false);
    expect(host.homes.homeOf('local-bot')).toBe('desk-1');
    expect(host.homes.actorIdFor('local-bot')).toBe(replacementX);
  });

  // #11999 review (zqchris, 2026-12-01T23:28Z P1-1), unit tier through Desktop withChatServer:
  // a mixed WS batch containing read.changed + actor.changed must synchronously revoke the in-flight
  // register/reconcile pass BEFORE awaiting cache.readState, so resuming retireLocalCopy(Y) while
  // readState persistence is still suspended cannot archive replacement X.
  it('synchronously revokes in-flight Desktop reconcile authority on mixed read.changed + actor.changed frame while readState is suspended', async () => {
    const actorY = '20000000-0000-4000-8000-000000000022';
    const replacementX = '20000000-0000-4000-8000-000000000099';
    claimed = true;
    home = 'desk-1';
    const saved = new Map<string, ChatHistoryState>();
    let suspendNextWrite = false;
    let readStateWriteStarted!: () => void;
    const onReadStateWriteStarted = new Promise<void>(resolve => { readStateWriteStarted = resolve; });
    let releaseReadStateWrite!: () => void;
    deps.chatHistoryStore = () => ({
      read: async room => structuredClone(saved.get(room)),
      write: async (room, state) => {
        if (suspendNextWrite) {
          suspendNextWrite = false;
          readStateWriteStarted();
          await new Promise<void>(resolve => { releaseReadStateWrite = resolve; });
        }
        if (state) saved.set(room, structuredClone(state));
        else saved.delete(room);
      },
    });
    let serverActors: Array<{ id: string; kind: string; externalId: string; name: string; homeDeviceId: string | null; disabled?: boolean }> = [
      { id: actorY, kind: 'bot', externalId: 'bot-y', name: 'Y', homeDeviceId: 'desk-1' },
      { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' },
    ];
    fixture.profiles = [
      { id: 'bot-y', displayName: 'Y', avatar: null, status: 'active' },
      { id: 'local-bot', displayName: 'Mia', avatar: null, status: 'active' },
    ];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') return { body: serverActors };
      if (route === '/conversations' && method === 'POST') return { body: { id: roomId } };
      if (route === `/conversations/${roomId}/snapshot`) {
        return { body: { room: { id: roomId, kind: 'direct', name: 'Mia', revision: 1 }, members: directMembers, messages: [], reads: [], cursor: '1' } };
      }
      if (route.includes('/messages?')) return { body: [] };
      return respond(route, method, body);
    });

    let notifyArchiveY!: () => void;
    const archiveYStarted = new Promise<void>(resolve => { notifyArchiveY = resolve; });
    let releaseArchiveY!: () => void;
    const archivedBots: string[] = [];
    const postArchiveCallbacks: string[] = [];
    host.retireLocalCopy = async (botId, isStillCurrent) => {
      if (!isStillCurrent()) throw new Error('OWNER_CHANGED');
      archivedBots.push(botId);
      if (botId === 'bot-y') {
        notifyArchiveY();
        await new Promise<void>(resolve => { releaseArchiveY = resolve; });
      }
      if (isStillCurrent()) postArchiveCallbacks.push(botId);
    };

    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    // Prime the history cache for roomId so cache.readState hits store.write.
    await companion!.transcript('local-bot');
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));

    // Trigger refresh #1 where both Y and old X are disabled.
    serverActors = [
      { id: actorY, kind: 'bot', externalId: 'bot-y', name: 'Y', homeDeviceId: null, disabled: true },
      { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: null, disabled: true },
    ];
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: actorY }],
    }));
    await archiveYStarted;

    // Server replaces local-bot with active replacementX and sends a mixed frame: read.changed + actor.changed.
    serverActors = [
      { id: replacementX, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' },
    ];
    suspendNextWrite = true;
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '3',
      changes: [
        { type: 'read.changed', entityId: roomId, data: { threadRootId: null, readSeq: '2', following: false, muted: false } },
        { type: 'actor.changed', entityId: replacementX },
      ],
    }));
    await onReadStateWriteStarted;

    // Release Y's archive WHILE readState write is STILL suspended: old pass must already be revoked.
    releaseArchiveY();
    await vi.advanceTimersByTimeAsync(0);
    expect(archivedBots).toEqual(['bot-y']);
    expect(postArchiveCallbacks).toEqual([]);

    // Now unblock readState write so the follow-up refresh activates replacementX.
    releaseReadStateWrite();
    await vi.advanceTimersByTimeAsync(0);
    expect(archivedBots).toEqual(['bot-y']);
    expect(companion!.isShadowed('local-bot')).toBe(false);
    expect(host.homes.homeOf('local-bot')).toBe('desk-1');
    expect(host.homes.actorIdFor('local-bot')).toBe(replacementX);
  });

  // #11999 review (zqchris, 2026-12-01T23:28Z P1-1), unit tier through Desktop withChatServer:
  // RESET_REQUIRED on the actor scope must also synchronously revoke the in-flight register/reconcile
  // pass BEFORE personalList.resync completes, so resuming retireLocalCopy(Y) while list resync is
  // suspended cannot archive replacement X.
  it('synchronously revokes in-flight Desktop reconcile authority on RESET_REQUIRED while personalList resync is suspended', async () => {
    const actorY = '20000000-0000-4000-8000-000000000022';
    const replacementX = '20000000-0000-4000-8000-000000000099';
    claimed = true;
    home = 'desk-1';
    me = { actor: { id: selfId }, deviceId: 'desk-1', capabilities: { companionHome: true, directRoomClaim: true, conversationListStateVersion: 1 } };
    let serverActors: Array<{ id: string; kind: string; externalId: string; name: string; homeDeviceId: string | null; disabled?: boolean }> = [
      { id: actorY, kind: 'bot', externalId: 'bot-y', name: 'Y', homeDeviceId: 'desk-1' },
      { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' },
    ];
    fixture.profiles = [
      { id: 'bot-y', displayName: 'Y', avatar: null, status: 'active' },
      { id: 'local-bot', displayName: 'Mia', avatar: null, status: 'active' },
    ];
    let suspendListResync = false;
    let notifyListResyncStarted!: () => void;
    const listResyncStarted = new Promise<void>(resolve => { notifyListResyncStarted = resolve; });
    let releaseListResync!: () => void;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') return { body: serverActors };
      if (route.startsWith('/conversation-list-state') && method === 'GET') {
        if (suspendListResync) {
          suspendListResync = false;
          notifyListResyncStarted();
          return new Promise(resolve => { releaseListResync = () => resolve({ body: [] }); });
        }
        return { body: [] };
      }
      return respond(route, method, body);
    });

    let notifyArchiveY!: () => void;
    const archiveYStarted = new Promise<void>(resolve => { notifyArchiveY = resolve; });
    let releaseArchiveY!: () => void;
    const archivedBots: string[] = [];
    const postArchiveCallbacks: string[] = [];
    host.retireLocalCopy = async (botId, isStillCurrent) => {
      if (!isStillCurrent()) throw new Error('OWNER_CHANGED');
      archivedBots.push(botId);
      if (botId === 'bot-y') {
        notifyArchiveY();
        await new Promise<void>(resolve => { releaseArchiveY = resolve; });
      }
      if (isStillCurrent()) postArchiveCallbacks.push(botId);
    };

    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(0);

    // Trigger refresh #1 where both Y and old X are disabled.
    serverActors = [
      { id: actorY, kind: 'bot', externalId: 'bot-y', name: 'Y', homeDeviceId: null, disabled: true },
      { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: null, disabled: true },
    ];
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: actorY }],
    }));
    await archiveYStarted;

    // Server replaces local-bot with active replacementX and emits RESET_REQUIRED on actor scope.
    serverActors = [
      { id: replacementX, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' },
    ];
    suspendListResync = true;
    socket.emit('message', JSON.stringify({
      type: 'scope_error',
      scope: `actor:${selfId}`,
      error: { code: 'RESET_REQUIRED', details: { head: '10' } },
    }));
    await listResyncStarted;

    // Release Y's archive WHILE personalList.resync is STILL suspended: old pass must already be revoked.
    releaseArchiveY();
    await vi.advanceTimersByTimeAsync(0);
    expect(archivedBots).toEqual(['bot-y']);
    expect(postArchiveCallbacks).toEqual([]);

    // Unblock list resync so the follow-up refresh activates replacementX.
    releaseListResync();
    await vi.advanceTimersByTimeAsync(0);
    expect(archivedBots).toEqual(['bot-y']);
    expect(companion!.isShadowed('local-bot')).toBe(false);
    expect(host.homes.homeOf('local-bot')).toBe('desk-1');
    expect(host.homes.actorIdFor('local-bot')).toBe(replacementX);
  });

  // #11999 review (zqchris, 2026-12-01T23:28Z P1-2), unit tier through Desktop withChatServer:
  // when actor.changed invalidates the registry while the replacement GET /actors is still blocked
  // (keeping the old cached actors array and local state), releasing a paused in-flight materialize
  // must abort immediately with zero profile or state writes, then retry cleanly once the new roster arrives.
  it('revokes in-flight materialize synchronously on WS actor.changed even while the new GET /actors is blocked', async () => {
    claimed = true;
    home = 'laptop';
    const profileRow = {
      key: 'companion.profile.v1',
      value: { name: 'Mia Cloud', description: 'desc', soul: 'soul', systemPrompt: 'prompt', user: 'user' },
      revision: 1,
    };
    const stateFiles = new Map<string, string>();
    let stateWrites = 0;
    host.openState = (_endpoint, _human, current) => createCompanionCloudState({
      filePath: 'state.json',
      current,
      io: {
        read: filePath => stateFiles.get(filePath) ?? null,
        write: (filePath, contents) => { stateWrites++; stateFiles.set(filePath, contents); },
      },
    });
    const createProfile = vi.fn(async () => undefined);
    const updateProfile = vi.fn(async () => undefined);
    const writeSystemPrompt = vi.fn(async () => undefined);
    let pauseFirstReadProfile = true;
    let notifyReadProfilePaused!: () => void;
    const readProfilePaused = new Promise<void>(resolve => { notifyReadProfilePaused = resolve; });
    let releaseReadProfile!: () => void;
    host.materializer = {
      readProfile: vi.fn(async () => {
        if (pauseFirstReadProfile) {
          pauseFirstReadProfile = false;
          notifyReadProfilePaused();
          await new Promise<void>(resolve => { releaseReadProfile = resolve; });
        }
        return { id: 'local-bot', displayName: 'Mia', status: 'active', description: '', templateId: null };
      }),
      createProfile,
      updateProfile,
      writeSystemPrompt,
      readMemory: async () => null,
      restoreMemory: async () => undefined,
      removeMemory: async () => undefined,
      readSkill: async () => null,
      saveSkill: async () => undefined,
      removeSkill: async () => undefined,
      ensureCanonicalSession: async () => 'canonical-1',
      localMessageTimes: async () => [],
      insertHistory: async () => undefined,
      rebuildContext: async () => 'rebuilt' as const,
    };

    let blockNextActorsRead = false;
    let notifyActorsBlocked!: () => void;
    const actorsReadBlocked = new Promise<void>(resolve => { notifyActorsBlocked = resolve; });
    let releaseBlockedActors!: (actors: Array<{ id: string; kind: string; externalId: string; name: string; homeDeviceId: string | null }>) => void;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/preferences' && method === 'GET') return { body: [profileRow] };
      if (route === '/conversations' && method === 'POST') return { body: { id: roomId } };
      if (route === '/actors' && method === 'GET' && blockNextActorsRead) {
        blockNextActorsRead = false;
        notifyActorsBlocked();
        return new Promise(resolve => {
          releaseBlockedActors = actors => resolve({ body: actors });
        });
      }
      return respond(route, method, body);
    });

    // Initial pass sees local-bot homed on laptop and demotes the local copy.
    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    expect(companion!.isShadowed('local-bot')).toBe(true);
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));

    // Server moves local-bot to desk-1; reconcile schedules automatic take-over and pauses in readProfile.
    home = 'desk-1';
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: botActor }],
    }));
    await readProfilePaused;

    const writesBeforeInvalidation = stateWrites;
    expect(createProfile).not.toHaveBeenCalled();
    expect(updateProfile).not.toHaveBeenCalled();
    expect(writeSystemPrompt).not.toHaveBeenCalled();

    // Another actor.changed arrives, invalidating the registry while the replacement GET /actors is blocked
    // (old cached actors array and local state remain in memory).
    blockNextActorsRead = true;
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '3',
      changes: [{ type: 'actor.changed', entityId: botActor }],
    }));
    await actorsReadBlocked;

    // Release the paused readProfile while the new GET /actors is STILL blocked.
    releaseReadProfile();
    await vi.advanceTimersByTimeAsync(0);

    // Cancelled materialize must not write profile, prompt, or state while roster is unconfirmed.
    expect(createProfile).not.toHaveBeenCalled();
    expect(updateProfile).not.toHaveBeenCalled();
    expect(writeSystemPrompt).not.toHaveBeenCalled();
    expect(stateWrites).toBe(writesBeforeInvalidation);
    expect(companion!.isShadowed('local-bot')).toBe(true);

    // Once the blocked GET /actors confirms desk-1 is still home, reconcile retries cleanly and completes.
    releaseBlockedActors([{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(updateProfile).toHaveBeenCalledTimes(1);
    expect(writeSystemPrompt).toHaveBeenCalledTimes(1);
    expect(companion!.isShadowed('local-bot')).toBe(false);
  });

  // #11999 review (zqchris, 2026-12-02T00:10Z P1-2), unit tier through Desktop withChatServer:
  // when actor.changed invalidates the registry while a background checkInstall GET /preferences
  // for the old actor is still in flight (and the new GET /actors is blocked), releasing the old
  // preference read must neither claim the old actor via POST /preferences, nor cache installConfirmed,
  // nor enter scheduleAuto to hide the local copy; after rebind, only the replacement actor is confirmed.
  it.each([
    { label: 'empty install preference', prefBody: [] },
    { label: 'handed install preference', prefBody: [{ key: 'companion.install.v1', value: { installationId: 'other-inst', deviceId: 'laptop' }, revision: 1 }] },
  ])('blocks stale checkInstall claim, confirmation cache, and local demotion after WS actor.changed ($label)', async ({ prefBody }) => {
    const replacementX = '20000000-0000-4000-8000-000000000099';
    claimed = true;
    home = 'desk-1';
    host.installationId = () => 'inst-a';
    host.materializer = {
      readProfile: async () => ({ id: 'local-bot', displayName: 'Mia', status: 'active', description: '', templateId: null }),
      createProfile: async () => undefined,
      updateProfile: async () => undefined,
      writeSystemPrompt: async () => undefined,
      readMemory: async () => null,
      restoreMemory: async () => undefined,
      removeMemory: async () => undefined,
      readSkill: async () => null,
      saveSkill: async () => undefined,
      removeSkill: async () => undefined,
      ensureCanonicalSession: async () => 'canonical-1',
      localMessageTimes: async () => [],
      insertHistory: async () => undefined,
      rebuildContext: async () => 'rebuilt' as const,
    };

    let pauseFirstInstallRead = true;
    let notifyInstallReadPaused!: () => void;
    const installReadPaused = new Promise<void>(resolve => { notifyInstallReadPaused = resolve; });
    let releaseInstallRead!: () => void;
    let blockNextActorsRead = false;
    let notifyActorsBlocked!: () => void;
    const actorsReadBlocked = new Promise<void>(resolve => { notifyActorsBlocked = resolve; });
    let releaseBlockedActors!: (actors: Array<{ id: string; kind: string; externalId: string; name: string; homeDeviceId: string | null }>) => void;

    fixture.handle.mockImplementation((route, method, body, actorHeader) => {
      if (route === '/preferences' && method === 'GET' && actorHeader === botActor && pauseFirstInstallRead) {
        pauseFirstInstallRead = false;
        notifyInstallReadPaused();
        return new Promise(resolve => { releaseInstallRead = () => resolve({ body: prefBody }); });
      }
      if (route === '/actors' && method === 'GET' && blockNextActorsRead) {
        blockNextActorsRead = false;
        notifyActorsBlocked();
        return new Promise(resolve => { releaseBlockedActors = actors => resolve({ body: actors }); });
      }
      return respond(route, method, body);
    });

    await vi.advanceTimersByTimeAsync(2000);
    await installReadPaused;
    const companion = activeCompanionCloud();
    expect(companion).not.toBeNull();
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));

    // Invalidate the actor roster while the replacement GET /actors is blocked.
    blockNextActorsRead = true;
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: replacementX }],
    }));
    await actorsReadBlocked;

    // Release the stale GET /preferences while the new GET /actors is STILL blocked.
    releaseInstallRead();
    await vi.advanceTimersByTimeAsync(0);

    // Must NOT write POST /preferences for old actor, must NOT confirm install, must NOT demote locally.
    expect(calls('/preferences', 'POST')).toHaveLength(0);
    expect(companion!.installConfirmed('local-bot')).toBe(false);
    expect(companion!.isShadowed('local-bot')).toBe(false);

    // Once the new roster returns replacementX, checkInstall claims and confirms replacementX only.
    releaseBlockedActors([{ id: replacementX, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' }]);
    await vi.advanceTimersByTimeAsync(0);
    const claims = calls('/preferences', 'POST');
    expect(claims.length).toBeGreaterThanOrEqual(1);
    expect(claims.every(([, , , actorHeader]) => actorHeader === replacementX)).toBe(true);
    expect(companion!.installConfirmed('local-bot')).toBe(true);
  });

  // #11999 audit (uploader invalidation window), unit tier through Desktop withChatServer:
  // when WS actor.changed invalidates the registry while a background upload is paused in readValues
  // and the new GET /actors is still blocked, releasing readValues must not POST preferences for the old actor.
  it('blocks background uploader preference writes after WS actor.changed while new GET /actors is blocked', async () => {
    claimed = true;
    home = 'desk-1';
    let pauseReadValues = false;
    let notifyReadValuesPaused!: () => void;
    const readValuesPaused = new Promise<void>(resolve => { notifyReadValuesPaused = resolve; });
    let releaseReadValues!: () => void;
    host.readValues = async () => {
      if (pauseReadValues) {
        pauseReadValues = false;
        notifyReadValuesPaused();
        await new Promise<void>(resolve => { releaseReadValues = resolve; });
        return [{ key: 'companion.profile.v1', value: { name: 'Stale Mia', description: '', soul: '', systemPrompt: '', user: '' } }];
      }
      return [];
    };

    let blockNextActorsRead = false;
    let notifyActorsBlocked!: () => void;
    const actorsReadBlocked = new Promise<void>(resolve => { notifyActorsBlocked = resolve; });
    let releaseBlockedActors!: (actors: Array<{ id: string; kind: string; externalId: string; name: string; homeDeviceId: string | null }>) => void;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET' && blockNextActorsRead) {
        blockNextActorsRead = false;
        notifyActorsBlocked();
        return new Promise(resolve => { releaseBlockedActors = actors => resolve({ body: actors }); });
      }
      return respond(route, method, body);
    });

    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud()!;
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));

    pauseReadValues = true;
    const syncing = companion.syncNow();
    await readValuesPaused;

    blockNextActorsRead = true;
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: botActor }],
    }));
    await actorsReadBlocked;

    const postsBefore = calls('/preferences', 'POST').length;
    releaseReadValues();
    await syncing;
    expect(calls('/preferences', 'POST')).toHaveLength(postsBefore);

    releaseBlockedActors([{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'laptop' }]);
    await vi.advanceTimersByTimeAsync(0);
  });

  // #11999 review (zqchris, 2026-12-02T01:15Z P1-1), unit tier through Desktop withChatServer:
  // when a manual takeOver's home PATCH is in flight and local-bot rebinds to replacementX (with its own
  // room record and active state), releasing the stale PATCH success must NOT call demoteNow or wipe
  // replacementX's state; replacement room and runnable state stay intact.
  it('does not wipe replacement room or demote local copy when a stale manual takeOver PATCH resolves late', async () => {
    const replacementX = '20000000-0000-4000-8000-000000000099';
    const replacementRoom = '10000000-0000-4000-8000-000000000099';
    const profileRow = {
      key: 'companion.profile.v1',
      value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' },
      revision: 1,
    };
    claimed = true;
    home = 'laptop';
    host.materializer = {
      readProfile: async () => ({ id: 'local-bot', displayName: 'Mia', status: 'active', description: '', templateId: null }),
      createProfile: async () => undefined,
      updateProfile: async () => undefined,
      writeSystemPrompt: async () => undefined,
      readMemory: async () => null,
      restoreMemory: async () => undefined,
      removeMemory: async () => undefined,
      readSkill: async () => null,
      saveSkill: async () => undefined,
      removeSkill: async () => undefined,
      ensureCanonicalSession: async () => 'canonical-1',
      localMessageTimes: async () => [],
      insertHistory: async () => undefined,
      rebuildContext: async () => 'rebuilt' as const,
    };

    let serverActors: Array<{ id: string; kind: string; externalId: string; name: string; homeDeviceId: string | null }> = [
      { id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'laptop' },
    ];
    let notifyPatchStarted!: () => void;
    const patchStarted = new Promise<void>(resolve => { notifyPatchStarted = resolve; });
    let releasePatch!: () => void;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/actors' && method === 'GET') return { body: serverActors };
      if (route === '/preferences' && method === 'GET') return { body: [profileRow] };
      if (route === `/actors/${botActor}` && method === 'PATCH') {
        notifyPatchStarted();
        return new Promise(resolve => {
          releasePatch = () => resolve({ body: { id: botActor, homeDeviceId: 'desk-1' } });
        });
      }
      return respond(route, method, body);
    });

    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud()!;
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));

    // Start manual takeOver for the old actor; pause inside its home PATCH.
    const pendingTakeOver = companion.takeOver('local-bot');
    await patchStarted;

    // While PATCH is in flight, server rebinds local-bot to replacementX on desk-1 and emits actor.changed.
    serverActors = [{ id: replacementX, kind: 'bot', externalId: 'local-bot', name: 'Mia', homeDeviceId: 'desk-1' }];
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: replacementX }],
    }));
    await vi.advanceTimersByTimeAsync(0);
    // Persist replacementX's active room state on desk-1.
    companion.state.update('local-bot', replacementX, entry => {
      entry.roomId = replacementRoom;
      delete entry.demoted;
    });
    expect(companion.state.bot('local-bot')).toMatchObject({ actorId: replacementX, roomId: replacementRoom });
    expect(companion.isShadowed('local-bot')).toBe(false);

    // Release the stale PATCH success: takeOver must fail without calling demoteNow or overwriting replacementX's state.
    releasePatch();
    const result = await pendingTakeOver;
    expect(result.ok).toBe(false);
    expect(companion.state.bot('local-bot')).toMatchObject({ actorId: replacementX, roomId: replacementRoom });
    expect(companion.isShadowed('local-bot')).toBe(false);
    expect(host.homes.actorIdFor('local-bot')).toBe(replacementX);
  });

  // #11999 review (zqchris, 2026-12-02T01:15Z P1-1 positive path), unit tier through Desktop withChatServer:
  // when the same actor receives a WS actor.changed refresh notice caused by its own takeOver PATCH,
  // takeOver re-reads to confirm the actor is homed on desk-1 and completes normally.
  it('completes manual takeOver after confirming same actor when its own PATCH triggers WS actor.changed', async () => {
    const profileRow = {
      key: 'companion.profile.v1',
      value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' },
      revision: 1,
    };
    claimed = true;
    home = 'laptop';
    host.materializer = {
      readProfile: async () => ({ id: 'local-bot', displayName: 'Mia', status: 'active', description: '', templateId: null }),
      createProfile: async () => undefined,
      updateProfile: async () => undefined,
      writeSystemPrompt: async () => undefined,
      readMemory: async () => null,
      restoreMemory: async () => undefined,
      removeMemory: async () => undefined,
      readSkill: async () => null,
      saveSkill: async () => undefined,
      removeSkill: async () => undefined,
      ensureCanonicalSession: async () => 'canonical-1',
      localMessageTimes: async () => [],
      insertHistory: async () => undefined,
      rebuildContext: async () => 'rebuilt' as const,
    };

    let notifyPatchStarted!: () => void;
    const patchStarted = new Promise<void>(resolve => { notifyPatchStarted = resolve; });
    let releasePatch!: () => void;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/preferences' && method === 'GET') return { body: [profileRow] };
      if (route === '/conversations' && method === 'POST') return { body: { id: roomId } };
      if (route === `/actors/${botActor}` && method === 'PATCH') {
        home = 'desk-1';
        notifyPatchStarted();
        return new Promise(resolve => {
          releasePatch = () => resolve({ body: { id: botActor, homeDeviceId: 'desk-1' } });
        });
      }
      return respond(route, method, body);
    });

    await vi.advanceTimersByTimeAsync(2000);
    const companion = activeCompanionCloud()!;
    const socket = fixture.sockets[0]!;
    socket.emit('message', JSON.stringify({ type: 'ready' }));

    const pendingTakeOver = companion.takeOver('local-bot');
    await patchStarted;

    // Server broadcasts actor.changed for our own PATCH moving botActor to desk-1 before HTTP response arrives.
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `actor:${selfId}`,
      cursor: '2',
      changes: [{ type: 'actor.changed', entityId: botActor }],
    }));
    releasePatch();
    expect(await pendingTakeOver).toEqual({ ok: true });
    expect(companion.isShadowed('local-bot')).toBe(false);
    expect(host.homes.homeOf('local-bot')).toBe('desk-1');
  });
});
