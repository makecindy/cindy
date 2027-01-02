import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ shareFetch: vi.fn<typeof fetch>(), upload: vi.fn(async () => []), download: vi.fn(), packaged: true, urls: [] as string[], wsUrls: [] as string[], exists: vi.fn(), config: '', handle: vi.fn(), profiles: [] as unknown[], sockets: [] as import('ws').WebSocket[], useRealJournal: false, useRealWorkspaces: false, realFsPrefix: '' }));
vi.mock('../../authManager.js', () => ({ getAuthState: () => ({ ownerGeneration: 1, user: { id: 'account' }, mode: 'cloud' }), getActiveAuthRealm: () => 'cn', getAccessToken: () => 'isolated-test-token', refresh: vi.fn(async () => true) }));
vi.mock('../../clientEndpointsService.js', () => ({ getBuildClientEndpoint: () => 'https://share.example.test', getClientEndpoint: () => 'https://chat.cindy.app' }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: fixture.upload, download: fixture.download }) }));
vi.mock('../chatServerWorkspaces.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../chatServerWorkspaces.js')>();
  return {
    ...actual,
    chatServerWorkspaces: (endpoint: string, actorId: string, current: () => boolean) => fixture.useRealWorkspaces
      ? actual.chatServerWorkspaces(endpoint, actorId, current)
      : { read: () => ({ projectDir: '/group/project', plans: {} }), save: vi.fn() },
  };
});
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatLocalHistory.js', () => ({ chatLocalHistory: () => ({ read: () => null, save: vi.fn(), forget: vi.fn(), flush: vi.fn(), dispose: vi.fn() }) }));
vi.mock('../chatSendJournal.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../chatSendJournal.js')>();
  return {
    chatSendJournal: (endpoint: string, current: () => boolean) => fixture.useRealJournal
      ? actual.chatSendJournal(endpoint, current)
      : { read: () => null, save: vi.fn(), confirm: vi.fn(), forgetRoom: vi.fn() },
  };
});
vi.mock('electron', () => ({ net: { fetch: fixture.shareFetch }, app: { get isPackaged() { return fixture.packaged; }, getPath: () => '/isolated' } }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const isReal = (target: unknown) => Boolean(fixture.realFsPrefix && String(target).startsWith(fixture.realFsPrefix));
  return {
    ...actual,
    default: {
      ...actual,
      readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
        if (isReal(args[0])) return actual.readFileSync(...args);
        throw Object.assign(new Error('No owner-local settings in fixture'), { code: 'ENOENT' });
      }) as typeof actual.readFileSync,
      existsSync: ((...args: Parameters<typeof actual.existsSync>) => (
        isReal(args[0]) ? actual.existsSync(...args) : false
      )) as typeof actual.existsSync,
    },
    existsSync: ((...args: Parameters<typeof actual.existsSync>) => (
      isReal(args[0]) ? actual.existsSync(...args) : fixture.exists(...args)
    )) as typeof actual.existsSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => (
      isReal(args[0]) ? actual.readFileSync(...args) : (fixture.config || '{"baseUrl":"https://example.com","token":"test"}')
    )) as typeof actual.readFileSync,
  };
});
vi.mock('../botGroupChatService.js', () => ({ readPersistedReplyText: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => null, getDbClient: () => ({ drizzle: {
  select: () => ({ from: () => ({
    all: () => fixture.profiles,
    where: () => Object.assign(Promise.resolve(fixture.profiles), {
      all: () => fixture.profiles,
      limit: async () => [{ id: 'existing-local-group' }],
    }),
  }) }),
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
} }) }));
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  const { EventEmitter } = await import('node:events');
  const request = (url: string, options: { method: string }, callback: (response: unknown) => void) => {
    fixture.urls.push(String(url));
    const req = Object.assign(new EventEmitter(), {
      end: (data?: string) => {
        void Promise.resolve().then(() => fixture.handle(new URL(url).pathname.slice(3) + new URL(url).search, options.method, data ? JSON.parse(data) : undefined))
          .then(result => {
            const response = Object.assign(new EventEmitter(), {
              statusCode: result?.status ?? 200,
              headers: (result as { headers?: Record<string, string> } | undefined)?.headers ?? {},
            });
            callback(response);
            response.emit('data', Buffer.from(JSON.stringify(result?.body ?? {})));
            response.emit('end');
          }, error => req.emit('error', error));
      },
      destroy: (error: Error) => req.emit('error', error),
    });
    return req;
  };
  return { ...actual, default: { ...actual, request }, request };
});
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  const { request } = await import('node:http');
  return { ...actual, default: { ...actual, request }, request };
});
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    static OPEN = 1; readyState = 0; send = vi.fn();
    constructor(url: URL) { super(); fixture.wsUrls.push(String(url)); fixture.sockets.push(this as unknown as import('ws').WebSocket); }
    close() { this.emit('close'); }
  } };
});
import { ownerScopedUserDataPath } from '../../appSessionState.js';
import { refresh as mockAuthRefresh } from '../../authManager.js';
import { configureOwnerContext } from '../../ownerContext.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { chatSendJournal } from '../chatSendJournal.js';
import { withChatRoomAuthority, withChatServer } from '../chatServer.js';
import * as chatThreadIndexCache from '../chatThreadIndexCache.js';
import { createHostGroupEntry } from '../../../../../host/src/agent/group-entry.js';
import { BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { buildBotGroupThreadShareCard, formatBotGroupSelectionQuotes } from '../../../shared/botGroupChat.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';

describe('server group feature parity', () => {
  const roomId = '10000000-0000-4000-8000-000000000001';
  const botId = '20000000-0000-4000-8000-000000000001';
  const selfId = '30000000-0000-4000-8000-000000000001';
  const execution = { id: '40000000-0000-4000-8000-000000000001', conversation_id: roomId,
    source_message_id: '50000000-0000-4000-8000-000000000001', bot_id: botId,
    context_seq: '100', epoch: 1, status: 'running', access_mode: 'chat', access_revision: 1 };
  const room = (id: string) => ({ id, kind: 'group', name: 'Room', state: 'joined', response_mode: 'all', speaking_mode: 'auto',
    created_at: '2026-10-03T00:00:00Z', updated_at: '2026-10-03T00:00:00Z', revision: 1, archived: false });
  let service: BotGroupChatService;
  let deps: BotGroupChatServiceDeps;
  let claimed = false;
  function response(route: string) {
    if (route === '/me') return { body: { actor: { id: selfId } } };
    if (route === '/actors') return { body: [{ id: botId, kind: 'bot', externalId: 'local-bot', name: 'Bot' }] };
    if (route === '/executions/claim') {
      const next = claimed ? null : execution; claimed = true;
      return { body: { execution: next } };
    }
    if (route.endsWith('/snapshot')) return { body: { room: room(route.split('/')[2]), members: [], messages: [], cursor: '1' } };
    if (route.includes('/messages?') || route.endsWith('/executions') || route.includes('/execution-failures?') || route.includes('/plans')) return { body: [] };
    return { body: {} };
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-10-03T00:00:00Z'));
    fixture.packaged = false; fixture.exists.mockReturnValue(true); fixture.profiles = []; fixture.sockets = []; claimed = false;
    fixture.config = '{"baseUrl":"http://127.0.0.1:3018","auth":"cindy"}';
    vi.stubEnv('XDT_ISOLATED', '1');
    fixture.handle.mockImplementation(response);
    deps = { validateProjectDir: async (dir: string) => ({ ok: true as const, dir }), ensureLane: vi.fn(async () => ({ ok: true, sessionId: 'lane' })), abortLane: vi.fn(async () => {}),
      dispatch: vi.fn(async (input: Parameters<BotGroupChatServiceDeps['dispatch']>[0]) => { await input.onAccepted?.(); return { ok: true }; }),
      onChanged: vi.fn(),
    } as unknown as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
  });
  it('stops private invite share publication when the original room grant is lost during refresh', async () => {
    let allowed = true;
    const check = () => { if (!allowed) throw new Error('room retired'); };
    const share = 's'.repeat(32);
    fixture.shareFetch
      .mockResolvedValueOnce(Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ schemaVersion: 1, kind: 'chat-invite', includeAttribution: true,
        shareId: share, url: 'https://share.example.test/chat-invite/' + share }));
    vi.mocked(mockAuthRefresh).mockImplementationOnce(async () => { allowed = false; return true; });
    fixture.handle.mockImplementation((route: string) => {
      if (route.endsWith('/snapshot')) return { body: {
        room: room(roomId), members: [{ id: selfId, ownerActorId: selfId, role: 'owner', state: 'joined' }], messages: [], cursor: '1',
      } };
      if (route.endsWith('/invite-links')) return { body: { token: 't'.repeat(43), reusable: true, expiresAt: null } };
      return response(route);
    });
    const publication = withChatRoomAuthority({ assertReadable: check, assertWritable: check }, roomId,
      () => service.chatServer!.createInvite!({ groupId: roomId, clientId: execution.id }));
    await expect(publication).rejects.toThrow('room retired');
    expect(fixture.shareFetch).toHaveBeenCalledTimes(1);
  });
  it('refuses the retry when room write access is withdrawn during a token refresh', async () => {
    const entered = Promise.withResolvers<void>();
    const refreshed = Promise.withResolvers<boolean>();
    vi.mocked(mockAuthRefresh).mockImplementationOnce(() => { entered.resolve(); return refreshed.promise; });
    const route = '/public-addresses/join';
    fixture.handle.mockImplementation((path: string) => path === route
      ? { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } } : response(path));
    let valid = true;
    const authority = { assertReadable() {}, assertWritable() { if (!valid) throw new Error('grant retired'); } };
    const joining = withChatRoomAuthority(authority, undefined, () => service.chatServer!.acceptInvite!({
      link: 'cindy://public-group/example-room', clientId: execution.id,
    }));
    await entered.promise;
    valid = false;
    refreshed.resolve(true);
    expect(await joining).toMatchObject({ ok: false });
    expect(fixture.handle.mock.calls.filter(([path]) => path === route)).toHaveLength(1);
  });
  it('allows read-only room authority to refresh an expired token and return a snapshot', async () => {
    let snapshotAttempts = 0;
    fixture.handle.mockImplementation((path: string) => {
      if (path.endsWith('/snapshot')) {
        snapshotAttempts++;
        if (snapshotAttempts === 1) return { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } };
      }
      return response(path);
    });
    const readOnly = { assertReadable() {}, assertWritable() { throw new Error('write held'); } };
    const result = await withChatRoomAuthority(readOnly, roomId, () => service.getGroup(roomId));
    expect(result.ok).toBe(true);
    expect(vi.mocked(mockAuthRefresh)).toHaveBeenCalledTimes(1);
    expect(snapshotAttempts).toBe(2);
  });
  it('keeps the shared socket subscription and group attention untouched when a read-only authority reads an inactive room', async () => {
    const attention = vi.fn();
    service.dispose();
    deps = {
      ...deps,
      onChatGroupAttention: attention,
    } as unknown as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    const otherId = '30000000-0000-4000-8000-000000000008';
    const messageId = '50000000-0000-4000-8000-000000000008';
    let archived = false;
    fixture.handle.mockImplementation((path: string) => {
      if (path.endsWith('/snapshot')) {
        return {
          body: {
            room: { ...room(roomId), archived },
            members: [
              { id: selfId, kind: 'human', name: 'Me', state: 'joined' },
              { id: otherId, kind: 'human', name: 'Peer', state: 'joined' },
            ],
            messages: [{
              id: messageId, seq: '1', authorId: otherId, author: { kind: 'human', name: 'Peer' },
              createdAt: '2026-10-03T00:00:00Z', deleted: false, threadRootId: null,
              content: [{ type: 'text', text: 'unread' }],
            }],
            reads: [{ thread_key: 'main', read_seq: '0' }],
            cursor: '1',
          },
        };
      }
      return response(path);
    });
    expect((await service.getGroup(roomId)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const ws = fixture.sockets.at(-1)! as unknown as { readyState: number; emit: (e: string, ...a: unknown[]) => void; send: ReturnType<typeof vi.fn> };
    ws.readyState = 1;
    ws.emit('open');
    ws.emit('message', JSON.stringify({ type: 'ready', heartbeatSeconds: 30 }));
    await vi.advanceTimersByTimeAsync(0);
    const initialFrames = ws.send.mock.calls.map(([frame]) => JSON.parse(String(frame)) as { type?: string; scope?: string });
    expect(initialFrames.some(frame => frame.type === 'subscribe' && frame.scope === `conversation:${roomId}`)).toBe(true);
    expect(attention).toHaveBeenCalledWith(roomId, expect.objectContaining({ messageId }), expect.any(Function));

    const readOnly = { assertReadable() {}, assertWritable() { throw new Error('write held'); } };
    attention.mockClear();
    ws.send.mockClear();
    expect((await withChatRoomAuthority(readOnly, roomId, () => service.getGroup(roomId))).ok).toBe(true);
    expect(attention).not.toHaveBeenCalled();

    archived = true;
    const inactiveRead = await withChatRoomAuthority(readOnly, roomId, () => service.getGroup(roomId));
    expect(inactiveRead.ok).toBe(true);
    expect(attention).not.toHaveBeenCalled();
    const sent = ws.send.mock.calls.map(([frame]) => JSON.parse(String(frame)) as { type?: string; scope?: string });
    expect(sent.some(frame => frame.type === 'unsubscribe' && frame.scope === `conversation:${roomId}`)).toBe(false);
  });
  it('preserves pending on-disk send journal intents on read-only permission denial and cleans them only when writable', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-journal-guard-'));
    fixture.realFsPrefix = root;
    fixture.useRealJournal = true;
    configureUserDataDir(root);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'parity-journal-owner', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => root,
    });
    try {
      service.dispose();
      service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
      const journal = chatSendJournal<{ text: string }>('http://127.0.0.1:3018', () => true);
      journal.save('pending-key', 'pending-sig', { text: 'keep-me' }, roomId);
      expect(journal.read('pending-key', 'pending-sig')).toMatchObject({ intent: { text: 'keep-me' }, roomId });

      let status = 403;
      fixture.handle.mockImplementation((route: string) => {
        if (route.endsWith('/snapshot')) return { status, body: { error: { code: status === 403 ? 'FORBIDDEN' : 'CONVERSATION_NOT_FOUND' } } };
        return response(route);
      });
      const readOnly = { assertReadable() {}, assertWritable() { throw new Error('write held'); } };

      const denied = await withChatRoomAuthority(readOnly, roomId, () => service.getGroup(roomId));
      expect(denied).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(journal.read('pending-key', 'pending-sig')).toMatchObject({ intent: { text: 'keep-me' }, roomId });

      status = 404;
      const missing = await withChatRoomAuthority(readOnly, roomId, () => service.getGroup(roomId));
      expect(missing).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
      expect(journal.read('pending-key', 'pending-sig')).toMatchObject({ intent: { text: 'keep-me' }, roomId });

      status = 403;
      const writableDenied = await service.getGroup(roomId);
      expect(writableDenied).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(journal.read('pending-key', 'pending-sig')).toBeNull();
    } finally {
      fixture.useRealJournal = false;
      fixture.realFsPrefix = '';
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('preserves pending on-disk send journal intents during read-only listGroups detachment and cleans them when writable', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-list-cleanup-'));
    fixture.realFsPrefix = root;
    fixture.useRealJournal = true;
    configureUserDataDir(root);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'parity-list-owner', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => root,
    });
    try {
      service.dispose();
      service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
      const journal = chatSendJournal<{ text: string }>('http://127.0.0.1:3018', () => true);
      let listedRooms: Array<Record<string, unknown>> = [];
      fixture.handle.mockImplementation((route: string) => {
        if (route === '/conversations' || route.startsWith('/conversations?')) return { body: listedRooms };
        return response(route);
      });
      const readOnly = { assertReadable() {}, assertWritable() { throw new Error('write held'); } };

      expect((await service.getGroup(roomId)).ok).toBe(true);
      journal.save('list-left-key', 'list-left-sig', { text: 'pending-left' }, roomId);
      expect(journal.read('list-left-key', 'list-left-sig')).toMatchObject({ intent: { text: 'pending-left' }, roomId });

      listedRooms = [];
      const readOnlyLeft = await withChatRoomAuthority(readOnly, undefined, () => service.listGroups());
      expect(readOnlyLeft).toMatchObject({ ok: true, groups: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(journal.read('list-left-key', 'list-left-sig')).toMatchObject({ intent: { text: 'pending-left' }, roomId });

      const writableLeft = await service.listGroups();
      expect(writableLeft).toMatchObject({ ok: true, groups: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(journal.read('list-left-key', 'list-left-sig')).toBeNull();

      expect((await service.getGroup(roomId)).ok).toBe(true);
      journal.save('list-dissolved-key', 'list-dissolved-sig', { text: 'pending-dissolved' }, roomId);
      expect(journal.read('list-dissolved-key', 'list-dissolved-sig')).toMatchObject({ intent: { text: 'pending-dissolved' }, roomId });

      listedRooms = [{ ...room(roomId), dissolved_at: '2026-10-03T00:01:00Z' }];
      const readOnlyDissolved = await withChatRoomAuthority(readOnly, undefined, () => service.listGroups());
      expect(readOnlyDissolved.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(journal.read('list-dissolved-key', 'list-dissolved-sig')).toMatchObject({ intent: { text: 'pending-dissolved' }, roomId });

      const writableDissolved = await service.listGroups();
      expect(writableDissolved.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(journal.read('list-dissolved-key', 'list-dissolved-sig')).toBeNull();
    } finally {
      fixture.useRealJournal = false;
      fixture.realFsPrefix = '';
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('reads workspace backup settings without renaming .bak on read-only getGroup and listGroups, and restores only when writable', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-workspace-bak-'));
    fixture.realFsPrefix = root;
    fixture.useRealWorkspaces = true;
    configureUserDataDir(root);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'parity-workspace-bak-owner', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => root,
    });
    try {
      service.dispose();
      service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
      const settingsDir = ownerScopedUserDataPath('chat-workspace-settings', createHash('sha256').update(`http://127.0.0.1:3018\n${selfId}`).digest('hex'));
      mkdirSync(settingsDir, { recursive: true });
      const primaryFile = path.join(settingsDir, `${roomId}.json`);
      const backupFile = `${primaryFile}.bak`;
      writeFileSync(backupFile, JSON.stringify({ projectDir: '/bak/project', plans: {} }));
      fixture.handle.mockImplementation((route: string) => {
        if (route === '/conversations' || route.startsWith('/conversations?')) return { body: [room(roomId)] };
        return response(route);
      });
      const readOnly = { assertReadable() {}, assertWritable() { throw new Error('write held'); } };

      const readOnlyGroup = await withChatRoomAuthority(readOnly, roomId, () => service.getGroup(roomId));
      expect(readOnlyGroup.ok).toBe(true);
      if (!readOnlyGroup.ok) return;
      expect(readOnlyGroup.group.projectDir).toBe('/bak/project');
      expect(existsSync(primaryFile)).toBe(false);
      expect(existsSync(backupFile)).toBe(true);

      const readOnlyList = await withChatRoomAuthority(readOnly, undefined, () => service.listGroups());
      expect(readOnlyList.ok).toBe(true);
      if (!readOnlyList.ok) return;
      expect(readOnlyList.groups).toHaveLength(1);
      expect(existsSync(primaryFile)).toBe(false);
      expect(existsSync(backupFile)).toBe(true);

      const writableGroup = await service.getGroup(roomId);
      expect(writableGroup.ok).toBe(true);
      expect(existsSync(primaryFile)).toBe(true);
      expect(existsSync(backupFile)).toBe(false);
    } finally {
      fixture.useRealWorkspaces = false;
      fixture.realFsPrefix = '';
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('bypasses the writable history store on a read-only cold read of an inactive room', async () => {
    const readCalls = vi.fn();
    const writeCalls = vi.fn();
    const messageId = '50000000-0000-4000-8000-000000000011';
    const otherId = '30000000-0000-4000-8000-000000000011';
    service.dispose();
    deps = {
      ...deps,
      chatHistoryStore: (_endpoint: string, _human: string, _reader: string, storeCurrent: () => boolean) => ({
        async read(targetRoom: string) {
          if (!storeCurrent()) throw new Error('OWNER_CHANGED');
          readCalls(targetRoom);
          return null;
        },
        async write(targetRoom: string) {
          if (!storeCurrent()) throw new Error('OWNER_CHANGED');
          writeCalls(targetRoom);
        },
      }),
    } as unknown as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    const archivedMessage = {
      id: messageId, seq: '1', authorId: otherId, author: { kind: 'human', name: 'Peer' },
      createdAt: '2026-10-03T00:00:00Z', deleted: false, threadRootId: null,
      content: [{ type: 'text', text: 'archived history' }],
    };
    fixture.handle.mockImplementation((route: string) => {
      if (route.endsWith('/snapshot')) {
        return {
          body: {
            room: { ...room(roomId), archived: true },
            members: [
              { id: selfId, kind: 'human', name: 'Me', state: 'joined' },
              { id: otherId, kind: 'human', name: 'Peer', state: 'joined' },
            ],
            messages: [archivedMessage],
            reads: [{ thread_key: 'main', read_seq: '1' }],
            cursor: '1',
          },
        };
      }
      if (route.includes('/messages?')) return { body: [archivedMessage] };
      return response(route);
    });

    const readOnly = { assertReadable() {}, assertWritable() { throw new Error('write held'); } };
    const coldRead = await withChatRoomAuthority(readOnly, roomId, () => service.getGroup(roomId));
    expect(coldRead.ok).toBe(true);
    if (!coldRead.ok) return;
    expect(coldRead.group.archived).toBe(true);
    expect(coldRead.group.messages).toHaveLength(1);
    expect(readCalls).not.toHaveBeenCalled();
    expect(writeCalls).not.toHaveBeenCalled();

    const writableRead = await service.getGroup(roomId);
    expect(writableRead.ok).toBe(true);
    expect(readCalls).toHaveBeenCalledWith(roomId);
    expect(writeCalls).toHaveBeenCalledWith(roomId);
  });
  it('preserves the persisted thread index and its historyRevision during room-scoped or mid-flight read-only detail reads', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-thread-index-guard-'));
    fixture.realFsPrefix = root;
    configureUserDataDir(root);
    configureOwnerContext({
      read: () => ({ dataOwnerId: 'parity-thread-index-owner', generation: 1, boundaryPending: false }),
      fallbackBaseDir: () => root,
    });
    const historyState = new Map<string, unknown>();
    const createThreadIndexCache = vi.spyOn(chatThreadIndexCache, 'createChatThreadIndexCache');
    try {
      service.dispose();
      deps = {
        ...deps,
        chatHistoryStore: (_endpoint: string, _human: string, _reader: string, storeCurrent: () => boolean) => ({
          async read(targetRoom: string) {
            if (!storeCurrent()) throw new Error('OWNER_CHANGED');
            return (historyState.get(targetRoom) as never) ?? null;
          },
          async write(targetRoom: string, state: unknown) {
            if (!storeCurrent()) throw new Error('OWNER_CHANGED');
            historyState.set(targetRoom, state);
          },
        }),
      } as unknown as BotGroupChatServiceDeps;
      service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
      const otherId = '30000000-0000-4000-8000-000000000012';
      const rootMessageId = '50000000-0000-4000-8000-000000000012';
      const replyMessageId = '50000000-0000-4000-8000-000000000013';
      const threadMessages = [
        {
          id: rootMessageId, seq: '1', authorId: otherId, author: { kind: 'human', name: 'Peer' },
          createdAt: '2026-10-03T00:00:00Z', deleted: false, threadRootId: null, replyCount: 1,
          content: [{ type: 'text', text: 'thread root' }],
        },
        {
          id: replyMessageId, seq: '2', authorId: selfId, author: { kind: 'human', name: 'Me' },
          createdAt: '2026-10-03T00:00:01Z', deleted: false, threadRootId: rootMessageId,
          content: [{ type: 'text', text: 'thread reply' }],
        },
      ];
      let liftOnMessages = false;
      let dynamicWritable = true;
      fixture.handle.mockImplementation((route: string) => {
        if (route.endsWith('/snapshot')) {
          return {
            body: {
              room: room(roomId),
              members: [
                { id: selfId, kind: 'human', name: 'Me', state: 'joined' },
                { id: otherId, kind: 'human', name: 'Peer', state: 'joined' },
              ],
              messages: threadMessages,
              reads: [{ thread_key: 'main', read_seq: '2' }],
              cursor: '2',
            },
          };
        }
        if (route.includes('/messages?')) {
          if (liftOnMessages) dynamicWritable = true;
          return { body: [threadMessages[0]] };
        }
        return response(route);
      });

      const flushThreadIndex = async () => {
        await vi.advanceTimersByTimeAsync(500);
        const cache = createThreadIndexCache.mock.results.at(-1);
        if (cache?.type !== 'return') throw new Error('Thread index cache was not created');
        await cache.value.flush();
      };

      expect((await service.getGroup(roomId)).ok).toBe(true);
      await flushThreadIndex();
      const indexDir = ownerScopedUserDataPath(
        'chat-thread-index',
        createHash('sha256').update(`http://127.0.0.1:3018\0${selfId}`).digest('hex'),
      );
      const indexFile = path.join(indexDir, `${createHash('sha256').update(roomId).digest('hex')}.json`);
      expect(existsSync(indexFile)).toBe(true);
      const originalRaw = readFileSync(indexFile, 'utf8');
      const originalParsed = JSON.parse(originalRaw) as { historyRevision?: string };
      expect(typeof originalParsed.historyRevision).toBe('string');
      expect(originalParsed.historyRevision?.length).toBeGreaterThan(0);

      const roomScopedReadOnly = {
        assertReadable() {},
        assertWritable(target?: string) { if (target === roomId) throw new Error('room write held'); },
      };
      expect((await withChatRoomAuthority(roomScopedReadOnly, undefined, () => service.getGroup(roomId))).ok).toBe(true);
      await flushThreadIndex();
      expect(existsSync(indexFile)).toBe(true);
      expect(readFileSync(indexFile, 'utf8')).toBe(originalRaw);

      dynamicWritable = false;
      liftOnMessages = true;
      const liftingAuthority = {
        assertReadable() {},
        assertWritable() { if (!dynamicWritable) throw new Error('write held'); },
      };
      const liftingResult = await withChatRoomAuthority(liftingAuthority, roomId, () => service.getGroup(roomId));
      expect(liftingResult).toMatchObject({ ok: true });
      await flushThreadIndex();
      expect(existsSync(indexFile)).toBe(true);
      expect(readFileSync(indexFile, 'utf8')).toBe(originalRaw);

      service.dispose();
      const { chatHistoryStore: _omittedStore, ...depsWithoutStore } = deps;
      deps = depsWithoutStore as BotGroupChatServiceDeps;
      service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
      dynamicWritable = false;
      liftOnMessages = true;
      const noStoreLifting = await withChatRoomAuthority(liftingAuthority, roomId, () => service.getGroup(roomId));
      expect(noStoreLifting).toMatchObject({ ok: true });
      await flushThreadIndex();
      expect(existsSync(indexFile)).toBe(true);
      expect(readFileSync(indexFile, 'utf8')).toBe(originalRaw);
    } finally {
      createThreadIndexCache.mockRestore();
      fixture.realFsPrefix = '';
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('republishes group attention and onChanged when a revoked optimistic read is dropped', async () => {
    const attention = vi.fn();
    const onChanged = vi.fn();
    service.dispose();
    deps = {
      ...deps,
      onChatGroupAttention: attention,
      onChanged,
    } as unknown as BotGroupChatServiceDeps;
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    const otherId = '30000000-0000-4000-8000-000000000009';
    const messageId = '50000000-0000-4000-8000-000000000009';
    let readPosts = 0;
    fixture.handle.mockImplementation((path: string, method?: string) => {
      if (path.endsWith('/snapshot')) {
        return {
          body: {
            room: room(roomId),
            members: [
              { id: selfId, kind: 'human', name: 'Me', state: 'joined' },
              { id: otherId, kind: 'human', name: 'Peer', state: 'joined' },
            ],
            messages: [{
              id: messageId, seq: '2', authorId: otherId, author: { kind: 'human', name: 'Peer' },
              createdAt: '2026-10-03T00:00:00Z', deleted: false, threadRootId: null,
              content: [{ type: 'text', text: 'unread message' }],
            }],
            reads: [{ thread_key: 'main', read_seq: '0' }],
            cursor: '2',
          },
        };
      }
      if (path.endsWith('/read') && method === 'POST') {
        readPosts++;
        return { status: 503, body: { error: { code: 'TEMPORARILY_UNAVAILABLE' } } };
      }
      return response(path);
    });
    expect((await service.getGroup(roomId)).ok).toBe(true);
    expect(attention).toHaveBeenCalledWith(roomId, expect.objectContaining({ messageId }), expect.any(Function));

    let writable = true;
    const authority = { assertReadable() {}, assertWritable() { if (!writable) throw new Error('grant retired'); } };
    const marked = await withChatRoomAuthority(authority, roomId, () => service.chatServer!.manage!({
      groupId: roomId,
      action: { type: 'read', messageId, readSeq: '2' },
    }));
    expect(marked.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readPosts).toBe(1);
    expect(attention).toHaveBeenLastCalledWith(roomId, null, expect.any(Function));

    writable = false;
    attention.mockClear();
    onChanged.mockClear();
    await service.listGroups();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readPosts).toBe(1);
    expect(attention).toHaveBeenCalledWith(roomId, expect.objectContaining({ messageId }), expect.any(Function));
    expect(onChanged).toHaveBeenCalledWith({ groupId: roomId, change: 'messages' }, undefined);
  });
  it('retains remote waiting and stopping executions in the group projection', async () => {
    fixture.handle.mockImplementation((route: string) => route.endsWith('/executions') ? { body: [
      { ...execution, status: 'needs_input' },
      { ...execution, id: '40000000-0000-4000-8000-000000000002', status: 'stopping' },
    ] } : response(route));
    const result = await service.getGroup(roomId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.group.round.speakers.map(speaker => [speaker.executionId, speaker.executionStatus, speaker.sessionId])).toEqual([
      [execution.id, 'needs_input', null], ['40000000-0000-4000-8000-000000000002', 'stopping', null],
    ]);
  });
  afterEach(() => { service.dispose(); vi.useRealTimers(); vi.unstubAllEnvs(); fixture.config = ''; vi.clearAllMocks(); });
  it('keeps Host and Desktop group reads and create validation in sync', async () => {
    const rootId = '40000000-0000-4000-8000-000000000002';
    const replyId = '40000000-0000-4000-8000-000000000003';
    const mediaId = '40000000-0000-4000-8000-000000000004';
    const awayId = '40000000-0000-4000-8000-000000000006';
    const author = { kind: 'human', name: 'Me' };
    const base = { author, authorId: selfId, createdAt: '2026-10-03T00:00:00Z', deleted: false, threadRootId: null };
    const reply = { ...base, id: replyId, seq: '2', threadRootId: rootId, revision: 2,
      content: [{ type: 'text', text: 'The actual reply' }, { type: 'media', mediaId, caption: 'notes.txt' }] };
    const rows = [
      { ...base, id: rootId, seq: '1', origin: 'system',
        content: [{ type: 'card', namespace: 'cindy.membership', schemaRevision: 1,
          data: { type: 'member.joined', actorId: selfId, displayName: author.name }, fallback: 'Someone joined' }] },
      { ...base, id: '40000000-0000-4000-8000-000000000005', seq: '3',
        content: [buildBotGroupThreadShareCard({ messageId: replyId, threadRootId: rootId,
          authorName: 'Stale author', text: 'Stale fallback' })] },
    ];
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: '', status: 'paused' }];
    fixture.download.mockImplementationOnce(async () => ({ id: mediaId, name: 'notes.txt', category: 'file', mimeType: '', size: 0,
      url: null, path: '/test/notes.txt' }));
    const requests = (route: string, method = 'GET') => {
      if (route === '/me') return { body: { actor: { id: selfId }, deviceId: 'test-computer' } };
      if (route === '/actors') return { body: [
        { id: botId, kind: 'bot', externalId: 'local-bot', name: 'Bot', homeDeviceId: 'test-computer' },
        { id: awayId, kind: 'bot', externalId: 'away-bot', name: 'Away', homeDeviceId: 'other-computer' },
      ] };
      if (route === '/conversations' && method === 'POST') return { body: { id: roomId } };
      if (route.endsWith('/snapshot')) return { body: { room: room(roomId), members: [], messages: [...rows, reply], cursor: '3' } };
      if (route.includes('/messages?')) return { body: rows };
      return response(route);
    };
    fixture.handle.mockImplementation(requests);
    const hostWrite = vi.fn();
    const host = createHostGroupEntry({
      translate: key => key,
      captureAccess: () => () => {}, profileHoldGeneration: () => 0, profileHeld: () => false,
      async request<T>(route: string, _signal: AbortSignal, method?: string, body?: unknown) {
        if (method === 'POST') hostWrite(route, body);
        return requests(route, method).body as T;
      },
    });
    try {
      const context = { controllerDeviceId: 'phone' };
      const client = { protocolVersion: 1 as const, primitives: [BOT_GROUP_READ_ONLY_PRIMITIVE] };
      const ref = { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: 'bot-group', id: roomId };
      const desktopFirst = await service.getGroup(roomId);
      expect(desktopFirst.ok).toBe(true);
      const desktop = await service.getGroup(roomId);
      const remote = await host.get!(context, { client, ref });
      expect(desktop.ok).toBe(true);
      if (!desktop.ok) throw new Error(JSON.stringify(desktop));
      const data = remote.blocks?.find(block => block.id === 'chat')?.data as { messages: typeof desktop.group.messages };
      expect(data.messages[0]?.noticeCode).toBe('member-joined');
      const shared = desktop.group.messages[1]?.threadShare;
      expect(shared).toMatchObject({ status: 'available', content: 'The actual reply', edited: true });
      const { version: _version, attachments: sources, ...fields } = shared!;
      expect(sources).toEqual([{ id: mediaId, name: 'notes.txt', category: 'file', mimeType: '', size: 0, url: null, path: '/test/notes.txt' }]);
      expect(data.messages[1]?.threadShare).toEqual({ ...fields, attachments: sources.map(item => ({ ...item, path: null })) });

      for (const [input, errorCode] of [
        [{ name: 'A'.repeat(41), botIds: [] }, 'INVALID_PARAMS'],
        [{ name: 'Group', botIds: Array(7).fill('local-bot') }, 'INVALID_PARAMS'],
        [{ name: 'Group', botIds: ['local-bot'] }, 'MEMBER_UNAVAILABLE'],
      ] as const) {
        expect(await service.createGroup(input)).toMatchObject({ ok: false, errorCode });
        await expect(host.invoke!(context, { client, collectionId: ref.collectionId, actionId: 'create', input }))
          .rejects.toThrow(errorCode);
      }
      expect(hostWrite).not.toHaveBeenCalled();
      expect(fixture.handle.mock.calls.some(([route, method]) => route === '/conversations' && method === 'POST')).toBe(false);

      const input = { name: ' Group ', botIds: ['away-bot'] };
      expect(await service.createGroup(input)).toEqual({ ok: true, groupId: roomId });
      const created = await host.invoke!(context, { client, collectionId: ref.collectionId, actionId: 'create', input });
      expect(created.effects).toContainEqual({ kind: 'navigate', target: { kind: 'resource', ref } });
      const [route, method, desktopCreate] = fixture.handle.mock.calls.find(([route, method]) => route === '/conversations' && method === 'POST')!;
      expect(method).toBe('POST');
      expect(desktopCreate).toMatchObject({ name: 'Group', participants: [awayId], kind: 'group' });
      expect(hostWrite).toHaveBeenCalledOnce();
      expect(hostWrite).toHaveBeenCalledWith(route, { ...desktopCreate, operationId: expect.any(String) });
    } finally { host.dispose(); }
  });
  const secondBotId = '20000000-0000-4000-8000-000000000002';
  const planId = '70000000-0000-4000-8000-000000000001';
  const members = [botId, secondBotId].map(id => ({ id, kind: 'bot', name: id === botId ? 'Bot' : 'Peer',
    state: 'joined', role: 'member', ownerActorId: selfId, ownerName: 'Me', guestAccess: 'chat' }));
  const steps = members.map((m, position) => ({ position, botId: m.id, botName: m.name, task: 'Make a draft', status: 'pending' }));
  const proposed = { id: planId, revision: 1, source_message_id: execution.source_message_id, request_text: 'Make a draft',
    organizer_id: botId, creator_id: selfId, status: 'proposed', current_step: null, steps,
    created_at: '2026-10-03T00:00:00Z', updated_at: '2026-10-03T00:00:00Z' };
  const send = (overrides = {}) => service.sendMessage({ groupId: roomId, text: 'Make a draft', clientId: 'parity:message:1',
    mentions: { all: false, botIds: [] }, ...overrides });
  const planPosts = () => fixture.handle.mock.calls.filter(([route, method]) => route === `/conversations/${roomId}/plans` && method === 'POST');
  function arrange(plan?: typeof proposed, roomMembers = members) {
    deps.decidePlan = vi.fn(async () => ({ needsPlan: true, steps: steps.map(({ botId, task }) => ({ botId, task })) }));
    fixture.handle.mockImplementation((route, method) => {
      if (route.endsWith('/snapshot')) return { body: { room: room(roomId), members: roomMembers, messages: [], cursor: '1' } };
      if (route.endsWith('/members')) return { body: roomMembers };
      if (route.includes('/plans') && method === 'GET') return { body: plan ? [plan] : [] };
      if (route.endsWith('/messages') && method === 'POST') return { body: { id: execution.source_message_id } };
      return response(route);
    });
  }
  function configureBroadcasts(allowMentionAllBots: boolean) {
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, data) => {
      const result = base(route, method, data);
      if (route === '/me') return { ...result, body: { ...result.body,
        capabilities: { ...result.body.capabilities, groupMentionAudiences: 1 } } };
      if (route.endsWith('/snapshot')) return { ...result, body: { ...result.body,
        room: { ...result.body.room, allow_mention_all_bots: allowMentionAllBots } } };
      return result;
    });
  }
  async function flush() { await vi.advanceTimersByTimeAsync(0); }
  it.each([undefined, 'proposed', 'waiting'] as const)('keeps unaddressed mention-only messages idle with plan=%s', async status => {
    arrange(status ? { ...proposed, status } : undefined);
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, data) => route.endsWith('/snapshot')
      ? { body: { room: { ...room(roomId), response_mode: 'mentioned' }, members, messages: [], cursor: '1' } }
      : base(route, method, data));
    expect((await send()).ok).toBe(true); await flush();
    expect(deps.decidePlan).not.toHaveBeenCalled();
    expect(planPosts()).toHaveLength(0);
    expect(fixture.handle.mock.calls.some(([route, method]) => route.includes(`/plans/${planId}`) && method === 'POST')).toBe(false);
    const posted = fixture.handle.mock.calls.find(([route, method]) => route.endsWith('/messages') && method === 'POST')![2];
    expect(posted).toMatchObject({ deferExecution: false, mentions: [] });
  });
  it.each([{ division: true }, { mentions: { all: false, allBots: true, botIds: [] } }])('keeps directed planning available in mention-only rooms: %j', async input => {
    arrange();
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, data) => route.endsWith('/snapshot')
      ? { body: { room: { ...room(roomId), response_mode: 'mentioned' }, members, messages: [], cursor: '1' } }
      : base(route, method, data));
    if ('mentions' in input) configureBroadcasts(true);
    expect((await send(input)).ok).toBe(true); await flush();
    expect(deps.decidePlan).toHaveBeenCalledTimes(1);
    expect(planPosts()).toHaveLength(1);
  });
  it.each([
    ['proposed', 'dismiss'],
    ['waiting', 'stop'],
  ])('dismisses a %s plan using the server %s action', async (status, expectedAction) => {
    arrange({ ...proposed, status });
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, data) => {
      if (route === `/conversations/${roomId}/plans/${planId}` && method === 'POST') {
        const accepted = status === 'waiting' ? data.action === 'stop' : data.action === 'dismiss';
        return accepted ? { body: {} } : { status: 409, body: { error: { code: 'PLAN_CLOSED' } } };
      }
      return base(route, method, data);
    });
    expect(await service.dismissPlan({ groupId: roomId, planId })).toEqual({ ok: true });
    expect(fixture.handle.mock.calls.find(([route, method]) => route === `/conversations/${roomId}/plans/${planId}` && method === 'POST')?.[2])
      .toMatchObject({ action: expectedAction, expectedRevision: 1 });
  });
  it.each([
    ['ordinary request', {}, true],
    ['@all teammates', { mentions: { all: false, allBots: true, botIds: [] } }, true],
    ['@all humans', { mentions: { all: true, botIds: [] } }, false],
  ] as const)('routes planning for %s without changing its audience', async (name, input, shouldPlan) => {
    arrange();
    if (name !== 'ordinary request') configureBroadcasts(name === '@all teammates');
    expect((await send(input)).ok).toBe(true); await flush();
    expect(deps.decidePlan).toHaveBeenCalledTimes(shouldPlan ? 1 : 0);
    if (shouldPlan) expect(deps.decidePlan).toHaveBeenCalledWith(expect.objectContaining({ mode: 'auto' }), expect.any(AbortSignal));
    expect(planPosts()).toHaveLength(shouldPlan ? 1 : 0);
    const posted = fixture.handle.mock.calls.find(([route, method]) => route.endsWith('/messages') && method === 'POST')![2];
    expect(posted.deferExecution).toBe(shouldPlan);
    expect(posted.mentions).toEqual(name === '@all teammates' ? [botId, secondBotId] : []);
    expect(posted.mentionAudience).toBe(name === 'ordinary request' ? undefined : name === '@all teammates' ? 'bots' : 'humans');
  });
  it('keeps people named inside a quoted fragment out of the recipients and the written steps', async () => {
    arrange();
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, data) => {
      const result = base(route, method, data);
      return route === '/me' ? { ...result, body: { ...result.body,
        capabilities: { ...result.body.capabilities, groupSingleSpeaker: 1 } } } : result;
    });
    const text = formatBotGroupSelectionQuotes([{ authorName: 'Bot', text: '@Bot take this, then @' }], '@Peer make a draft');
    expect((await send({ text, division: true, mentions: { all: false, botIds: [secondBotId] } })).ok).toBe(true); await flush();
    const posted = fixture.handle.mock.calls.find(([route, method]) => route.endsWith('/messages') && method === 'POST')![2];
    expect(posted.mentions).toEqual([secondBotId]);
    expect(deps.decidePlan).not.toHaveBeenCalled();
    expect(planPosts()[0]?.[2].steps).toEqual([expect.objectContaining({ botId: secondBotId, task: 'make a draft' })]);
  });
  it('gives an explicit 安排分工 the 引用回复 it quotes, in the decision and the stored request', async () => {
    const quotedId = '80000000-0000-4000-8000-000000000001';
    arrange();
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, data) => route === `/conversations/${roomId}/messages/${quotedId}`
      ? { body: { id: quotedId, seq: '7', authorId: secondBotId, author: { kind: 'bot', name: 'Peer' }, origin: 'bot', deleted: false,
        threadRootId: null, createdAt: '2026-10-03T00:00:00Z', content: [{ type: 'text', text: 'Landing page: hero, pricing, FAQ' },
          { type: 'media', mediaId: '80000000-0000-4000-8000-0000000000f1', caption: 'wireframe.png' }] } }
      : base(route, method, data));
    expect((await send({ text: 'Do this one', division: true, quote: { messageId: quotedId } })).ok).toBe(true); await flush();
    expect(deps.decidePlan).toHaveBeenCalledWith(expect.objectContaining({ mode: 'forced', request: 'Do this one',
      requestQuote: { from: 'Peer', text: 'Landing page: hero, pricing, FAQ', attachments: 1, attachmentName: 'wireframe.png' } }), expect.any(AbortSignal));
    expect(planPosts()[0]?.[2]).toMatchObject({ request: 'Do this one\n\n> Peer: Landing page: hero, pricing, FAQ 📎 wireframe.png' });
  });

  it('tells the organizer which recent message re-posts a thread reply', async () => {
    const replyId = '80000000-0000-4000-8000-000000000002';
    const card = buildBotGroupThreadShareCard({ messageId: replyId, threadRootId: '80000000-0000-4000-8000-000000000003', authorName: 'Peer', text: '@Peer 马上开工' });
    arrange();
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, data) => route.endsWith('/snapshot')
      ? { body: { room: room(roomId), members, cursor: '1', messages: [{ id: '80000000-0000-4000-8000-000000000004', seq: '3', authorId: 'someone',
        author: { kind: 'human', name: 'Alice' }, origin: 'human', deleted: false, threadRootId: null, createdAt: '2026-10-03T00:00:00Z', content: [card] }] } }
      : base(route, method, data));
    expect((await send({ text: 'Do this one', division: true })).ok).toBe(true); await flush();
    expect(deps.decidePlan).toHaveBeenCalledWith(expect.objectContaining({
      recent: [expect.objectContaining({ from: 'Alice', sharedReplyId: replyId })] }), expect.any(AbortSignal));
  });

  it('returns one available member to ordinary discussion using the real decision parser', async () => {
    arrange(undefined, members.slice(0, 1));
    const { parsePlanDecision } = await import('../botGroupDivision.js');
    deps.decidePlan = vi.fn<NonNullable<BotGroupChatServiceDeps['decidePlan']>>(async input => parsePlanDecision(JSON.stringify({ needsPlan: true, steps: [{ botId, task: 'Make a draft' }] }), input.mode, new Set(input.members.map(m => m.botId))));
    expect((await send()).ok).toBe(true); await flush();
    expect(deps.decidePlan).toHaveBeenCalledWith(expect.objectContaining({ mode: 'auto' }), expect.any(AbortSignal));
    expect(planPosts()).toHaveLength(0);
    expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/continue'))).toBe(true);
  });
  it.each(['prepare', 'upload', 'submit'])('preserves the pending decision when a later send fails at %s', async stage => {
    arrange();
    let finish!: (value: { needsPlan: true; steps: typeof steps }) => void;
    const decide = vi.fn<NonNullable<BotGroupChatServiceDeps['decidePlan']>>(() => new Promise(resolve => { finish = resolve; }));
    deps.decidePlan = decide;
    await send(); await flush();
    const signal = decide.mock.calls[0]![1];
    deps.prepareAttachments = vi.fn(async () => stage === 'prepare'
      ? { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: 'invalid' }
      : { ok: true as const, attachments: [], commit: vi.fn(), discard: vi.fn(async () => {}) });
    if (stage === 'upload') fixture.upload.mockRejectedValueOnce(new Error('MEDIA_UPLOAD_FAILED'));
    if (stage === 'submit') {
      const base = fixture.handle.getMockImplementation()!;
      fixture.handle.mockImplementation((route, method, data) => route.endsWith('/messages') && method === 'POST'
        ? { status: 500, body: { error: { code: 'INTERNAL' } } } : base(route, method, data));
    }
    expect((await send({ clientId: `failed-${stage}`, attachments: [{}] })).ok).toBe(false);
    expect(signal.aborted).toBe(false);
    finish({ needsPlan: true, steps }); await flush();
    expect(planPosts()).toHaveLength(1);
  });
  it.each([false, true])('revises a proposed plan, including forced=%s, without losing its steps', async division => {
    arrange(proposed);
    expect((await send({ division })).ok).toBe(true); await flush();
    expect(deps.decidePlan).toHaveBeenCalledWith(expect.objectContaining({ mode: 'revise', currentSteps: steps }), expect.any(AbortSignal));
    expect(planPosts()).toHaveLength(1);
  });
  it('does not replace another person’s proposed plan or auto-plan around an active plan', async () => {
    for (const plan of [{ ...proposed, creator_id: 'someone-else' }, { ...proposed, status: 'running' }]) {
      arrange(plan);
      expect((await send()).ok).toBe(true); await flush();
      expect(deps.decidePlan).not.toHaveBeenCalled();
      expect((await send({ division: true })).ok).toBe(false);
    }
    expect(planPosts()).toHaveLength(0);
  });
  it.each(['mention', 'stop', 'dismiss', 'start', 'edit'])('invalidates a pending decision on %s', async action => {
    arrange(proposed);
    let finish!: (value: { needsPlan: true; steps: typeof steps }) => void;
    const decide = vi.fn<NonNullable<BotGroupChatServiceDeps['decidePlan']>>(() => new Promise(resolve => { finish = resolve; }));
    deps.decidePlan = decide;
    await send(); await flush();
    const signal = decide.mock.calls[0]![1];
    if (action === 'mention') await send({ clientId: 'parity:message:2', mentions: { all: false, botIds: [botId] } });
    else if (action === 'stop') await service.stopRound(roomId);
    else if (action === 'dismiss') await service.dismissPlan({ groupId: roomId, planId });
    else if (action === 'start') await service.startPlan({ groupId: roomId, planId });
    else await service.editPlanStep({ groupId: roomId, planId, position: 0, action: 'reassign', botId });
    expect(signal.aborted).toBe(true);
    finish({ needsPlan: true, steps }); await flush();
    expect(planPosts()).toHaveLength(0);
    const view = await service.getGroup(roomId);
    expect(view).toMatchObject({ ok: true, group: { planningBotId: null } });
  });
  it.each(['humans', 'bots'] as const)('keeps a %s broadcast on an existing proposal as discussion, not a revision', async audience => {
    arrange(proposed);
    configureBroadcasts(audience === 'bots');
    await send({ mentions: audience === 'bots' ? { all: false, allBots: true, botIds: [] } : { all: true, botIds: [] } }); await flush();
    expect(deps.decidePlan).not.toHaveBeenCalled();
    expect(planPosts()).toHaveLength(0);
  });
  it('does not resurrect planning when a cancelled send gets a late upload receipt', async () => {
    arrange();
    let finishUpload!: () => void;
    fixture.upload.mockImplementationOnce(() => new Promise(resolve => { finishUpload = () => resolve([]); }));
    const first = send(); await flush();
    await service.stopRound(roomId);
    finishUpload(); expect((await first).ok).toBe(true); await flush();
    expect(deps.decidePlan).not.toHaveBeenCalled();
    expect(planPosts()).toHaveLength(0);
  });
  it('delivers up to forty ordinary discussion attachments and preserves the silent reply option', async () => {
    arrange();
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    const messages = Array.from({ length: 45 }, (_, n) => ({ id: `message-${n}`, seq: String(n + 1), authorId: selfId,
      author: { kind: 'human', name: 'Me' }, deleted: false, threadRootId: null,
      content: [{ type: 'media', mediaId: `60000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`, caption: `file-${n}` }] })).reverse();
    fixture.download.mockImplementation(async (_room, id) => ({ id, name: id, category: 'file', path: '/test/file', url: null }));
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => route.includes('/messages?') ? { body: messages } : base(route, ...args));
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.dispatch).toHaveBeenCalledOnce();
    const input = vi.mocked(deps.dispatch).mock.calls[0][0];
    expect(input.attachments).toHaveLength(40);
    expect(input.message).toContain('NO_REPLY');
    expect(input.message).toContain('attachment limit');
    expect(input.message).toContain('file-0');
    expect(input.attachments![0].id).toBe(messages[0].content[0].mediaId);
  });
  it.each(['local', 'remote', 'retry'] as const)('acknowledges %s stop without publishing a reply or losing the task during retry', async origin => {
    arrange();
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    let state = 'running';
    let cancels = 0;
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, data) => {
      if (route.endsWith('/executions')) return { body: [{ ...execution, status: state }] };
      if (method === 'POST' && route === `/conversations/${roomId}/executions/${execution.id}/control?runEpoch=${execution.epoch}` && data.action === 'stop') {
        state = 'stopping';
        return { body: {} };
      }
      if (route.endsWith(`/executions/${execution.id}`)) {
        if (data.action === 'heartbeat' && state === 'stopping') return { status: 409, body: { error: { code: 'STOP_REQUESTED' } } };
        if (data.action === 'cancel') {
          cancels++;
          if (origin === 'retry' && cancels === 1) return { status: 503, body: { error: { code: 'UNAVAILABLE' } } };
          state = 'cancelled';
        }
      }
      return base(route, method, data);
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.dispatch).toHaveBeenCalledOnce();
    if (origin === 'remote') {
      state = 'stopping';
      await vi.advanceTimersByTimeAsync(13000);
    } else await service.stopRound(roomId);
    if (origin === 'retry') {
      expect(await service.getGroup(roomId)).toMatchObject({ group: { round: { speakers: [{ sessionId: 'lane', executionStatus: 'stopping' }] } } });
      await vi.advanceTimersByTimeAsync(16000);
    }
    expect(state).toBe('cancelled');
    expect(deps.abortLane).toHaveBeenCalledOnce();
    expect(deps.dispatch).toHaveBeenCalledOnce();
    const writes = fixture.handle.mock.calls.filter(([route, method]) => route.endsWith(`/executions/${execution.id}`) && method === 'POST');
    expect(writes.some(([, , data]) => data.action === 'complete')).toBe(false);
    expect(writes.filter(([, , data]) => data.action === 'cancel').every(([, , data]) => !data.content)).toBe(true);
    expect(await service.getGroup(roomId)).toMatchObject({ group: { round: { status: 'idle', speakers: [] } } });
  });
  it('negotiates broadcast and cancels the server deferred source on stop', async () => {
    arrange();
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => route === '/me' ? { body: { actor: { id: selfId }, capabilities: { groupDiscussionParity: 1 } } } : base(route, ...args));
    configureBroadcasts(true);
    let finish!: (value: unknown) => void;
    deps.decidePlan = vi.fn(() => new Promise(resolve => { finish = resolve; })) as typeof deps.decidePlan;
    await send({ mentions: { all: false, allBots: true, botIds: [] } }); await flush();
    expect(fixture.handle.mock.calls.find(([route, method]) => route.endsWith('/messages') && method === 'POST')?.[2])
      .toMatchObject({ mentionsAll: true, mentionAudience: 'bots', mentions: [botId, secondBotId] });
    await service.stopRound(roomId);
    expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/cancel-planning'))).toBe(true);
    finish({ needsPlan: true, steps }); await flush();expect(planPosts()).toHaveLength(0);
  });
  it('reports forced planning failure without silently starting ordinary discussion', async () => {
    arrange();
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => route === '/me' ? { body: { actor: { id: selfId }, capabilities: { groupDiscussionParity: 1 } } } : base(route, ...args));
    deps.decidePlan = vi.fn(async () => null);
    await send({ division: true });await flush();
    expect(fixture.handle.mock.calls.find(([route]) => route.endsWith('/cancel-planning'))?.[2].failed).toBe(true);
    expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/continue'))).toBe(false);
  });
  it('answers a stored quote reply at once and retries a failed cancel of the replaced arrangement', async () => {
    const quotedId = '80000000-0000-4000-8000-000000000002';
    arrange();
    const base = fixture.handle.getMockImplementation()!;
    let originalVisible = true;
    let cancelFails = true;
    fixture.handle.mockImplementation((route, method, data) => {
      if (route === '/me') return { body: { actor: { id: selfId }, capabilities: { groupDiscussionParity: 1 } } };
      if (route === `/conversations/${roomId}/messages/${quotedId}`) return originalVisible
        ? { body: { id: quotedId, seq: '7', authorId: secondBotId, author: { kind: 'bot', name: 'Peer' }, origin: 'bot', deleted: false,
          threadRootId: null, createdAt: '2026-10-03T00:00:00Z', content: [{ type: 'text', text: 'Hero, pricing, FAQ' }] } }
        : { status: 404, body: { error: { code: 'MESSAGE_NOT_FOUND' } } };
      if (route.endsWith('/messages') && method === 'POST') return { body: { id: `stored:${data.operationId}` } };
      if (route.endsWith('/cancel-planning') && cancelFails) { cancelFails = false; return { status: 500, body: { error: { code: 'UPSTREAM_FAILED' } } }; }
      return base(route, method, data);
    });
    deps.decidePlan = vi.fn(() => new Promise(() => {})) as typeof deps.decidePlan;
    expect((await send({ clientId: 'parity:message:a' })).ok).toBe(true); await flush();
    const quoteReply = { clientId: 'parity:message:b', text: 'Do this one', quote: { messageId: quotedId } };
    expect(await send(quoteReply)).toEqual({ ok: true, messageId: 'stored:parity:message:b' });
    await flush();
    const cancels = fixture.handle.mock.calls.filter(([route]) => route === `/conversations/${roomId}/messages/stored:parity:message:a/cancel-planning`);
    expect(cancels).toHaveLength(2);
    expect(cancels[1]![2]).toEqual(cancels[0]![2]);
    originalVisible = false;
    expect(await send(quoteReply)).toEqual({ ok: true, messageId: 'stored:parity:message:b' });
    const posts = fixture.handle.mock.calls.filter(([route, method, data]) => route.endsWith('/messages') && method === 'POST' && data.operationId === 'parity:message:b');
    expect(posts).toHaveLength(1);
    expect(posts[0]![2].content[0]).toMatchObject({ namespace: 'cindy.quote' });
    expect(fixture.handle.mock.calls.filter(([route]) => route === `/conversations/${roomId}/messages/${quotedId}`)).toHaveLength(1);
  });
  it('keeps legacy servers without a watermark on the bounded text page', async () => {
    arrange();fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => route.includes('/messages?') ? { body: Array.from({ length: 100 }, (_, n) => ({
      id: `message-${n}`, seq: String(100-n), authorId: selfId, author: { kind: 'human', name: 'Me' }, deleted: false, content: [{ type: 'text', text: 'history' }],
    })) } : base(route, ...args));
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.dispatch).toHaveBeenCalledOnce();
    expect(fixture.handle.mock.calls.filter(([route]) => route.includes('/messages?'))).toHaveLength(1);
  });
  it('paginates unseen attachments before the text window and skips delivered files', async () => {
    arrange();fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    const base = fixture.handle.getMockImplementation()!;
    const message = (seq: number, media = false) => ({ id: `message-${seq}`, seq: String(seq), authorId: selfId, author: { kind: 'human', name: 'Me' }, deleted: false,
      content: media ? [{ type: 'media', mediaId: `60000000-0000-4000-8000-${String(seq).padStart(12,'0')}` }] : [{ type: 'text', text: 'text' }] });
    fixture.handle.mockImplementation((route, ...args) => {
      if (route === '/executions/claim' && !claimed) { claimed = true; return { body: { execution: { ...execution, context_seq: '350', attachment_after_seq: '100' } } }; }
      if (route.includes('/messages?')) {
        if (route.endsWith('before=351')) return { body: Array.from({ length: 100 }, (_, n) => message(350-n)) };
        if (route.endsWith('before=251')) return { body: Array.from({ length: 100 }, (_, n) => message(250-n,n===99)) };
        return { body: [message(150,true),message(100,true)] };
      }
      return base(route, ...args);
    });
    fixture.download.mockImplementation(async (_room, id) => ({ id, name: id, category: 'file', path: '/test/file', url: null }));
    await vi.advanceTimersByTimeAsync(2000);
    const input = vi.mocked(deps.dispatch).mock.calls[0][0];
    expect(input.attachments?.map(a => a.id)).toEqual([151,150].map(n => `60000000-0000-4000-8000-${String(n).padStart(12,'0')}`));
    expect(fixture.urls.some(url => url.endsWith('before=151'))).toBe(true);
  });

  it('edits own message while preserving quote/media blocks, handles revision conflicts/deletions, and checks active execution leases', async () => {
    arrange();
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    const base = fixture.handle.getMockImplementation()!;
    const msgId = execution.source_message_id;
    const otherMsgId = '50000000-0000-4000-8000-000000000099';
    const mediaId = '60000000-0000-4000-8000-000000000009';
    const quoteBlock = {
      type: 'card',
      namespace: 'cindy.quote',
      schemaRevision: 1,
      fallback: '> Alice: hi',
      data: { messageId: otherMsgId, authorName: 'Alice', authorKind: 'user', excerpt: 'hi', attachmentCount: 0, attachmentName: null, seq: '1' },
    };
    let storedMessage = {
      id: msgId,
      seq: '10',
      authorId: selfId,
      author: { kind: 'human', name: 'Me' },
      content: [quoteBlock, { type: 'text', text: 'original text' }, { type: 'media', mediaId, caption: 'spec.png' }],
      createdAt: '2026-10-03T00:00:00Z',
      deleted: false,
      threadRootId: null,
      revision: 1,
      origin: 'user',
    };
    let forcePatchConflict = false;
    let forcePatchTimeoutAfterCommit = false;
    let editedOnce = false;
    const editWrites: string[] = [];
    const patchCalls: Array<{ route: string; body: Record<string, unknown> }> = [];
    const continueCalls: Array<{ route: string; body: Record<string, unknown> }> = [];
    let continueAttempts = 0;
    let continueErrorMode: 'normal' | 'plan_open' | 'rate_limited' = 'normal';
    let serverExecutions: Array<{ id: string; source_message_id: string; status: string; plan_id: string | null }> = [
      { id: execution.id, source_message_id: msgId, status: 'running', plan_id: null },
    ];
    const leaseChecksAfterEdit: string[] = [];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.includes('/messages?') && method === 'GET') {
        return { body: [storedMessage] };
      }
      if (route === `/conversations/${roomId}/executions` && method === 'GET') {
        return { body: serverExecutions };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'GET') {
        return { body: storedMessage };
      }
      if (route === `/conversations/${roomId}/messages/${otherMsgId}` && method === 'GET') {
        return { body: { ...storedMessage, id: otherMsgId, authorId: '30000000-0000-4000-8000-000000000002' } };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'PATCH') {
        editWrites.push('PATCH');
        patchCalls.push({ route, body: body as Record<string, unknown> });
        if (forcePatchConflict) {
          forcePatchConflict = false;
          storedMessage = { ...storedMessage, revision: 3, content: [quoteBlock, { type: 'text', text: 'concurrent edit' }, { type: 'media', mediaId, caption: 'spec.png' }] };
          return { status: 409, body: { error: { code: 'REVISION_CONFLICT' } } };
        }
        editedOnce = true;
        storedMessage = { ...storedMessage, revision: storedMessage.revision + 1, content: (body as { content: typeof storedMessage.content }).content };
        if (forcePatchTimeoutAfterCommit) {
          forcePatchTimeoutAfterCommit = false;
          throw new Error('REQUEST_TIMEOUT');
        }
        return { body: { id: msgId, revision: storedMessage.revision } };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}/continue` && method === 'POST') {
        editWrites.push('continue');
        continueCalls.push({ route, body: body as Record<string, unknown> });
        if (continueErrorMode === 'plan_open') {
          return { status: 409, body: { error: { code: 'PLAN_OPEN' } } };
        }
        if (continueErrorMode === 'rate_limited') {
          return { status: 429, headers: { 'retry-after': '60' }, body: { error: { code: 'RATE_LIMITED' } } };
        }
        continueAttempts += 1;
        if (continueAttempts === 1) {
          return { status: 409, body: { error: { code: 'DISCUSSION_ACTIVE' } } };
        }
        return { body: { round: 2 } };
      }
      if (route === `/conversations/${roomId}/executions/${execution.id}` && method === 'POST' && (body as { action?: string } | undefined)?.action === 'heartbeat') {
        if (editedOnce) {
          leaseChecksAfterEdit.push(route);
          return { status: 409, body: { error: { code: 'STOP_REQUESTED' } } };
        }
        return { body: { ok: true } };
      }
      return base(route, method, body);
    });

    fixture.download.mockImplementation(async (_room, id) => ({ id, name: 'spec.png', category: 'file', path: '/test/spec.png', url: null }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.dispatch).toHaveBeenCalledOnce();

    const unchanged = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'original text', expectedRevision: 1, clientId: 'edit-op-unchanged-1',
    });
    expect(unchanged).toEqual({ ok: true, revision: 1, unchanged: true });
    expect(patchCalls).toHaveLength(0);

    const editedPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'updated text', expectedRevision: 1, clientId: 'edit-op-normal-1',
    });
    await vi.advanceTimersByTimeAsync(200);
    const edited = await editedPromise;
    expect(edited).toEqual({ ok: true, revision: 2, rerun: 'restarted' });
    expect(editWrites).toEqual(['PATCH', 'continue', 'continue']);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]!.body).toEqual({
      operationId: 'edit-op-normal-1',
      expectedRevision: 1,
      content: [quoteBlock, { type: 'text', text: 'updated text' }, { type: 'media', mediaId, caption: 'spec.png' }],
    });
    expect(continueCalls).toHaveLength(2);
    expect(continueCalls[0]!.body.operationId).toBe(continueCalls[1]!.body.operationId);
    await vi.waitFor(() => expect(leaseChecksAfterEdit.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(deps.abortLane).toHaveBeenCalled());

    const idempotentRetry = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'updated text', expectedRevision: 1, clientId: 'edit-op-normal-1',
    });
    expect(idempotentRetry).toEqual({ ok: true, revision: 2, unchanged: true });
    expect(patchCalls).toHaveLength(1);
    expect(continueCalls).toHaveLength(2);

    const precheckConflict = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'stale edit', expectedRevision: 1, clientId: 'edit-op-stale-1',
    });
    expect(precheckConflict).toEqual({
      ok: false,
      errorCode: 'REVISION_CONFLICT',
      latestRevision: 2,
      latestText: 'updated text',
    });
    expect(patchCalls).toHaveLength(1);

    serverExecutions = [{ id: execution.id, source_message_id: msgId, status: 'running', plan_id: null }];
    forcePatchTimeoutAfterCommit = true;
    const lostResponse = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'retry rerun edit', expectedRevision: 2, clientId: 'edit-op-timeout-rerun-1', rerunIfActive: true,
    });
    expect(lostResponse.ok).toBe(false);
    expect(storedMessage.revision).toBe(3);
    expect(continueCalls).toHaveLength(2);
    serverExecutions = [];
    const resumedAfterTimeout = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'retry rerun edit', expectedRevision: 2, clientId: 'edit-op-timeout-rerun-1', rerunIfActive: true,
    });
    expect(resumedAfterTimeout).toEqual({ ok: true, revision: 3, unchanged: true });
    expect(continueCalls).toHaveLength(2);

    serverExecutions = [
      { id: execution.id, source_message_id: msgId, status: 'succeeded', plan_id: null },
      { id: '90000000-0000-4000-8000-000000000002', source_message_id: msgId, status: 'needs_input', plan_id: null },
      { id: '90000000-0000-4000-8000-000000000003', source_message_id: msgId, status: 'stopping', plan_id: null },
    ];
    const finishedNoRerun = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'after finish edit', expectedRevision: 3, clientId: 'edit-op-finished-1', rerunIfActive: true,
    });
    expect(finishedNoRerun).toEqual({ ok: true, revision: 4 });
    expect(continueCalls).toHaveLength(2);

    serverExecutions = [{ id: execution.id, source_message_id: msgId, status: 'running', plan_id: null }];
    continueErrorMode = 'plan_open';
    const planBlocked = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'plan blocked edit', expectedRevision: 4, clientId: 'edit-op-plan-1', rerunIfActive: true,
    });
    expect(planBlocked).toEqual({ ok: true, revision: 5, rerun: 'blocked_by_plan' });
    expect(continueCalls).toHaveLength(3);

    continueErrorMode = 'rate_limited';
    const rateLimited = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'rate limited edit', expectedRevision: 5, clientId: 'edit-op-rate-1', rerunIfActive: true,
    });
    expect(rateLimited).toEqual({ ok: true, revision: 6, rerun: 'stop_timeout' });
    expect(continueCalls).toHaveLength(4);
    continueErrorMode = 'normal';
    serverExecutions = [];

    forcePatchConflict = true;
    const raceConflict = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'race edit', expectedRevision: 6, clientId: 'edit-op-race-1',
    });
    expect(raceConflict).toEqual({
      ok: false,
      errorCode: 'REVISION_CONFLICT',
      latestRevision: 3,
      latestText: 'concurrent edit',
    });

    const notAuthor = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: otherMsgId, text: 'hack', expectedRevision: 1, clientId: 'edit-op-other-1',
    });
    expect(notAuthor).toEqual({ ok: false, errorCode: 'AUTHOR_REQUIRED' });

    storedMessage = { ...storedMessage, deleted: true };
    const deleted = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'after delete', expectedRevision: 3, clientId: 'edit-op-del-1',
    });
    expect(deleted).toEqual({ ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true });
  });

  it('checks server executions when rerunIfActive is omitted and cancels waiting reruns on stop or newer edit', async () => {
    arrange();
    const msgId = '20000000-0000-4000-8000-000000000077';
    let storedMessage = {
      id: msgId,
      seq: '10',
      authorId: selfId,
      author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text: 'v1' }],
      createdAt: '2026-10-03T00:00:00Z',
      deleted: false,
      threadRootId: null,
      revision: 1,
      origin: 'user',
    };
    const continueCalls: string[] = [];
    let continueMode: 'ok' | 'active' = 'ok';
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === `/conversations/${roomId}/executions` && method === 'GET') {
        return { body: [{ id: execution.id, source_message_id: msgId, status: 'running', plan_id: null }] };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'GET') {
        return { body: storedMessage };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'PATCH') {
        storedMessage = { ...storedMessage, revision: storedMessage.revision + 1, content: (body as { content: typeof storedMessage.content }).content };
        return { body: { id: msgId, revision: storedMessage.revision } };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}/continue` && method === 'POST') {
        continueCalls.push((body as { operationId: string }).operationId);
        if (continueMode === 'active') return { status: 409, body: { error: { code: 'DISCUSSION_ACTIVE' } } };
        return { body: { round: 2 } };
      }
      if (route === `/conversations/${roomId}/plans` && method === 'GET') {
        return { body: [] };
      }
      if (route === `/conversations/${roomId}/executions/${execution.id}/control` && method === 'POST') {
        return { body: { ok: true } };
      }
      return base(route, method, body);
    });

    const implicitRerun = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v2', expectedRevision: 1, clientId: 'edit-implicit-rerun-1',
    });
    expect(implicitRerun).toEqual({ ok: true, revision: 2, rerun: 'restarted' });
    expect(continueCalls).toHaveLength(1);

    continueMode = 'active';
    const waitingForStop = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v3', expectedRevision: 2, clientId: 'edit-stop-cancel-1',
    });
    await vi.waitFor(() => expect(continueCalls).toHaveLength(2));
    await service.stopRound!(roomId);
    expect(await waitingForStop).toEqual({ ok: true, revision: 3, rerun: 'skipped' });
    expect(continueCalls).toHaveLength(2);

    const firstWaiting = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v4', expectedRevision: 3, clientId: 'edit-superseded-1',
    });
    await vi.waitFor(() => expect(continueCalls).toHaveLength(3));
    continueMode = 'ok';
    const secondEdit = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v5', expectedRevision: 4, clientId: 'edit-superseded-2',
    });
    expect(secondEdit).toEqual({ ok: true, revision: 5, rerun: 'restarted' });
    expect(await firstWaiting).toEqual({ ok: true, revision: 4, rerun: 'skipped' });
    expect(continueCalls).toHaveLength(4);
  });

  it('preserves newer cached reactions when merging a delayed edit result', async () => {
    const historyStates = new Map<string, unknown>();
    deps.chatHistoryStore = () => ({
      read: async (key: string) => historyStates.get(key) as never,
      write: async (key: string, value: unknown) => {
        if (value === null) historyStates.delete(key);
        else historyStates.set(key, structuredClone(value));
      },
    });
    service.dispose();
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService, deps);

    const msgId = '20000000-0000-4000-8000-000000000083';
    let storedMessage: {
      id: string;
      seq: string;
      authorId: string;
      author: { kind: string; name: string };
      content: Array<{ type: string; text: string }>;
      createdAt: string;
      deleted: boolean;
      threadRootId: string | null;
      revision: number;
      origin: string;
      reactions: Array<{ emoji: string; count: number; me: boolean }>;
    } = {
      id: msgId,
      seq: '10',
      authorId: selfId,
      author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text: 'v1 original' }],
      createdAt: '2026-10-03T00:00:00Z',
      deleted: false,
      threadRootId: null,
      revision: 1,
      origin: 'user',
      reactions: [],
    };
    let releasePatch: (() => void) | null = null;
    let holdNextGet = false;
    let releaseGet: (() => void) | null = null;
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === `/conversations/${roomId}/snapshot` && method === 'GET') {
        return {
          body: {
            room: room(roomId),
            members: [{ id: selfId, kind: 'human', name: 'Me', state: 'joined', role: 'owner' }],
            messages: [storedMessage],
            cursor: '10',
          },
        };
      }
      if (route.startsWith(`/conversations/${roomId}/changes`) && method === 'GET') {
        return { body: { cursor: '11', changes: [] } };
      }
      if (route.startsWith(`/conversations/${roomId}/messages?`) && method === 'GET') {
        return { body: [storedMessage] };
      }
      if (route === `/conversations/${roomId}/executions` && method === 'GET') {
        return { body: [] };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'GET') {
        if (holdNextGet) {
          holdNextGet = false;
          const staleSnap = { ...storedMessage, reactions: [] };
          return new Promise<{ body: typeof storedMessage }>((resolve) => {
            releaseGet = () => resolve({ body: staleSnap });
          }) as unknown as { status?: number; body?: unknown };
        }
        return { body: storedMessage };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'PATCH') {
        const nextContent = (body as { content: typeof storedMessage.content }).content;
        storedMessage = { ...storedMessage, revision: storedMessage.revision + 1, content: nextContent };
        const rev = storedMessage.revision;
        return new Promise<{ body: { id: string; revision: number } }>((resolve) => {
          releasePatch = () => resolve({ body: { id: msgId, revision: rev } });
        }) as unknown as { status?: number; body?: unknown };
      }
      return base(route, method, body);
    });

    const initial = await service.getGroup(roomId);
    expect(initial.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets.at(-1)!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    socket.emit('open');
    await vi.advanceTimersByTimeAsync(0);

    const editPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v2 keeps reaction', expectedRevision: 1, clientId: 'edit-reaction-preserve-1',
    });
    await vi.waitFor(() => expect(releasePatch).not.toBeNull());

    const reactionUpdate = {
      ...storedMessage,
      revision: 1,
      content: [{ type: 'text', text: 'v1 original' }],
      reactions: [{ emoji: '👍', count: 1, me: false }],
    };
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `conversation:${roomId}`,
      cursor: '11',
      changes: [{ type: 'reaction.changed', entityId: msgId, data: { message: reactionUpdate } }],
    }));
    await vi.advanceTimersByTimeAsync(0);

    releasePatch!();
    const edited = await editPromise;
    expect(edited).toEqual({ ok: true, revision: 2 });

    const persisted = historyStates.get(roomId) as { messages: Record<string, typeof storedMessage> } | undefined;
    expect(persisted?.messages[msgId]).toMatchObject({
      id: msgId,
      revision: 2,
      content: [{ type: 'text', text: 'v2 keeps reaction' }],
      reactions: [{ emoji: '👍', count: 1, me: false }],
    });

    holdNextGet = true;
    releaseGet = null;
    const conflictPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'stale draft', expectedRevision: 1, clientId: 'edit-reaction-conflict-1',
    });
    await vi.waitFor(() => expect(releaseGet).not.toBeNull());
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `conversation:${roomId}`,
      cursor: '12',
      changes: [{
        type: 'reaction.changed',
        entityId: msgId,
        data: {
          message: {
            ...storedMessage,
            revision: 2,
            reactions: [{ emoji: '🔥', count: 1, me: false }],
          },
        },
      }],
    }));
    await vi.advanceTimersByTimeAsync(0);
    releaseGet!();
    const conflictResult = await conflictPromise;
    expect(conflictResult).toEqual({
      ok: false,
      errorCode: 'REVISION_CONFLICT',
      latestRevision: 2,
      latestText: 'v2 keeps reaction',
    });
    const persistedAfterConflict = historyStates.get(roomId) as { messages: Record<string, typeof storedMessage> } | undefined;
    expect(persistedAfterConflict?.messages[msgId]?.reactions).toEqual([{ emoji: '🔥', count: 1, me: false }]);
  });

  it('confirms server execution status instead of trusting a retained local running entry stopped remotely', async () => {
    arrange();
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    const roomId = execution.conversation_id;
    const msgId = execution.source_message_id;
    let storedMessage = {
      id: msgId,
      seq: '10',
      authorId: selfId,
      author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text: 'v1' }],
      createdAt: '2026-10-03T00:00:00Z',
      deleted: false,
      threadRootId: null,
      revision: 1,
      origin: 'user',
    };
    const continueCalls: string[] = [];
    const base = fixture.handle.getMockImplementation()!;
    vi.mocked(deps.dispatch).mockImplementationOnce(async () => new Promise(() => {}));
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === `/conversations/${roomId}/executions` && method === 'GET') {
        return { body: [{ id: execution.id, source_message_id: msgId, status: 'stopping', plan_id: null }] };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'GET') {
        return { body: storedMessage };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'PATCH') {
        storedMessage = { ...storedMessage, revision: storedMessage.revision + 1, content: (body as { content: typeof storedMessage.content }).content };
        return { body: { id: msgId, revision: storedMessage.revision } };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}/continue` && method === 'POST') {
        continueCalls.push(route);
        return { body: { round: 2 } };
      }
      return base(route, method, body);
    });

    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.dispatch).toHaveBeenCalledOnce();
    const edited = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v2 after remote stop', expectedRevision: 1, clientId: 'edit-remote-stopped-1',
    });
    expect(edited).toEqual({ ok: true, revision: 2 });
    expect(continueCalls).toHaveLength(0);
  });

  it('retries dispatch when interrupted by lock-wait SessionRestartInProgressError', async () => {
    arrange();
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    let dispatchAttempts = 0;
    vi.mocked(deps.dispatch).mockImplementation(async (input) => {
      dispatchAttempts += 1;
      if (dispatchAttempts === 1) {
        throw new Error('Session restart is in progress');
      }
      await input.onAccepted?.();
      return { ok: true as const, targetSessionId: input.targetSessionId, wakeKind: 'group' };
    });
    await vi.advanceTimersByTimeAsync(2500);
    expect(dispatchAttempts).toBeGreaterThanOrEqual(2);
  });

  it('coalesces concurrent listGroups requests per authority while isolating read-only and writable calls', async () => {
    arrange();
    let releaseRooms: (() => void) | null = null;
    let roomListCalls = 0;
    let snapshotCalls = 0;
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/conversations' || route.startsWith('/conversations?')) {
        roomListCalls += 1;
        if (roomListCalls === 1) {
          return new Promise((resolve) => {
            releaseRooms = () => resolve({ body: [room(roomId)] });
          }) as unknown as { status?: number; body?: unknown };
        }
        return { body: [room(roomId)] };
      }
      if (route.endsWith('/snapshot')) snapshotCalls += 1;
      return base(route, method, body);
    });

    const readOnlyAuthority = { assertReadable() {}, assertWritable() { throw new Error('write held'); } };
    const first = service.listGroups();
    const second = service.listGroups();
    const readOnly = withChatRoomAuthority(readOnlyAuthority, undefined, () => service.listGroups());

    await vi.waitFor(() => expect(releaseRooms).not.toBeNull());
    releaseRooms!();
    const [r1, r2, r3] = await Promise.all([first, second, readOnly]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    expect(roomListCalls).toBe(2);
    expect(snapshotCalls).toBe(2);
  });

});
