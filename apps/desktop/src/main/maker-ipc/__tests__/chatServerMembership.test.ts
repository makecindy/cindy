import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ download: vi.fn(), forgetRoom: vi.fn(), packaged: true, urls: [] as string[], wsUrls: [] as string[], exists: vi.fn(), config: '', handle: vi.fn(), profiles: [] as unknown[], sockets: [] as import('ws').WebSocket[] }));
vi.mock('../../authManager.js', () => ({ getAccessToken: () => 'isolated-test-token', refresh: vi.fn(async () => true) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://chat.cindy.app' }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: vi.fn(async () => []), download: fixture.download }) }));
vi.mock('../chatServerWorkspaces.js', () => ({ chatServerWorkspaces: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatInviteShares.js', () => ({ chatInviteShareBase: () => 'https://share.example',
  createChatInviteShare: async () => 'https://share.example/chat-invite/test', notifyChatInviteRevoked: vi.fn(), resolveChatInviteShare: vi.fn() }));
vi.mock('../chatLocalHistory.js', () => ({ chatLocalHistory: () => ({ canDisplay: () => false, read: () => null, save: vi.fn(), forget: vi.fn(), flush: vi.fn(), dispose: vi.fn() }) }));
const forgetThreadIndex = vi.hoisted(() => vi.fn());
vi.mock('../chatThreadIndexCache.js', async importOriginal => ({
  ...await importOriginal<typeof import('../chatThreadIndexCache.js')>(),
  createChatThreadIndexCache: () => ({
    peek: () => undefined, load: async () => null, save: vi.fn(), forget: forgetThreadIndex, flush: vi.fn(), dispose: vi.fn(),
  }),
}));
vi.mock('../chatSendJournal.js', () => ({ chatSendJournal: () => ({ read: () => null, save: vi.fn(), confirm: vi.fn(), forgetRoom: fixture.forgetRoom }) }));
vi.mock('electron', () => ({ app: { get isPackaged() { return fixture.packaged; }, getPath: () => '/isolated' } }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      readFileSync: () => { throw Object.assign(new Error('No owner-local settings in fixture'), { code: 'ENOENT' }); },
      existsSync: () => false,
    },
    existsSync: fixture.exists, readFileSync: () => fixture.config || '{"baseUrl":"https://example.com","token":"test"}',
  };
});
vi.mock('../botGroupChatService.js', () => ({ readPersistedReplyText: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {
  select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve(fixture.profiles), { limit: async () => [{ id: 'existing-local-group' }] }) }) }),
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
} }) }));
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events');
  return { request: (url: string, options: { method: string }, callback: (response: unknown) => void) => {
    fixture.urls.push(String(url));
    const req = Object.assign(new EventEmitter(), {
      end: (data?: string) => {
        void Promise.resolve().then(() => fixture.handle(new URL(url).pathname.slice(3) + new URL(url).search, options.method, data ? JSON.parse(data) : undefined))
          .then(result => {
            const response = Object.assign(new EventEmitter(), { statusCode: result?.status ?? 200 });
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
    constructor(url: URL) { super(); fixture.wsUrls.push(String(url)); fixture.sockets.push(this as unknown as import('ws').WebSocket); }
    close() { this.emit('close'); }
  } };
});
import { withChatServer } from '../chatServer.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';

describe('Chat Server membership notices', () => {
  const roomId = '10000000-0000-4000-8000-000000000001';
  const memberId = '20000000-0000-4000-8000-000000000001';
  const selfId = '30000000-0000-4000-8000-000000000001';
  const joined = () => ({ id: '40000000-0000-4000-8000-000000000001', seq: '12', origin: 'system',
    authorId: memberId, author: { kind: 'human', name: 'Current profile name' },
    content: [{ type: 'card', namespace: 'cindy.membership', schemaRevision: 1,
      fallback: 'Taylor joined the group', data: { type: 'member.joined', actorId: memberId, displayName: 'Taylor' } }],
    threadRootId: null, deleted: false, createdAt: '2026-10-08T00:00:00Z' });
  let messages: ReturnType<typeof joined>[];
  let service: BotGroupChatService;
  const dispatch = vi.fn();
  const changed = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    fixture.packaged = true; fixture.profiles = []; fixture.sockets = []; fixture.urls = [];
    messages = [joined()];
    fixture.handle.mockImplementation(route => {
      if (route === '/me') return { body: { actor: { id: selfId } } };
      if (route === '/conversations?limit=100') return { body: [{ id: roomId, kind: 'group', state: 'joined' }] };
      if (route === '/executions/claim') return { body: { execution: null } };
      if (route.endsWith('/snapshot')) return { body: {
        room: { id: roomId, kind: 'group', name: 'Group', response_mode: 'all', speaking_mode: 'auto',
          created_at: '2026-10-08T00:00:00Z', updated_at: '2026-10-08T00:00:00Z' },
        members: [{ id: memberId, kind: 'human', name: 'Renamed after joining', state: 'left', ownerActorId: memberId, ownerName: '' }],
        messages, cursor: '12',
      } };
      if (route.includes('/messages?')) return { body: messages };
      return { body: [] };
    });
    service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService,
      { dispatch, onChanged: changed } as unknown as BotGroupChatServiceDeps);
  });
  afterEach(() => { service.dispose(); vi.useRealTimers(); vi.clearAllMocks(); });

  it('records the displayed main message using its exact server position and reflects another device read', async () => {
    const seq = '9007199254740993';
    messages = [{ ...joined(), origin: 'human', seq, content: [{ type: 'text', text: '**Hello** [team](https://example.com)' }] } as unknown as ReturnType<typeof joined>];
    let readSeq = '0';
    const original = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.endsWith('/read')) { readSeq = body.readSeq; return { body: { readSeq } }; }
      const response = original(route, method, body);
      if (route.endsWith('/snapshot')) response.body.reads = [{ thread_key: 'main', read_seq: readSeq }];
      return response;
    });
    const before = await service.getGroup(roomId);
    expect(before.ok && before.group.serverUnread).toEqual({ count: 1, mentioned: false });
    expect(before.ok && before.group.lastMessage).toMatchObject({ messageId: messages[0]!.id, threadRootId: null, preview: 'Hello team' });
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'read', messageId: messages[0]!.id } })).toEqual({ ok: true });
    expect(fixture.handle).toHaveBeenCalledWith(`/conversations/${roomId}/read`, 'POST', { operationId: `read-main:${roomId}:${seq}`, readSeq: seq });
    const after = await service.getGroup(roomId);
    expect(after.ok && after.group.serverUnread).toEqual({ count: 0, mentioned: false });
  });

  it('keys a main read by group as well as position, so the same position in two groups does not collide', async () => {
    const other = '10000000-0000-4000-8000-000000000002';
    const post = (id: string) => ({ ...joined(), id: `40000000-0000-4000-8000-00000000000${id.slice(-1)}`, origin: 'human', seq: '5' });
    const bodies: Record<string, ReturnType<typeof post>> = { [roomId]: post(roomId), [other]: post(other) };
    const original = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/conversations?limit=100') return { body: [{ id: roomId, kind: 'group', state: 'joined' }, { id: other, kind: 'group', state: 'joined' }] };
      const room = /^\/conversations\/([^/?]+)/.exec(route)?.[1];
      if (room && bodies[room]) {
        if (route.endsWith('/read')) return { body: { readSeq: body.readSeq } };
        if (route.endsWith('/snapshot')) return { body: { ...original(route, method, body).body, room: { ...original(route, method, body).body.room, id: room },
          reads: [{ thread_key: 'main', read_seq: '0' }], messages: [bodies[room]] } };
        if (route.includes('/messages?')) return { body: [bodies[room]] };
      }
      return original(route, method, body);
    });
    for (const room of [roomId, other]) {
      expect(await service.chatServer!.manage({ groupId: room, action: { type: 'read', messageId: bodies[room]!.id } })).toEqual({ ok: true });
    }
    await vi.waitFor(() => {
      const operations = fixture.handle.mock.calls.filter(([route]) => String(route).endsWith('/read')).map(([, , body]) => body.operationId);
      expect(operations).toEqual([`read-main:${roomId}:5`, `read-main:${other}:5`]);
    });
  });

  it('reads a persisted join into the main timeline without putting it in the sidebar', async () => {
    const result = await service.getGroup(roomId);
    expect(result.ok && result.group.messages).toEqual([expect.objectContaining({
      id: joined().id, sequence: 12, kind: 'notice', authorKind: 'system', noticeCode: 'member-joined',
      authorName: 'Taylor', authorBotId: null, isSelf: false, threadRootId: null, planId: null,
    })]);
    expect(result.ok && result.group.lastMessage).toBeNull();
    expect(result.ok && result.group.round.canContinue).toBe(false);
    expect(result.ok && result.group.lastReplyAt).toBe(0);
  });

  it('preserves an incoming reply timestamp behind a later admission event', async () => {
    const replyAt = '2026-10-07T23:59:00Z';
    messages = [joined(), { ...joined(), id: '40000000-0000-4000-8000-000000000002',
      seq: '11', origin: 'user', createdAt: replyAt }];
    const result = await service.getGroup(roomId);
    expect(result.ok && result.group.lastReplyAt).toBe(Date.parse(replyAt));
  });

  it('quotes the newest main-chat message for the sidebar, never a join notice, topic reply or deleted message, in any array order', async () => {
    const spoken = { ...joined(), id: '40000000-0000-4000-8000-000000000009', seq: '11',
      origin: 'user', threadRootId: null, createdAt: '2026-10-08T00:00:00Z',
      content: [{ type: 'text', text: 'Main chat speech' }] } as unknown as ReturnType<typeof joined>;
    const topic = { ...joined(), id: '40000000-0000-4000-8000-000000000002', seq: '9007199254740993',
      origin: 'user', threadRootId: spoken.id, createdAt: '2026-10-09T00:00:00Z',
      content: [{ type: 'text', text: 'Latest topic reply' }] } as unknown as ReturnType<typeof joined>;
    messages = [joined(), spoken, { ...spoken, seq: '9007199254740994', deleted: true }, topic];
    const result = await service.getGroup(roomId);
    expect(result.ok && result.group.lastMessage).toMatchObject({ messageId: spoken.id, threadRootId: null, preview: 'Main chat speech' });
  });

  it('finds the last spoken message behind a full page of joins in the sidebar and open group', async () => {
    const spoken = { ...joined(), id: '40000000-0000-4000-8000-000000000009', seq: '11',
      origin: 'user', threadRootId: null, createdAt: '2026-10-08T00:00:00Z',
      content: [{ type: 'text', text: 'Earlier main chat' }] } as unknown as ReturnType<typeof joined>;
    const reply = { ...joined(), id: '40000000-0000-4000-8000-000000000002', seq: '9007199254740993', origin: 'user',
      threadRootId: spoken.id, createdAt: '2026-10-09T00:00:00Z', content: [{ type: 'text', text: 'Busy topic reply' }] } as unknown as ReturnType<typeof joined>;
    const joins = Array.from({ length: 100 }, (_, i) => ({
      ...joined(), id: `40000000-0000-4000-8000-${String(112 - i).padStart(12, '0')}`, seq: String(112 - i),
    }));
    messages = [reply, ...joins.slice(0, 99)];
    const original = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => {
      if (route.endsWith('/messages?limit=100')) return { body: joins };
      if (route.endsWith('/messages?limit=20')) return { body: joins.slice(0, 20) };
      const before = /[?&]before=(\d+)/.exec(route)?.[1];
      if (route.includes('/messages?limit=20&before=') && before) {
        return { body: [...joins, spoken].filter(message => Number(message.seq) < Number(before)).slice(0, 20) };
      }
      return original(route, ...args);
    });
    const sidebar = await service.listGroups();
    const expected = { messageId: spoken.id, threadRootId: null, preview: 'Earlier main chat' };
    expect(sidebar.ok && sidebar.groups[0]?.lastMessage).toMatchObject(expected);
    const result = await service.getGroup(roomId);
    expect(result.ok && result.group.lastMessage).toMatchObject(expected);
  });

  it('keeps separate admissions for the same member after leaving and rejoining', async () => {
    messages = [{ ...joined(), id: '40000000-0000-4000-8000-000000000002', seq: '20' }, joined()];
    const result = await service.getGroup(roomId);
    expect(result.ok && result.group.messages.map(m => [m.sequence, m.authorName])).toEqual([[12, 'Taylor'], [20, 'Taylor']]);
  });

  it.each(['user', 'bot', 'integration', 'import'])('does not trust a membership card from %s', async origin => {
    messages = [{ ...joined(), origin, authorId: memberId, author: { kind: 'human', name: 'Taylor' } }];
    const result = await service.getGroup(roomId);
    expect(result.ok && result.group.messages[0]).toMatchObject({ kind: 'message', noticeCode: null, authorKind: 'user' });
  });

  it.each(['unknown-version', 'invalid-subject', 'unknown-event', 'deleted'])('uses the system fallback for %s', async change => {
    const message = joined();
    if (change === 'unknown-version') message.content[0]!.schemaRevision = 2;
    if (change === 'invalid-subject') message.content[0]!.data.actorId = 'invalid';
    if (change === 'unknown-event') message.content[0]!.data.type = 'member.left';
    if (change === 'deleted') message.deleted = true;
    messages = [message];
    const result = await service.getGroup(roomId);
    expect(result.ok && result.group.messages[0]).toMatchObject({ kind: 'notice', authorKind: 'system', noticeCode: null });
  });

  it('re-reads the same persisted record after duplicate changes and reconnect without sending or dispatching', async () => {
    await service.getGroup(roomId);
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    for (const event of [{ type: 'ready' }, { type: 'changes', scope: `conversation:${roomId}`, cursor: '12',
      changes: [{ type: 'message.system.created', entityId: joined().id }] }]) {
      socket.emit('message', JSON.stringify(event));
      socket.emit('message', JSON.stringify(event));
      const result = await service.getGroup(roomId);
      expect(result.ok && result.group.messages.map(m => m.id)).toEqual([joined().id]);
    }
    await vi.advanceTimersByTimeAsync(150);
    expect(changed).toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(fixture.handle.mock.calls.some(([route, method]) => method === 'POST' && route.includes('/messages'))).toBe(false);
  });

  it('shows a live peer join inside the cached timeline without putting it in the sidebar', async () => {
    service.dispose();
    const disk = new Map<string, unknown>();
    const spoken = {
      id: '40000000-0000-4000-8000-000000000009', seq: '11', origin: 'user',
      authorId: selfId, author: { kind: 'human', name: 'Self' },
      content: [{ type: 'text', text: 'Welcome everyone' }],
      threadRootId: null, deleted: false, createdAt: '2026-10-08T00:00:00Z',
    };
    const joinedEvent = { ...joined(), seq: '12', createdAt: '2026-10-08T00:01:00Z' };
    let cursor = '11';
    let members = [{ id: selfId, kind: 'human', name: 'Self', state: 'joined', ownerActorId: selfId, ownerName: '' }];
    let currentMessages: unknown[] = [spoken];
    fixture.handle.mockImplementation(route => {
      if (route === '/me') return { body: { actor: { id: selfId } } };
      if (route === '/conversations?limit=100') return { body: [{ id: roomId, kind: 'group', state: 'joined' }] };
      if (route === '/executions/claim') return { body: { execution: null } };
      if (route.startsWith('/changes?')) return { body: { cursor, changes: [], hasMore: false } };
      if (route.endsWith('/snapshot')) return {
        body: {
          room: {
            id: roomId, kind: 'group', name: 'Group', response_mode: 'all', speaking_mode: 'auto',
            created_at: '2026-10-08T00:00:00Z', updated_at: '2026-10-08T00:00:00Z',
          },
          members, messages: currentMessages, cursor,
        },
      };
      if (route.includes('/messages?')) return { body: currentMessages };
      return { body: [] };
    });
    service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
      dispatch,
      onChanged: changed,
      chatHistoryStore: () => ({
        read: async (room: string) => structuredClone(disk.get(room)) as never,
        write: async (room: string, state: unknown) => { if (state) disk.set(room, structuredClone(state)); else disk.delete(room); },
      }),
    } as unknown as BotGroupChatServiceDeps);

    const before = await service.getGroup(roomId);
    expect(before.ok && before.group.messages.map(m => m.id)).toEqual([spoken.id]);
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(50);

    cursor = '12';
    members = [...members, { id: memberId, kind: 'human', name: 'Taylor', state: 'joined', ownerActorId: memberId, ownerName: '' }];
    currentMessages = [joinedEvent, spoken];
    changed.mockClear();
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `conversation:${roomId}`,
      cursor: '12',
      changes: [
        { type: 'membership.changed', entityId: memberId, data: { state: 'joined' } },
        { type: 'message.system.created', entityId: joinedEvent.id, data: { origin: 'system', threadRootId: null, message: joinedEvent } },
      ],
    }));
    await vi.waitFor(() => {
      expect(changed).toHaveBeenCalledWith(expect.objectContaining({
        groupId: roomId,
        change: 'messages',
        messages: [expect.objectContaining({ id: joinedEvent.id, noticeCode: 'member-joined', authorName: 'Taylor' })],
      }), undefined);
    });
    const after = await service.getGroup(roomId);
    expect(after.ok && after.group.messages.map(m => [m.id, m.noticeCode])).toEqual([
      [spoken.id, null],
      [joinedEvent.id, 'member-joined'],
    ]);
    expect(after.ok && after.group.lastMessage).toMatchObject({ messageId: spoken.id, preview: 'Welcome everyone' });
  });

  it('restores a hidden joined group through the desktop service and reopens it', async () => {
    lifecycle();
    const original = fixture.handle.getMockImplementation()!;
    let hidden = true;
    let revision = 1;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.startsWith('/conversation-list-state?')) return { body: [{ conversationId: roomId, hidden, revision }] };
      if (route === '/conversations?limit=100&includeHidden=true') return {
        body: [{ id: roomId, name: 'Group', kind: 'group', state: 'joined', archived: false, list_hidden: hidden, list_revision: revision }],
      };
      if (route === '/conversations/' + roomId + '/list-state') {
        hidden = body.hidden;
        return { body: { conversationId: roomId, hidden, revision: ++revision } };
      }
      return original(route, method, body);
    });
    expect(await service.listGroups()).toEqual({ ok: true, groups: [] });
    expect(await service.chatServer!.hiddenGroups!({ type: 'list' })).toMatchObject({
      ok: true, groups: [{ id: roomId, name: 'Group', revision: 1 }],
    });
    expect(await service.chatServer!.hiddenGroups!({ type: 'restore', id: roomId, revision: 1 })).toMatchObject({ ok: true });
    expect(fixture.handle).toHaveBeenCalledWith('/conversations/' + roomId + '/list-state', 'POST', {
      operationId: expect.any(String), hidden: false, expectedRevision: 1,
    });
    expect((await service.getGroup(roomId)).ok).toBe(true);
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ change: 'list', listState: { conversationId: roomId, hidden: false, revision: 2 } }), undefined);
  });

  it('resyncs personal state and resumes actor events at the reset head', async () => {
    lifecycle();
    let states: unknown[] = [];
    const handle = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => route.startsWith('/conversation-list-state?') ? { body: states } : handle(route, ...args));
    await service.listGroups();
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(0);
    states = [{ conversationId: roomId, hidden: true, revision: 1 }];
    socket.emit('message', JSON.stringify({ type: 'scope_error', scope: `actor:${selfId}`, error: { code: 'RESET_REQUIRED', details: { head: '42' } } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${selfId}`, after: '42' }));
    expect(await service.listGroups()).toMatchObject({ ok: true, groups: [] });
    expect(changed.mock.calls.map(([payload]) => payload)).toContainEqual(expect.objectContaining({ groupId: roomId, change: 'list', listState: expect.objectContaining({ hidden: true }) }));
    socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '43', changes: [
      { type: 'conversation.list.changed', data: { conversationId: roomId, hidden: false, revision: 2 } },
    ] }));
    expect((await service.getGroup(roomId)).ok).toBe(true);
  });

  it('never continues a discussion from an admission event', async () => {
    expect((await service.continueRound(roomId)).ok).toBe(false);
    expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/continue'))).toBe(false);
  });
  function lifecycle(options: { supported?: boolean; kind?: string; role?: string; ownedBot?: boolean; failHide?: boolean; left?: boolean; dissolvedAt?: string } = {}) {
    const previous = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/me') return { body: { actor: { id: selfId }, ...(options.supported === false ? {} : { capabilities: { groupLifecycleVersion: 1, conversationListStateVersion: 1 } }) } };
      if (route.startsWith('/conversation-list-state?')) return { body: [] };
      if (route.endsWith('/list-state')) return options.failHide ? { status: 409, body: { error: { code: 'REVISION_CONFLICT' } } }
        : { body: { conversationId: roomId, hidden: true, revision: 1 } };
      if (route.endsWith('/dissolve')) return { body: { revision: 2, dissolvedAt: '2026-10-15T00:00:00Z', dissolvedBy: selfId } };
      if (route.endsWith('/snapshot')) {
        if (options.left) return { status: 403, body: { error: { code: 'NOT_MEMBER' } } };
        const result = previous(route, method, body);
        result.body.room = { ...result.body.room, kind: options.kind ?? 'group', revision: 1, archived: false, dissolved_at: options.dissolvedAt ?? null };
        result.body.members = [{ id: options.ownedBot ? memberId : selfId, kind: options.ownedBot ? 'bot' : 'human', name: 'Fixture',
          ownerActorId: selfId, state: 'joined', role: options.role ?? 'owner' }];
        return result;
      }
      return previous(route, method, body);
    });
  }
  it('projects dissolved lifecycle and reaction versions together without enabling invitations', async () => {
    const dissolvedAt = '2026-10-15T00:00:00Z';
    lifecycle({ dissolvedAt });
    expect(await service.getGroup(roomId)).toMatchObject({ ok: true, group: {
      archived: false, dissolvedAt, supportsGroupLeave: true, supportsDissolve: true, supportsListRemoval: true,
      canInvite: false, reactionRevision: expect.any(Number), reactionRevisions: {},
    } });
  });
  it.each([false, true])('uses the current member invitation setting (%s) for the entry and link request', async enabled => {
    lifecycle({ role: 'member' });
    const previous = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) => {
      if (route === '/me') return { body: { actor: { id: selfId }, capabilities: { groupMemberInvites: 1 } } };
      if (route.endsWith('/invite-links')) return { body: { token: 'a'.repeat(43), expiresAt: null, reusable: true } };
      const response = previous(route, ...args);
      if (route.endsWith('/snapshot')) response.body.room.allow_member_invites = enabled;
      return response;
    });
    expect(await service.getGroup(roomId)).toMatchObject({ ok: true, group: { canInvite: enabled, supportsMemberInvites: true, allowMemberInvites: enabled } });
    expect(await service.chatServer!.createInvite({ groupId: roomId, clientId: 'member-invite-test' })).toMatchObject(enabled
      ? { ok: true, link: 'https://share.example/chat-invite/test' } : { ok: false, errorCode: 'ROLE_REQUIRED' });
    expect(fixture.handle.mock.calls.some(([route, method]) => route.endsWith('/invite-links') && method === 'POST')).toBe(enabled);
  });
  it('never substitutes archive or delete on an old server', async () => {
    lifecycle({ supported: false });
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'dissolve', expectedRevision: 1 } })).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_UNAVAILABLE' });
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'hide' } })).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_UNAVAILABLE' });
    expect(fixture.handle.mock.calls.some(([route, method]) => method === 'PATCH' || route.endsWith('/dissolve') || route.endsWith('/list-state'))).toBe(false);
  });
  it.each([false, true])('dissolves only a current owned owner (companion=%s), with the edited revision', async ownedBot => {
    lifecycle({ ownedBot });
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'dissolve', expectedRevision: 1 } })).toMatchObject({ ok: true });
    expect(fixture.handle).toHaveBeenCalledWith(`/conversations/${roomId}/dissolve`, 'POST', expect.objectContaining({ expectedRevision: 1, operationId: expect.any(String) }));
    expect(fixture.handle.mock.calls.some(([, method]) => method === 'PATCH')).toBe(false);
  });
  it.each([{ kind: 'direct', code: 'CONVERSATION_NOT_FOUND' }, { role: 'admin', code: 'OWNER_REQUIRED' }, { role: 'member', code: 'OWNER_REQUIRED' }])('refuses invalid dissolution %j', async ({ code, ...options }) => {
    lifecycle(options);
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'dissolve', expectedRevision: 1 } })).toMatchObject({ ok: false, errorCode: code });
    expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/dissolve'))).toBe(false);
  });
  it('removes personal history after leave without reading or deleting its forbidden snapshot', async () => {
    lifecycle({ left: true });
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'hide' } })).toMatchObject({ ok: true, listState: { conversationId: roomId, hidden: true, revision: 1 } });
    expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/snapshot'))).toBe(false);
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ groupId: roomId, change: 'list', listState: expect.objectContaining({ hidden: true }) }), undefined);
    expect(await service.listGroups()).toMatchObject({ ok: true, groups: [] });
  });
  it('keeps a failed personal removal visible and retryable', async () => {
    lifecycle({ failHide: true });
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'hide' } })).toMatchObject({ ok: false, errorCode: 'REVISION_CONFLICT' });
    expect(changed.mock.calls.some(([event]) => event.change === 'list')).toBe(false);
    expect((await service.getGroup(roomId)).ok).toBe(true);
  });
  it('auto-hides a dissolved group from the initiator list and tolerates secondary hide failure', async () => {
    lifecycle();
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'dissolve', expectedRevision: 1 } })).toMatchObject({
      ok: true,
      listState: { conversationId: roomId, hidden: true, revision: 1 },
    });
    expect(fixture.handle).toHaveBeenCalledWith(`/conversations/${roomId}/dissolve`, 'POST', expect.objectContaining({ expectedRevision: 1 }));
    expect(fixture.handle).toHaveBeenCalledWith(`/conversations/${roomId}/list-state`, 'POST', expect.objectContaining({ hidden: true }));
    expect(await service.listGroups()).toMatchObject({ ok: true, groups: [] });
  });
  it('uses atomic hideFromList on dissolve when server advertises groupDissolveHide', async () => {
    lifecycle();
    const previous = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/me') return {
        body: { actor: { id: selfId }, capabilities: { groupLifecycleVersion: 1, conversationListStateVersion: 1, groupDissolveHide: 1 } },
      };
      if (route.endsWith('/dissolve') && method === 'POST') {
        return {
          body: {
            revision: 2,
            dissolvedAt: '2026-10-15T00:00:00Z',
            dissolvedBy: selfId,
            listState: { conversationId: roomId, hidden: true, revision: 3 },
          },
        };
      }
      return previous(route, method, body);
    });
    expect(await service.chatServer!.manage({ groupId: roomId, action: { type: 'dissolve', expectedRevision: 1 } })).toMatchObject({
      ok: true,
      listState: { conversationId: roomId, hidden: true, revision: 3 },
    });
    expect(fixture.handle).toHaveBeenCalledWith(`/conversations/${roomId}/dissolve`, 'POST', expect.objectContaining({
      expectedRevision: 1,
      hideFromList: true,
    }));
    expect(fixture.handle.mock.calls.some(([route]) => route.endsWith('/list-state'))).toBe(false);
    expect(await service.listGroups()).toMatchObject({ ok: true, groups: [] });
  });
  it('transfers ownership and leaves in one step with serial fallback for older servers', async () => {
    lifecycle();
    const peerId = '55555555-5555-4555-8555-555555555555';
    const previous = fixture.handle.getMockImplementation()!;
    const steps: string[] = [];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.endsWith('/snapshot')) {
        const res = previous(route, method, body);
        res.body.members = [
          { id: selfId, kind: 'human', name: 'Me', ownerActorId: selfId, state: 'joined', role: 'owner' },
          { id: peerId, kind: 'human', name: 'Peer', ownerActorId: peerId, state: 'joined', role: 'admin' },
        ];
        return res;
      }
      if (route === `/conversations/${roomId}/transfer` && method === 'POST') {
        steps.push(`transfer:${(body as { actorId?: string }).actorId}`);
        return { body: {} };
      }
      if (route === `/conversations/${roomId}/members` && method === 'POST') {
        steps.push(`leave:${(body as { actorId?: string; action?: string }).actorId}:${(body as { action?: string }).action}`);
        return { body: {} };
      }
      return previous(route, method, body);
    });
    expect(await service.chatServer!.manage({
      groupId: roomId,
      action: { type: 'member', actorId: selfId, action: 'leave', transferToActorId: peerId },
    })).toMatchObject({ ok: true });
    expect(steps).toEqual([`transfer:${peerId}`, `leave:${selfId}:leave`]);
  });
  it('uses atomic transferOwnerTo on leave when server advertises groupOwnerTransferLeave', async () => {
    lifecycle();
    const peerId = '55555555-5555-4555-8555-555555555555';
    const previous = fixture.handle.getMockImplementation()!;
    const steps: string[] = [];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/me') return {
        body: { actor: { id: selfId }, capabilities: { groupLifecycleVersion: 1, conversationListStateVersion: 1, groupOwnerTransferLeave: 1 } },
      };
      if (route.endsWith('/snapshot')) {
        const res = previous(route, method, body);
        res.body.members = [
          { id: selfId, kind: 'human', name: 'Me', ownerActorId: selfId, state: 'joined', role: 'owner' },
          { id: peerId, kind: 'human', name: 'Peer', ownerActorId: peerId, state: 'joined', role: 'admin' },
        ];
        return res;
      }
      if (route === `/conversations/${roomId}/transfer` && method === 'POST') {
        steps.push('transfer');
        return { body: {} };
      }
      if (route === `/conversations/${roomId}/members` && method === 'POST') {
        const b = body as { actorId?: string; action?: string; transferOwnerTo?: string };
        steps.push(`atomic:${b.actorId}:${b.action}:${b.transferOwnerTo}`);
        return { body: { actorId: selfId, state: 'left', ownerId: peerId } };
      }
      return previous(route, method, body);
    });
    expect(await service.chatServer!.manage({
      groupId: roomId,
      action: { type: 'member', actorId: selfId, action: 'leave', transferToActorId: peerId },
    })).toMatchObject({ ok: true });
    expect(steps).toEqual([`atomic:${selfId}:leave:${peerId}`]);
  });
  it('reconciles detached rooms on reconnect and unsubscribes rooms left while offline', async () => {
    lifecycle();
    let remoteRooms: unknown[] = [{
      id: roomId, kind: 'group', name: 'Room', state: 'joined', archived: false, dissolved_at: null,
      response_mode: 'all', speaking_mode: 'auto', revision: 1, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
    }];
    const previous = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.startsWith('/conversations?')) return { body: remoteRooms };
      return previous(route, method, body);
    });
    await service.listGroups();
    await vi.advanceTimersByTimeAsync(2000);
    const socket = fixture.sockets[0]!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    remoteRooms = [];
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'unsubscribe', scope: `conversation:${roomId}` }));
  });
  describe('own membership events without an actor id', () => {
    const peerId = '30000000-0000-4000-8000-000000000002';
    const laneRooms = new Set<string>();
    const archiveGroupLanes = vi.fn(async (_roomId: string, isCurrent: () => boolean) => { if (isCurrent()) laneRooms.clear(); });
    let hidden: boolean;
    let member: boolean;
    let listGate: Promise<void> | undefined;
    const listReads = () => fixture.handle.mock.calls.filter(([route]) => String(route).startsWith('/conversations?')).length;
    const connect = async () => {
      lifecycle();
      laneRooms.clear();
      laneRooms.add(roomId);
      member = true;
      listGate = undefined;
      const previous = fixture.handle.getMockImplementation()!;
      fixture.handle.mockImplementation(async (route, method, body) => {
        if (route.startsWith('/conversation-list-state?')) return { body: hidden ? [{ conversationId: roomId, hidden, revision: 1 }] : [] };
        if (route.startsWith('/conversations?')) {
          const visible = member && (!hidden || route.includes('includeHidden=true'));
          await listGate;
          return { body: visible ? [{ id: roomId, kind: 'group', name: 'Room', state: 'joined', archived: false, dissolved_at: null,
            list_hidden: hidden, list_revision: 1, revision: 1 }] : [] };
        }
        return previous(route, method, body);
      });
      service.dispose();
      fixture.sockets = [];
      service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
        onChanged: changed, archiveGroupLanes, listActiveCloudGroupLaneRoomIds: async () => [...laneRooms],
      } as unknown as BotGroupChatServiceDeps);
      await service.listGroups();
      await vi.advanceTimersByTimeAsync(2000);
      const socket = fixture.sockets[0]!;
      Object.defineProperty(socket, 'readyState', { value: 1 });
      socket.emit('message', JSON.stringify({ type: 'ready' }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(archiveGroupLanes).not.toHaveBeenCalled();
      fixture.handle.mockClear();
      return socket;
    };
    const own = async (socket: import('ws').WebSocket, ...states: string[]) => {
      socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '20',
        changes: states.map(state => ({ type: 'membership.changed', actorId: peerId, entityId: roomId, data: { state } })) }));
      await vi.advanceTimersByTimeAsync(0);
    };
    const holdListReads = () => {
      const gate = Promise.withResolvers<void>();
      listGate = gate.promise;
      return async () => {
        listGate = undefined;
        gate.resolve();
        await vi.advanceTimersByTimeAsync(1000);
      };
    };

    it.each([{ states: ['left'] }, { states: ['banned'] }, { states: ['joined', 'left'] }])('archives the tasks of a hidden group after $states', async ({ states }) => {
      hidden = true;
      const socket = await connect();
      member = false;
      await own(socket, ...states);
      await vi.advanceTimersByTimeAsync(1000);
      expect(listReads()).toBe(1);
      expect(archiveGroupLanes).toHaveBeenCalledExactlyOnceWith(roomId, expect.any(Function));
      expect(laneRooms.size).toBe(0);
    });

    it.each([true, false])('keeps the tasks of a rejoined group when its older departure is replayed (hidden=%s)', async isHidden => {
      hidden = isHidden;
      const socket = await connect();
      await own(socket, 'left');
      await vi.advanceTimersByTimeAsync(1000);
      expect(listReads()).toBe(hidden ? 1 : 0);
      await own(socket, 'joined');
      await own(socket, 'left', 'joined');
      await vi.advanceTimersByTimeAsync(1000);
      expect(listReads()).toBe(hidden ? 1 : 0);
      expect(archiveGroupLanes).not.toHaveBeenCalled();
      expect(laneRooms.has(roomId)).toBe(true);
    });

    it('checks once more for departures received while an older list read is pending', async () => {
      hidden = true;
      const socket = await connect();
      const release = holdListReads();
      socket.emit('message', JSON.stringify({ type: 'ready' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(listReads()).toBe(1);
      member = false;
      await own(socket, 'joined');
      await own(socket, 'left');
      await own(socket, 'left');
      expect(listReads()).toBe(1);
      await release();
      expect(listReads()).toBe(2);
      expect(archiveGroupLanes).toHaveBeenCalledExactlyOnceWith(roomId, expect.any(Function));
    });

    it('keeps the group when it is rejoined while the departure check is pending', async () => {
      hidden = true;
      const socket = await connect();
      const release = holdListReads();
      member = false;
      await own(socket, 'left');
      expect(listReads()).toBe(1);
      member = true;
      await own(socket, 'joined');
      await release();
      expect(listReads()).toBe(1);
      expect(archiveGroupLanes).not.toHaveBeenCalled();
      expect(laneRooms.has(roomId)).toBe(true);
    });

    it('does not check the group list when another member leaves', async () => {
      hidden = false;
      const socket = await connect();
      socket.emit('message', JSON.stringify({ type: 'changes', scope: `conversation:${roomId}`, cursor: '13',
        changes: [{ type: 'membership.changed', actorId: peerId, entityId: peerId, data: { state: 'left', role: 'member' } }] }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'ack', scope: `conversation:${roomId}`, cursor: '13' }));
      expect(listReads()).toBe(0);
      expect(archiveGroupLanes).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])('preserves a room subscribed during a stale list read (tracked=%s)', async tracked => {
    lifecycle();
    const archiveGroupLanes = vi.fn(async () => {});
    service.dispose();
    service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
      listActiveCloudGroupLaneRoomIds: async () => tracked ? [roomId] : [],
      archiveGroupLanes,
    } as unknown as BotGroupChatServiceDeps);
    const listStarted = Promise.withResolvers<void>();
    const staleList = Promise.withResolvers<{ body: unknown[] }>();
    const previous = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.startsWith('/conversations?')) {
        listStarted.resolve();
        return staleList.promise;
      }
      return previous(route, method, body);
    });
    const listing = service.listGroups();
    try {
      await listStarted.promise;
      const group = await service.getGroup(roomId);
      expect(group.ok, group.ok ? undefined : group.message).toBe(true);
    } finally {
      listStarted.resolve();
      staleList.resolve({ body: [] });
      await listing;
    }
    expect(await listing).toMatchObject({ ok: true, groups: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(archiveGroupLanes).not.toHaveBeenCalled();
  });

  it('throttles safe diagnostics for listed cleanup failures without blocking later cleanup', async () => {
    service.dispose();
    const previous = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) =>
      route === '/conversations?limit=100' ? { body: [] } : previous(route, ...args));
    const warn = vi.fn();
    const archiveGroupLanes = vi.fn(async () => {});
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, {
      listActiveCloudGroupLaneRoomIds: async () => [roomId], archiveGroupLanes, log: { warn },
    } as unknown as BotGroupChatServiceDeps);
    const refreshWithFailure = async (error: unknown) => {
      fixture.forgetRoom.mockImplementationOnce(() => { throw error; });
      expect(await service.listGroups()).toEqual({ ok: true, groups: [] });
      await vi.advanceTimersByTimeAsync(0);
    };
    await refreshWithFailure(new DOMException('cancelled', 'AbortError'));
    await refreshWithFailure(new Error('OWNER_CHANGED'));
    expect(warn).not.toHaveBeenCalled();
    const invalid = new SyntaxError('private message content');
    await refreshWithFailure(invalid);
    await refreshWithFailure(invalid);
    await refreshWithFailure(Object.assign(new Error('private journal path'), { code: 'EACCES' }));
    await refreshWithFailure(new Error('PRIVATE_MESSAGE'));
    expect(warn.mock.calls).toEqual(['INVALID_JSON', 'EACCES', 'UNKNOWN'].map(code =>
      ['Chat group cleanup failed', { phase: 'list', code }]));
    vi.setSystemTime(Date.now() + 60_000);
    await refreshWithFailure(invalid);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(archiveGroupLanes).not.toHaveBeenCalled();
    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(archiveGroupLanes).toHaveBeenCalledWith(roomId, expect.any(Function));
  });

  it.each([true, false])('bounds cleanup across successive dissolved group lists and respects owner changes (current=%s)', async stillCurrent => {
    lifecycle();
    service.dispose();
    const rooms = Array.from({ length: 64 }, (_, index) => ({
      id: '10000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
      name: 'Group', state: 'joined', kind: 'group', archived: true,
      created_at: '2026-10-08T00:00:00Z', dissolved_at: '2026-10-15T00:00:00Z',
    }));
    const previous = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, ...args) =>
      route === '/conversations?limit=100' ? { body: rooms } : previous(route, ...args));
    const gate = Promise.withResolvers<void>();
    const finishArchives = Promise.withResolvers<void>();
    const reads: string[] = [];
    const cleared: string[] = [];
    const archived: string[] = [];
    let current = true;
    service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
      captureOwnerScope: () => ({ account: 'first' }),
      isOwnerScopeCurrent: () => current,
      chatHistoryStore: () => ({
        read: async () => undefined,
        prepareClear: async (room: string) => { reads.push(room); await gate.promise; return true; },
        write: async (room: string, state: unknown) => { if (state === null) cleared.push(room); },
      }),
      archiveGroupLanes: async (room: string) => { archived.push(room); await finishArchives.promise; },
    } as unknown as BotGroupChatServiceDeps);
    const expected = stillCurrent ? rooms.map(room => room.id).sort() : [];
    try {
      for (let pass = 0; pass < 3; pass++) expect((await service.listGroups()).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toHaveLength(4);
      current = stillCurrent;
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toHaveLength(stillCurrent ? rooms.length : 4);
      expect(cleared.sort()).toEqual(expected);
      expect(archived).toHaveLength(stillCurrent ? 4 : 0);
    } finally {
      gate.resolve();
      finishArchives.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(archived.sort()).toEqual(expected);
  });

  it.each(['event', 'list'])('cancels a listed cleanup on rejoin during a cold version read (%s)', async signal => {
    lifecycle();
    service.dispose();
    const previous = fixture.handle.getMockImplementation()!;
    const remoteRooms: unknown[] = [];
    fixture.handle.mockImplementation((route, ...args) =>
      route === '/conversations?limit=100' ? { body: remoteRooms } : previous(route, ...args));
    const version = Promise.withResolvers<boolean>();
    const prepareClear = vi.fn(() => version.promise);
    const write = vi.fn(async () => {});
    const archiveGroupLanes = vi.fn(async () => {});
    service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
      listActiveCloudGroupLaneRoomIds: async () => [roomId],
      chatHistoryStore: () => ({ read: async () => undefined, prepareClear, write }),
      archiveGroupLanes,
    } as unknown as BotGroupChatServiceDeps);
    try {
      expect(await service.listGroups()).toMatchObject({ ok: true, groups: [] });
      await vi.advanceTimersByTimeAsync(2000);
      expect(prepareClear).toHaveBeenCalledWith(roomId);
      if (signal === 'event') {
        fixture.sockets[0]!.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '2', changes: [
          { type: 'membership.changed', entityId: roomId, data: { actorId: selfId, state: 'joined' } },
        ] }));
      } else {
        remoteRooms.push({ id: roomId, state: 'joined', kind: 'group', archived: true, created_at: '2026-10-08T00:00:00Z' });
        expect((await service.listGroups()).ok).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      version.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(write).not.toHaveBeenCalled();
    expect(archiveGroupLanes).not.toHaveBeenCalled();
  });

  it.each(['event', 'list', 'reconnect'])('cancels a queued leave event on rejoin without a subscription (%s)', async signal => {
    lifecycle();
    service.dispose();
    const blockers = Array.from({ length: 4 }, (_, index) => roomId.slice(0, -1) + (index + 2));
    const previous = fixture.handle.getMockImplementation()!;
    const remoteRooms: unknown[] = [];
    fixture.handle.mockImplementation((route, ...args) =>
      route.startsWith('/conversations?') ? { body: remoteRooms } : previous(route, ...args));
    const release = Promise.withResolvers<boolean>();
    const prepareClear = vi.fn<(room: string) => Promise<boolean>>(() => release.promise);
    const write = vi.fn(async () => {});
    const archiveGroupLanes = vi.fn(async () => {});
    service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
      listActiveCloudGroupLaneRoomIds: async () => remoteRooms.length ? [roomId] : blockers,
      chatHistoryStore: () => ({ read: async () => undefined, prepareClear, write }),
      archiveGroupLanes,
    } as unknown as BotGroupChatServiceDeps);
    const membership = async (state: 'left' | 'joined', cursor: string) => {
      fixture.sockets[0]!.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor, changes: [
        { type: 'membership.changed', entityId: roomId, data: { actorId: selfId, state } },
      ] }));
      await vi.advanceTimersByTimeAsync(0);
    };
    try {
      expect((await service.listGroups()).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(2000);
      expect(prepareClear.mock.calls.flat()).toEqual(blockers);
      await membership('left', '1');
      expect(fixture.forgetRoom).toHaveBeenCalledWith(roomId);
      expect(prepareClear).not.toHaveBeenCalledWith(roomId);
      if (signal === 'event') {
        await membership('joined', '2');
      } else {
        remoteRooms.push({ id: roomId, state: 'joined', kind: 'group', archived: true, created_at: '2026-10-08T00:00:00Z' });
        if (signal === 'list') {
          expect((await service.listGroups()).ok).toBe(true);
        } else {
          const socket = fixture.sockets[0]!;
          Object.defineProperty(socket, 'readyState', { value: 1 });
          socket.emit('message', JSON.stringify({ type: 'ready' }));
          await vi.advanceTimersByTimeAsync(0);
        }
      }
    } finally {
      release.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(prepareClear).not.toHaveBeenCalledWith(roomId);
    expect(write).not.toHaveBeenCalledWith(roomId, null);
    expect(archiveGroupLanes).not.toHaveBeenCalledWith(roomId, expect.any(Function));
    expect(archiveGroupLanes).toHaveBeenCalledTimes(4);
    await membership('left', '3');
    expect(write).toHaveBeenCalledWith(roomId, null);
    expect(archiveGroupLanes).toHaveBeenCalledWith(roomId, expect.any(Function));
  });

  it.each(['newer joined', 'older joined', 'newer leave'])('orders membership observations against pending reconnect candidates (%s)', async signal => {
    lifecycle();
    service.dispose();
    const other = roomId.slice(0, -1) + '2';
    const joinedRoom = { id: other, state: 'joined', kind: 'group', archived: true, created_at: '2026-10-08T00:00:00Z' };
    const previous = fixture.handle.getMockImplementation()!;
    let candidates: string[] = [];
    const readRooms = vi.fn<() => { body: unknown[] } | Promise<{ body: unknown[] }>>(() => ({ body: [] }));
    fixture.handle.mockImplementation((route, ...args) =>
      route.startsWith('/conversations?') ? readRooms() : previous(route, ...args));
    const joinedPage = Promise.withResolvers<{ body: unknown[] }>();
    const finishArchive = Promise.withResolvers<void>();
    const prepareClear = vi.fn(async () => true);
    const write = vi.fn(async () => {});
    const archiveGroupLanes = vi.fn(async (room: string) => { if (room === roomId) await finishArchive.promise; });
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, {
      listActiveCloudGroupLaneRoomIds: async () => candidates,
      chatHistoryStore: () => ({ read: async () => undefined, prepareClear, write }),
      archiveGroupLanes,
    } as unknown as BotGroupChatServiceDeps);
    let listing: ReturnType<BotGroupChatService['listGroups']> | undefined;
    try {
      expect((await service.listGroups()).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(2000);
      readRooms.mockClear();
      candidates = [roomId, other];
      if (signal === 'older joined') {
        readRooms.mockImplementationOnce(() => joinedPage.promise);
        listing = service.listGroups();
        await vi.advanceTimersByTimeAsync(0);
        expect(readRooms).toHaveBeenCalledTimes(1);
      }
      const socket = fixture.sockets[0]!;
      Object.defineProperty(socket, 'readyState', { value: 1 });
      socket.emit('message', JSON.stringify({ type: 'ready' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(archiveGroupLanes).toHaveBeenCalledWith(roomId, expect.any(Function));
      expect(prepareClear).not.toHaveBeenCalledWith(other);
      if (signal === 'newer leave') {
        socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '1', changes: [
          { type: 'membership.changed', entityId: other, data: { actorId: selfId, state: 'left' } },
        ] }));
        await vi.advanceTimersByTimeAsync(0);
        expect(archiveGroupLanes).toHaveBeenCalledWith(other, expect.any(Function));
      } else {
        if (signal === 'newer joined') {
          readRooms.mockImplementationOnce(() => joinedPage.promise);
          listing = service.listGroups();
        }
        joinedPage.resolve({ body: [joinedRoom] });
        expect(await listing).toMatchObject({ ok: true, groups: [{ id: other, archived: true }] });
        expect(socket.send).not.toHaveBeenCalledWith(expect.stringContaining(`conversation:${other}`));
      }
      candidates = [other];
    } finally {
      joinedPage.resolve({ body: [] });
      finishArchive.resolve();
      await listing;
      await vi.advanceTimersByTimeAsync(0);
    }
    if (signal === 'newer joined') {
      expect(prepareClear).not.toHaveBeenCalledWith(other);
      expect(write).not.toHaveBeenCalledWith(other, null);
      expect(archiveGroupLanes).not.toHaveBeenCalledWith(other, expect.any(Function));
      expect((await service.listGroups()).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(prepareClear).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(2);
    expect(archiveGroupLanes).toHaveBeenCalledTimes(2);
    expect(prepareClear).toHaveBeenCalledWith(other);
    expect(write).toHaveBeenCalledWith(other, null);
    expect(archiveGroupLanes).toHaveBeenCalledWith(other, expect.any(Function));
  });

  it.each([false, true])('orders listed cleanup by the read that authorized it (newer detached list=%s)', async newerDetached => {
    lifecycle();
    service.dispose();
    const previous = fixture.handle.getMockImplementation()!;
    const readRooms = vi.fn<() => { body: unknown[] } | Promise<{ body: unknown[] }>>(() => ({ body: [] }));
    fixture.handle.mockImplementation((route, ...args) =>
      route.startsWith('/conversations?') ? readRooms() : previous(route, ...args));
    const detachedPage = Promise.withResolvers<{ body: unknown[] }>();
    const joinedPage = Promise.withResolvers<{ body: unknown[] }>();
    const version = Promise.withResolvers<boolean>();
    const prepareClear = vi.fn(() => version.promise);
    const write = vi.fn(async () => {});
    const archiveGroupLanes = vi.fn(async () => {});
    let candidates: string[] = [];
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, {
      listActiveCloudGroupLaneRoomIds: async () => candidates,
      chatHistoryStore: () => ({ read: async () => undefined, prepareClear, write }),
      archiveGroupLanes,
    } as unknown as BotGroupChatServiceDeps);
    let listing: ReturnType<BotGroupChatService['listGroups']> | undefined;
    try {
      expect((await service.listGroups()).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(2000);
      readRooms.mockClear();
      candidates = [roomId];
      readRooms.mockImplementationOnce(() => detachedPage.promise).mockImplementationOnce(() => joinedPage.promise);
      listing = service.listGroups();
      await vi.advanceTimersByTimeAsync(0);
      expect(readRooms).toHaveBeenCalledTimes(1);
      const socket = fixture.sockets[0]!;
      Object.defineProperty(socket, 'readyState', { value: 1 });
      socket.emit('message', JSON.stringify({ type: 'ready' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(readRooms).toHaveBeenCalledTimes(2);
      detachedPage.resolve({ body: [] });
      expect(await listing).toMatchObject({ ok: true, groups: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(prepareClear).toHaveBeenCalledWith(roomId);
      if (newerDetached) {
        expect((await service.listGroups()).ok).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
      }
      joinedPage.resolve({ body: [{ id: roomId, state: 'joined', kind: 'group', archived: true }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(prepareClear).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
    } finally {
      detachedPage.resolve({ body: [] });
      joinedPage.resolve({ body: [] });
      version.resolve(true);
      await listing;
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(write).toHaveBeenCalledTimes(newerDetached ? 1 : 0);
    expect(archiveGroupLanes).toHaveBeenCalledTimes(newerDetached ? 1 : 0);
  });

  it('keeps a newer leave cleanup when an older list returns joined', async () => {
    lifecycle();
    service.dispose();
    const previous = fixture.handle.getMockImplementation()!;
    const page = Promise.withResolvers<{ body: unknown[] }>();
    const version = Promise.withResolvers<boolean>();
    const prepareClear = vi.fn(() => version.promise);
    const write = vi.fn(async () => {});
    const archiveGroupLanes = vi.fn(async () => {});
    service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
      chatHistoryStore: () => ({ read: async () => undefined, prepareClear, write }),
      archiveGroupLanes,
    } as unknown as BotGroupChatServiceDeps);
    fixture.handle.mockImplementation((route, ...args) =>
      route.startsWith('/conversations?') ? page.promise : previous(route, ...args));
    const listing = service.listGroups();
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(fixture.urls.some(url => url.includes('/conversations?'))).toBe(true);
      fixture.sockets[0]!.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${selfId}`, cursor: '1', changes: [
        { type: 'membership.changed', entityId: roomId, data: { actorId: selfId, state: 'left' } },
      ] }));
      await vi.advanceTimersByTimeAsync(0);
      expect(prepareClear).toHaveBeenCalledWith(roomId);
      page.resolve({ body: [{ id: roomId, state: 'joined', kind: 'group', archived: true, created_at: '2026-10-08T00:00:00Z' }] });
      expect((await listing).ok).toBe(true);
    } finally {
      page.resolve({ body: [] });
      version.resolve(true);
      await listing;
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(write).toHaveBeenCalledWith(roomId, null);
    expect(archiveGroupLanes).toHaveBeenCalledWith(roomId, expect.any(Function));
  });

  describe('group list pagination', () => {
    const missingRoomId = '50000000-0000-4000-8000-000000000001';
    const archiveGroupLanes = vi.fn(async () => {});
    const listedRooms = (start: number, count: number) => Array.from({ length: count }, (_, n) => ({
      id: `60000000-0000-4000-8000-${String(start + n).padStart(12, '0')}`, kind: 'group', name: 'Room', state: 'joined', archived: true,
    }));
    const listRequests = () => fixture.handle.mock.calls.map(([route]) => route as string).filter(route => route.startsWith('/conversations?'));
    const servePages = (pageAt: (index: number) => unknown[]) => {
      lifecycle();
      service.dispose();
      service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
        listActiveCloudGroupLaneRoomIds: async () => [missingRoomId],
        archiveGroupLanes,
      } as unknown as BotGroupChatServiceDeps);
      const previous = fixture.handle.getMockImplementation()!;
      let reads = 0;
      fixture.handle.mockImplementation((route, method, body) => {
        if (!route.startsWith('/conversations?')) return previous(route, method, body);
        const index = reads++;
        return { body: index < 8 ? pageAt(index) : [] };
      });
    };
    const first = listedRooms(0, 100);
    const second = listedRooms(100, 100);

    it('stops a cyclic reconnect before cleanup and reconciles again on actor reset', async () => {
      const pages = [first, second, first];
      servePages(() => pages.shift() ?? []);
      await vi.advanceTimersByTimeAsync(2000);
      const socket = fixture.sockets[0]!;
      Object.defineProperty(socket, 'readyState', { value: 1 });
      const list = '/conversations?limit=100&includeHidden=true';
      const requests = [list, `${list}&after=${first[99]!.id}`, `${list}&after=${second[99]!.id}`];

      socket.emit('message', JSON.stringify({ type: 'ready' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(listRequests()).toEqual(requests);
      expect(forgetThreadIndex).not.toHaveBeenCalled();
      expect(archiveGroupLanes).not.toHaveBeenCalled();

      const third = listedRooms(200, 100);
      pages.push(first, second, third, [first[99]!]);
      socket.emit('message', JSON.stringify({ type: 'scope_error', scope: `actor:${selfId}`, error: { code: 'RESET_REQUIRED', details: { head: '42' } } }));
      await vi.advanceTimersByTimeAsync(0);
      expect(listRequests()).toEqual([...requests, ...requests, `${list}&after=${third[99]!.id}`]);
      expect(forgetThreadIndex).toHaveBeenCalledWith(missingRoomId);
      expect(archiveGroupLanes).toHaveBeenCalledWith(missingRoomId, expect.any(Function));
      expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', scope: `actor:${selfId}`, after: '42' }));
    });

    it.each([
      { name: 'the same full page', pages: [first], requests: 2 },
      { name: 'alternating full pages', pages: [first, second], requests: 3 },
      { name: 'new rooms ending at the previous cursor', pages: [first, [...listedRooms(100, 99), first[99]!]], requests: 2 },
    ])('rejects $name without detaching unlisted rooms', async ({ pages, requests }) => {
      servePages(index => pages[index % pages.length]!);
      expect(await service.listGroups()).toMatchObject({ ok: false, errorCode: 'SERVICE_ERROR' });
      expect(listRequests()).toHaveLength(requests);
      await vi.advanceTimersByTimeAsync(0);
      expect(archiveGroupLanes).not.toHaveBeenCalled();
    });

    it('reads a complete list after a repeated cursor was rejected', async () => {
      const pages = [first, first, first, second, []];
      servePages(index => pages[index] ?? []);
      expect(await service.listGroups()).toMatchObject({ ok: false });
      const recovered = await service.listGroups();
      expect(recovered.ok && recovered.groups.map(group => group.id)).toEqual([...first, ...second].map(room => room.id));
      expect(listRequests()).toHaveLength(5);
    });

    it.each([
      { name: 'an exact full page followed by an empty page', pages: [first, []] },
      { name: 'full pages followed by a partial page', pages: [first, second, listedRooms(200, 50)] },
      { name: 'descending room ids', pages: [[...second].reverse(), [...first].reverse(), []] },
      { name: 'an overlapping full page with a new cursor', pages: [first, listedRooms(50, 100), listedRooms(150, 10)] },
      { name: 'a partial page ending at an earlier cursor', pages: [first, second, [first[99]!]] },
    ])('accepts $name', async ({ pages }) => {
      servePages(index => pages[index] ?? []);
      const result = await service.listGroups();
      expect(result.ok).toBe(true);
      expect(new Set(result.ok ? result.groups.map(group => group.id) : [])).toEqual(new Set(pages.flat().map(room => room.id)));
      expect(listRequests()).toEqual(pages.map((_, index) =>
        `/conversations?limit=100${index ? `&after=${pages[index - 1]!.at(-1)!.id}` : ''}`));
      await vi.advanceTimersByTimeAsync(0);
      expect(archiveGroupLanes).toHaveBeenCalledWith(missingRoomId, expect.any(Function));
    });
  });

  it('abandons detached room cleanup when the owner changes during a history write', async () => {
    lifecycle();
    let current = true;
    const clearing = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    const archiveGroupLanes = vi.fn(async () => {});
    service.dispose();
    service = withChatServer({ dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService, {
      captureOwnerScope: () => ({ account: 'first' }),
      isOwnerScopeCurrent: () => current,
      archiveGroupLanes,
      chatHistoryStore: () => ({
        read: async () => undefined,
        write: async (_room: string, state: unknown) => {
          if (state === null) {
            clearing.resolve();
            await finishWrite.promise;
          }
        },
      }),
    } as unknown as BotGroupChatServiceDeps);
    const dissolving = service.chatServer!.manage({ groupId: roomId, action: { type: 'dissolve', expectedRevision: 1 } });
    try {
      expect(await Promise.race([clearing.promise.then(() => true), dissolving])).toBe(true);
      current = false;
    } finally {
      clearing.resolve();
      finishWrite.resolve();
      await dissolving;
    }
    expect(archiveGroupLanes).not.toHaveBeenCalled();
  });

  it('disconnects cleanly on dispose without mutating cloud group membership', async () => {
    lifecycle();
    await service.listGroups();
    fixture.handle.mockClear();
    service.dispose();
    expect(fixture.handle).not.toHaveBeenCalled();
  });

});
