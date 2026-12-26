import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  handle: vi.fn(),
  sockets: [] as import('ws').WebSocket[],
  profiles: [] as unknown[],
}));

vi.mock('../../authManager.js', () => ({ getAccessToken: () => 'isolated-test-token', refresh: vi.fn(async () => true) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://chat.cindy.app' }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: vi.fn(async () => []), download: vi.fn() }) }));
vi.mock('../chatServerWorkspaces.js', () => ({ chatServerWorkspaces: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatInviteShares.js', () => ({
  chatInviteShareBase: () => 'https://share.example',
  createChatInviteShare: async () => 'https://share.example/chat-invite/test',
  notifyChatInviteRevoked: vi.fn(),
  resolveChatInviteShare: vi.fn(),
}));
vi.mock('../chatLocalHistory.js', () => ({
  chatLocalHistory: () => ({ canDisplay: () => false, read: () => null, save: vi.fn(), forget: vi.fn(), flush: vi.fn(), dispose: vi.fn() }),
}));
vi.mock('../chatThreadIndexCache.js', async importOriginal => ({
  ...await importOriginal<typeof import('../chatThreadIndexCache.js')>(),
  createChatThreadIndexCache: () => ({
    peek: () => undefined, load: async () => null, save: vi.fn(), forget: vi.fn(), flush: vi.fn(), dispose: vi.fn(),
  }),
}));
vi.mock('../chatSendJournal.js', () => ({ chatSendJournal: () => ({ read: () => null, save: vi.fn(), confirm: vi.fn(), forgetRoom: vi.fn() }) }));
vi.mock('electron', () => ({ app: { get isPackaged() { return true; }, getPath: () => '/isolated' } }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      readFileSync: () => { throw Object.assign(new Error('No owner-local settings in fixture'), { code: 'ENOENT' }); },
      existsSync: () => false,
    },
    existsSync: () => false,
    readFileSync: () => '{"baseUrl":"https://example.com","token":"test"}',
  };
});
vi.mock('../botGroupChatService.js', () => ({ readPersistedReplyText: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({
  tryGetDbClient: () => null,
  getDbClient: () => ({
    drizzle: {
      select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve(fixture.profiles), { limit: async () => [] }) }) }),
      insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
    },
  }),
}));
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    request: (url: string, options: { method: string }, callback: (response: unknown) => void) => {
      const req = Object.assign(new EventEmitter(), {
        end: (data?: string) => {
          void Promise.resolve()
            .then(() => fixture.handle(new URL(url).pathname.slice(3) + new URL(url).search, options.method, data ? JSON.parse(data) : undefined))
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
    },
  };
});
vi.mock('node:https', async () => ({ request: (await import('node:http')).request }));
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    default: class extends EventEmitter {
      static OPEN = 1;
      readyState = 0;
      send = vi.fn();
      constructor() {
        super();
        fixture.sockets.push(this as unknown as import('ws').WebSocket);
      }
      close() {
        this.emit('close');
      }
    },
  };
});

import { withChatServer } from '../chatServer.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';
import {
  createGroupReplyFollows,
  type GroupReplyFollowDelivery,
  type GroupReplyFollowDeliveryResult,
  type GroupReplyFollowRecord,
} from '../groupReplyFollows.js';
import { createGroupChatToolCallbacks } from '../../mcp-integrations/groupChatToolCallbacks.js';
import { runTaskActionRequest } from '../taskActionAuthorization.js';

interface WireMessage {
  id: string;
  seq: string;
  origin: string;
  authorId: string;
  author: { kind: string; name: string };
  content: Array<Record<string, unknown>>;
  threadRootId: string | null;
  deleted: boolean;
  createdAt: string;
}

describe('Chat Server group reply follow subscriptions and reset recovery', () => {
  const roomId = '10000000-0000-4000-8000-000000000001';
  const selfId = '20000000-0000-4000-8000-000000000001';
  const colleagueId = '20000000-0000-4000-8000-000000000002';
  const questionId = '40000000-0000-4000-8000-000000000010';
  const replyId = '40000000-0000-4000-8000-000000000011';

  let messages: WireMessage[];
  let stored: GroupReplyFollowRecord[];
  let deliveries: GroupReplyFollowDelivery[];
  let deliveryResult: GroupReplyFollowDeliveryResult;
  let service: BotGroupChatService;
  let follows: ReturnType<typeof createGroupReplyFollows>;

  function mountService() {
    follows = createGroupReplyFollows({
      load: () => stored.map(record => ({ ...record })),
      save: records => { stored = records.map(record => ({ ...record })); },
      readMessages: input => service.agentTools!.readMessages(input),
      watchGroup: (groupId, active, cursor) => service.trackReplyFollowRoom?.(groupId, active, cursor),
      deliver: async input => {
        deliveries.push(input);
        return deliveryResult;
      },
      current: () => true,
    });
    const deps = {
      onGroupMessagesCreated: (groupId: string, hints: ReadonlyArray<{ threadRootId: string | null; quotedMessageId: string | null } | null>, current: () => boolean) => {
        if (current()) follows.notifyGroup(groupId, hints);
      },
      onGroupConnectionReady: (current: () => boolean) => {
        if (current()) follows.resumeAll();
      },
      hasGroupReplyFollow: (groupId: string, current: () => boolean) =>
        current() && follows.hasGroup(groupId),
    } as unknown as BotGroupChatServiceDeps;
    service = withChatServer(
      { dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService,
      deps,
    );
  }

  function sentFrames(socket: import('ws').WebSocket): Array<{ type?: string; scope?: string; after?: string }> {
    return vi.mocked(socket.send).mock.calls.map(([raw]) => JSON.parse(String(raw)) as { type?: string; scope?: string; after?: string });
  }

  async function openSocket(): Promise<import('ws').WebSocket> {
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets.at(-1)!;
    Object.defineProperty(socket, 'readyState', { value: 1, configurable: true });
    socket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(0);
    return socket;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    fixture.sockets = [];
    fixture.profiles = [];
    messages = [];
    stored = [];
    deliveries = [];
    deliveryResult = 'delivered';

    fixture.handle.mockImplementation((route: string, method: string, body?: Record<string, unknown>) => {
      if (route === '/me') {
        return { body: { actor: { id: selfId }, capabilities: { conversationListStateVersion: 1 } } };
      }
      if (route.startsWith('/conversation-list-state?')) return { body: [] };
      if (route === `/conversations/${roomId}/list-state` && method === 'POST') {
        return { body: { conversationId: roomId, hidden: true, revision: 1 } };
      }
      if (route.startsWith('/conversations?')) {
        return { body: [{ id: roomId, kind: 'group', name: 'xd-payroll', state: 'joined' }] };
      }
      if (route === `/conversations/${roomId}/snapshot`) {
        return {
          body: {
            room: {
              id: roomId, kind: 'group', name: 'xd-payroll', state: 'joined',
              response_mode: 'all', speaking_mode: 'auto',
              created_at: '2026-12-24T00:00:00Z', updated_at: '2026-12-24T00:00:00Z',
            },
            members: [
              { id: selfId, kind: 'human', name: 'Owner', state: 'joined', ownerActorId: selfId, ownerName: '' },
              { id: colleagueId, kind: 'human', name: 'Colleague', state: 'joined', ownerActorId: colleagueId, ownerName: '' },
            ],
            messages,
            cursor: messages.at(-1)?.seq ?? '10',
          },
        };
      }
      if (route === `/conversations/${roomId}/messages` && method === 'POST') {
        const posted: WireMessage = {
          id: questionId,
          seq: '10',
          origin: 'user',
          authorId: selfId,
          author: { kind: 'human', name: 'Owner' },
          content: (body?.content as Array<Record<string, unknown>>) ?? [{ type: 'text', text: 'A or B?' }],
          threadRootId: null,
          deleted: false,
          createdAt: '2026-12-24T00:00:01Z',
        };
        messages.push(posted);
        return { body: { id: posted.id, seq: posted.seq } };
      }
      if (route === `/conversations/${roomId}/messages/${questionId}`) {
        return { body: messages.find(m => m.id === questionId) };
      }
      if (route.startsWith(`/conversations/${roomId}/messages?`)) {
        const params = new URL(`https://chat.invalid${route}`).searchParams;
        const threadRootId = params.get('threadRootId');
        const after = BigInt(params.get('after') ?? '0');
        const page = messages.filter(m =>
          BigInt(m.seq) > after && (threadRootId ? m.threadRootId === threadRootId : m.threadRootId === null));
        return { body: page };
      }
      return { body: [] };
    });

    mountService();
  });

  afterEach(() => {
    follows.dispose();
    service.dispose();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('subscribes an unsubscribed room when send_group_message starts following replies', async () => {
    const socket = await openSocket();
    vi.mocked(socket.send).mockClear();

    const callbacks = createGroupChatToolCallbacks({
      getService: () => service.agentTools,
      withAccountDataAccess: async (_id, op) => op(async () => undefined),
      replyFollows: {
        refusal: async () => null,
        start: input => follows.follow(input),
      },
    });

    const outcome = await runTaskActionRequest(() => callbacks.sendMessage({
      callerSessionId: 'task-1',
      groupId: roomId,
      text: 'Choose A or B?',
      followReplies: true,
    }));
    expect(outcome).toMatchObject({ ok: true, follow_replies: { status: 'following' } });

    expect(sentFrames(socket)).toContainEqual({
      type: 'subscribe',
      scope: `conversation:${roomId}`,
      after: '10',
    });

    await follows.flush();
    const reply: WireMessage = {
      id: replyId,
      seq: '11',
      origin: 'user',
      authorId: colleagueId,
      author: { kind: 'human', name: 'Colleague' },
      content: [{ type: 'text', text: 'Choose B' }],
      threadRootId: questionId,
      deleted: false,
      createdAt: '2026-12-24T00:00:05Z',
    };
    messages.push(reply);
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `conversation:${roomId}`,
      cursor: '11',
      changes: [{ type: 'message.created', entityId: reply.id, data: { message: reply } }],
    }));
    await vi.advanceTimersByTimeAsync(1_600);
    await follows.flush();

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.messageId).toBe(replyId);
    expect(deliveries[0]!.message).toContain('Colleague: Choose B');
  });

  it('keeps a hidden room subscribed while following replies and unsubscribes once the follow ends', async () => {
    expect((await service.getGroup(roomId)).ok).toBe(true);
    const socket = await openSocket();

    const callbacks = createGroupChatToolCallbacks({
      getService: () => service.agentTools,
      withAccountDataAccess: async (_id, op) => op(async () => undefined),
      replyFollows: {
        refusal: async () => null,
        start: input => follows.follow(input),
      },
    });
    expect(await runTaskActionRequest(() => callbacks.sendMessage({
      callerSessionId: 'task-1',
      groupId: roomId,
      text: 'Choose A or B?',
      followReplies: true,
    }))).toMatchObject({ ok: true, follow_replies: { status: 'following' } });
    await follows.flush();

    vi.mocked(socket.send).mockClear();
    expect(await service.chatServer!.manage!({ groupId: roomId, action: { type: 'hide' } })).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentFrames(socket).some(f => f.type === 'unsubscribe' && f.scope === `conversation:${roomId}`)).toBe(false);

    deliveryResult = 'gone';
    const reply: WireMessage = {
      id: replyId,
      seq: '11',
      origin: 'user',
      authorId: colleagueId,
      author: { kind: 'human', name: 'Colleague' },
      content: [{ type: 'text', text: 'Choose B' }],
      threadRootId: questionId,
      deleted: false,
      createdAt: '2026-12-24T00:00:05Z',
    };
    messages.push(reply);
    socket.emit('message', JSON.stringify({
      type: 'changes',
      scope: `conversation:${roomId}`,
      cursor: '11',
      changes: [{ type: 'message.created', entityId: reply.id, data: { message: reply } }],
    }));
    await vi.advanceTimersByTimeAsync(1_600);
    await follows.flush();

    expect(deliveries).toHaveLength(1);
    expect(stored).toHaveLength(0);
    expect(sentFrames(socket)).toContainEqual({
      type: 'unsubscribe',
      scope: `conversation:${roomId}`,
    });
  });

  it('subscribes persisted followed rooms when the chat socket connects after a restart', async () => {
    const now = Date.now();
    stored = [{
      sessionId: 'task-1',
      groupId: roomId,
      groupName: 'xd-payroll',
      questionMessageId: questionId,
      askerActorId: selfId,
      threadSeq: '10',
      mainSeq: '10',
      createdAt: now,
      expiresAt: now + 60_000,
      deliveries: 0,
    }];
    messages = [{
      id: questionId,
      seq: '10',
      origin: 'user',
      authorId: selfId,
      author: { kind: 'human', name: 'Owner' },
      content: [{ type: 'text', text: 'A or B?' }],
      threadRootId: null,
      deleted: false,
      createdAt: '2026-12-24T00:00:01Z',
    }];

    const socket = await openSocket();
    expect(sentFrames(socket)).toContainEqual({
      type: 'subscribe',
      scope: `conversation:${roomId}`,
      after: '10',
    });
  });

  it('scans missed replies when a followed room recovers from RESET_REQUIRED', async () => {
    expect((await service.getGroup(roomId)).ok).toBe(true);
    const socket = await openSocket();
    const callbacks = createGroupChatToolCallbacks({
      getService: () => service.agentTools,
      withAccountDataAccess: async (_id, op) => op(async () => undefined),
      replyFollows: {
        refusal: async () => null,
        start: input => follows.follow(input),
      },
    });
    expect(await runTaskActionRequest(() => callbacks.sendMessage({
      callerSessionId: 'task-1',
      groupId: roomId,
      text: 'Choose A or B?',
      followReplies: true,
    }))).toMatchObject({ ok: true, follow_replies: { status: 'following' } });
    await follows.flush();

    const missedReply: WireMessage = {
      id: replyId,
      seq: '15',
      origin: 'user',
      authorId: colleagueId,
      author: { kind: 'human', name: 'Colleague' },
      content: [{ type: 'text', text: 'Missed during reset' }],
      threadRootId: questionId,
      deleted: false,
      createdAt: '2026-12-24T00:00:10Z',
    };
    messages.push(missedReply);
    socket.emit('message', JSON.stringify({
      type: 'scope_error',
      scope: `conversation:${roomId}`,
      error: { code: 'RESET_REQUIRED' },
    }));
    await vi.advanceTimersByTimeAsync(1_600);
    await follows.flush();

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.messageId).toBe(replyId);
    expect(deliveries[0]!.message).toContain('Colleague: Missed during reset');
  });
});
