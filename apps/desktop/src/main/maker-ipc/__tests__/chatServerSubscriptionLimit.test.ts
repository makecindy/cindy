import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';

const fixture = vi.hoisted(() => ({
  packaged: true,
  token: 'isolated-test-token',
  refresh: vi.fn(async () => true),
  profiles: [] as unknown[],
  workspaceSettings: new Map<string, Record<string, unknown>>(),
  sockets: [] as Array<EventEmitter & { readyState: number; send: ReturnType<typeof vi.fn>; ping: ReturnType<typeof vi.fn>; close: () => void; terminate: ReturnType<typeof vi.fn> }>,
  handle: vi.fn<(route: string, method: string, body?: unknown) => { status?: number; headers?: Record<string, string>; body?: unknown; rawBody?: string }>(),
}));

vi.mock('../../ossPublicUpload.js', () => ({ uploadPublicAsset: vi.fn() }));
vi.mock('../../authManager.js', () => ({ getAccessToken: () => fixture.token, refresh: fixture.refresh }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://chat.cindy.app' }));
vi.mock('../chatServerReplyFiles.js', () => ({ prepareChatReplyFiles: vi.fn(async (text: string) => ({ text, attachments: [] })) }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: vi.fn(async () => []), download: vi.fn() }) }));
vi.mock('../chatServerReplyImages.js', () => ({ prepareChatReplyImages: vi.fn(async (text: string) => ({ text, attachments: [] })) }));
vi.mock('../../cindy-media/taskImageDelivery.js', () => ({ materializeTaskImageTextResult: vi.fn() }));
vi.mock('../../device-link/remoteMediaPersistentCache.js', () => ({ captureRemoteMediaCacheValidity: () => () => {}, remoteMediaCacheGeneration: () => 0 }));
vi.mock('../botGroupAttachments.js', () => ({ safeAttachmentFileName: (name: string) => name }));
vi.mock('../chatServerWorkspaces.js', () => ({
  chatServerWorkspaces: () => ({
    read: (roomId: string) => fixture.workspaceSettings.get(roomId) ?? null,
    save: vi.fn((roomId: string, value: Record<string, unknown>) => { fixture.workspaceSettings.set(roomId, value); }),
    remove: vi.fn((roomId: string) => { fixture.workspaceSettings.delete(roomId); }),
    listRooms: () => [...fixture.workspaceSettings.keys()],
  }),
  chatServerAutoContinueRooms: () => ({ read: () => [], save: vi.fn() }),
  chatServerTaskCards: () => ({
    read: () => ({}),
    save: vi.fn(),
    readPendingCards: () => ({}),
    savePendingCards: vi.fn(),
    readPrivateOpeners: () => ({}),
    savePrivateOpeners: vi.fn(),
    removeRoom: vi.fn(),
  }),
  chatServerAssistantSessions: () => ({ read: () => ({}), save: vi.fn(), remove: () => [] }),
}));
vi.mock('../chatSendJournal.js', () => ({
  chatSendJournal: () => ({ read: () => null, save: vi.fn(), confirm: vi.fn(), forgetRoom: vi.fn() }),
}));
vi.mock('../chatLocalHistory.js', () => ({
  chatLocalHistory: () => ({ read: () => null, save: vi.fn(), forget: vi.fn(), flush: vi.fn(), dispose: vi.fn(), canDisplay: () => false }),
}));
vi.mock('../chatMigrationReceipts.js', () => ({
  chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }),
}));
vi.mock('electron', () => ({
  net: { fetch: vi.fn() },
  app: { get isPackaged() { return fixture.packaged; }, getPath: () => '/isolated' },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) }) },
}));
vi.mock('../../dialogue-workspace-settings.js', () => ({
  readDialogueWorkspaceSettings: () => ({ directory: '/test/group-workspace', isCustomized: true }),
}));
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
  getCurrentDbClientSnapshot: () => null,
  getDbClient: () => ({
    drizzle: {
      select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve(fixture.profiles), { limit: async () => [] }) }) }),
      insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
    },
  }),
}));
vi.mock('node:http', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    request: (url: string, options: { method: string; headers: { Authorization: string } }, callback: (response: unknown) => void) => {
      const req = Object.assign(new Emitter(), {
        end: (data?: string) => {
          void Promise.resolve().then(() => {
            const route = new URL(url).pathname.slice(3) + new URL(url).search;
            const body = data ? JSON.parse(data) : undefined;
            return fixture.handle(route, options.method, body);
          }).then(result => {
            const response = Object.assign(new Emitter(), { statusCode: result?.status ?? 200, headers: result?.headers ?? {} });
            callback(response);
            response.emit('data', Buffer.from(result?.rawBody ?? JSON.stringify(result?.body ?? {})));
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
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    default: class extends Emitter {
      static OPEN = 1;
      readyState = 0;
      send = vi.fn();
      ping = vi.fn();
      constructor() {
        super();
        fixture.sockets.push(this as unknown as (typeof fixture.sockets)[number]);
      }
      close() {
        this.readyState = 3;
        this.emit('close');
      }
      terminate = vi.fn(() => {
        this.readyState = 3;
        this.emit('close');
      });
    },
  };
});

import { withChatServer } from '../chatServer.js';
import { createChatRoomSubscriptions } from '../chatRoomSubscriptionsCore.js';

const SELF_ID = '30000000-0000-4000-8000-000000000001';
const PEER_ID = '30000000-0000-4000-8000-000000000002';

function makeRoomId(index: number): string {
  return `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function makeMessageId(roomIndex: number, seq: number): string {
  return `50000000-0000-4000-8${String(roomIndex).padStart(3, '0')}-${String(seq).padStart(12, '0')}`;
}

interface RoomMessageFixture {
  id: string;
  seq: string;
  authorId: string;
  author: { kind: string; name: string };
  content: Array<{ type: string; text: string }>;
  createdAt: string;
  deleted: boolean;
  threadRootId: string | null;
  mentions?: string[];
  replyCount?: number;
  revision?: number;
  reactions?: Array<{ emoji: string; count: number; me: boolean }>;
}

interface RoomFixture {
  index: number;
  id: string;
  name: string;
  cursor: number;
  revision: number;
  updatedAt: string;
  messages: RoomMessageFixture[];
  changeLog: Array<{
    cursor: number;
    type: string;
    entityId: string;
    data: { message?: RoomMessageFixture; emoji?: string; present?: boolean };
  }>;
}

function createRooms(count: number): Map<string, RoomFixture> {
  const map = new Map<string, RoomFixture>();
  for (let i = 1; i <= count; i += 1) {
    const id = makeRoomId(i);
    const ts = new Date(Date.UTC(2026, 9, 1, 0, i, 0)).toISOString();
    map.set(id, {
      index: i,
      id,
      name: `Room ${i}`,
      cursor: 1,
      revision: 1,
      updatedAt: ts,
      messages: [
        {
          id: makeMessageId(i, 1),
          seq: '1',
          authorId: PEER_ID,
          author: { kind: 'human', name: 'Chris' },
          content: [{ type: 'text', text: `Initial message ${i}` }],
          createdAt: ts,
          deleted: false,
          threadRootId: null,
        },
      ],
      changeLog: [],
    });
  }
  return map;
}

function attachStrictServer(
  socket: (typeof fixture.sockets)[number],
  options: { maxSubscriptions?: number; maxBurstQueue?: number; replayFrom?: () => Map<string, RoomFixture> } = {},
) {
  const maxSubscriptions = options.maxSubscriptions ?? 16;
  const maxBurstQueue = options.maxBurstQueue ?? 32;
  const activeScopes = new Set<string>();
  const rejectedErrors: Array<{ code: string; scope?: string }> = [];
  let burstQueued = 0;
  let maxBurstObserved = 0;
  let burstResetScheduled = false;
  let closedForQueueOverflow = false;

  socket.send.mockImplementation((raw: unknown) => {
    if (socket.readyState !== 1) return;
    const frame = JSON.parse(String(raw)) as { type?: string; scope?: string; after?: string };
    burstQueued += 1;
    if (burstQueued > maxBurstObserved) maxBurstObserved = burstQueued;
    if (!burstResetScheduled) {
      burstResetScheduled = true;
      queueMicrotask(() => {
        burstQueued = 0;
        burstResetScheduled = false;
      });
    }
    if (burstQueued > maxBurstQueue) {
      closedForQueueOverflow = true;
      socket.readyState = 3;
      socket.emit('close', 1008);
      return;
    }
    if (frame.type === 'subscribe' && typeof frame.scope === 'string') {
      if (!activeScopes.has(frame.scope) && activeScopes.size >= maxSubscriptions) {
        rejectedErrors.push({ code: 'SUBSCRIPTION_LIMIT', scope: frame.scope });
        queueMicrotask(() => {
          if (socket.readyState === 1) {
            socket.emit('message', JSON.stringify({ type: 'error', code: 'SUBSCRIPTION_LIMIT' }));
          }
        });
        return;
      }
      activeScopes.add(frame.scope);
      const room = options.replayFrom?.().get(frame.scope.replace('conversation:', ''));
      const missed = room?.changeLog.filter(entry => entry.cursor > Number(frame.after));
      if (room && missed?.length) {
        queueMicrotask(() => {
          if (socket.readyState !== 1) return;
          socket.emit('message', JSON.stringify({ type: 'changes', scope: frame.scope, cursor: String(room.cursor), head: String(room.cursor),
            hasMore: false, changes: missed.map(({ type, entityId, data }) => ({ type, entityId, data })) }));
        });
      }
    } else if (frame.type === 'unsubscribe' && typeof frame.scope === 'string') {
      activeScopes.delete(frame.scope);
    }
  });

  Object.defineProperty(socket, 'readyState', { value: 1, writable: true, configurable: true });
  socket.emit('open');
  socket.emit('message', JSON.stringify({ type: 'ready', heartbeatSeconds: 20 }));

  return {
    activeScopes,
    rejectedErrors,
    get maxBurstObserved() { return maxBurstObserved; },
    get closedForQueueOverflow() { return closedForQueueOverflow; },
    pushRoomMessage(room: RoomFixture) {
      const scope = `conversation:${room.id}`;
      const latest = room.messages[0]!;
      if (socket.readyState === 1 && activeScopes.has(scope)) {
        socket.emit('message', JSON.stringify({
          type: 'changes',
          scope,
          cursor: String(room.cursor),
          changes: [{ type: 'message.created', entityId: latest.id, data: { message: latest } }],
        }));
      }
    },
  };
}

describe('Chat Server room subscription limits, pacing, error rollback, and fallback polling', () => {
  let service: BotGroupChatService;
  let deps: BotGroupChatServiceDeps;
  let roomsMap: Map<string, RoomFixture>;
  let snapshotHits: Map<string, number>;
  let notify: ReturnType<typeof vi.fn>;
  let attention: ReturnType<typeof vi.fn>;
  let onChanged: ReturnType<typeof vi.fn>;
  let onGroupMessagesCreated: ReturnType<typeof vi.fn>;
  let warn: ReturnType<typeof vi.fn>;
  let omitListHead = false;
  let failSnapshotFor: Set<string>;
  let hiddenRooms: Set<string>;
  let plansByRoom: Map<string, () => Array<Record<string, unknown>>>;
  let continuePlanCalls: Array<{ roomId: string; planId: string; body: unknown }>;

  function setupRooms(count: number, options: { omitListHead?: boolean; supportsListRemoval?: boolean } = {}) {
    roomsMap = createRooms(count);
    snapshotHits = new Map();
    omitListHead = options.omitListHead ?? false;
    failSnapshotFor = new Set();
    hiddenRooms = new Set();
    plansByRoom = new Map();
    continuePlanCalls = [];
    const listRemovalEnabled = options.supportsListRemoval ?? false;
    const members = [
      { id: SELF_ID, kind: 'human', name: 'Me', state: 'joined', role: 'owner', ownerActorId: SELF_ID, avatar: null },
      { id: PEER_ID, kind: 'human', name: 'Chris', state: 'joined', role: 'member', ownerActorId: PEER_ID, avatar: null },
    ];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === '/me') {
        return {
          body: {
            actor: { id: SELF_ID },
            ...(listRemovalEnabled ? { capabilities: { conversationListStateVersion: 1, groupSingleSpeaker: 1 } } : {}),
          },
        };
      }
      if (route === '/actors') return { body: [] };
      if (route.startsWith('/conversation-list-state?')) {
        return {
          body: [...hiddenRooms].map(conversationId => ({ conversationId, hidden: true, revision: 1 })),
        };
      }
      const listStateMatch = /^\/conversations\/([^/]+)\/list-state$/.exec(route);
      if (listStateMatch && method === 'POST') {
        const roomId = listStateMatch[1]!;
        const nextHidden = Boolean((body as { hidden?: unknown } | undefined)?.hidden);
        if (nextHidden) hiddenRooms.add(roomId);
        else hiddenRooms.delete(roomId);
        return { body: { conversationId: roomId, hidden: nextHidden, revision: 1 } };
      }
      if (route.startsWith('/conversations?')) {
        const includeHidden = new URL(route, 'https://chat.cindy.app').searchParams.get('includeHidden') === 'true';
        return {
          body: [...roomsMap.values()]
            .filter(room => includeHidden || !hiddenRooms.has(room.id))
            .map(room => ({
              id: room.id,
              kind: 'group',
              name: room.name,
              topic: '',
              description: '',
              response_mode: 'mentioned',
              speaking_mode: 'auto',
              created_at: room.updatedAt,
              updated_at: room.updatedAt,
              revision: room.revision,
              archived: false,
              state: 'joined',
              ...(omitListHead ? {} : { head: String(room.cursor) }),
            })),
        };
      }
      const changesMatch = /^\/changes\?(.+)$/.exec(route);
      if (changesMatch) {
        const params = new URLSearchParams(changesMatch[1]!);
        const scope = params.get('scope') ?? '';
        const after = Number(params.get('after') ?? '0');
        const limit = Number(params.get('limit') ?? '100');
        if (scope.startsWith('conversation:')) {
          const room = roomsMap.get(scope.slice(13));
          if (!room) return { status: 404, body: { error: { code: 'CONVERSATION_NOT_FOUND' } } };
          const eligible = room.changeLog.filter(entry => entry.cursor > after);
          const slice = eligible.slice(0, limit);
          const cursor = slice.length ? String(slice.at(-1)!.cursor) : String(Math.max(after, room.cursor));
          return {
            body: {
              cursor,
              changes: slice.map(({ type, entityId, data }) => ({ type, entityId, data })),
              hasMore: eligible.length > limit,
            },
          };
        }
        return { body: { cursor: String(after), changes: [], hasMore: false } };
      }
      const snapMatch = /^\/conversations\/([^/]+)\/snapshot$/.exec(route);
      if (snapMatch) {
        const id = snapMatch[1]!;
        const room = roomsMap.get(id);
        if (!room) return { status: 404, body: { error: { code: 'CONVERSATION_NOT_FOUND' } } };
        if (failSnapshotFor.has(id)) return { status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE' } } };
        snapshotHits.set(id, (snapshotHits.get(id) ?? 0) + 1);
        return {
          body: {
            room: {
              id: room.id,
              kind: 'group',
              name: room.name,
              topic: '',
              description: '',
              response_mode: 'mentioned',
              speaking_mode: 'auto',
              created_at: room.updatedAt,
              updated_at: room.updatedAt,
              revision: room.revision,
              archived: false,
              state: 'joined',
              ...(omitListHead ? {} : { head: String(room.cursor) }),
            },
            members,
            messages: room.messages.slice(0, 100),
            cursor: String(room.cursor),
            reads: [{ thread_key: 'main', read_seq: '0', muted: false }],
          },
        };
      }
      const msgListMatch = /^\/conversations\/([^/]+)\/messages\?(.+)$/.exec(route);
      if (msgListMatch) {
        const room = roomsMap.get(msgListMatch[1]!);
        if (!room) return { body: [] };
        const params = new URLSearchParams(msgListMatch[2]!);
        const threadRootId = params.get('threadRootId');
        const before = params.get('before');
        const after = params.get('after');
        const limit = Number(params.get('limit') ?? '100');
        let rows = room.messages.filter(m => (threadRootId ? m.threadRootId === threadRootId : !m.threadRootId));
        if (before !== null) rows = rows.filter(m => BigInt(m.seq) < BigInt(before));
        if (after !== null) {
          rows = rows
            .filter(m => BigInt(m.seq) > BigInt(after))
            .sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0));
        }
        return { body: rows.slice(0, limit) };
      }
      const msgMatch = /^\/conversations\/([^/]+)\/messages\/([^/]+)$/.exec(route);
      if (msgMatch) {
        const room = roomsMap.get(msgMatch[1]!);
        const found = room?.messages.find(m => m.id === msgMatch[2]);
        return found ? { body: found } : { status: 404, body: { error: { code: 'NOT_FOUND' } } };
      }
      const planActionMatch = /^\/conversations\/([^/]+)\/plans\/([^/]+)$/.exec(route);
      if (planActionMatch && method === 'POST') {
        continuePlanCalls.push({ roomId: planActionMatch[1]!, planId: planActionMatch[2]!, body });
        return { body: {} };
      }
      const plansMatch = /^\/conversations\/([^/]+)\/plans(?:\?.*)?$/.exec(route);
      if (plansMatch) {
        const readPlans = plansByRoom.get(plansMatch[1]!);
        return { body: readPlans ? readPlans() : [] };
      }
      if (route.endsWith('/executions') || route.includes('/execution-failures?')) return { body: [] };
      if (route === '/profile/refresh') return { body: {} };
      return { body: {} };
    });
  }

  function appendIncomingMessage(
    room: RoomFixture,
    text: string,
    nowIso = new Date().toISOString(),
    options: { threadRootId?: string | null } = {},
  ) {
    room.cursor += 1;
    room.revision += 1;
    room.updatedAt = nowIso;
    const message: RoomMessageFixture = {
      id: makeMessageId(room.index, room.cursor),
      seq: String(room.cursor),
      authorId: PEER_ID,
      author: { kind: 'human', name: 'Chris' },
      content: [{ type: 'text', text }],
      createdAt: nowIso,
      deleted: false,
      threadRootId: options.threadRootId ?? null,
    };
    room.messages.unshift(message);
    room.changeLog.push({ cursor: room.cursor, type: 'message.created', entityId: message.id, data: { message } });
    return message;
  }

  function createMemoryHistoryStore(): NonNullable<BotGroupChatServiceDeps['chatHistoryStore']> {
    const stores = new Map<string, Map<string, unknown>>();
    return (_endpoint, _humanActorId, readerId) => {
      let byRoom = stores.get(readerId);
      if (!byRoom) {
        byRoom = new Map();
        stores.set(readerId, byRoom);
      }
      return {
        read: async roomId => (byRoom!.has(roomId) ? structuredClone(byRoom!.get(roomId)) as never : undefined),
        write: async (roomId, state) => {
          if (state === null) byRoom!.delete(roomId);
          else byRoom!.set(roomId, structuredClone(state));
        },
      };
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date', 'performance'] });
    vi.setSystemTime(new Date('2026-10-10T00:00:00Z'));
    fixture.packaged = true;
    fixture.profiles = [];
    fixture.workspaceSettings.clear();
    fixture.sockets = [];
    fixture.handle.mockReset();
    notify = vi.fn();
    attention = vi.fn();
    onChanged = vi.fn();
    onGroupMessagesCreated = vi.fn();
    warn = vi.fn();
    deps = {
      onChanged,
      onGroupMessagesCreated,
      onChatGroupAttention: attention,
      onChatMessageNotification: notify,
      log: { warn },
    } as unknown as BotGroupChatServiceDeps;
  });

  afterEach(() => {
    service?.dispose();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('caps room subscriptions at 15 for 20 rooms, prioritizes opened and active rooms, and polls non-live rooms for messages and notifications', async () => {
    setupRooms(20);
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);

    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });

    await vi.advanceTimersByTimeAsync(1_500);

    const subscribedRooms = [...server.activeScopes].filter(s => s.startsWith('conversation:'));
    expect(server.rejectedErrors).toEqual([]);
    expect(server.activeScopes.has(`actor:${SELF_ID}`)).toBe(true);
    expect(subscribedRooms).toHaveLength(15);
    expect(server.activeScopes.size).toBe(16);
    expect(subscribedRooms).toContain(`conversation:${makeRoomId(20)}`);
    expect(subscribedRooms).not.toContain(`conversation:${makeRoomId(1)}`);

    const oldestRoomId = makeRoomId(1);
    const hitsBeforeOpen = snapshotHits.get(oldestRoomId) ?? 0;
    expect((await service.getGroup(oldestRoomId)).ok).toBe(true);
    expect(snapshotHits.get(oldestRoomId)).toBeGreaterThan(hitsBeforeOpen);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.rejectedErrors).toEqual([]);
    expect(server.activeScopes.has(`conversation:${oldestRoomId}`)).toBe(true);
    expect([...server.activeScopes].filter(s => s.startsWith('conversation:'))).toHaveLength(15);

    onChanged.mockClear();
    notify.mockClear();

    const nonLiveRooms = [...roomsMap.values()].filter(r => !server.activeScopes.has(`conversation:${r.id}`));
    expect(nonLiveRooms).toHaveLength(5);

    for (const room of roomsMap.values()) {
      appendIncomingMessage(room, `New update in ${room.name}`);
      server.pushRoomMessage(room);
    }

    await vi.advanceTimersByTimeAsync(10_000);

    const notifiedGroupIds = new Set(notify.mock.calls.map(([event]) => (event as { groupId: string }).groupId));
    expect(notifiedGroupIds.size).toBe(20);
    for (const room of nonLiveRooms) {
      expect(notifiedGroupIds.has(room.id)).toBe(true);
      expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ groupId: room.id, change: 'messages' }), undefined);
    }
  });

  it('paces subscriptions for 40 rooms without overflowing the 32-message server queue or disconnect looping', async () => {
    setupRooms(40);
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);

    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fixture.sockets).toHaveLength(1);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(server.closedForQueueOverflow).toBe(false);
    expect(server.maxBurstObserved).toBeLessThanOrEqual(8);
    expect(server.rejectedErrors).toEqual([]);
    expect(fixture.sockets).toHaveLength(1);
    expect([...server.activeScopes].filter(s => s.startsWith('conversation:'))).toHaveLength(15);

    notify.mockClear();
    for (const room of roomsMap.values()) {
      appendIncomingMessage(room, `Broadcast ${room.index}`);
      server.pushRoomMessage(room);
    }

    await vi.advanceTimersByTimeAsync(12_000);

    const notifiedGroupIds = new Set(notify.mock.calls.map(([event]) => (event as { groupId: string }).groupId));
    expect(notifiedGroupIds.size).toBe(40);
    expect(fixture.sockets).toHaveLength(1);
  });

  it('handles server SUBSCRIPTION_LIMIT errors by logging, rolling back live subscription state, and falling back to polling', async () => {
    setupRooms(12);
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);

    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 6, maxBurstQueue: 32 });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(warn).toHaveBeenCalledWith('Chat realtime server error', expect.objectContaining({ code: 'SUBSCRIPTION_LIMIT' }));
    expect(fixture.sockets).toHaveLength(1);
    expect(socket.readyState).toBe(1);

    const rejectedRooms = [...roomsMap.values()].filter(r => !server.activeScopes.has(`conversation:${r.id}`));
    expect(rejectedRooms.length).toBeGreaterThanOrEqual(7);

    const rejectedTarget = rejectedRooms[0]!;
    const polledRejectedTarget = rejectedRooms[1]!;
    const hitsBefore = snapshotHits.get(rejectedTarget.id) ?? 0;
    expect((await service.getGroup(rejectedTarget.id)).ok).toBe(true);
    expect(snapshotHits.get(rejectedTarget.id)).toBeGreaterThan(hitsBefore);

    await vi.advanceTimersByTimeAsync(1_000);
    expect([...server.activeScopes].filter(s => s.startsWith('conversation:'))).toHaveLength(5);

    notify.mockClear();
    appendIncomingMessage(polledRejectedTarget, 'Message after rejection');
    await vi.advanceTimersByTimeAsync(10_000);

    const notifiedGroupIds = new Set(notify.mock.calls.map(([event]) => (event as { groupId: string }).groupId));
    expect(notifiedGroupIds.has(polledRejectedTarget.id)).toBe(true);
  });

  it('caps and paces subscriptions when listGroups loads 40 rooms on an already-connected socket', async () => {
    setupRooms(40);
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fixture.sockets).toHaveLength(1);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(200);

    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(server.closedForQueueOverflow).toBe(false);
    expect(server.maxBurstObserved).toBeLessThanOrEqual(8);
    expect(server.rejectedErrors).toEqual([]);
    expect(fixture.sockets).toHaveLength(1);
    expect([...server.activeScopes].filter(s => s.startsWith('conversation:'))).toHaveLength(15);
  });

  it('rolls back an explicit scoped server error without closing the socket, and closes on pre-ready auth errors', async () => {
    setupRooms(3);
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);

    const firstSocket = fixture.sockets[0]!;
    Object.defineProperty(firstSocket, 'readyState', { value: 1, writable: true, configurable: true });
    firstSocket.emit('open');
    firstSocket.emit('message', JSON.stringify({ type: 'error', code: 'INVALID_TOKEN' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('Chat realtime server error', { code: 'INVALID_TOKEN' });
    expect(firstSocket.readyState).toBe(3);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fixture.sockets).toHaveLength(2);
    const secondSocket = fixture.sockets[1]!;
    const server = attachStrictServer(secondSocket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(500);

    const targetId = makeRoomId(2);
    expect(server.activeScopes.has(`conversation:${targetId}`)).toBe(true);
    secondSocket.emit('message', JSON.stringify({
      type: 'error',
      code: 'SUBSCRIPTION_LIMIT',
      scope: `conversation:${targetId}`,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(secondSocket.readyState).toBe(1);
    expect(warn).toHaveBeenCalledWith('Chat realtime server error', {
      code: 'SUBSCRIPTION_LIMIT',
      scope: `conversation:${targetId}`,
    });

    const hitsBefore = snapshotHits.get(targetId) ?? 0;
    expect((await service.getGroup(targetId)).ok).toBe(true);
    expect(snapshotHits.get(targetId)).toBeGreaterThan(hitsBefore);
  });

  it('does not reset reconnect backoff to 500ms when the socket closes shortly after ready', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    try {
      setupRooms(2);
      service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);
      await vi.advanceTimersByTimeAsync(2_000);

      const delays: number[] = [];
      for (let round = 0; round < 4; round += 1) {
        const socket = fixture.sockets.at(-1)!;
        attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
        await vi.advanceTimersByTimeAsync(200);
        const closedAt = Date.now();
        socket.emit('close', 1006);
        const beforeCount = fixture.sockets.length;
        while (fixture.sockets.length === beforeCount && Date.now() - closedAt < 20_000) {
          await vi.advanceTimersByTimeAsync(50);
        }
        expect(fixture.sockets).toHaveLength(beforeCount + 1);
        delays.push(Date.now() - closedAt);
      }

      expect(delays).toEqual([500, 1_000, 2_000, 4_000]);
    } finally {
      random.mockRestore();
    }
  });

  it('still delivers notifications and onGroupMessagesCreated when listGroups or getGroup refreshes an overflow room before the poll runs', async () => {
    setupRooms(20);
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);

    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(1_500);

    const overflowA = roomsMap.get(makeRoomId(1))!;
    const overflowB = roomsMap.get(makeRoomId(2))!;
    expect(server.activeScopes.has(`conversation:${overflowA.id}`)).toBe(false);
    expect(server.activeScopes.has(`conversation:${overflowB.id}`)).toBe(false);

    notify.mockClear();
    onGroupMessagesCreated.mockClear();

    appendIncomingMessage(overflowA, 'Arrived before listGroups refresh');
    expect((await service.listGroups()).ok).toBe(true);

    appendIncomingMessage(overflowB, 'Arrived before getGroup promotion');
    expect((await service.getGroup(overflowB.id)).ok).toBe(true);

    await vi.advanceTimersByTimeAsync(6_000);

    const notifiedGroupIds = new Set(notify.mock.calls.map(([event]) => (event as { groupId: string }).groupId));
    expect(notifiedGroupIds.has(overflowA.id)).toBe(true);
    expect(notifiedGroupIds.has(overflowB.id)).toBe(true);
    expect(onGroupMessagesCreated).toHaveBeenCalledWith(
      overflowA.id,
      expect.arrayContaining([expect.objectContaining({ threadRootId: null })]),
      expect.any(Function),
    );
    expect(onGroupMessagesCreated).toHaveBeenCalledWith(
      overflowB.id,
      expect.arrayContaining([expect.objectContaining({ threadRootId: null })]),
      expect.any(Function),
    );
  });

  it('retries fallback-metadata non-live room sync after a transient snapshot failure without losing the dirty change', async () => {
    setupRooms(20, { omitListHead: true });
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);

    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(1_500);

    const overflowRoom = roomsMap.get(makeRoomId(1))!;
    expect(server.activeScopes.has(`conversation:${overflowRoom.id}`)).toBe(false);

    notify.mockClear();
    onChanged.mockClear();
    attention.mockClear();

    appendIncomingMessage(overflowRoom, 'Missed during 503 snapshot outage');
    failSnapshotFor.add(overflowRoom.id);

    await vi.advanceTimersByTimeAsync(4_500);
    expect(notify).not.toHaveBeenCalled();

    failSnapshotFor.delete(overflowRoom.id);
    await vi.advanceTimersByTimeAsync(6_000);

    const notifiedGroupIds = new Set(notify.mock.calls.map(([event]) => (event as { groupId: string }).groupId));
    expect(notifiedGroupIds.has(overflowRoom.id)).toBe(true);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ groupId: overflowRoom.id, change: 'messages' }), undefined);
    expect(attention).toHaveBeenCalledWith(
      overflowRoom.id,
      expect.objectContaining({ messageId: makeMessageId(1, 2) }),
      expect.any(Function),
    );
  });

  it('delivers all missed messages across a 101-message non-live catch-up instead of dropping messages outside the 100-message snapshot window', async () => {
    deps.chatHistoryStore = createMemoryHistoryStore();
    setupRooms(20);
    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);

    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(1_500);

    const overflowRoom = roomsMap.get(makeRoomId(1))!;
    expect(server.activeScopes.has(`conversation:${overflowRoom.id}`)).toBe(false);

    notify.mockClear();
    onGroupMessagesCreated.mockClear();

    const firstMissed = appendIncomingMessage(overflowRoom, 'Missed message #1');
    for (let i = 2; i <= 101; i += 1) {
      appendIncomingMessage(overflowRoom, `Missed message #${i}`);
    }

    await vi.advanceTimersByTimeAsync(6_000);

    const createdCalls = onGroupMessagesCreated.mock.calls.filter(([roomId]) => roomId === overflowRoom.id);
    const totalCreated = createdCalls.reduce((sum, [, items]) => sum + (items as unknown[]).length, 0);
    expect(totalCreated).toBe(101);
    const notifiedMessageIds = new Set(
      notify.mock.calls
        .filter(([event]) => (event as { groupId: string }).groupId === overflowRoom.id)
        .map(([event]) => (event as { messageId: string }).messageId),
    );
    expect(notifiedMessageIds.has(firstMissed.id)).toBe(true);
  });

  it('invalidates cached thread previews when polling catches an edited reply outside the 100-message snapshot window', async () => {
    deps.chatHistoryStore = createMemoryHistoryStore();
    setupRooms(20);
    const overflowRoom = roomsMap.get(makeRoomId(1))!;
    const rootMsg = overflowRoom.messages[0]!;
    rootMsg.replyCount = 1;
    const replyMsg = appendIncomingMessage(overflowRoom, 'Original reply text', '2026-10-01T00:01:10.000Z', {
      threadRootId: rootMsg.id,
    });
    for (let i = 1; i <= 101; i += 1) {
      appendIncomingMessage(overflowRoom, `Later main message ${i}`, new Date(Date.UTC(2026, 9, 1, 0, 1, 10 + i)).toISOString());
    }
    overflowRoom.changeLog.length = 0;

    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(1_500);

    const beforeEdit = await service.getGroup(overflowRoom.id, { beforeSequence: 5, limit: 10 });
    expect(beforeEdit.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    const cachedBeforeEdit = await service.getGroup(overflowRoom.id, { beforeSequence: 5, limit: 10 });
    expect(cachedBeforeEdit.ok).toBe(true);
    if (!cachedBeforeEdit.ok) throw new Error(cachedBeforeEdit.errorCode);
    const rootBefore = cachedBeforeEdit.group.messages.find(m => m.id === rootMsg.id);
    expect(rootBefore?.threadPreview?.replies?.[0]?.text).toBe('Original reply text');

    for (let i = 6; i <= 20; i += 1) {
      expect((await service.getGroup(makeRoomId(i))).ok).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(server.activeScopes.has(`conversation:${overflowRoom.id}`)).toBe(false);

    overflowRoom.cursor += 1;
    overflowRoom.revision += 1;
    overflowRoom.updatedAt = new Date().toISOString();
    replyMsg.content = [{ type: 'text', text: 'Edited reply text' }];
    replyMsg.revision = 2;
    overflowRoom.changeLog.push({
      cursor: overflowRoom.cursor,
      type: 'message.updated',
      entityId: replyMsg.id,
      data: { message: structuredClone(replyMsg) },
    });

    await vi.advanceTimersByTimeAsync(4_500);

    const afterEdit = await service.getGroup(overflowRoom.id, { beforeSequence: 5, limit: 10 });
    expect(afterEdit.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    const refreshed = await service.getGroup(overflowRoom.id, { beforeSequence: 5, limit: 10 });
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) throw new Error(refreshed.errorCode);
    const rootAfter = refreshed.group.messages.find(m => m.id === rootMsg.id);
    expect(rootAfter?.threadPreview?.replies?.[0]?.text).toBe('Edited reply text');
  });

  it('polls overflow hidden auto-continue rooms to advance plans silently while skipping ordinary hidden rooms', async () => {
    setupRooms(17, { supportsListRemoval: true });
    const botId = '40000000-0000-4000-8000-000000000001';
    const hiddenAutoRoom = roomsMap.get(makeRoomId(1))!;
    const ordinaryHiddenRoom = roomsMap.get(makeRoomId(17))!;
    const planIdFor = (index: number) => `80000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

    let hiddenPlanStatus: 'running' | 'waiting' | 'done' = 'running';
    let hiddenStep0Status: 'running' | 'done' = 'running';
    const makePlan = (index: number, status: 'running' | 'waiting' | 'done', step0: 'running' | 'done') => ({
      id: planIdFor(index),
      revision: 3,
      kind: 'work',
      source_message_id: makeMessageId(index, 1),
      request_text: `ship ${index}`,
      organizer_id: botId,
      creator_id: SELF_ID,
      status,
      current_step: 0,
      created_at: '2026-10-03T00:00:00Z',
      updated_at: '2026-10-03T00:00:00Z',
      steps: [
        { position: 0, botId, botName: 'Bot', task: 'step 1', status: step0 },
        { position: 1, botId, botName: 'Bot', task: 'step 2', status: status === 'done' ? 'done' : 'pending' },
      ],
    });

    for (let i = 1; i <= 16; i += 1) {
      const roomId = makeRoomId(i);
      fixture.workspaceSettings.set(roomId, {
        projectDir: null,
        plans: {},
        autoContinue: true,
        startedHere: [planIdFor(i)],
      });
      plansByRoom.set(
        roomId,
        i === 1
          ? () => [makePlan(1, hiddenPlanStatus, hiddenStep0Status)]
          : () => [makePlan(i, 'running', 'running')],
      );
    }

    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(1_500);

    expect(await service.chatServer!.manage!({ groupId: hiddenAutoRoom.id, action: { type: 'hide' } })).toMatchObject({ ok: true });
    expect(await service.chatServer!.manage!({ groupId: ordinaryHiddenRoom.id, action: { type: 'hide' } })).toMatchObject({ ok: true });
    for (let i = 2; i <= 16; i += 1) {
      expect((await service.getGroup(makeRoomId(i))).ok).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(1_500);

    expect(server.activeScopes.has(`conversation:${hiddenAutoRoom.id}`)).toBe(false);
    expect(server.activeScopes.has(`conversation:${ordinaryHiddenRoom.id}`)).toBe(false);

    notify.mockClear();
    attention.mockClear();
    onChanged.mockClear();
    snapshotHits.clear();
    continuePlanCalls.length = 0;

    appendIncomingMessage(hiddenAutoRoom, 'Intermediate hidden room update while step 1 runs');
    appendIncomingMessage(ordinaryHiddenRoom, 'Ordinary hidden room update');

    await vi.advanceTimersByTimeAsync(5_000);

    expect(snapshotHits.get(hiddenAutoRoom.id) ?? 0).toBeGreaterThan(0);
    expect(snapshotHits.get(ordinaryHiddenRoom.id) ?? 0).toBe(0);
    expect(continuePlanCalls).toEqual([]);
    expect(notify.mock.calls.some(([event]) => (event as { groupId: string }).groupId === hiddenAutoRoom.id)).toBe(false);
    expect(attention.mock.calls.some(([roomId]) => roomId === hiddenAutoRoom.id)).toBe(false);
    expect(onChanged.mock.calls.some(([event]) => (event as { groupId: string }).groupId === hiddenAutoRoom.id)).toBe(false);

    hiddenPlanStatus = 'waiting';
    hiddenStep0Status = 'done';
    appendIncomingMessage(hiddenAutoRoom, 'Remote worker finished step 1');

    await vi.advanceTimersByTimeAsync(5_000);

    expect(continuePlanCalls).toContainEqual({
      roomId: hiddenAutoRoom.id,
      planId: planIdFor(1),
      body: expect.objectContaining({ action: 'continue' }),
    });
    expect(notify.mock.calls.some(([event]) => (event as { groupId: string }).groupId === hiddenAutoRoom.id)).toBe(false);
    expect(attention.mock.calls.some(([roomId]) => roomId === hiddenAutoRoom.id)).toBe(false);
    expect(snapshotHits.get(ordinaryHiddenRoom.id) ?? 0).toBe(0);

    const listed = await service.listGroups();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.groups.some(group => group.id === hiddenAutoRoom.id)).toBe(false);
      expect(listed.groups.some(group => group.id === ordinaryHiddenRoom.id)).toBe(false);
    }
    expect(await service.getGroup(hiddenAutoRoom.id)).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });

    hiddenPlanStatus = 'done';
    appendIncomingMessage(hiddenAutoRoom, 'Remote worker finished step 2');
    await vi.advanceTimersByTimeAsync(5_000);
    snapshotHits.clear();
    appendIncomingMessage(hiddenAutoRoom, 'Update after plan settled');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshotHits.get(hiddenAutoRoom.id) ?? 0).toBe(0);
  });

  it('bumps per-message reactionRevisions only when polled catch-up contains reaction.changed (with chatHistoryStore)', async () => {
    deps.chatHistoryStore = createMemoryHistoryStore();
    setupRooms(20);
    const overflowRoom = roomsMap.get(makeRoomId(1))!;
    const targetMsg = overflowRoom.messages[0]!;
    targetMsg.reactions = [{ emoji: '👍', count: 1, me: false }];

    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(1_500);

    const readRevisions = async () => {
      const result = await service.getGroup(overflowRoom.id);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.errorCode);
      return { room: result.group.reactionRevision, messages: result.group.reactionRevisions };
    };
    const demoteOverflowRoom = async () => {
      for (let i = 6; i <= 20; i += 1) {
        expect((await service.getGroup(makeRoomId(i))).ok).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect(server.activeScopes.has(`conversation:${overflowRoom.id}`)).toBe(false);
    };

    const initial = await readRevisions();
    expect(initial.messages).toEqual({});

    await demoteOverflowRoom();
    await vi.advanceTimersByTimeAsync(4_500);
    onChanged.mockClear();
    appendIncomingMessage(overflowRoom, 'Plain text message without reaction changes');
    await vi.advanceTimersByTimeAsync(4_500);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ groupId: overflowRoom.id, change: 'messages' }), undefined);
    expect(await readRevisions()).toEqual(initial);

    await demoteOverflowRoom();
    onChanged.mockClear();
    overflowRoom.cursor += 1;
    overflowRoom.revision += 1;
    overflowRoom.updatedAt = new Date().toISOString();
    overflowRoom.changeLog.push({
      cursor: overflowRoom.cursor,
      type: 'reaction.changed',
      entityId: targetMsg.id,
      data: { emoji: '👍', present: false, message: structuredClone(targetMsg) },
    });
    overflowRoom.cursor += 1;
    overflowRoom.revision += 1;
    overflowRoom.updatedAt = new Date().toISOString();
    overflowRoom.changeLog.push({
      cursor: overflowRoom.cursor,
      type: 'reaction.changed',
      entityId: targetMsg.id,
      data: { emoji: '👍', present: true, message: structuredClone(targetMsg) },
    });

    await vi.advanceTimersByTimeAsync(4_500);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ groupId: overflowRoom.id, change: 'messages' }), undefined);
    const afterSwap = await readRevisions();
    expect(afterSwap).toEqual({ room: initial.room, messages: { [targetMsg.id]: 2 } });

    await demoteOverflowRoom();
    await vi.advanceTimersByTimeAsync(4_500);
    expect(await readRevisions()).toEqual(afterSwap);
  });

  it('resets room reactionRevision on changed non-live snapshot poll without chatHistoryStore and stays stable when unchanged', async () => {
    setupRooms(20);
    const overflowRoom = roomsMap.get(makeRoomId(1))!;
    const targetMsg = overflowRoom.messages[0]!;
    targetMsg.reactions = [{ emoji: '👍', count: 1, me: false }];

    service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);
    expect((await service.listGroups()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets[0]!;
    const server = attachStrictServer(socket, { maxSubscriptions: 16, maxBurstQueue: 32 });
    await vi.advanceTimersByTimeAsync(1_500);

    const readRoomRevision = async () => {
      const result = await service.getGroup(overflowRoom.id);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.errorCode);
      return result.group.reactionRevision!;
    };
    const demoteOverflowRoom = async () => {
      for (let i = 6; i <= 20; i += 1) {
        expect((await service.getGroup(makeRoomId(i))).ok).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect(server.activeScopes.has(`conversation:${overflowRoom.id}`)).toBe(false);
    };

    const initialRevision = await readRoomRevision();
    await demoteOverflowRoom();
    await vi.advanceTimersByTimeAsync(4_500);
    expect(await readRoomRevision()).toBe(initialRevision);

    await demoteOverflowRoom();
    overflowRoom.cursor += 2;
    overflowRoom.revision += 2;
    overflowRoom.updatedAt = new Date().toISOString();
    await vi.advanceTimersByTimeAsync(4_500);
    const afterSwapRevision = await readRoomRevision();
    expect(afterSwapRevision).toBeGreaterThan(initialRevision);

    await demoteOverflowRoom();
    await vi.advanceTimersByTimeAsync(4_500);
    expect(await readRoomRevision()).toBe(afterSwapRevision);
  });

  describe('requests for a change in a busy group', () => {
    let muted = false;
    async function connectLiveRooms(count: number) {
      muted = false;
      setupRooms(count);
      const respond = fixture.handle.getMockImplementation()!;
      fixture.handle.mockImplementation((route, method, body) => {
        const reply = respond(route, method, body);
        if (route.endsWith('/snapshot')) {
          const snapshot = reply.body as { room: Record<string, unknown>; reads: Array<{ muted: boolean }> };
          snapshot.room.default_notification_scope = 'mentions';
          snapshot.reads[0]!.muted = muted;
        }
        return reply;
      });
      deps.chatHistoryStore = createMemoryHistoryStore();
      service = withChatServer({ dispose: vi.fn() } as unknown as BotGroupChatService, deps);
      expect((await service.listGroups()).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      const socket = fixture.sockets[0]!;
      const server = attachStrictServer(socket);
      await vi.advanceTimersByTimeAsync(9_000);
      fixture.handle.mockClear();
      return { server, socket };
    }
    const requests = (part: string) => fixture.handle.mock.calls.map(([route]) => route).filter(route => route.includes(part));

    it('does not reread the group for a message that raises no notification', async () => {
      const { server } = await connectLiveRooms(3);
      const room = roomsMap.get(makeRoomId(3))!;
      appendIncomingMessage(room, 'Not for you');
      server.pushRoomMessage(room);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(requests('/snapshot')).toEqual([]);
      expect(notify).not.toHaveBeenCalled();
    });

    it('confirms a mention with one read before notifying, and stays quiet when the group was muted elsewhere', async () => {
      const { server } = await connectLiveRooms(3);
      const room = roomsMap.get(makeRoomId(3))!;
      const mention = () => {
        appendIncomingMessage(room, 'For you').mentions = [SELF_ID];
        server.pushRoomMessage(room);
      };
      mention();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(notify).toHaveBeenCalledOnce();
      expect(requests('/snapshot')).toHaveLength(1);
      muted = true;
      mention();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(notify).toHaveBeenCalledOnce();
    });

    it('still notifies a mention once when catch-up reads fail but the group itself can be read', async () => {
      const { server, socket } = await connectLiveRooms(3);
      for (let beat = 0; beat < 2; beat += 1) {
        await vi.advanceTimersByTimeAsync(20_000);
        socket.emit('ping');
      }
      const respond = fixture.handle.getMockImplementation()!;
      fixture.handle.mockImplementation((route, method, body) => route.startsWith('/changes?')
        ? { status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE' } } } : respond(route, method, body));
      const room = roomsMap.get(makeRoomId(3))!;
      appendIncomingMessage(room, 'For you').mentions = [SELF_ID];
      server.pushRoomMessage(room);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(notify).toHaveBeenCalledOnce();
    });

    const mentionTwice = async (server: ReturnType<typeof attachStrictServer>, room: RoomFixture) => {
      const ids: string[] = [];
      for (const text of ['First for you', 'Second for you']) {
        const message = appendIncomingMessage(room, text);
        message.mentions = [SELF_ID];
        ids.push(message.id);
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(3_000);
      }
      return ids;
    };
    const expectNoRereadForOrdinaryMessage = async (server: ReturnType<typeof attachStrictServer>, room: RoomFixture) => {
      fixture.handle.mockClear();
      appendIncomingMessage(room, 'Not for you');
      server.pushRoomMessage(room);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(requests('/snapshot')).toEqual([]);
    };
    const rateLimit = (limited: (route: string) => boolean) => {
      const respond = fixture.handle.getMockImplementation()!;
      fixture.handle.mockImplementation((route, method, body) => limited(route)
        ? { status: 429, headers: { 'retry-after': '60' }, body: { error: { code: 'RATE_LIMITED' } } } : respond(route, method, body));
    };

    it('notifies both mentions after a reconnect whose background refresh was rate limited', async () => {
      const { socket } = await connectLiveRooms(3);
      const room = roomsMap.get(makeRoomId(3))!;
      rateLimit(route => route.startsWith('/conversations?'));
      socket.close();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fixture.sockets).toHaveLength(2);
      const server = attachStrictServer(fixture.sockets[1]!);
      await vi.advanceTimersByTimeAsync(9_000);
      expect((await service.chatServer!.thread({ groupId: room.id, rootId: room.messages[0]!.id })).ok).toBe(true);
      const mentions = await mentionTwice(server, room);
      expect(notify.mock.calls.map(([event]) => event.messageId)).toEqual(mentions);
      await expectNoRereadForOrdinaryMessage(server, room);
    });

    it('notifies both mentions in a group joined while its first refresh was rate limited', async () => {
      const { server, socket } = await connectLiveRooms(3);
      const room = createRooms(4).get(makeRoomId(4))!;
      roomsMap.set(room.id, room);
      rateLimit(route => route === `/conversations/${room.id}/executions`);
      socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${SELF_ID}`, cursor: '1',
        changes: [{ type: 'membership.changed', entityId: room.id, data: { actorId: SELF_ID, state: 'joined' } }] }));
      await vi.advanceTimersByTimeAsync(1_000);
      await service.listGroups();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(server.activeScopes.has(`conversation:${room.id}`)).toBe(true);
      const mentions = await mentionTwice(server, room);
      expect(notify.mock.calls.map(([event]) => event.messageId)).toEqual(mentions);
      await expectNoRereadForOrdinaryMessage(server, room);
    });

    describe('the first mention after the alert start point moves', () => {
      const notified = () => notify.mock.calls.map(([event]) => event.messageId);
      const mentionIn = (room: RoomFixture, text: string, createdAt = new Date().toISOString()) => {
        const message = appendIncomingMessage(room, text, createdAt);
        message.mentions = [SELF_ID];
        return message;
      };
      const serverClock = (skewMs: number) => {
        const respond = fixture.handle.getMockImplementation()!;
        fixture.handle.mockImplementation((route, method, body) => {
          const reply = respond(route, method, body);
          return { ...reply, headers: { ...reply.headers, date: new Date(Date.now() + skewMs).toUTCString() } };
        });
        return () => new Date(Date.now() + skewMs).toISOString();
      };
      async function reopen(socket: (typeof fixture.sockets)[number], whileAway: () => void, awayMs = 5_000) {
        const count = fixture.sockets.length;
        socket.close();
        whileAway();
        await vi.advanceTimersByTimeAsync(awayMs);
        expect(fixture.sockets).toHaveLength(count + 1);
        fixture.handle.mockClear();
        return attachStrictServer(fixture.sockets[count]!, { replayFrom: () => roomsMap });
      }

      const slowNetwork = (latencyMs: number) => {
        const respond = fixture.handle.getMockImplementation()!;
        fixture.handle.mockImplementation((route, method, body) => new Promise(resolve => {
          setTimeout(() => resolve(respond(route, method, body)), latencyMs);
        }) as never);
      };

      it.each([0, 5])('notifies a mention that lands before the reconnect refresh finishes, with %i missed offline', async missed => {
        const { socket } = await connectLiveRooms(3);
        slowNetwork(400);
        const room = roomsMap.get(makeRoomId(3))!;
        const server = await reopen(socket, () => { for (let n = 0; n < missed; n += 1) mentionIn(room, `Missed ${n}`); });
        await vi.advanceTimersByTimeAsync(300);
        const live = mentionIn(room, 'Live');
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(notified()).toEqual([live.id]);
        const next = mentionIn(room, 'Next');
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(notified()).toEqual([live.id, next.id]);
      });

      it.each([0, 5])('notifies a mention after a reconnect while background reads are rate limited, with %i missed offline', async missed => {
        const { socket } = await connectLiveRooms(3);
        const room = roomsMap.get(makeRoomId(3))!;
        rateLimit(route => route.startsWith('/conversations?'));
        const server = await reopen(socket, () => { for (let n = 0; n < missed; n += 1) mentionIn(room, `Missed ${n}`); });
        await vi.advanceTimersByTimeAsync(9_000);
        fixture.handle.mockClear();
        const live = mentionIn(room, 'Live');
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(notified()).toEqual([live.id]);
        expect(requests(`/conversations/${room.id}/snapshot`).length).toBeLessThanOrEqual(1);
      });

      it.each([['behind', 10 * 60_000], ['ahead', -10 * 60_000]])('uses server time when this computer clock is %s', async (_label, skewMs) => {
        const { socket } = await connectLiveRooms(3);
        const serverNow = serverClock(skewMs);
        for (let n = 0; n < 12; n += 1) {
          await service.listGroups();
          await vi.advanceTimersByTimeAsync(1_370);
        }
        rateLimit(route => route.startsWith('/conversations?'));
        slowNetwork(100);
        const room = roomsMap.get(makeRoomId(3))!;
        const server = await reopen(socket, () => { mentionIn(room, 'Missed', serverNow()); });
        await vi.advanceTimersByTimeAsync(100);
        const live = mentionIn(room, 'Live', serverNow());
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(notified()).toEqual([live.id]);
      });

      it.each([
        ['ahead', 'back', 3_600_000], ['ahead', 'there', 3_600_000], ['behind', 'back', -3_600_000], ['behind', 'there', -3_600_000],
      ])('tells live from missed after this computer clock jumped %s and the first responses were slow on the way %s', async (_label, way, jumpMs) => {
        const { socket } = await connectLiveRooms(3);
        let wallAheadMs = 0;
        const serverNow = () => new Date(Date.now() - wallAheadMs);
        const respond = fixture.handle.getMockImplementation()!;
        let slow = false;
        fixture.handle.mockImplementation((route, method, body) => {
          const answer = () => {
            const reply = respond(route, method, body);
            return { ...reply, headers: { ...reply.headers, date: serverNow().toUTCString() } };
          };
          const early = way === 'back' ? answer() : undefined;
          return new Promise(resolve => { setTimeout(() => resolve(early ?? answer()), slow ? 9_000 : 80); }) as never;
        });
        const room = roomsMap.get(makeRoomId(3))!;
        const server = await reopen(socket, () => {
          vi.setSystemTime(Date.now() + jumpMs);
          wallAheadMs = jumpMs;
          slow = true;
          setTimeout(() => mentionIn(room, 'Missed', serverNow().toISOString()), 3_500);
        });
        await vi.advanceTimersByTimeAsync(1_500);
        const live = mentionIn(room, 'Live', serverNow().toISOString());
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(6_000);
        expect(notified()).toEqual([]);
        slow = false;
        await vi.advanceTimersByTimeAsync(40_000);
        expect(notified()).toEqual([live.id]);
      });

      it.each([['kept running', 3_600_000], ['stood still', 0]])('notifies the first mention after waking from sleep when the steady clock %s', async (_label, steadyMs) => {
        let woke = () => {};
        deps.watchConnectivity = onChange => { woke = onChange; return () => {}; };
        const { socket } = await connectLiveRooms(3);
        const serverNow = serverClock(0);
        slowNetwork(100);
        const room = roomsMap.get(makeRoomId(3))!;
        const steady = performance.now.bind(performance);
        const asleep = vi.spyOn(performance, 'now').mockImplementation(() => steady() + steadyMs);
        vi.setSystemTime(Date.now() + 3_600_000);
        mentionIn(room, 'While asleep', new Date(Date.now() - 60_000).toISOString());
        mentionIn(room, 'Just before waking', new Date(Date.now() - 2_000).toISOString());
        woke();
        await vi.advanceTimersByTimeAsync(8_000);
        expect(socket.terminate).toHaveBeenCalledOnce();
        expect(fixture.sockets).toHaveLength(2);
        const server = attachStrictServer(fixture.sockets[1]!, { replayFrom: () => roomsMap });
        await vi.advanceTimersByTimeAsync(1_250);
        const live = mentionIn(room, 'Live', serverNow());
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(10_000);
        asleep.mockRestore();
        expect(notified()).toEqual([live.id]);
      });

      it('keeps a waiting mention when an invite link reopens a group this account already joined', async () => {
        const { server } = await connectLiveRooms(3);
        const room = roomsMap.get(makeRoomId(3))!;
        const respond = fixture.handle.getMockImplementation()!;
        fixture.handle.mockImplementation((route, method, body) => route === '/public-addresses/join'
          ? { body: { groupId: room.id } } : respond(route, method, body));
        const live = mentionIn(room, 'Live');
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(500);
        expect((await service.chatServer!.acceptInvite({ link: 'cindy://public-group/cindy', clientId: '70000000-0000-4000-8000-000000000002' })).ok).toBe(true);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(notified()).toEqual([live.id]);
      });

      it('keeps a muted group quiet for the first mention after a reconnect', async () => {
        const { socket } = await connectLiveRooms(3);
        slowNetwork(400);
        muted = true;
        const room = roomsMap.get(makeRoomId(3))!;
        const server = await reopen(socket, () => undefined);
        await vi.advanceTimersByTimeAsync(300);
        mentionIn(room, 'Live');
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(notified()).toEqual([]);
      });

      it('notifies a mention after a reconnect in a group beyond the live subscription limit', async () => {
        const { socket } = await connectLiveRooms(18);
        const room = roomsMap.get(makeRoomId(1))!;
        slowNetwork(400);
        const server = await reopen(socket, () => { mentionIn(room, 'Missed'); });
        await vi.advanceTimersByTimeAsync(300);
        expect(server.activeScopes.has(`conversation:${room.id}`)).toBe(false);
        const live = mentionIn(room, 'Live');
        await vi.advanceTimersByTimeAsync(20_000);
        expect(notified()).toEqual([live.id]);
      });

      it.each([0, 3_600_000, -3_600_000])('notifies a mention sent right after this account is added to a group, not the earlier conversation, with this clock off by %i ms', async aheadMs => {
        const { socket } = await connectLiveRooms(3);
        const serverNow = serverClock(-aheadMs);
        await reopen(socket, () => undefined);
        await vi.advanceTimersByTimeAsync(10_000);
        const room = createRooms(4).get(makeRoomId(4))!;
        mentionIn(room, 'Before joining', serverNow());
        await vi.advanceTimersByTimeAsync(5_000);
        roomsMap.set(room.id, room);
        fixture.sockets[1]!.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${SELF_ID}`, cursor: '1',
          changes: [{ type: 'membership.changed', entityId: room.id, data: { state: 'joined' } }] }));
        await vi.advanceTimersByTimeAsync(1_100);
        const live = mentionIn(room, 'Welcome', serverNow());
        await vi.advanceTimersByTimeAsync(1_000);
        await service.listGroups();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(notified()).toEqual([live.id]);
      });

      it('stays quiet for the history replayed after opening an invite link', async () => {
        const { socket } = await connectLiveRooms(3);
        const room = createRooms(4).get(makeRoomId(4))!;
        for (let n = 0; n < 5; n += 1) { mentionIn(room, `Earlier ${n}`); await vi.advanceTimersByTimeAsync(2_000); }
        socket.close();
        await vi.advanceTimersByTimeAsync(5_000);
        const server = attachStrictServer(fixture.sockets[1]!, { replayFrom: () => roomsMap });
        await vi.advanceTimersByTimeAsync(9_000);
        for (let n = 0; n < 5; n += 1) { mentionIn(room, `Recent ${n}`); await vi.advanceTimersByTimeAsync(2_000); }
        roomsMap.set(room.id, room);
        const respond = fixture.handle.getMockImplementation()!;
        fixture.handle.mockImplementation((route, method, body) => route === '/public-addresses/join'
          ? { body: { groupId: room.id, status: 'joined' } } : respond(route, method, body));
        expect((await service.chatServer!.acceptInvite({ link: 'cindy://public-group/cindy', clientId: '70000000-0000-4000-8000-000000000001' })).ok).toBe(true);
        await vi.advanceTimersByTimeAsync(9_000);
        expect(server.activeScopes.has(`conversation:${room.id}`)).toBe(true);
        expect(notified()).toEqual([]);
        const live = mentionIn(room, 'Live');
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(notified()).toEqual([live.id]);
      });
    });

    it('notifies replies in a topic as soon as another device follows it, without rereading for unfollowed ones', async () => {
      const { server, socket } = await connectLiveRooms(3);
      const room = roomsMap.get(makeRoomId(3))!;
      const rootId = room.messages[0]!.id;
      const reads = [{ thread_key: 'main', read_seq: '0', following: false, muted: false, notification_scope: 'all' }];
      const respond = fixture.handle.getMockImplementation()!;
      fixture.handle.mockImplementation((route, method, body) => {
        const reply = respond(route, method, body);
        if (route.endsWith('/snapshot')) (reply.body as { reads: unknown }).reads = reads;
        return reply;
      });
      const readChanged = async (cursor: string, data: Record<string, unknown>) => {
        socket.emit('message', JSON.stringify({ type: 'changes', scope: `actor:${SELF_ID}`, cursor,
          changes: [{ type: 'read.changed', entityId: room.id, data: { readSeq: '0', muted: false, markedUnread: false, ...data } }] }));
        await vi.advanceTimersByTimeAsync(1_000);
      };
      const reply = async () => {
        const message = appendIncomingMessage(room, 'Reply', undefined, { threadRootId: rootId });
        server.pushRoomMessage(room);
        await vi.advanceTimersByTimeAsync(3_000);
        return message.id;
      };
      await readChanged('1', { threadRootId: null, following: false, notificationScope: 'all' });
      fixture.handle.mockClear();
      await reply();
      expect(notify).not.toHaveBeenCalled();
      expect(requests('/snapshot')).toEqual([]);
      reads.push({ thread_key: rootId, read_seq: '0', following: true, muted: false, notification_scope: 'all' });
      await readChanged('2', { threadRootId: rootId, following: true, notificationScope: null });
      const followed = await reply();
      expect(notify.mock.calls.map(([event]) => event.messageId)).toEqual([followed]);
    });

    it('refreshes only the reacted message and shows the new badge', async () => {
      const { socket } = await connectLiveRooms(3);
      const room = roomsMap.get(makeRoomId(3))!;
      expect((await service.getGroup(room.id)).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(3_000);
      fixture.handle.mockClear();
      const message = room.messages[0]!;
      const { reactions: _omitted, ...pushed } = message;
      message.reactions = [{ emoji: '👍', count: 1, me: false }];
      room.cursor += 1;
      const change = { type: 'reaction.changed', entityId: message.id, data: { emoji: '👍', present: true, message: pushed } };
      room.changeLog.push({ cursor: room.cursor, ...change });
      socket.emit('message', JSON.stringify({ type: 'changes', scope: `conversation:${room.id}`, cursor: String(room.cursor), changes: [change] }));
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await service.listGroups()).ok).toBe(true);
      expect(requests('/messages?')).toEqual([]);
      const opened = await service.getGroup(room.id);
      if (!opened.ok) throw new Error(opened.errorCode);
      expect(opened.group.messages[0]?.reactions).toEqual([{ emoji: '👍', count: 1, me: false }]);
      expect(requests('/snapshot')).toEqual([]);
      expect(requests('/messages?')).toEqual([`/conversations/${room.id}/messages?limit=1&before=2`]);
    });

    it('lists idle groups without asking each unchanged group for changes', async () => {
      const { server, socket } = await connectLiveRooms(7);
      for (let beat = 0; beat < 4; beat += 1) {
        await vi.advanceTimersByTimeAsync(20_000);
        socket.emit('ping');
      }
      expect(fixture.sockets).toHaveLength(1);
      const room = roomsMap.get(makeRoomId(7))!;
      appendIncomingMessage(room, 'Only this one moved');
      server.pushRoomMessage(room);
      await vi.advanceTimersByTimeAsync(700);
      fixture.handle.mockClear();
      const listed = await service.listGroups();
      expect(listed.ok && listed.groups).toHaveLength(7);
      expect(requests('/changes?')).toEqual([]);
      expect(requests('/snapshot')).toEqual([]);
    });
  });
});

describe('createChatRoomSubscriptions core priority and ordering', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-10-10T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prioritizes running rooms over opened rooms over recent activity, and unsubscribes before subscribing at capacity', () => {
    const rooms = new Map<string, string>();
    const running = new Set<string>();
    const frames: Array<{ type: string; scope: string; after?: string }> = [];
    const demoted: string[] = [];
    const subs = createChatRoomSubscriptions({
      isCurrent: () => true,
      isSocketOpen: () => true,
      sendFrame: frame => { frames.push(frame); },
      allRooms: () => rooms,
      isHidden: () => false,
      isRunning: id => running.has(id),
      onRoomDemoted: id => { demoted.push(id); },
    });

    for (let i = 1; i <= 18; i += 1) {
      const id = makeRoomId(i);
      rooms.set(id, '1');
      subs.noteRoom(id, { activityAt: i * 1_000 });
    }
    subs.onSocketReady();
    vi.advanceTimersByTime(1_000);

    expect(frames.filter(f => f.type === 'subscribe')).toHaveLength(15);
    expect(subs.isLive(makeRoomId(18))).toBe(true);
    expect(subs.isLive(makeRoomId(4))).toBe(true);
    expect(subs.isLive(makeRoomId(1))).toBe(false);
    expect(subs.isLive(makeRoomId(2))).toBe(false);

    frames.length = 0;
    subs.noteRoom(makeRoomId(2), { opened: true });
    subs.reconcile();
    expect(frames).toEqual([
      { type: 'unsubscribe', scope: `conversation:${makeRoomId(4)}` },
      { type: 'subscribe', scope: `conversation:${makeRoomId(2)}`, after: '1' },
    ]);
    expect(demoted).toContain(makeRoomId(4));
    expect(subs.isLive(makeRoomId(2))).toBe(true);
    expect(subs.isLive(makeRoomId(4))).toBe(false);

    for (let i = 3; i <= 18; i += 1) {
      subs.noteRoom(makeRoomId(i), { opened: true });
    }
    subs.reconcile();
    vi.advanceTimersByTime(1_000);
    frames.length = 0;
    running.add(makeRoomId(1));
    subs.reconcile();
    expect(frames[0]?.type).toBe('unsubscribe');
    expect(frames[1]).toEqual({ type: 'subscribe', scope: `conversation:${makeRoomId(1)}`, after: '1' });
    expect(subs.isLive(makeRoomId(1))).toBe(true);

    const fallbackRoom = makeRoomId(3);
    expect(subs.detectListChange({ id: fallbackRoom, revision: 1, updated_at: '2026-10-10T00:00:00Z' }, '1')).toBe(false);
    expect(subs.detectListChange({ id: fallbackRoom, revision: 2, updated_at: '2026-10-10T00:01:00Z' }, '1')).toBe(true);
    expect(subs.detectListChange({ id: fallbackRoom, revision: 2, updated_at: '2026-10-10T00:01:00Z' }, '1')).toBe(true);
    subs.noteSnapshot(fallbackRoom, {
      room: { revision: 2, updated_at: '2026-10-10T00:01:00Z' },
      messages: [],
    });
    expect(subs.detectListChange({ id: fallbackRoom, revision: 2, updated_at: '2026-10-10T00:01:00Z' }, '1')).toBe(false);
    expect(subs.detectListChange({ id: fallbackRoom, head: '5', revision: 2, updated_at: '2026-10-10T00:01:00Z' }, '5')).toBe(false);
    expect(subs.detectListChange({ id: fallbackRoom, head: '6', revision: 2, updated_at: '2026-10-10T00:01:00Z' }, '5')).toBe(true);

    subs.dispose();
  });
});
