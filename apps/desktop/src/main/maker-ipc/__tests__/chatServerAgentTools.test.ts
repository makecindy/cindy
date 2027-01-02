import { buildBotGroupLiveTaskCard } from '@cindy/maker-shared/botGroupChat';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { resolveHelperSurface } from '../../mcp-integrations/helperSurface.js';
import { createDesktopTaskActionAuthorizer } from '../taskActionHost.js';
import { createDbClient, type DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { createChatGroupQuote } from '../chatGroupQuote.js';
import { ChatResponseError } from '../chatServerErrors.js';
import { createChatGroupProjection, type ChatRequest, type Member, type Message, type Room, type Snapshot } from '../chatServerGroupCore.js';
import {
  createChatServerAgentTools,
  type ChatServerAgentToolsPorts,
  type GroupPluginMarket,
} from '../chatServerAgentTools.js';
import { CHAT_MEDIA_MAX_BYTES, createChatMediaCore } from '../chatServerMediaCore.js';
import { createChatReplyImagePreparer } from '../chatServerReplyImagesCore.js';
import { createGroupToolAuthorityRegistry, GroupToolDenial } from '../botGroupToolAuthorizationCore.js';
import { createGroupChatToolCallbacks } from '../../mcp-integrations/groupChatToolCallbacks.js';
import { buildWireMessageSourceNote } from '../messageSourceNote.js';

const SELF_ID = '10000000-0000-4000-8000-000000000001';
const PEER_HUMAN_ID = '10000000-0000-4000-8000-000000000002';
const BOT_ACTOR_ID = '10000000-0000-4000-8000-000000000003';
const ASSISTANT_ID = '10000000-0000-4000-8000-000000000004';
const ROOM_ALPHA = '20000000-0000-4000-8000-000000000001';
const ROOM_BETA = '20000000-0000-4000-8000-000000000002';
const MSG_MAIN_USER = '30000000-0000-4000-8000-000000000001';
const MSG_MAIN_BOT = '30000000-0000-4000-8000-000000000002';
const MSG_THREAD_REPLY_1 = '30000000-0000-4000-8000-000000000003';
const MSG_SHARED = '30000000-0000-4000-8000-000000000098';

function makeRoom(id: string, name: string, topic = ''): Room {
  return {
    id,
    kind: 'group',
    state: 'joined',
    name,
    topic,
    description: `${name} 简介`,
    response_mode: 'all',
    speaking_mode: 'auto',
    allow_member_mention_all: false,
    allow_mention_all_bots: true,
    created_at: '2026-12-01T10:00:00.000000Z',
    updated_at: '2026-12-01T10:05:00.000000Z',
    revision: 1,
    archived: false,
    dissolved_at: null,
    public_address: id === ROOM_ALPHA ? 'alpha-team' : null,
  };
}

const MEMBERS: Member[] = [
  {
    id: SELF_ID,
    kind: 'human',
    name: 'Dash',
    displayName: 'Dash',
    state: 'joined',
    role: 'member',
    avatar: null,
    nickname: null,
    ownerActorId: SELF_ID,
    ownerName: 'Dash',
    guestAccess: 'none',
    accessRevision: 1,
  },
  {
    id: PEER_HUMAN_ID,
    kind: 'human',
    name: 'Alice',
    displayName: 'Alice Wang',
    state: 'joined',
    role: 'owner',
    avatar: null,
    nickname: null,
    ownerActorId: PEER_HUMAN_ID,
    ownerName: 'Alice Wang',
    guestAccess: 'none',
    accessRevision: 1,
  },
  {
    id: BOT_ACTOR_ID,
    kind: 'bot',
    name: 'Nova',
    displayName: 'Nova',
    state: 'joined',
    role: 'member',
    avatar: null,
    nickname: null,
    ownerActorId: SELF_ID,
    ownerName: 'Dash',
    guestAccess: 'tools',
    accessRevision: 1,
  },
  {
    id: ASSISTANT_ID,
    kind: 'bot',
    name: 'Cindy',
    displayName: 'Cindy',
    state: 'joined',
    role: 'member',
    avatar: null,
    nickname: null,
    ownerActorId: ASSISTANT_ID,
    ownerName: 'Cindy',
    guestAccess: 'none',
    accessRevision: 1,
    assistant: true,
  },
];

function makeMessage(partial: Partial<Message> & Pick<Message, 'id' | 'seq' | 'authorId'>): Message {
  const member = MEMBERS.find(m => m.id === partial.authorId);
  return {
    id: partial.id,
    seq: partial.seq,
    authorId: partial.authorId,
    author: partial.author ?? { kind: member?.kind ?? 'human', name: member?.displayName ?? 'User' },
    content: partial.content ?? [{ type: 'text', text: `msg-${partial.seq}` }],
    origin: partial.origin ?? (member?.kind === 'bot' ? 'bot' : 'user'),
    createdAt: partial.createdAt ?? '2026-12-01T10:01:00.000000Z',
    deleted: partial.deleted ?? false,
    threadRootId: partial.threadRootId ?? null,
    replyCount: partial.replyCount ?? 0,
    reactions: partial.reactions ?? [],
    ...(partial.mentions ? { mentions: partial.mentions } : {}),
  };
}

describe('chatServerAgentTools + groupChatToolCallbacks', () => {
  let db: DbClient;
  const releases: Array<() => void> = [];
  const authorityRegistry = createGroupToolAuthorityRegistry(
    temporary => new GroupToolDenial(temporary ? 'unavailable' : 'denied', temporary),
  );

  beforeAll(async () => {
    db = await createDbClient({ transport: 'worker-thread', useInlineWorker: true });
    for (const stmt of [
      `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, cleared_at INTEGER, remote_host_id TEXT, working_dir TEXT)`,
      `INSERT INTO sessions (id, source, status, cleared_at) VALUES ('bot-private', 'bot', 'active', NULL), ('lane-owner', 'bot', 'active', NULL)`,
      `CREATE TABLE bot_profiles (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL
      )`,
      `CREATE TABLE bot_session_links (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        route_key TEXT,
        archived_at INTEGER,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE orca_teams (
        id TEXT PRIMARY KEY,
        lead_session_id TEXT NOT NULL,
        status TEXT NOT NULL
      )`,
      `CREATE TABLE orca_workers (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        session_id TEXT NOT NULL
      )`,
      `CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_use_id TEXT,
        agent_meta TEXT,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      )`,
      `CREATE TABLE media_refs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        ref_kind TEXT NOT NULL,
        ref_id TEXT NOT NULL,
        origin_kind TEXT,
        origin_id TEXT,
        origin_session_id TEXT,
        created_at INTEGER NOT NULL
      )`,
      `INSERT INTO bot_profiles (id, status) VALUES
        ('bot-nova', 'active'),
        ('bot-paused', 'archived')`,
      `INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES
        ('link-group-owner', 'bot-nova', 'lane-owner', 'group', 1),
        ('link-group-guest', 'bot-nova', 'lane-guest', 'group', 1),
        ('link-canonical', 'bot-nova', 'bot-private', 'canonical', 1),
        ('link-archived-bot', 'bot-paused', 'bot-paused-private', 'canonical', 1)`,
      `INSERT INTO orca_teams (id, lead_session_id, status) VALUES
        ('team-cindy', 'cindy-group-session', 'active'),
        ('team-guest', 'lane-guest', 'active')`,
      `INSERT INTO orca_workers (id, team_id, session_id) VALUES
        ('w-1', 'team-cindy', 'worker-from-cindy'),
        ('w-2', 'team-guest', 'worker-from-guest')`,
    ]) {
      await db.exec(stmt);
    }
  });

  beforeEach(() => {
    setCurrentDbClient(db, 'owner-dash');
  });

  afterEach(() => {
    releases.splice(0).forEach(fn => fn());
  });

  afterAll(async () => {
    clearCurrentDbClient(db);
    await db.dispose();
  });

  function createHarness(
    opts: {
      supportsMessageSearch?: boolean;
      pluginMarket?: GroupPluginMarket;
      canPostAsBot?: (actorId: string) => boolean;
      ensureAssistantSessionsReady?: () => Promise<void>;
      assistantSessions?: () => Record<string, { sessionId: string }>;
      extraRooms?: Room[];
      extraMembers?: Member[];
      onSnapshot?: (roomId: string) => void;
      onSharePost?: () => void;
      legacySearchOverride?: (roomId: string, url: URL) => Message[];
      extraMessages?: Record<string, Message[]>;
      listMessagesOverride?: (roomId: string, url: URL) => Message[] | undefined;
      threadsOverride?: (
        roomId: string,
      ) => Array<{ replyCount: number; lastReplySeq: string; lastReplyAt: string; root: Message; latestReply: Message }> | undefined;
      onPostMessage?: (roomId: string, payload: Record<string, unknown>) => { id: string; seq: string } | void;
      uploadMedia?: ChatServerAgentToolsPorts['uploadMedia'];
      attachments?: Omit<NonNullable<ChatServerAgentToolsPorts['attachments']>, 'translate'>
        & Partial<Pick<NonNullable<ChatServerAgentToolsPorts['attachments']>, 'translate'>>;
    } = {},
  ) {
    let supportsMessageSearch = opts.supportsMessageSearch ?? true;
    const rooms = [
      makeRoom(ROOM_ALPHA, 'Cindy 研发讨论', '桌面与云端同步'),
      makeRoom(ROOM_BETA, '设计评审群', '视觉走查'),
      ...(opts.extraRooms ?? []),
    ];
    const messagesByRoom = new Map<string, Message[]>([
      [
        ROOM_ALPHA,
        [
          makeMessage({
            id: MSG_MAIN_USER,
            seq: '10',
            authorId: PEER_HUMAN_ID,
            content: [{ type: 'text', text: '今天下午发版计划确认了吗？' }],
            mentions: [SELF_ID],
            replyCount: 1,
          }),
          makeMessage({
            id: MSG_MAIN_BOT,
            seq: '11',
            authorId: BOT_ACTOR_ID,
            content: [{ type: 'text', text: '服务端索引已经就绪。' }],
            reactions: [{ emoji: '👍', count: 2, me: true }],
          }),
          makeMessage({
            id: MSG_THREAD_REPLY_1,
            seq: '12',
            authorId: PEER_HUMAN_ID,
            threadRootId: MSG_MAIN_USER,
            content: [{ type: 'text', text: '客户端验证通过就可以发。' }],
          }),
          ...(opts.extraMessages?.[ROOM_ALPHA] ?? []),
        ],
      ],
      [ROOM_BETA, [...(opts.extraMessages?.[ROOM_BETA] ?? [])]],
    ]);

    let postCounter = 50;
    const requests: Array<{ route: string; method: string; body: unknown; actorId?: string }> = [];
    const changed = vi.fn();

    const projection = createChatGroupProjection({
      selfId: () => SELF_ID,
      selfDeviceId: () => 'dev-1',
      assistantActorId: () => ASSISTANT_ID,
      canChooseAssistantComputer: () => true,
      botId: actor => (actor === BOT_ACTOR_ID ? 'bot-nova' : undefined),
      localBot: actor =>
        actor === BOT_ACTOR_ID ? { status: 'active' as const, avatar: '🤖', avatarColor: 'violet' } : undefined,
      actorHome: () => 'dev-1',
      attachmentName: block => block.caption ?? '附件',
      attachment: (_room, mediaId, name) => ({ id: mediaId, name, category: 'file', mimeType: '', size: 0, url: null, path: null }),
    });

    const api: ChatRequest = async <T>(route: string, method = 'GET', body?: unknown, actorId?: string): Promise<T> => {
      requests.push({ route, method, body, actorId });
      const url = new URL(route, 'https://chat.example');

      if (method === 'GET' && url.pathname === '/conversations') {
        return rooms as unknown as T;
      }
      const searchGlobal = method === 'GET' && url.pathname === '/messages/search';
      const searchRoomMatch = /^\/conversations\/([^/]+)\/messages\/search$/.exec(url.pathname);
      if (searchGlobal || (method === 'GET' && searchRoomMatch)) {
        const roomId = searchRoomMatch?.[1] ?? ROOM_ALPHA;
        const list = messagesByRoom.get(roomId) ?? [];
        const q = (url.searchParams.get('q') ?? '').toLowerCase();
        const authorId = url.searchParams.get('authorId');
        const mentioned = url.searchParams.get('mentionsActorId');
        const matched = list.filter(m => {
          const text = m.content.map(c => c.text ?? c.fallback ?? '').join(' ').toLowerCase();
          if (q && !text.includes(q)) return false;
          if (authorId && m.authorId !== authorId) return false;
          if (mentioned && !m.mentions?.includes(mentioned)) return false;
          return true;
        });
        return {
          hits: matched.map(m => ({
            conversationId: roomId,
            conversationName: rooms.find(r => r.id === roomId)?.name ?? '',
            message: m,
            context: list.filter(x => x.threadRootId === m.threadRootId),
          })),
          hasMore: false,
          nextCursor: null,
        } as unknown as T;
      }

      const legacySearchMatch = /^\/conversations\/([^/]+)\/search$/.exec(url.pathname);
      if (method === 'GET' && legacySearchMatch) {
        const roomId = legacySearchMatch[1]!;
        if (opts.legacySearchOverride) return opts.legacySearchOverride(roomId, url) as unknown as T;
        const list = messagesByRoom.get(roomId) ?? [];
        const q = (url.searchParams.get('q') ?? '').toLowerCase();
        return list.filter(m => m.content.some(c => (c.text ?? '').toLowerCase().includes(q))) as unknown as T;
      }

      const threadsMatch = /^\/conversations\/([^/]+)\/threads$/.exec(url.pathname);
      if (method === 'GET' && threadsMatch) {
        const roomId = threadsMatch[1]!;
        const override = opts.threadsOverride?.(roomId);
        if (override) {
          return { threads: override, hasMore: false, nextBefore: null } as unknown as T;
        }
        const list = messagesByRoom.get(roomId) ?? [];
        const root = list.find(m => m.id === MSG_MAIN_USER)!;
        const reply = list.find(m => m.id === MSG_THREAD_REPLY_1)!;
        return {
          threads: [
            {
              replyCount: 1,
              lastReplySeq: reply.seq,
              lastReplyAt: reply.createdAt,
              root,
              latestReply: reply,
            },
          ],
          hasMore: false,
          nextBefore: null,
        } as unknown as T;
      }

      const singleMsgMatch = /^\/conversations\/([^/]+)\/messages\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && singleMsgMatch) {
        const found = (messagesByRoom.get(singleMsgMatch[1]!) ?? []).find(m => m.id === singleMsgMatch[2]);
        if (!found) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
        return found as unknown as T;
      }

      const listMsgMatch = /^\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
      if (method === 'GET' && listMsgMatch) {
        const roomId = listMsgMatch[1]!;
        const override = opts.listMessagesOverride?.(roomId, url);
        if (override) return override as unknown as T;
        const list = messagesByRoom.get(roomId) ?? [];
        const ids = url.searchParams.get('ids');
        if (ids) {
          const set = new Set(ids.split(','));
          return list.filter(m => set.has(m.id)) as unknown as T;
        }
        const threadRootId = url.searchParams.get('threadRootId');
        const around = url.searchParams.get('around');
        if (around) {
          return list.filter(m =>
            threadRootId ? m.id === threadRootId || m.threadRootId === threadRootId : m.threadRootId === null,
          ) as unknown as T;
        }
        if (threadRootId) {
          return list.filter(m => m.threadRootId === threadRootId) as unknown as T;
        }
        return list.filter(m => m.threadRootId === null) as unknown as T;
      }

      if (method === 'POST' && listMsgMatch) {
        const roomId = listMsgMatch[1]!;
        const payload = body as {
          operationId: string;
          threadRootId?: string;
          content: Message['content'];
          mentions?: string[];
        };
        const isShare = payload.operationId.startsWith('thread-share:');
        if (isShare) opts.onSharePost?.();
        const customReply = opts.onPostMessage?.(roomId, body as Record<string, unknown>);
        if (customReply) return customReply as unknown as T;
        const nextNum = ++postCounter;
        const id = isShare ? MSG_SHARED : `30000000-0000-4000-8000-${String(nextNum).padStart(12, '0')}`;
        const created = makeMessage({
          id,
          seq: String(nextNum),
          authorId: SELF_ID,
          threadRootId: payload.threadRootId ?? null,
          content: payload.content,
          mentions: payload.mentions,
        });
        messagesByRoom.get(roomId)!.push(created);
        return { id: created.id, seq: created.seq } as unknown as T;
      }

      const reactMatch = /^\/conversations\/([^/]+)\/messages\/([^/]+)\/reactions$/.exec(url.pathname);
      if (method === 'POST' && reactMatch) {
        return {} as unknown as T;
      }

      throw new Error(`Unhandled route: ${method} ${route}`);
    };

    const snapshotCalls: string[] = [];
    const snapshotOf = async (roomId: string): Promise<Snapshot> => {
      snapshotCalls.push(roomId);
      opts.onSnapshot?.(roomId);
      const room = rooms.find(r => r.id === roomId);
      if (!room) throw new Error('CONVERSATION_NOT_FOUND');
      return {
        room,
        members: opts.extraMembers ? [...MEMBERS, ...opts.extraMembers] : MEMBERS,
        messages: messagesByRoom.get(roomId) ?? [],
        cursor: '12',
      };
    };

    const service = createChatServerAgentTools({
      ensureReady: async () => undefined,
      selfId: () => SELF_ID,
      assistantActorId: () => ASSISTANT_ID,
      canPostAsBot: opts.canPostAsBot ?? (actor => actor === BOT_ACTOR_ID),
      supportsMessageSearch: () => supportsMessageSearch,
      supportsPublicAddress: () => true,
      caps: () => ({
        independentReplies: true,
        supportsMemberMentionAll: true,
        supportsMentionAudiences: true,
        supportsPersonalMentionHistory: true,
      }),
      api,
      async postMessage(roomId, body, actorId, guard) {
        if (guard?.prepare) await guard.prepare();
        guard?.check?.();
        return api(`/conversations/${roomId}/messages`, 'POST', body, actorId);
      },
      async postReaction(roomId, messageId, body, actorId, guard) {
        if (guard?.prepare) await guard.prepare();
        guard?.check?.();
        return api(`/conversations/${roomId}/messages/${messageId}/reactions`, 'POST', body, actorId);
      },
      changed,
      recentSnapshot: snapshotOf,
      quoteSnapshot: createChatGroupQuote(api, projection),
      projection: {
        memberName: projection.memberName,
        shownMessages: projection.shownMessages,
        isAssistant: projection.isAssistant,
      },
      localBot: actor => (actor === BOT_ACTOR_ID ? { id: 'bot-nova', status: 'active' } : undefined),
      ensureAssistantSessionsReady: opts.ensureAssistantSessionsReady ?? (async () => undefined),
      assistantSessions: opts.assistantSessions ?? (() => ({
        [`${ROOM_ALPHA}:thread:${MSG_MAIN_USER}`]: { sessionId: 'cindy-group-session' },
      })),
      taskCards: () => ({
        card1: { roomId: ROOM_BETA, taskId: 'card-opened-task', deviceId: null },
      }),
      ...(opts.uploadMedia ? { uploadMedia: opts.uploadMedia } : {}),
      ...(opts.attachments ? { attachments: { translate: key => key, ...opts.attachments } } : {}),
    });

    const callbacks = createGroupChatToolCallbacks({
      getService: () => service,
      pluginMarket: opts.pluginMarket,
      withAccountDataAccess: async (_sessionId, op) => op(async () => undefined),
      authorizeGroupLane: (sessionId, botId) =>
        authorityRegistry.authorizeGroupTool(sessionId, botId, 'owner-action'),
      readLiveGroupSource: sessionId => authorityRegistry.readGroupToolSource(sessionId),
    });

    return {
      projection,
      service,
      callbacks,
      requests,
      snapshotCalls,
      changed,
      messagesByRoom,
      setSupportsMessageSearch: (v: boolean) => {
        supportsMessageSearch = v;
      },
    };
  }

  it.each([1, 99, 100])('projects %i unfollowed replies without losing the overflow signal', count => {
    const { projection } = createHarness();
    const messages = Array.from({ length: count }, (_, i) => makeMessage({
      id: String(i), seq: String(i + 1), authorId: BOT_ACTOR_ID, threadRootId: MSG_MAIN_USER,
    }));
    const group = projection.summary({
      room: makeRoom(ROOM_ALPHA, 'Team'), members: MEMBERS, messages, reads: [], cursor: '100',
    }, false, {} as Parameters<typeof projection.summary>[2]);
    expect(group.serverUnread?.count).toBe(0);
    if (count === 100) expect(group).toMatchObject({ unreadEventsTruncated: true });
    else expect(group.unreadEvents).toHaveLength(count);
  });

  it('resolves attachment titles from the root when replying to a nested message', async () => {
    const { service, messagesByRoom } = createHarness();
    const root = messagesByRoom.get(ROOM_ALPHA)![0]!;
    const resolve = () => service.resolveDirectAttachmentTarget!({
      groupId: 'current', defaultGroupId: ROOM_ALPHA, targetMessageId: MSG_THREAD_REPLY_1,
    });
    expect(await resolve()).toMatchObject({
      ok: true, groupName: 'Cindy 研发讨论', isExternal: true, threadTitle: '今天下午发版计划确认了吗？',
    });
    const preview = '文'.repeat(119) + '😀';
    root.content = [{ type: 'text', text: preview + '尾' }];
    expect(await resolve()).toMatchObject({ threadTitle: preview });
    root.title = '会议';
    expect(await resolve()).toMatchObject({ threadTitle: '会议' });
    root.title = null;
    root.content = [{ type: 'media', mediaId: MSG_MAIN_BOT, caption: '发布.pdf' }];
    expect(await resolve()).toMatchObject({ threadTitle: '发布.pdf' });
    root.author.kind = 'bot';
    root.content = [buildBotGroupLiveTaskCard({
      taskId: MSG_MAIN_BOT, deviceId: SELF_ID, title: '发版清单', state: 'running', requesterName: 'User', botName: 'Nova',
    }, { task: '任务', untitled: '未命名', states: { running: '进行中', idle: '空闲', failed: '失败', waiting: '等待' } })];
    expect(await resolve()).toMatchObject({ threadTitle: '发版清单' });
    root.deleted = true;
    expect(await resolve()).toMatchObject({ ok: false, errorCode: 'THREAD_ROOT_UNAVAILABLE' });
  });

  it('uses the selected room and distinguishes inactive rooms from missing messages', async () => {
    const room = makeRoom(MSG_SHARED, '合作群');
    const { service } = createHarness({ extraRooms: [room] });
    const resolve = (targetMessageId?: string) => service.resolveDirectAttachmentTarget!({
      groupId: room.id, defaultGroupId: ROOM_ALPHA, targetMessageId,
    });
    for (const external of [true, false]) {
      room.external = external;
      expect(await resolve()).toMatchObject({ ok: true, groupName: room.name, isExternal: external });
    }
    expect(await resolve(MSG_MAIN_USER)).toMatchObject({ ok: false, errorCode: 'TARGET_MESSAGE_UNAVAILABLE' });
    room.archived = true;
    expect(await resolve()).toMatchObject({ ok: false, errorCode: 'GROUP_ARCHIVED' });
    room.dissolved_at = room.created_at;
    expect(await resolve()).toMatchObject({ ok: false, errorCode: 'GROUP_DISSOLVED' });
  });

  it('reads the persisted assistant session after the identity port resolves', async () => {
    const assistantSessions = vi.fn(() => ({
      [`${ROOM_ALPHA}:thread:${MSG_MAIN_USER}`]: { sessionId: 'cindy-group-session' },
    }));
    let releaseIdentity!: () => void;
    const identity = new Promise<void>(resolve => { releaseIdentity = resolve; });
    const h = createHarness({ ensureAssistantSessionsReady: () => identity, assistantSessions });
    const route = h.service.resolveScheduledAssistantBinding('cindy-group-session');
    expect(assistantSessions).not.toHaveBeenCalled();
    releaseIdentity();
    await expect(route).resolves.toEqual({ groupId: ROOM_ALPHA, threadRootId: MSG_MAIN_USER, sender: 'assistant' });
    expect(h.requests).toEqual([]);
  });

  it('lists joined groups in a single /conversations call and resolves group names & session defaults across Cindy, cards, lanes, and Orca workers', async () => {
    const h = createHarness();
    const listRes = await h.callbacks.listGroups({ callerSessionId: 'ordinary-task', query: '研发' });
    expect(listRes).toMatchObject({
      ok: true,
      self_actor_id: SELF_ID,
      total: 1,
      groups: [{ group_id: ROOM_ALPHA, name: 'Cindy 研发讨论', public_address: 'alpha-team' }],
    });
    expect(h.requests.map(r => r.route)).toEqual(['/conversations?limit=100']);

    expect(await h.callbacks.getGroup({ callerSessionId: 'cindy-group-session' })).toMatchObject({
      ok: true,
      group_id: ROOM_ALPHA,
      self_actor_id: SELF_ID,
    });
    expect(await h.callbacks.getGroup({ callerSessionId: 'worker-from-cindy' })).toMatchObject({
      ok: true,
      group_id: ROOM_ALPHA,
    });
    expect(await h.callbacks.getGroup({ callerSessionId: 'card-opened-task' })).toMatchObject({
      ok: true,
      group_id: ROOM_BETA,
    });

    expect(await h.callbacks.getGroup({ callerSessionId: 'bot-private', groupId: '设计评审' })).toMatchObject({
      ok: true,
      group_id: ROOM_BETA,
    });

    expect(await h.callbacks.getGroup({ callerSessionId: 'ordinary-task' })).toMatchObject({
      ok: false,
      errorCode: 'GROUP_REQUIRED',
    });
  });

  it('projects https member avatar_url in get_group with groupAvatar priority and filters non-https or assistant avatars', async () => {
    const GROUP_AVATAR_ID = '10000000-0000-4000-8000-000000000011';
    const DIRECT_AVATAR_ID = '10000000-0000-4000-8000-000000000012';
    const DEFAULT_FALLBACK_ID = '10000000-0000-4000-8000-000000000013';
    const NON_HTTPS_ID = '10000000-0000-4000-8000-000000000014';
    const EXTRA_ASSISTANT_ID = '10000000-0000-4000-8000-000000000015';
    const extraMembers: Member[] = [
      {
        ...MEMBERS[1]!,
        id: GROUP_AVATAR_ID,
        name: 'MemberGroup',
        displayName: 'MemberGroup',
        avatar: 'https://cdn.example.com/member-avatar.png',
        groupAvatar: 'https://cdn.example.com/member-group-avatar.png',
        defaultAvatarUrl: 'https://cdn.example.com/member-default.png',
      },
      {
        ...MEMBERS[1]!,
        id: DIRECT_AVATAR_ID,
        name: 'MemberDirect',
        displayName: 'MemberDirect',
        avatar: 'https://cdn.example.com/direct-avatar.png',
        groupAvatar: null,
        defaultAvatarUrl: 'https://cdn.example.com/direct-default.png',
      },
      {
        ...MEMBERS[1]!,
        id: DEFAULT_FALLBACK_ID,
        name: 'MemberFallback',
        displayName: 'MemberFallback',
        avatar: '🙂',
        groupAvatar: null,
        defaultAvatarUrl: 'https://cdn.example.com/fallback-default.png',
      },
      {
        ...MEMBERS[1]!,
        id: NON_HTTPS_ID,
        name: 'MemberInsecure',
        displayName: 'MemberInsecure',
        avatar: 'http://insecure.example.com/bot.png',
        groupAvatar: 'cindy://avatar/preset/cindy',
        defaultAvatarUrl: null,
      },
      {
        ...MEMBERS[3]!,
        id: EXTRA_ASSISTANT_ID,
        avatar: 'https://cdn.example.com/assistant.png',
        assistant: true,
      },
    ];
    const h = createHarness({ extraMembers });
    const res = await h.callbacks.getGroup({ callerSessionId: 'cindy-group-session' });
    expect(res).toMatchObject({ ok: true });
    if (!res.ok) throw new Error('expected ok');
    const byId = new Map((res.members as Array<Record<string, unknown>>).map(m => [m.actor_id, m]));
    expect(byId.get(GROUP_AVATAR_ID)?.avatar_url).toBe('https://cdn.example.com/member-group-avatar.png');
    expect(byId.get(DIRECT_AVATAR_ID)?.avatar_url).toBe('https://cdn.example.com/direct-avatar.png');
    expect(byId.get(DEFAULT_FALLBACK_ID)?.avatar_url).toBe('https://cdn.example.com/fallback-default.png');
    expect(byId.get(NON_HTTPS_ID)).not.toHaveProperty('avatar_url');
    expect(byId.get(EXTRA_ASSISTANT_ID)).not.toHaveProperty('avatar_url');
  });

  it('searches messages via authoritative server endpoint (with author name & mentions_me) and falls back cleanly on legacy servers', async () => {
    const h = createHarness({ supportsMessageSearch: true });
    const hitRes = await h.callbacks.searchMessages({
      callerSessionId: 'cindy-group-session',
      groupId: 'current',
      query: '发版计划',
      author: 'Alice',
      mentionsMe: true,
    });
    expect(hitRes).toMatchObject({
      ok: true,
      server_search: true,
      hits: [
        {
          group_id: ROOM_ALPHA,
          message: { id: MSG_MAIN_USER, author_actor_id: PEER_HUMAN_ID, text: '今天下午发版计划确认了吗？' },
        },
      ],
    });
    expect(h.requests.some(r => r.route.startsWith(`/conversations/${ROOM_ALPHA}/messages/search?`))).toBe(true);

    await h.callbacks.searchMessages({ callerSessionId: 'bot-private', query: '索引' });
    expect(h.requests.some(r => r.route.startsWith('/messages/search?'))).toBe(true);

    h.setSupportsMessageSearch(false);
    const legacyRes = await h.callbacks.searchMessages({
      callerSessionId: 'bot-private',
      groupId: ROOM_ALPHA,
      query: '索引',
    });
    expect(legacyRes).toMatchObject({
      ok: true,
      server_search: false,
      hits: [{ group_id: ROOM_ALPHA, message: { id: MSG_MAIN_BOT, author_bot_id: 'bot-nova' } }],
    });
  });

  it('reads messages by batch IDs, around-message window, thread child normalization, and lists active threads', async () => {
    const h = createHarness();

    const batch = await h.callbacks.readMessages({
      callerSessionId: 'cindy-group-session',
      messageIds: [MSG_MAIN_BOT, MSG_MAIN_USER],
    });
    expect(batch).toMatchObject({
      ok: true,
      mode: 'ids',
      messages: [
        { id: MSG_MAIN_USER, seq: '10' },
        { id: MSG_MAIN_BOT, seq: '11', reactions: [{ emoji: '👍', count: 2, me: true }] },
      ],
    });

    const around = await h.callbacks.readMessages({
      callerSessionId: 'cindy-group-session',
      aroundMessageId: MSG_MAIN_BOT,
    });
    expect(around).toMatchObject({
      ok: true,
      mode: 'around',
      anchor_seq: '11',
    });

    const threadView = await h.callbacks.readMessages({
      callerSessionId: 'cindy-group-session',
      threadRootId: MSG_THREAD_REPLY_1,
    });
    expect(threadView).toMatchObject({
      ok: true,
      mode: 'thread',
      thread_root_id: MSG_MAIN_USER,
      thread_root: { id: MSG_MAIN_USER },
      messages: [{ id: MSG_THREAD_REPLY_1 }],
    });

    const threads = await h.callbacks.listThreads({ callerSessionId: 'cindy-group-session' });
    expect(threads).toMatchObject({
      ok: true,
      threads: [{ thread_root_id: MSG_MAIN_USER, reply_count: 1, latest_reply: { id: MSG_THREAD_REPLY_1 } }],
    });
  });

  it('writes messages, quotes, new/existing thread replies, main-chat shares, and reactions strictly as human selfId without waking unmentioned bots', async () => {
    const h = createHarness();

    const quotedSend = await h.callbacks.sendMessage({
      callerSessionId: 'cindy-group-session',
      text: '收到，我来跟进发布。',
      quoteMessageId: MSG_MAIN_BOT,
    });
    expect(quotedSend).toMatchObject({
      ok: true,
      group_id: ROOM_ALPHA,
      message_id: '30000000-0000-4000-8000-000000000051',
      author_actor_id: SELF_ID,
      quoted_message_id: MSG_MAIN_BOT,
    });
    const sendPost = h.requests.find(r => r.method === 'POST' && r.route === `/conversations/${ROOM_ALPHA}/messages`)!;
    expect(sendPost.body).toMatchObject({
      mentions: [SELF_ID],
      independentReplies: true,
      content: [expect.objectContaining({ namespace: 'cindy.quote' }), { type: 'text', text: '收到，我来跟进发布。' }],
    });

    expect(
      await h.callbacks.sendMessage({
        callerSessionId: 'cindy-group-session',
        text: '全体注意',
        mentionAll: true,
      }),
    ).toMatchObject({ ok: false, errorCode: 'ALL_HUMANS_MENTION_FORBIDDEN' });

    h.requests.length = 0;
    const newThread = await h.callbacks.replyThread({
      callerSessionId: 'cindy-group-session',
      targetMessageId: MSG_MAIN_BOT,
      text: '在这个话题里核对细节',
    });
    expect(newThread).toMatchObject({
      ok: true,
      thread_root_id: MSG_MAIN_BOT,
      created_new_thread: true,
      author_actor_id: SELF_ID,
    });

    h.requests.length = 0;
    const replyAndShare = await h.callbacks.replyThread({
      callerSessionId: 'cindy-group-session',
      targetMessageId: MSG_THREAD_REPLY_1,
      text: '已完成验证，同步回主群',
      alsoShareToMain: true,
    });
    expect(replyAndShare).toMatchObject({
      ok: true,
      thread_root_id: MSG_MAIN_USER,
      created_new_thread: false,
      shared_main_message_id: MSG_SHARED,
    });
    const sharePost = h.requests.find(
      r =>
        r.method === 'POST' &&
        r.route === `/conversations/${ROOM_ALPHA}/messages` &&
        (r.body as { operationId?: string }).operationId?.startsWith('thread-share:'),
    )!;
    expect(sharePost.body).toMatchObject({ mentions: [SELF_ID] });

    expect(
      await h.callbacks.setReaction({
        callerSessionId: 'cindy-group-session',
        messageId: MSG_MAIN_USER,
        emoji: '👍',
        present: true,
      }),
    ).toMatchObject({ ok: true, emoji: '👍', present: true, actor_id: SELF_ID });
    expect(
      await h.callbacks.setReaction({
        callerSessionId: 'cindy-group-session',
        messageId: MSG_MAIN_USER,
        emoji: '👍',
        present: false,
      }),
    ).toMatchObject({ ok: true, emoji: '👍', present: false, actor_id: SELF_ID });
    expect(h.changed).toHaveBeenCalledWith(ROOM_ALPHA);
  });

  it('blocks non-owner group turns and workers spawned from them while allowing live owner group turns', async () => {
    const h = createHarness();

    releases.push(
      authorityRegistry.registerGroupToolAuthority('lane-guest', {
        botId: 'bot-nova',
        mode: 'tools',
        sourceGroup: { groupId: ROOM_ALPHA, name: 'Cindy 研发讨论' },
        isCurrent: () => true,
        validate: async () => undefined,
      }),
    );
    expect(await h.callbacks.listGroups({ callerSessionId: 'lane-guest' })).toMatchObject({
      ok: false,
      errorCode: 'GROUP_AUTHORIZATION_REQUIRED',
    });
    expect(await h.callbacks.sendMessage({ callerSessionId: 'worker-from-guest', groupId: ROOM_ALPHA, text: '越权' })).toMatchObject({
      ok: false,
      errorCode: 'GROUP_AUTHORIZATION_REQUIRED',
    });
    expect(h.requests).toEqual([]);

    releases.push(
      authorityRegistry.registerGroupToolAuthority('lane-owner', {
        botId: 'bot-nova',
        mode: 'owner',
        sourceGroup: { groupId: ROOM_ALPHA, name: 'Cindy 研发讨论' },
        isCurrent: () => true,
        validate: async () => undefined,
      }),
    );
    expect(await h.callbacks.getGroup({ callerSessionId: 'lane-owner' })).toMatchObject({
      ok: true,
      group_id: ROOM_ALPHA,
    });
  });

  it('rechecks live group grants immediately before external writes and preserves accepted reply when main-chat share fails', async () => {
    let active = true;
    releases.push(
      authorityRegistry.registerGroupToolAuthority('lane-owner', {
        botId: 'bot-nova',
        mode: 'owner',
        sourceGroup: { groupId: ROOM_ALPHA, name: 'Cindy 研发讨论' },
        isCurrent: () => active,
        validate: async () => undefined,
      }),
    );
    const revokedHarness = createHarness({
      onSnapshot: () => {
        active = false;
      },
    });
    const aborted = await revokedHarness.callbacks.sendMessage({
      callerSessionId: 'lane-owner',
      text: '撤权后绝不能发出去',
    });
    expect(aborted).toMatchObject({ ok: false, errorCode: 'GROUP_AUTHORIZATION_REQUIRED' });
    expect(revokedHarness.requests.filter(r => r.method === 'POST')).toEqual([]);

    const shareFailHarness = createHarness({
      onSharePost: () => {
        throw new ChatResponseError('TEMPORARILY_UNAVAILABLE', 503);
      },
    });
    const partial = await shareFailHarness.callbacks.replyThread({
      callerSessionId: 'cindy-group-session',
      targetMessageId: MSG_THREAD_REPLY_1,
      text: '话题回复先发成功',
      alsoShareToMain: true,
    });
    expect(partial).toMatchObject({
      ok: true,
      thread_root_id: MSG_MAIN_USER,
      message_id: '30000000-0000-4000-8000-000000000051',
      shared_to_main: false,
      shared_main_message_id: null,
      share_error: {
        retryable: true,
        share_operation_id: 'thread-share:30000000-0000-4000-8000-000000000051',
      },
    });
    expect(shareFailHarness.changed).toHaveBeenCalledWith(ROOM_ALPHA);
  });

  it('avoids snapshot fan-out on cloud search and handles legacy search filters, errors, partial coverage, and pagination cursors', async () => {
    const cloudHarness = createHarness({ supportsMessageSearch: true });
    const cloudRes = await cloudHarness.callbacks.searchMessages({ callerSessionId: 'bot-private', query: '索引' });
    expect(cloudRes).toMatchObject({ ok: true, server_search: true });
    expect(cloudHarness.snapshotCalls).toEqual([]);

    const olderText = makeMessage({
      id: '30000000-0000-4000-8000-000000000070',
      seq: '20',
      authorId: PEER_HUMAN_ID,
      content: [{ type: 'text', text: '报告 plain' }],
      createdAt: '2026-04-01T10:00:00.000Z',
    });
    const matchingMedia = makeMessage({
      id: '30000000-0000-4000-8000-000000000071',
      seq: '21',
      authorId: PEER_HUMAN_ID,
      content: [
        { type: 'text', text: '报告 with file' },
        { type: 'media', mediaId: '40000000-0000-4000-8000-000000000001', caption: 'report.pdf' },
      ],
      createdAt: '2026-04-10T10:00:00.000Z',
    });
    const legacyFilterHarness = createHarness({
      supportsMessageSearch: false,
      legacySearchOverride: () => [matchingMedia, olderText],
    });
    const filtered = await legacyFilterHarness.callbacks.searchMessages({
      callerSessionId: 'bot-private',
      groupId: ROOM_ALPHA,
      query: '报告',
      hasMedia: true,
      from: '2026-04-05T00:00:00.000Z',
      to: '2026-04-15T00:00:00.000Z',
      limit: 2,
    });
    expect(filtered).toMatchObject({
      ok: true,
      server_search: false,
      hits: [{ group_id: ROOM_ALPHA, message: { id: matchingMedia.id } }],
      next_cursor: '20',
    });
    expect(legacyFilterHarness.snapshotCalls).toEqual([]);

    const rateLimitHarness = createHarness({
      supportsMessageSearch: false,
      legacySearchOverride: () => {
        throw new ChatResponseError('RATE_LIMITED', 429, Date.now() + 5000);
      },
    });
    expect(
      await rateLimitHarness.callbacks.searchMessages({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        query: '报告',
      }),
    ).toMatchObject({
      ok: false,
      errorCode: 'RATE_LIMITED',
    });

    const extraRooms = Array.from({ length: 6 }, (_, idx) =>
      makeRoom(`20000000-0000-4000-8000-00000000001${idx}`, `额外群 ${idx + 1}`),
    );
    const partialHarness = createHarness({
      supportsMessageSearch: false,
      extraRooms,
      legacySearchOverride: roomId => {
        if (roomId === ROOM_BETA) throw new ChatResponseError('BUSY', 503);
        return [];
      },
    });
    const partialRes = await partialHarness.callbacks.searchMessages({
      callerSessionId: 'bot-private',
      query: '不存在的关键词',
    });
    expect(partialRes).toMatchObject({
      ok: true,
      server_search: false,
      incomplete: true,
      searched_group_count: 5,
      total_group_count: 8,
      omitted_group_count: 2,
      failed_groups: [{ group_id: ROOM_BETA }],
    });

    const r3 = makeMessage({ id: '30000000-0000-4000-8000-000000000083', seq: '33', authorId: SELF_ID, content: [{ type: 'text', text: 'T3' }], replyCount: 2 });
    const r2 = makeMessage({ id: '30000000-0000-4000-8000-000000000082', seq: '32', authorId: SELF_ID, content: [{ type: 'text', text: 'T2' }], replyCount: 1 });
    const r1 = makeMessage({ id: '30000000-0000-4000-8000-000000000081', seq: '31', authorId: SELF_ID, content: [{ type: 'text', text: 'T1' }], replyCount: 3 });
    const legacyThreadsHarness = createHarness({
      supportsMessageSearch: false,
      listMessagesOverride: () => [r3, r2, r1],
    });
    const threadPage = await legacyThreadsHarness.callbacks.listThreads({
      callerSessionId: 'cindy-group-session',
      limit: 1,
    });
    expect(threadPage).toMatchObject({
      ok: true,
      threads: [{ thread_root_id: r3.id }],
      next_before_seq: '33',
    });

    const truncHarness = createHarness({
      supportsMessageSearch: false,
      legacySearchOverride: roomId => [
        makeMessage({
          id: roomId === ROOM_ALPHA ? '30000000-0000-4000-8000-000000000091' : '30000000-0000-4000-8000-000000000093',
          seq: '41',
          authorId: PEER_HUMAN_ID,
          content: [{ type: 'text', text: '命中 A' }],
          createdAt: '2026-04-12T10:00:00.000Z',
        }),
        makeMessage({
          id: roomId === ROOM_ALPHA ? '30000000-0000-4000-8000-000000000092' : '30000000-0000-4000-8000-000000000094',
          seq: '40',
          authorId: PEER_HUMAN_ID,
          content: [{ type: 'text', text: '命中 B' }],
          createdAt: '2026-04-11T10:00:00.000Z',
        }),
      ],
    });
    const truncRes = await truncHarness.callbacks.searchMessages({
      callerSessionId: 'bot-private',
      query: '命中',
      limit: 2,
    });
    expect(truncRes).toMatchObject({
      ok: true,
      server_search: false,
      incomplete: true,
      truncated: true,
      total_collected_hits: 4,
      next_cursor: null,
    });

    const hiddenNotice = makeMessage({
      id: '30000000-0000-4000-8000-000000000099',
      seq: '99',
      authorId: ASSISTANT_ID,
      content: [
        {
          type: 'card',
          namespace: 'cindy.group-assistant',
          schemaRevision: 1,
          fallback: 'Choose a computer',
          data: { type: 'executor_unavailable', reason: 'unbound', sourceMessageId: MSG_MAIN_USER, requesterId: PEER_HUMAN_ID },
        },
      ],
    });
    const hiddenPageHarness = createHarness({
      listMessagesOverride: () => [hiddenNotice],
    });
    const hiddenPage = await hiddenPageHarness.callbacks.readMessages({
      callerSessionId: 'cindy-group-session',
      limit: 1,
    });
    expect(hiddenPage).toMatchObject({
      ok: true,
      mode: 'timeline',
      messages: [],
      has_more: true,
      oldest_seq: '99',
      newest_seq: '99',
    });

    const ownLegacyNotice = makeMessage({
      id: '30000000-0000-4000-8000-000000000100',
      seq: '100',
      authorId: ASSISTANT_ID,
      content: [
        {
          type: 'card',
          namespace: 'cindy.group-assistant',
          schemaRevision: 1,
          fallback: 'Legacy notice for requester',
          data: { type: 'executor_unavailable', sourceMessageId: MSG_MAIN_USER, requesterId: SELF_ID },
        },
      ],
    });
    const cloudNoticeHarness = createHarness({
      supportsMessageSearch: true,
      extraMessages: { [ROOM_ALPHA]: [ownLegacyNotice] },
    });
    const cloudNoticeRes = await cloudNoticeHarness.callbacks.searchMessages({
      callerSessionId: 'cindy-group-session',
      query: 'Legacy notice',
    });
    expect(cloudNoticeRes).toMatchObject({
      ok: true,
      server_search: true,
      hits: expect.arrayContaining([
        expect.objectContaining({ message: expect.objectContaining({ id: ownLegacyNotice.id }) }),
      ]),
    });

    const legacyNoticeHarness = createHarness({
      supportsMessageSearch: false,
      legacySearchOverride: roomId => (roomId === ROOM_ALPHA ? [ownLegacyNotice] : []),
    });
    const legacyNoticeRes = await legacyNoticeHarness.callbacks.searchMessages({
      callerSessionId: 'cindy-group-session',
      query: 'Legacy notice',
    });
    expect(legacyNoticeRes).toMatchObject({
      ok: true,
      server_search: false,
      hits: expect.arrayContaining([
        expect.objectContaining({ message: expect.objectContaining({ id: ownLegacyNotice.id }) }),
      ]),
    });

    const visibleRoot = makeMessage({
      id: MSG_MAIN_USER,
      seq: '10',
      authorId: PEER_HUMAN_ID,
      content: [{ type: 'text', text: '公开话题根消息' }],
      replyCount: 2,
    });
    const privateLatestNotice = makeMessage({
      id: '30000000-0000-4000-8000-000000000101',
      seq: '101',
      authorId: ASSISTANT_ID,
      threadRootId: MSG_MAIN_USER,
      content: [
        {
          type: 'card',
          namespace: 'cindy.group-assistant',
          schemaRevision: 1,
          fallback: 'Peer private notice fallback',
          data: { type: 'executor_unavailable', reason: 'offline', sourceMessageId: MSG_MAIN_USER, requesterId: PEER_HUMAN_ID },
        },
      ],
    });
    const threadVisibilityHarness = createHarness({
      supportsMessageSearch: true,
      threadsOverride: () => [
        {
          replyCount: 2,
          lastReplySeq: '101',
          lastReplyAt: '2026-04-12T10:00:00.000Z',
          root: visibleRoot,
          latestReply: privateLatestNotice,
        },
        {
          replyCount: 1,
          lastReplySeq: '100',
          lastReplyAt: '2026-04-12T09:59:00.000Z',
          root: hiddenNotice,
          latestReply: privateLatestNotice,
        },
      ],
    });
    const threadVisRes = await threadVisibilityHarness.callbacks.listThreads({
      callerSessionId: 'cindy-group-session',
    });
    expect(threadVisRes).toMatchObject({
      ok: true,
      threads: [
        {
          thread_root_id: MSG_MAIN_USER,
          latest_reply: null,
        },
      ],
    });

    const seenPosts: Array<Record<string, unknown>> = [];
    let failNextPost = true;
    const idemHarness = createHarness({
      onPostMessage: (_roomId, payload) => {
        seenPosts.push(payload);
        if (failNextPost) {
          failNextPost = false;
          throw new Error('ECONNRESET');
        }
        return { id: '30000000-0000-4000-8000-000000000777', seq: '777' };
      },
    });
    const idemKey = 'idem-quote-retry-1';
    const firstAttempt = await idemHarness.callbacks.sendMessage({
      callerSessionId: 'cindy-group-session',
      text: '确认引用回复',
      quoteMessageId: MSG_MAIN_USER,
      idempotencyKey: idemKey,
    });
    expect(firstAttempt.ok).toBe(false);
    expect(seenPosts).toHaveLength(1);

    const alphaMsgs = idemHarness.messagesByRoom.get(ROOM_ALPHA)!;
    const quotedIdx = alphaMsgs.findIndex(m => m.id === MSG_MAIN_USER);
    alphaMsgs[quotedIdx] = makeMessage({ ...alphaMsgs[quotedIdx]!, deleted: true, content: [] });

    const retryRes = await idemHarness.callbacks.sendMessage({
      callerSessionId: 'cindy-group-session',
      text: '确认引用回复',
      quoteMessageId: MSG_MAIN_USER,
      idempotencyKey: idemKey,
    });
    expect(retryRes).toMatchObject({
      ok: true,
      message_id: '30000000-0000-4000-8000-000000000777',
      quoted_message_id: MSG_MAIN_USER,
    });
    expect(seenPosts).toHaveLength(2);
    expect(seenPosts[1]).toEqual(seenPosts[0]);

    const conflictAttempt = await idemHarness.callbacks.sendMessage({
      callerSessionId: 'cindy-group-session',
      text: '换了完全不同的内容',
      quoteMessageId: MSG_MAIN_USER,
      idempotencyKey: idemKey,
    });
    expect(conflictAttempt).toMatchObject({ ok: false, errorCode: 'QUOTE_UNAVAILABLE' });
  });

  it.each(['main', 'thread'])('sends a public plugin as the teammate and retries the same %s payload', async lane => {
    const pluginId = 'c' + 'a'.repeat(24);
    const lookup = vi.fn().mockResolvedValue({ scope: 'public', name: 'GitHub' });
    const posts: Record<string, unknown>[] = [];
    const h = createHarness({ pluginMarket: { lookup }, onPostMessage: (_room, payload) => {
      posts.push(payload);
      if (posts.length === 1) throw Error('ECONNRESET');
    } });
    const input = { callerSessionId: 'bot-private', asTeammate: true, groupId: ROOM_ALPHA, pluginId, text: '试试这个', idempotencyKey: 'retry-card' };
    const send = () => lane === 'main' ? h.callbacks.sendMessage(input) : h.callbacks.replyThread({ ...input, targetMessageId: MSG_THREAD_REPLY_1 });
    expect((await send()).ok).toBe(false);
    expect((await send()).ok).toBe(true);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({ content: [{ type: 'text', text: '试试这个' },
      { type: 'card', namespace: 'cindy.plugin', data: { pluginId, scope: 'public' }, fallback: '[插件] GitHub' }] });
    expect(posts[1]).toEqual(posts[0]);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(h.requests.filter(req => req.method === 'POST').map(req => req.actorId)).toEqual([BOT_ACTOR_ID, BOT_ACTOR_ID]);
  });

  it.each(['main', 'thread'])('reuses the same %s plugin card while checking both callers', async lane => {
    const pluginId = 'c' + 'a'.repeat(24);
    const lookup = vi.fn().mockResolvedValue({ scope: 'public', name: 'GitHub' });
    const h = createHarness({ pluginMarket: { lookup } });
    const input = { groupId: ROOM_ALPHA, asBotId: 'bot-nova', pluginMarket: { lookup }, pluginId, text: '试试这个', idempotencyKey: 'concurrent-card' };
    const send = () => lane === 'main' ? h.service.sendMessage(input) : h.service.replyThread({ ...input, targetMessageId: MSG_MAIN_USER });
    expect((await Promise.all([send(), send()])).map(result => result.ok)).toEqual([true, true]);
    expect(lookup).toHaveBeenCalledTimes(2);
    const posts = h.requests.filter(req => req.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[1].body).toEqual(posts[0].body);
  });

  it.each(['main', 'thread'])('rechecks enterprise access before a plugin-only %s retry and never creates a public share', async lane => {
    const pluginId = 'c' + 'b'.repeat(24);
    const lookup = vi.fn().mockResolvedValueOnce({ scope: 'organization', name: 'Private' }).mockResolvedValue(null);
    const h = createHarness({ pluginMarket: { lookup } });
    const input = { callerSessionId: 'bot-private', asTeammate: true, groupId: ROOM_ALPHA, pluginId, text: '', idempotencyKey: 'enterprise-retry' };
    const send = () => lane === 'main' ? h.callbacks.sendMessage(input) : h.callbacks.replyThread({ ...input, targetMessageId: MSG_THREAD_REPLY_1 });
    expect((await send()).ok).toBe(true);
    expect((await send()).ok).toBe(false);
    expect(h.requests.filter(req => req.method === 'POST')).toMatchObject([{ actorId: BOT_ACTOR_ID,
      body: { content: [{ type: 'card', namespace: 'cindy.plugin', data: { pluginId, scope: 'organization' }, fallback: '[企业插件]' }] } }]);
  });

  it('rejects local and inaccessible plugins, invalid targets and stale teammate grants before sharing', async () => {
    const pluginId = 'c' + 'a'.repeat(24);
    const lookup = vi.fn().mockResolvedValue(null);
    let claimable = true;
    const h = createHarness({ pluginMarket: { lookup }, canPostAsBot: () => claimable });
    const input = { callerSessionId: 'bot-private', asTeammate: true, groupId: ROOM_ALPHA, text: '推荐', pluginId };
    expect((await h.callbacks.sendMessage({ ...input, pluginId: 'local:dev' })).ok).toBe(false);
    expect((await h.callbacks.replyThread({ ...input, targetMessageId: 'no' })).ok).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
    expect((await h.callbacks.sendMessage(input)).ok).toBe(false);
    lookup.mockImplementation(async () => { claimable = false; return { scope: 'public', name: 'GitHub' }; });
    expect((await h.callbacks.sendMessage(input)).ok).toBe(false);
    expect(h.requests.filter(req => req.method === 'POST')).toHaveLength(0);
  });

  it.each(['quoted main message', 'thread reply', 'cached main retry', 'reaction'] as const)(
    'blocks a companion %s if this installation loses eligibility during the final guard',
    async entry => {
      let claimable = true;
      const h = createHarness({ canPostAsBot: actor => actor === BOT_ACTOR_ID && claimable });
      const input = { groupId: ROOM_ALPHA, asBotId: 'bot-nova', text: '伙伴消息' };
      const mainInput = { ...input, quoteMessageId: MSG_MAIN_USER, idempotencyKey: 'pending-bot-write' };
      if (entry === 'cached main retry') {
        expect(await h.service.sendMessage(mainInput)).toMatchObject({ ok: true, author_actor_id: BOT_ACTOR_ID });
      }
      const beforeWrite = vi.fn(async () => {
        await Promise.resolve();
        claimable = false;
      });
      const outcome = await (entry === 'thread reply'
        ? h.service.replyThread({ ...input, targetMessageId: MSG_THREAD_REPLY_1, beforeWrite })
        : entry === 'reaction'
          ? h.service.setReaction({
              groupId: ROOM_ALPHA,
              asBotId: 'bot-nova',
              messageId: MSG_MAIN_USER,
              emoji: '👀',
              present: true,
              beforeWrite,
            })
          : h.service.sendMessage({ ...mainInput, beforeWrite }));
      expect(beforeWrite).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ ok: false, errorCode: 'BOT_UNAVAILABLE' });
      expect(h.requests.filter(r => r.method === 'POST')).toHaveLength(entry === 'cached main retry' ? 1 : 0);
    },
  );

  it('keeps the sent companion reply when eligibility is lost before its share to main', async () => {
    let claimable = true;
    const h = createHarness({ canPostAsBot: actor => actor === BOT_ACTOR_ID && claimable });
    let writes = 0;
    const result = await h.service.replyThread({
      groupId: ROOM_ALPHA,
      asBotId: 'bot-nova',
      targetMessageId: MSG_THREAD_REPLY_1,
      text: '伙伴话题回复',
      alsoShareToMain: true,
      beforeWrite: async () => {
        await Promise.resolve();
        if (++writes === 2) claimable = false;
      },
    });
    expect(writes).toBe(2);
    expect(result).toMatchObject({
      ok: true,
      author_actor_id: BOT_ACTOR_ID,
      message_id: expect.any(String),
      shared_to_main: false,
      shared_main_message_id: null,
      share_error: { code: 'BOT_UNAVAILABLE', retryable: false },
    });
    expect(h.requests.filter(r => r.method === 'POST')).toEqual([
      expect.objectContaining({ actorId: BOT_ACTOR_ID, body: expect.objectContaining({ threadRootId: MSG_MAIN_USER }) }),
    ]);
  });

  it.each(['pi', 'codex'] as const)('posts as the same teammate from authorized private, forwarded and group turns with %s', async agentKind => {
    releases.push(authorityRegistry.registerGroupToolAuthority('lane-owner', {
      botId: 'bot-nova', mode: 'owner', sourceGroup: { groupId: ROOM_ALPHA, name: 'Source' },
      isCurrent: () => true, validate: async () => undefined,
    }));
    for (const entry of ['private', 'forwarded', 'group'] as const) {
      const sessionId = entry === 'group' ? 'lane-owner' : 'bot-private';
      const pluginId = 'c' + 'k'.repeat(24);
      const h = createHarness({ pluginMarket: { lookup: async () => ({ scope: 'organization', name: 'Private' }) } });
      const authorizeCall = createDesktopTaskActionAuthorizer({
        input: () => ({
          key: entry, boundary: 'active-turn', ownerInput: entry === 'private', automatic: entry !== 'private',
          permission: { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => true },
        }),
        getSession: () => undefined, confirm: async () => false,
      });
      const server = createXdtHelperMcpServer({
        groupChat: h.callbacks, authorizeCall, resolveSurface: ({ sessionId }) => resolveHelperSurface(db, sessionId),
      }, { sessionId, agentKind, workingDir: '/workspace' });
      const client = new Client({ name: 'group-sender', version: '1' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      try {
        await Promise.all([server.connect(st), client.connect(ct)]);
        const description = await client.callTool({ name: 'list_tools', arguments: { name: 'send_group_message' } });
        const [schema] = description.content as Array<{ text: string }>;
        expect(JSON.parse(schema.text), entry).toMatchObject({ ok: true, tool: {
          description: expect.stringContaining('as_teammate=true'),
          inputSchema: { properties: { group_id: { type: 'string' }, mention_actor_ids: { type: 'array' }, as_teammate: { type: 'boolean' } } },
        } });
        const result = await client.callTool({ name: 'call_tool', arguments: { name: 'send_group_message', args: {
          as_teammate: true, group_id: ROOM_BETA, text: 'Update', mention_actor_ids: [PEER_HUMAN_ID],
        } } });
        expect(result.content).toEqual([expect.objectContaining({ type: 'text', text: expect.any(String) })]);
        const [receipt] = result.content as Array<{ text: string }>;
        expect(JSON.parse(receipt.text), entry).toMatchObject({ ok: true, group_id: ROOM_BETA, author_actor_id: BOT_ACTOR_ID });
        expect(h.requests.filter(r => r.method === 'POST'), entry).toEqual([expect.objectContaining({
          route: `/conversations/${ROOM_BETA}/messages`, actorId: BOT_ACTOR_ID, body: expect.objectContaining({ mentions: [PEER_HUMAN_ID] }),
        })]);
        const card = await client.callTool({ name: 'call_tool', arguments: { name: 'send_group_message', args: {
          as_teammate: true, group_id: ROOM_BETA, plugin_id: pluginId,
        } } });
        const [sent] = card.content as Array<{ text: string }>;
        expect(JSON.parse(sent.text), entry).toMatchObject({ ok: true, author_actor_id: BOT_ACTOR_ID });
        expect(h.requests.at(-1)).toMatchObject({ actorId: BOT_ACTOR_ID, body: {
          content: [{ type: 'card', namespace: 'cindy.plugin', data: { pluginId, scope: 'organization' }, fallback: '[企业插件]' }],
        } });
      } finally {
        await client.close();
        await server.close();
      }
    }
  });

  it.each([undefined, MSG_MAIN_USER])('distinguishes a posted mention from confirmed teammate execution (quote %s)', async quoteMessageId => {
    const peerId = '10000000-0000-4000-8000-000000000005';
    const h = createHarness({ extraMembers: [{
      ...MEMBERS.find(member => member.id === BOT_ACTOR_ID)!,
      id: peerId, name: 'Pine', displayName: 'Pine', ownerActorId: PEER_HUMAN_ID, ownerName: 'Alice',
    }] });
    const result = await h.callbacks.sendMessage({
      callerSessionId: 'bot-private', groupId: ROOM_ALPHA, asTeammate: true, text: 'Please review',
      mentionActorIds: [BOT_ACTOR_ID, PEER_HUMAN_ID, peerId, peerId], quoteMessageId,
    });
    expect(result).toMatchObject({
      ok: true, message_id: expect.any(String), quoted_message_id: quoteMessageId ?? null,
      mentioned_teammate_actor_ids: [peerId], teammate_execution_status: 'unconfirmed',
      note: expect.stringContaining('无法确认'),
    });
    expect(h.requests.filter(request => request.method === 'POST')).toEqual([
      expect.objectContaining({ actorId: BOT_ACTOR_ID, body: expect.objectContaining({ mentions: [PEER_HUMAN_ID, peerId] }) }),
    ]);
  });

  it.each([MSG_MAIN_USER, MSG_THREAD_REPLY_1])('reports an unconfirmed teammate mention in the existing thread via %s', async targetMessageId => {
    const groupId = '20000000-0000-4000-8000-000000000091';
    const peerId = '10000000-0000-4000-8000-000000000005';
    const room = { ...makeRoom(groupId, 'Review'), response_mode: 'mentioned' as const };
    const harness = createHarness({
      extraRooms: [room],
      extraMembers: [{ ...MEMBERS.find(member => member.id === BOT_ACTOR_ID)!, id: peerId, name: 'Pine', displayName: 'Pine' }],
    });
    const root = makeMessage({ id: MSG_MAIN_USER, seq: '10', authorId: PEER_HUMAN_ID });
    delete root.replyCount;
    harness.messagesByRoom.set(groupId, [root, makeMessage({
      id: MSG_THREAD_REPLY_1, seq: '12', authorId: peerId, threadRootId: root.id,
    })]);
    const result = await harness.callbacks.replyThread({
      callerSessionId: 'bot-private', groupId, targetMessageId, asTeammate: true, text: 'Review complete',
      mentionActorIds: [BOT_ACTOR_ID, PEER_HUMAN_ID, peerId, peerId],
    });
    expect(harness.requests.filter(request => request.method === 'POST')).toEqual([
      expect.objectContaining({
        route: `/conversations/${groupId}/messages`, actorId: BOT_ACTOR_ID,
        body: expect.objectContaining({ threadRootId: root.id, mentions: [PEER_HUMAN_ID, peerId] }),
      }),
    ]);
    expect(result).toMatchObject({
      ok: true, group_id: groupId, message_id: expect.any(String), author_actor_id: BOT_ACTOR_ID,
      thread_root_id: root.id, created_new_thread: false,
      mentioned_teammate_actor_ids: [peerId], teammate_execution_status: 'unconfirmed',
      note: expect.stringContaining('无法确认'),
    });
  });

  it('follows the group-thread reply hint as the teammate and mentions the sender actor', async () => {
    const groupId = '20000000-0000-4000-8000-000000000092';
    const senderActorId = '10000000-0000-4000-8000-000000000006';
    const root = makeMessage({ id: MSG_MAIN_USER, seq: '10', authorId: PEER_HUMAN_ID });
    delete root.replyCount;
    const room = { ...makeRoom(groupId, 'Release'), response_mode: 'mentioned' as const };
    const harness = createHarness({
      extraRooms: [room],
      extraMembers: [{ ...MEMBERS.find(member => member.id === BOT_ACTOR_ID)!, id: senderActorId, name: 'A', displayName: 'A' }],
    });
    harness.messagesByRoom.set(groupId, [
      root,
      makeMessage({ id: MSG_THREAD_REPLY_1, seq: '12', authorId: PEER_HUMAN_ID, threadRootId: root.id }),
    ]);
    const note = buildWireMessageSourceNote({ origin: {
      kind: 'session', senderSessionId: 'group-lane-a', senderSessionTitle: '群话题 A',
      senderBotId: 'bot-a', senderBotName: 'A',
      groupThread: { groupId, groupName: 'Release', speakerId: senderActorId, speakerName: 'A',
        threadRootId: root.id, replyAsTeammate: true },
    } }, { sendToSession: { agentKind: 'claude-code', supportsRemote: true } });
    expect(note).toContain('reply_group_thread');
    expect(note).not.toContain('send_to_session');
    const groupMatch = /group_id="([^"]+)"/.exec(note ?? '');
    const targetMatch = /target_message_id="([^"]+)"/.exec(note ?? '');
    const actorMatch = /mention_actor_ids=\["([^"]+)"\]/.exec(note ?? '');
    expect(groupMatch?.[1]).toBe(groupId);
    expect(targetMatch?.[1]).toBe(root.id);
    expect(actorMatch?.[1]).toBe(senderActorId);
    const result = await harness.callbacks.replyThread({
      callerSessionId: 'bot-private',
      groupId: groupMatch![1]!,
      targetMessageId: targetMatch![1]!,
      asTeammate: true,
      text: '发布检查完成',
      mentionActorIds: [actorMatch![1]!],
    });
    expect(harness.requests.filter(request => request.method === 'POST')).toEqual([
      expect.objectContaining({
        route: `/conversations/${groupId}/messages`,
        actorId: BOT_ACTOR_ID,
        body: expect.objectContaining({ threadRootId: root.id, mentions: [senderActorId] }),
      }),
    ]);
    expect(result).toMatchObject({
      ok: true, group_id: groupId, thread_root_id: root.id, author_actor_id: BOT_ACTOR_ID,
      created_new_thread: false, mentioned_teammate_actor_ids: [senderActorId],
      teammate_execution_status: 'unconfirmed', note: expect.stringContaining('无法确认'),
    });
  });

  it('ignores unavailable mentions and replies outside the visible thread when reporting a new thread', async () => {
    const harness = createHarness({ extraMessages: { [ROOM_BETA]: [
      makeMessage({ id: MSG_MAIN_USER, seq: '10', authorId: PEER_HUMAN_ID }),
      makeMessage({ id: MSG_THREAD_REPLY_1, seq: '11', authorId: SELF_ID, threadRootId: MSG_MAIN_USER, deleted: true }),
      makeMessage({ id: MSG_SHARED, seq: '12', authorId: ASSISTANT_ID, threadRootId: MSG_MAIN_USER, content: [{
        type: 'card', namespace: 'cindy.group-assistant', schemaRevision: 1, fallback: 'Choose a computer',
        data: { type: 'executor_unavailable', reason: 'unbound', sourceMessageId: MSG_MAIN_USER, requesterId: PEER_HUMAN_ID },
      }] }),
    ] } });
    const input = {
      callerSessionId: 'bot-private', groupId: ROOM_BETA, targetMessageId: MSG_MAIN_USER, asTeammate: true, text: 'Review',
    };
    const denied = await harness.callbacks.replyThread({ ...input, mentionActorIds: ['10000000-0000-4000-8000-000000000099'] });
    expect(denied).toMatchObject({ ok: false, errorCode: 'MENTION_UNAVAILABLE' });
    expect(denied).not.toHaveProperty('teammate_execution_status');
    expect(harness.requests.filter(request => request.method === 'POST')).toHaveLength(0);
    expect(await harness.callbacks.replyThread(input)).toMatchObject({ ok: true, group_id: ROOM_BETA, created_new_thread: true });
  });

  it('omits teammate execution status for human sends and mentions without another teammate', async () => {
    const h = createHarness();
    for (const args of [
      { asTeammate: false, mentionActorIds: [BOT_ACTOR_ID] },
      { asTeammate: true, mentionActorIds: [BOT_ACTOR_ID, PEER_HUMAN_ID] },
      { asTeammate: true },
    ]) {
      const input = { callerSessionId: 'bot-private', groupId: ROOM_ALPHA, text: 'Update', ...args };
      for (const result of [
        await h.callbacks.sendMessage(input),
        await h.callbacks.replyThread({ ...input, targetMessageId: MSG_MAIN_USER }),
      ]) {
        expect(result.ok).toBe(true);
        expect(result).not.toHaveProperty('teammate_execution_status');
        expect(result).not.toHaveProperty('mentioned_teammate_actor_ids');
      }
    }
  });

  it('supports as_teammate companion posting via X-Chat-Actor and scheduled assistant/bot delivery without waking bots', async () => {
    const h = createHarness();

    const botSend = await h.callbacks.sendMessage({
      callerSessionId: 'bot-private',
      groupId: ROOM_ALPHA,
      text: '新版本发布说明已就绪',
      asTeammate: true,
    });
    expect(botSend).toMatchObject({
      ok: true,
      group_id: ROOM_ALPHA,
      author_actor_id: BOT_ACTOR_ID,
    });
    const botPost = h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages')).at(-1);
    expect(botPost?.actorId).toBe(BOT_ACTOR_ID);

    const botReply = await h.callbacks.replyThread({
      callerSessionId: 'bot-private',
      groupId: ROOM_ALPHA,
      targetMessageId: MSG_MAIN_USER,
      text: '补充说明',
      asTeammate: true,
    });
    expect(botReply).toMatchObject({
      ok: true,
      group_id: ROOM_ALPHA,
      thread_root_id: MSG_MAIN_USER,
      author_actor_id: BOT_ACTOR_ID,
    });
    expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages')).at(-1)?.actorId).toBe(
      BOT_ACTOR_ID,
    );

    const botReactAdd = await h.callbacks.setReaction({
      callerSessionId: 'bot-private',
      groupId: ROOM_ALPHA,
      messageId: MSG_MAIN_USER,
      emoji: '👀',
      present: true,
      asTeammate: true,
    });
    expect(botReactAdd).toMatchObject({
      ok: true,
      group_id: ROOM_ALPHA,
      message_id: MSG_MAIN_USER,
      emoji: '👀',
      present: true,
      actor_id: BOT_ACTOR_ID,
    });
    expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/reactions')).at(-1)).toMatchObject({
      route: `/conversations/${ROOM_ALPHA}/messages/${MSG_MAIN_USER}/reactions`,
      actorId: BOT_ACTOR_ID,
      body: expect.objectContaining({ emoji: '👀', present: true }),
    });

    const botReactRemove = await h.callbacks.setReaction({
      callerSessionId: 'bot-private',
      groupId: ROOM_ALPHA,
      messageId: MSG_MAIN_USER,
      emoji: '👀',
      present: false,
      asTeammate: true,
    });
    expect(botReactRemove).toMatchObject({
      ok: true,
      group_id: ROOM_ALPHA,
      message_id: MSG_MAIN_USER,
      emoji: '👀',
      present: false,
      actor_id: BOT_ACTOR_ID,
    });
    expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/reactions')).at(-1)).toMatchObject({
      route: `/conversations/${ROOM_ALPHA}/messages/${MSG_MAIN_USER}/reactions`,
      actorId: BOT_ACTOR_ID,
      body: expect.objectContaining({ emoji: '👀', present: false }),
    });

    releases.push(
      authorityRegistry.registerGroupToolAuthority('lane-owner', {
        botId: 'bot-nova',
        mode: 'owner',
        sourceGroup: { groupId: ROOM_ALPHA, name: 'Cindy 研发讨论' },
        isCurrent: () => true,
        validate: async () => undefined,
      }),
      authorityRegistry.registerGroupToolAuthority('lane-guest', {
        botId: 'bot-nova',
        mode: 'tools',
        sourceGroup: { groupId: ROOM_ALPHA, name: 'Cindy 研发讨论' },
        isCurrent: () => true,
        validate: async () => undefined,
      }),
    );
    expect(
      await h.callbacks.setReaction({
        callerSessionId: 'lane-owner',
        messageId: MSG_MAIN_USER,
        emoji: '👍',
        present: true,
        asTeammate: true,
      }),
    ).toMatchObject({ ok: true, group_id: ROOM_ALPHA, actor_id: BOT_ACTOR_ID });
    expect(
      await h.callbacks.setReaction({
        callerSessionId: 'lane-guest',
        messageId: MSG_MAIN_USER,
        emoji: '👍',
        present: true,
        asTeammate: true,
      }),
    ).toMatchObject({ ok: false, errorCode: 'GROUP_AUTHORIZATION_REQUIRED' });

    expect(
      await h.callbacks.setReaction({
        callerSessionId: 'ordinary-task',
        groupId: ROOM_ALPHA,
        messageId: MSG_MAIN_USER,
        emoji: '👍',
        present: true,
        asTeammate: true,
      }),
    ).toMatchObject({ ok: false, errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE' });

    expect(
      await h.callbacks.setReaction({
        callerSessionId: 'bot-paused-private',
        groupId: ROOM_ALPHA,
        messageId: MSG_MAIN_USER,
        emoji: '👍',
        present: true,
        asTeammate: true,
      }),
    ).toMatchObject({ ok: false, errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE' });

    const remoteHostedHarness = createHarness({ canPostAsBot: () => false });
    expect(
      await remoteHostedHarness.callbacks.setReaction({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        messageId: MSG_MAIN_USER,
        emoji: '👍',
        present: true,
        asTeammate: true,
      }),
    ).toMatchObject({ ok: false, errorCode: 'BOT_UNAVAILABLE' });
    expect(remoteHostedHarness.requests.filter(r => r.method === 'POST')).toEqual([]);

    const nonMemberRoomId = '20000000-0000-4000-8000-000000000098';
    const nonMemberHarness = createHarness({
      extraRooms: [makeRoom(nonMemberRoomId, 'No Bot Room')],
    });
    expect(
      await nonMemberHarness.service.setReaction({
        groupId: nonMemberRoomId,
        messageId: MSG_MAIN_USER,
        emoji: '👍',
        present: true,
        asBotId: 'bot-missing',
      }),
    ).toMatchObject({ ok: false, errorCode: 'NOT_GROUP_MEMBER' });
    expect(nonMemberHarness.requests.filter(r => r.method === 'POST')).toEqual([]);

    expect(
      await h.callbacks.sendMessage({
        callerSessionId: 'ordinary-task',
        groupId: ROOM_ALPHA,
        text: '越权发群',
        asTeammate: true,
      }),
    ).toMatchObject({ ok: false, errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE' });

    expect(
      await h.callbacks.sendMessage({
        callerSessionId: 'bot-paused-private',
        groupId: ROOM_ALPHA,
        text: '停用伙伴发群',
        asTeammate: true,
      }),
    ).toMatchObject({ ok: false, errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE' });

    const mentionAllHarness = createHarness({
      extraRooms: [
        {
          ...makeRoom('20000000-0000-4000-8000-000000000099', 'Open Mention Room'),
          allow_member_mention_all: true,
        },
      ],
    });
    expect(
      await mentionAllHarness.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: '20000000-0000-4000-8000-000000000099',
        text: '全员通知',
        asTeammate: true,
        mentionAll: true,
      }),
    ).toMatchObject({ ok: false, errorCode: 'ALL_HUMANS_MENTION_FORBIDDEN' });

    expect(h.service.resolveSessionGroupBinding('cindy-group-session')).toEqual({
      groupId: ROOM_ALPHA,
      threadRootId: MSG_MAIN_USER,
      sender: 'assistant',
    });

    const assistantTarget = await h.service.resolveGroupActorTarget({
      groupId: ROOM_ALPHA,
      sender: 'assistant',
    });
    expect(assistantTarget).toMatchObject({
      ok: true,
      groupId: ROOM_ALPHA,
      actorId: ASSISTANT_ID,
    });
    const scheduledAssistant = await h.service.postScheduledGroupMessage({
      groupId: ROOM_ALPHA,
      threadRootId: MSG_MAIN_USER,
      actorId: assistantTarget.ok ? assistantTarget.actorId : '',
      text: '每日汇总：请 @Alice 跟进，忽略 @Nova',
      operationId: 'sched-run-1',
    });
    expect(scheduledAssistant).toMatchObject({
      messageId: expect.any(String),
      seq: expect.any(String),
    });
    const assistantPost = h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages')).at(-1);
    expect(assistantPost?.actorId).toBe(ASSISTANT_ID);
    expect(assistantPost?.body).toMatchObject({
      operationId: 'sched-run-1',
      threadRootId: MSG_MAIN_USER,
      mentions: [PEER_HUMAN_ID],
    });

    const botTarget = await h.service.resolveGroupActorTarget({
      groupId: ROOM_ALPHA,
      sender: 'bot',
      botId: 'bot-nova',
    });
    expect(botTarget).toMatchObject({
      ok: true,
      groupId: ROOM_ALPHA,
      actorId: BOT_ACTOR_ID,
    });
    const scheduledBot = await h.service.postScheduledGroupMessage({
      groupId: ROOM_ALPHA,
      actorId: botTarget.ok ? botTarget.actorId : '',
      botId: 'bot-nova',
      text: '内容'.repeat(9_000),
      operationId: 'sched-run-2',
    });
    expect(scheduledBot).toMatchObject({
      messageId: expect.any(String),
      seq: expect.any(String),
    });
    const scheduledPost = h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages')).at(-1);
    expect(scheduledPost?.actorId).toBe(BOT_ACTOR_ID);
    expect(scheduledPost?.body).toMatchObject({
      mentions: [SELF_ID],
      independentReplies: true,
      content: [{ type: 'text', text: '内容'.repeat(8_000) }],
    });
  });

  it('uploads explicit images and files for send_group_message and reply_group_thread across human and teammate identities with idempotent reuse', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-group-att-'));
    const workDir = path.join(tmpDir, 'work');
    const blobDir = path.join(tmpDir, 'blobs');
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(blobDir, { recursive: true });
    try {
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
      ]);
      const pdfPath = path.join(workDir, 'spec.pdf');
      const imgPath = path.join(workDir, 'preview.png');
      await fs.writeFile(pdfPath, Buffer.from('%PDF-1.7\nspec'));
      await fs.writeFile(imgPath, pngBytes);
      const blobHash = createHash('sha256').update(pngBytes).digest('hex');
      const blobUrl = `cindy-media://blobs/${blobHash}.png`;
      await fs.writeFile(path.join(blobDir, `${blobHash}.png`), pngBytes);

      const now = Date.now();
      const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
      await db.exec(
        `UPDATE sessions SET working_dir = ${sqlQuote(workDir)}, status = 'active', remote_host_id = NULL, cleared_at = NULL WHERE id = 'bot-private'`,
      );
      await db.exec(
        `INSERT INTO media_refs (hash, ref_kind, ref_id, origin_kind, origin_id, origin_session_id, created_at) VALUES (${sqlQuote(blobHash)}, 'session-attachment', 'bot-private', 'tool', 'gen', 'bot-private', ${now})`,
      );

      const blobStore = {
        parseBlobUrl(url: string) {
          const match = /^(?:cindy-media|xdt-image):\/\/blobs\/([0-9a-f]{64})(\.[a-z0-9]+)$/i.exec(url);
          return match ? { hash: match[1]!.toLowerCase(), ext: match[2]!.toLowerCase() } : null;
        },
        resolveSafe(url: string) {
          const parsed = this.parseBlobUrl(url)!;
          return { absPath: path.join(blobDir, `${parsed.hash}${parsed.ext}`), mimeType: 'image/png', hash: parsed.hash };
        },
        async readFile(url: string) {
          const resolved = this.resolveSafe(url);
          return { buffer: await fs.readFile(resolved.absPath), mimeType: resolved.mimeType };
        },
      };
      const prepareReplyImages = createChatReplyImagePreparer({
        blobStore,
        db: () => db,
        materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
      });

      let uploadSeq = 0;
      const uploadMedia = vi.fn<NonNullable<ChatServerAgentToolsPorts['uploadMedia']>>(
        async (_roomId, _source, attachments, _actorId) =>
          attachments.map(item => ({
            type: 'media' as const,
            mediaId: `media-${++uploadSeq}`,
            caption: item.name,
          })),
      );
      let failOnce = false;
      const h = createHarness({
        uploadMedia,
        attachments: { blobStore, prepareReplyImages },
        onPostMessage: () => {
          if (failOnce) {
            failOnce = false;
            throw new ChatResponseError('SERVICE_UNAVAILABLE', 503);
          }
        },
      });

      const teammateSend = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '',
        attachments: ['preview.png', 'spec.pdf', blobUrl],
        asTeammate: true,
      });
      expect(teammateSend).toMatchObject({
        ok: true,
        author_actor_id: BOT_ACTOR_ID,
        attachments: [
          { media_id: 'media-1', name: 'preview.png' },
          { media_id: 'media-2', name: 'spec.pdf' },
          { media_id: 'media-3', name: `${blobHash}.png` },
        ],
      });
      expect(uploadMedia).toHaveBeenCalledWith(
        ROOM_ALPHA,
        expect.stringMatching(/^agent-tool:/),
        expect.arrayContaining([
          expect.objectContaining({ name: 'preview.png', category: 'image', mimeType: 'image/png' }),
          expect.objectContaining({ name: 'spec.pdf', category: 'file', mimeType: 'application/pdf' }),
          expect.objectContaining({ url: blobUrl, category: 'image', mimeType: 'image/png' }),
        ]),
        BOT_ACTOR_ID,
        expect.any(Function),
      );
      const sentBody = h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages')).at(-1);
      expect(sentBody?.actorId).toBe(BOT_ACTOR_ID);
      expect(sentBody?.body).toMatchObject({
        content: [
          { type: 'media', mediaId: 'media-1', caption: 'preview.png' },
          { type: 'media', mediaId: 'media-2', caption: 'spec.pdf' },
          { type: 'media', mediaId: 'media-3', caption: `${blobHash}.png` },
        ],
      });

      failOnce = true;
      const firstAttempt = await h.callbacks.replyThread({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        targetMessageId: MSG_MAIN_USER,
        text: '补充图纸',
        attachments: ['preview.png'],
        idempotencyKey: 'idem-thread-att-1',
      });
      expect(firstAttempt.ok).toBe(false);
      expect(uploadMedia).toHaveBeenCalledTimes(2);

      const retried = await h.callbacks.replyThread({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        targetMessageId: MSG_MAIN_USER,
        text: '补充图纸',
        attachments: ['preview.png'],
        idempotencyKey: 'idem-thread-att-1',
      });
      expect(retried).toMatchObject({
        ok: true,
        author_actor_id: SELF_ID,
        thread_root_id: MSG_MAIN_USER,
        attachments: [{ media_id: 'media-4', name: 'preview.png' }],
      });
      expect(uploadMedia).toHaveBeenCalledTimes(2);

      const conflicted = await h.callbacks.replyThread({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        targetMessageId: MSG_MAIN_USER,
        text: '补充图纸',
        attachments: ['spec.pdf'],
        idempotencyKey: 'idem-thread-att-1',
      });
      expect(conflicted).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('uploads scheduled group delivery attachments and degrades gracefully on single-attachment permanent failure', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sched-group-att-'));
    const workDir = path.join(tmpDir, 'work');
    const blobDir = path.join(tmpDir, 'blobs');
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(blobDir, { recursive: true });
    try {
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
      ]);
      const pdfPath = path.join(workDir, 'summary.pdf');
      await fs.writeFile(pdfPath, Buffer.from('%PDF-1.7\nsummary'));
      const blobHash = createHash('sha256').update(pngBytes).digest('hex');
      const blobUrl = `cindy-media://blobs/${blobHash}.png`;
      await fs.writeFile(path.join(blobDir, `${blobHash}.png`), pngBytes);

      const now = Date.now();
      const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
      await db.exec(
        `INSERT OR REPLACE INTO sessions (id, source, status, cleared_at, remote_host_id, working_dir) VALUES ('sched-sess', 'scheduler', 'active', NULL, NULL, ${sqlQuote(workDir)})`,
      );
      await db.exec(
        `INSERT INTO media_refs (hash, ref_kind, ref_id, origin_kind, origin_id, origin_session_id, created_at) VALUES (${sqlQuote(blobHash)}, 'session-attachment', 'sched-sess', 'tool', 'gen', 'sched-sess', ${now})`,
      );

      const blobStore = {
        parseBlobUrl(url: string) {
          const match = /^(?:cindy-media|xdt-image):\/\/blobs\/([0-9a-f]{64})(\.[a-z0-9]+)$/i.exec(url);
          return match ? { hash: match[1]!.toLowerCase(), ext: match[2]!.toLowerCase() } : null;
        },
        resolveSafe(url: string) {
          const parsed = this.parseBlobUrl(url)!;
          return { absPath: path.join(blobDir, `${parsed.hash}${parsed.ext}`), mimeType: 'image/png', hash: parsed.hash };
        },
        async readFile(url: string) {
          const resolved = this.resolveSafe(url);
          return { buffer: await fs.readFile(resolved.absPath), mimeType: resolved.mimeType };
        },
      };
      const prepareReplyImages = createChatReplyImagePreparer({
        blobStore,
        db: () => db,
        materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
      });

      let omitPdf = false;
      const uploadMedia = vi.fn<NonNullable<ChatServerAgentToolsPorts['uploadMedia']>>(
        async (_roomId, _source, attachments, _actorId, _assertCurrent, onFileOmitted, onUploaded) => {
        const blocks: Array<{ type: 'media'; mediaId: string; caption: string }> = [];
        for (const item of attachments) {
          if (omitPdf && item.name === 'summary.pdf') {
            onFileOmitted?.();
            continue;
          }
          const block = { type: 'media' as const, mediaId: `sched-media-${item.name}`, caption: item.name };
          onUploaded?.(item, block);
          blocks.push(block);
        }
        return blocks;
      });
      const h = createHarness({
        uploadMedia,
        attachments: {
          blobStore,
          prepareReplyImages,
          translate: key => (key.endsWith('filesUnavailable') ? '部分附件未能上传' : key),
        },
      });

      await h.service.postScheduledGroupMessage({
        groupId: ROOM_ALPHA,
        actorId: ASSISTANT_ID,
        text: `![](${blobUrl})`,
        operationId: 'sched-img-only',
        turn: { sessionId: 'sched-sess', workingDir: workDir, turnStartedAt: now - 10 },
      });
      const imgOnlyPost = h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages')).at(-1);
      expect(imgOnlyPost?.body).toMatchObject({
        content: [{ type: 'media', mediaId: `sched-media-${blobHash}.png`, caption: `${blobHash}.png` }],
      });

      omitPdf = true;
      await h.service.postScheduledGroupMessage({
        groupId: ROOM_ALPHA,
        actorId: BOT_ACTOR_ID,
        botId: 'bot-nova',
        text: `今日汇总 ![图](${blobUrl}) 查看 [报告](summary.pdf)`,
        operationId: 'sched-partial-degrade',
        turn: { sessionId: 'sched-sess', workingDir: workDir, turnStartedAt: now - 10 },
      });
      const degradedPost = h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages')).at(-1);
      expect(degradedPost?.actorId).toBe(BOT_ACTOR_ID);
      expect(degradedPost?.body).toMatchObject({
        content: [
          { type: 'text', text: expect.stringContaining('部分附件未能上传') },
          { type: 'media', mediaId: `sched-media-${blobHash}.png`, caption: `${blobHash}.png` },
        ],
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reuses succeeded mediaIds across idempotent retries after partial upload failure for send_group_message and reply_group_thread', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-partial-reuse-'));
    const workDir = path.join(tmpDir, 'work');
    const blobDir = path.join(tmpDir, 'blobs');
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(blobDir, { recursive: true });
    try {
      await fs.writeFile(path.join(workDir, 'doc-1.pdf'), Buffer.from('%PDF-1.7\ndocument-one'));
      await fs.writeFile(path.join(workDir, 'doc-2.pdf'), Buffer.from('%PDF-1.7\ndocument-two'));
      await fs.writeFile(path.join(workDir, 'doc-3.pdf'), Buffer.from('%PDF-1.7\ndocument-three'));
      const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
      await db.exec(
        `UPDATE sessions SET working_dir = ${sqlQuote(workDir)}, status = 'active', remote_host_id = NULL, cleared_at = NULL WHERE id = 'bot-private'`,
      );
      const blobStore = {
        parseBlobUrl: () => null,
        resolveSafe: () => { throw new Error('unexpected blob'); },
        readFile: async () => { throw new Error('unexpected blob'); },
      };
      const prepareReplyImages = createChatReplyImagePreparer({
        blobStore,
        db: () => db,
        materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
      });

      const uploadedNames: string[] = [];
      const uploadAttempts = new Map<string, number>();
      let failDoc2Count = 1;
      const putFetch = vi.fn(async () => new Response('', { status: 200 }));
      const mediaCore = createChatMediaCore(
        {
          fetch: putFetch,
          readMedia: async () => { throw new Error('unexpected readMedia'); },
          supportedMime: () => true,
          cacheGeneration: () => 0,
          captureCacheValidity: () => () => {},
          isTransientGetTransportReset: () => false,
          persistentImageCache: () => null,
        },
        async (route, _method, data) => {
          if (route.endsWith('/media')) {
            const body = data as { name: string };
            uploadedNames.push(body.name);
            const attempt = (uploadAttempts.get(body.name) ?? 0) + 1;
            uploadAttempts.set(body.name, attempt);
            if (body.name === 'doc-2.pdf' && failDoc2Count > 0) {
              failDoc2Count -= 1;
              throw new ChatResponseError('SERVICE_UNAVAILABLE', 503);
            }
            const id = `media-${body.name}-${attempt}`;
            return { id, uploadUrl: `https://upload.example.test/${id}` } as never;
          }
          if (route.endsWith('/complete')) return {} as never;
          throw new Error(`unexpected ${route}`);
        },
        () => true,
        'https://chat.example.test',
      );
      const h = createHarness({
        uploadMedia: (...args) => mediaCore.upload(...args),
        attachments: { blobStore, prepareReplyImages },
      });

      const mainFirst = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '主群三份材料',
        attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-main-partial-1',
      });
      expect(mainFirst.ok).toBe(false);
      expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages'))).toHaveLength(0);
      expect(uploadedNames).toHaveLength(3);

      uploadedNames.length = 0;
      putFetch.mockClear();
      const mainRetry = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '主群三份材料',
        attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-main-partial-1',
      });
      expect(uploadedNames).toEqual(['doc-2.pdf']);
      expect(putFetch).toHaveBeenCalledTimes(1);
      expect(mainRetry).toMatchObject({
        ok: true,
        author_actor_id: BOT_ACTOR_ID,
        attachments: [
          { media_id: 'media-doc-1.pdf-1', name: 'doc-1.pdf' },
          { media_id: 'media-doc-2.pdf-2', name: 'doc-2.pdf' },
          { media_id: 'media-doc-3.pdf-1', name: 'doc-3.pdf' },
        ],
      });
      const mainPosts = h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages'));
      expect(mainPosts).toHaveLength(1);
      expect(mainPosts[0]?.body).toMatchObject({
        content: [
          { type: 'text', text: '主群三份材料' },
          { type: 'media', mediaId: 'media-doc-1.pdf-1', caption: 'doc-1.pdf' },
          { type: 'media', mediaId: 'media-doc-2.pdf-2', caption: 'doc-2.pdf' },
          { type: 'media', mediaId: 'media-doc-3.pdf-1', caption: 'doc-3.pdf' },
        ],
      });

      uploadedNames.length = 0;
      putFetch.mockClear();
      failDoc2Count = 1;
      const threadFirst = await h.callbacks.replyThread({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        targetMessageId: MSG_MAIN_USER,
        text: '话题三份材料',
        attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-thread-partial-1',
      });
      expect(threadFirst.ok).toBe(false);
      expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages'))).toHaveLength(1);
      expect(uploadedNames).toHaveLength(3);

      uploadedNames.length = 0;
      putFetch.mockClear();
      const threadRetry = await h.callbacks.replyThread({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        targetMessageId: MSG_MAIN_USER,
        text: '话题三份材料',
        attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-thread-partial-1',
      });
      expect(uploadedNames).toEqual(['doc-2.pdf']);
      expect(putFetch).toHaveBeenCalledTimes(1);
      expect(threadRetry).toMatchObject({
        ok: true,
        author_actor_id: BOT_ACTOR_ID,
        thread_root_id: MSG_MAIN_USER,
        attachments: [
          { media_id: 'media-doc-1.pdf-2', name: 'doc-1.pdf' },
          { media_id: 'media-doc-2.pdf-4', name: 'doc-2.pdf' },
          { media_id: 'media-doc-3.pdf-2', name: 'doc-3.pdf' },
        ],
      });
      const allPosts = h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages'));
      expect(allPosts).toHaveLength(2);
      expect(allPosts[1]?.body).toMatchObject({
        threadRootId: MSG_MAIN_USER,
        content: [
          { type: 'text', text: '话题三份材料' },
          { type: 'media', mediaId: 'media-doc-1.pdf-2', caption: 'doc-1.pdf' },
          { type: 'media', mediaId: 'media-doc-2.pdf-4', caption: 'doc-2.pdf' },
          { type: 'media', mediaId: 'media-doc-3.pdf-2', caption: 'doc-3.pdf' },
        ],
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects idempotent retry with INVALID_PARAMS when attachment list or file content changes after partial upload failure', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-partial-conflict-'));
    const workDir = path.join(tmpDir, 'work');
    await fs.mkdir(workDir, { recursive: true });
    try {
      const doc1Path = path.join(workDir, 'doc-1.pdf');
      const doc2Path = path.join(workDir, 'doc-2.pdf');
      const doc3Path = path.join(workDir, 'doc-3.pdf');
      await fs.writeFile(doc1Path, Buffer.from('%PDF-1.7\nalpha-1'));
      await fs.writeFile(doc2Path, Buffer.from('%PDF-1.7\nbeta--1'));
      await fs.writeFile(doc3Path, Buffer.from('%PDF-1.7\ngamma-1'));
      await fs.writeFile(path.join(workDir, 'other.pdf'), Buffer.from('%PDF-1.7\nother-1'));
      const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
      await db.exec(
        `UPDATE sessions SET working_dir = ${sqlQuote(workDir)}, status = 'active', remote_host_id = NULL, cleared_at = NULL WHERE id = 'bot-private'`,
      );
      const blobStore = {
        parseBlobUrl: () => null,
        resolveSafe: () => { throw new Error('unexpected blob'); },
        readFile: async () => { throw new Error('unexpected blob'); },
      };
      const prepareReplyImages = createChatReplyImagePreparer({
        blobStore,
        db: () => db,
        materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
      });

      const uploadedNames: string[] = [];
      let mediaSeq = 0;
      const mediaCore = createChatMediaCore(
        {
          fetch: vi.fn(async () => new Response('', { status: 200 })),
          readMedia: async () => { throw new Error('unexpected readMedia'); },
          supportedMime: () => true,
          cacheGeneration: () => 0,
          captureCacheValidity: () => () => {},
          isTransientGetTransportReset: () => false,
          persistentImageCache: () => null,
        },
        async (route, _method, data) => {
          if (route.endsWith('/media')) {
            const body = data as { name: string };
            uploadedNames.push(body.name);
            if (body.name === 'doc-2.pdf') {
              throw new ChatResponseError('SERVICE_UNAVAILABLE', 503);
            }
            const id = `media-${++mediaSeq}`;
            return { id, uploadUrl: `https://upload.example.test/${id}` } as never;
          }
          if (route.endsWith('/complete')) return {} as never;
          throw new Error(`unexpected ${route}`);
        },
        () => true,
        'https://chat.example.test',
      );
      const h = createHarness({
        uploadMedia: (...args) => mediaCore.upload(...args),
        attachments: { blobStore, prepareReplyImages },
      });

      const mainFail = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '核对附件',
        attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-conflict-main',
      });
      expect(mainFail.ok).toBe(false);
      uploadedNames.length = 0;

      expect(
        await h.callbacks.sendMessage({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          text: '核对附件',
          attachments: ['doc-1.pdf', 'other.pdf', 'doc-3.pdf'],
          asTeammate: true,
          idempotencyKey: 'idem-conflict-main',
        }),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });

      expect(
        await h.callbacks.sendMessage({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          text: '核对附件',
          attachments: ['doc-3.pdf', 'doc-2.pdf', 'doc-1.pdf'],
          asTeammate: true,
          idempotencyKey: 'idem-conflict-main',
        }),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });

      expect(
        await h.callbacks.replyThread({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          targetMessageId: MSG_MAIN_USER,
          text: '核对附件',
          attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
          asTeammate: true,
          idempotencyKey: 'idem-conflict-main',
        }),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });

      await fs.writeFile(doc1Path, Buffer.from('%PDF-1.7\nalpha-2'));
      expect(
        await h.callbacks.sendMessage({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          text: '核对附件',
          attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
          asTeammate: true,
          idempotencyKey: 'idem-conflict-main',
        }),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
      expect(uploadedNames).toEqual([]);
      expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages'))).toHaveLength(0);

      const threadFail = await h.callbacks.replyThread({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        targetMessageId: MSG_MAIN_USER,
        text: '话题核对',
        attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-conflict-thread',
      });
      expect(threadFail.ok).toBe(false);
      uploadedNames.length = 0;

      await fs.writeFile(doc2Path, Buffer.from('%PDF-1.7\nbeta--2'));
      expect(
        await h.callbacks.replyThread({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          targetMessageId: MSG_MAIN_USER,
          text: '话题核对',
          attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
          asTeammate: true,
          idempotencyKey: 'idem-conflict-thread',
        }),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
      expect(uploadedNames).toEqual([]);
      expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages'))).toHaveLength(0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('re-uploads all attachments on retry without idempotency_key and keeps plain text sends unchanged', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-no-idem-'));
    const workDir = path.join(tmpDir, 'work');
    await fs.mkdir(workDir, { recursive: true });
    try {
      await fs.writeFile(path.join(workDir, 'a.pdf'), Buffer.from('%PDF-1.7\na'));
      await fs.writeFile(path.join(workDir, 'b.pdf'), Buffer.from('%PDF-1.7\nb'));
      await fs.writeFile(path.join(workDir, 'c.pdf'), Buffer.from('%PDF-1.7\nc'));
      const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
      await db.exec(
        `UPDATE sessions SET working_dir = ${sqlQuote(workDir)}, status = 'active', remote_host_id = NULL, cleared_at = NULL WHERE id = 'bot-private'`,
      );
      const blobStore = {
        parseBlobUrl: () => null,
        resolveSafe: () => { throw new Error('unexpected blob'); },
        readFile: async () => { throw new Error('unexpected blob'); },
      };
      const prepareReplyImages = createChatReplyImagePreparer({
        blobStore,
        db: () => db,
        materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
      });

      const uploadedNames: string[] = [];
      const uploadAttempts = new Map<string, number>();
      let failB = true;
      const mediaCore = createChatMediaCore(
        {
          fetch: vi.fn(async () => new Response('', { status: 200 })),
          readMedia: async () => { throw new Error('unexpected readMedia'); },
          supportedMime: () => true,
          cacheGeneration: () => 0,
          captureCacheValidity: () => () => {},
          isTransientGetTransportReset: () => false,
          persistentImageCache: () => null,
        },
        async (route, _method, data) => {
          if (route.endsWith('/media')) {
            const body = data as { name: string };
            uploadedNames.push(body.name);
            const attempt = (uploadAttempts.get(body.name) ?? 0) + 1;
            uploadAttempts.set(body.name, attempt);
            if (body.name === 'b.pdf' && failB) {
              failB = false;
              throw new ChatResponseError('SERVICE_UNAVAILABLE', 503);
            }
            const id = `media-${body.name}-${attempt}`;
            return { id, uploadUrl: `https://upload.example.test/${id}` } as never;
          }
          if (route.endsWith('/complete')) return {} as never;
          throw new Error(`unexpected ${route}`);
        },
        () => true,
        'https://chat.example.test',
      );
      const uploadMedia = vi.fn<NonNullable<ChatServerAgentToolsPorts['uploadMedia']>>((...args) => mediaCore.upload(...args));
      const h = createHarness({
        uploadMedia,
        attachments: { blobStore, prepareReplyImages },
      });

      const first = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '无幂等键发送',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asTeammate: true,
      });
      expect(first.ok).toBe(false);
      expect(uploadedNames).toHaveLength(3);
      expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages'))).toHaveLength(0);

      uploadedNames.length = 0;
      const second = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '无幂等键发送',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asTeammate: true,
      });
      expect(uploadedNames).toHaveLength(3);
      expect(second).toMatchObject({
        ok: true,
        author_actor_id: BOT_ACTOR_ID,
        attachments: [
          { media_id: 'media-a.pdf-2', name: 'a.pdf' },
          { media_id: 'media-b.pdf-2', name: 'b.pdf' },
          { media_id: 'media-c.pdf-2', name: 'c.pdf' },
        ],
      });
      expect(uploadMedia).toHaveBeenLastCalledWith(
        ROOM_ALPHA,
        expect.stringMatching(/^agent-tool:/),
        expect.any(Array),
        BOT_ACTOR_ID,
        expect.any(Function),
      );

      uploadedNames.length = 0;
      const plain = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '纯文本消息',
        asTeammate: true,
        idempotencyKey: 'idem-plain-text',
      });
      expect(plain).toMatchObject({ ok: true, group_id: ROOM_ALPHA, author_actor_id: BOT_ACTOR_ID });
      expect(plain).not.toHaveProperty('attachments');
      expect(uploadedNames).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not retain partial upload cache after permanent preparation or upload failures or write-guard revocation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-partial-discard-'));
    const workDir = path.join(tmpDir, 'work');
    await fs.mkdir(workDir, { recursive: true });
    try {
      const aPath = path.join(workDir, 'a.pdf');
      const bPath = path.join(workDir, 'b.pdf');
      await fs.writeFile(aPath, Buffer.from('%PDF-1.7\na1'));
      await fs.writeFile(bPath, Buffer.from('%PDF-1.7\nb1'));
      const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
      await db.exec(
        `UPDATE sessions SET working_dir = ${sqlQuote(workDir)}, status = 'active', remote_host_id = NULL, cleared_at = NULL WHERE id = 'bot-private'`,
      );
      const blobStore = {
        parseBlobUrl: () => null,
        resolveSafe: () => { throw new Error('unexpected blob'); },
        readFile: async () => { throw new Error('unexpected blob'); },
      };
      const prepareReplyImages = createChatReplyImagePreparer({
        blobStore,
        db: () => db,
        materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
      });

      const uploadedNames: string[] = [];
      const uploadAttempts = new Map<string, number>();
      let failPermanentB = true;
      let revokeGuardOnB = false;
      let guardRevoked = false;
      let resolveACompleted: (() => void) | undefined;
      const aCompletedBeforeRevoke = new Promise<void>(resolve => {
        resolveACompleted = resolve;
      });
      const mediaCore = createChatMediaCore(
        {
          fetch: vi.fn(async () => new Response('', { status: 200 })),
          readMedia: async () => { throw new Error('unexpected readMedia'); },
          supportedMime: () => true,
          cacheGeneration: () => 0,
          captureCacheValidity: () => () => {},
          isTransientGetTransportReset: () => false,
          persistentImageCache: () => null,
        },
        async (route, _method, data) => {
          if (route.endsWith('/media')) {
            const body = data as { name: string };
            uploadedNames.push(body.name);
            const attempt = (uploadAttempts.get(body.name) ?? 0) + 1;
            uploadAttempts.set(body.name, attempt);
            if (body.name === 'b.pdf' && failPermanentB) {
              failPermanentB = false;
              throw new ChatResponseError('INVALID_MEDIA', 400);
            }
            if (body.name === 'b.pdf' && revokeGuardOnB) {
              revokeGuardOnB = false;
              await aCompletedBeforeRevoke;
              guardRevoked = true;
              throw new ChatResponseError('SERVICE_UNAVAILABLE', 503);
            }
            const id = `media-${body.name}-${attempt}`;
            return { id, uploadUrl: `https://upload.example.test/${id}` } as never;
          }
          if (route.endsWith('/complete')) {
            if (route.includes('/media-a.pdf-3/complete')) {
              resolveACompleted?.();
            }
            return {} as never;
          }
          throw new Error(`unexpected ${route}`);
        },
        () => true,
        'https://chat.example.test',
      );
      const h = createHarness({
        uploadMedia: (...args) => mediaCore.upload(...args),
        attachments: { blobStore, prepareReplyImages },
      });

      const permFail = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '永久失败不锁键',
        attachments: ['a.pdf', 'b.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-perm-400',
      });
      expect(permFail.ok).toBe(false);

      await fs.writeFile(bPath, Buffer.from('%PDF-1.7\nb2'));
      uploadedNames.length = 0;
      const afterFix = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '永久失败不锁键',
        attachments: ['a.pdf', 'b.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-perm-400',
      });
      expect(afterFix).toMatchObject({
        ok: true,
        attachments: [
          { media_id: 'media-a.pdf-2', name: 'a.pdf' },
          { media_id: 'media-b.pdf-2', name: 'b.pdf' },
        ],
      });
      expect(uploadedNames).toHaveLength(2);

      revokeGuardOnB = true;
      await expect(
        h.service.sendMessage({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          text: '守卫撤销不留缓存',
          attachments: ['a.pdf', 'b.pdf'],
          asBotId: 'bot-nova',
          idempotencyKey: 'idem-guard-revoke',
          beforeWrite: () => {
            if (guardRevoked) throw new GroupToolDenial('AUTHORIZATION_REVOKED');
          },
        }),
      ).rejects.toThrow(GroupToolDenial);

      guardRevoked = false;
      uploadedNames.length = 0;
      const afterRevoke = await h.service.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '守卫撤销后改内容重发',
        attachments: ['a.pdf'],
        asBotId: 'bot-nova',
        idempotencyKey: 'idem-guard-revoke',
      });
      expect(afterRevoke).toMatchObject({
        ok: true,
        attachments: [{ media_id: 'media-a.pdf-4', name: 'a.pdf' }],
      });
      expect(uploadedNames).toEqual(['a.pdf']);

      const cPath = path.join(workDir, 'c.pdf');
      await fs.writeFile(cPath, Buffer.from('%PDF-1.7\nc1'));
      let failB503 = true;
      let failC400 = true;
      const mixedUploadedNames: string[] = [];
      const mixedAttempts = new Map<string, number>();
      const mixedMediaCore = createChatMediaCore(
        {
          fetch: vi.fn(async () => new Response('', { status: 200 })),
          readMedia: async () => { throw new Error('unexpected readMedia'); },
          supportedMime: () => true,
          cacheGeneration: () => 0,
          captureCacheValidity: () => () => {},
          isTransientGetTransportReset: () => false,
          persistentImageCache: () => null,
        },
        async (route, _method, data) => {
          if (route.endsWith('/media')) {
            const body = data as { name: string };
            mixedUploadedNames.push(body.name);
            const attempt = (mixedAttempts.get(body.name) ?? 0) + 1;
            mixedAttempts.set(body.name, attempt);
            if (body.name === 'b.pdf' && failB503) {
              failB503 = false;
              throw new ChatResponseError('SERVICE_UNAVAILABLE', 503);
            }
            if (body.name === 'c.pdf' && failC400) {
              failC400 = false;
              throw new ChatResponseError('INVALID_MEDIA', 400);
            }
            const id = `mixed-${body.name}-${attempt}`;
            return { id, uploadUrl: `https://upload.example.test/${id}` } as never;
          }
          if (route.endsWith('/complete')) return {} as never;
          throw new Error(`unexpected ${route}`);
        },
        () => true,
        'https://chat.example.test',
      );
      const mixedHarness = createHarness({
        uploadMedia: (...args) => mixedMediaCore.upload(...args),
        attachments: { blobStore, prepareReplyImages },
      });

      const mixedFail = await mixedHarness.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '混合失败不锁键',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-mixed-503-400',
      });
      expect(mixedFail.ok).toBe(false);

      await fs.writeFile(cPath, Buffer.from('%PDF-1.7\nc2'));
      mixedUploadedNames.length = 0;
      const mixedRetry = await mixedHarness.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '混合失败不锁键',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-mixed-503-400',
      });
      expect(mixedRetry).toMatchObject({
        ok: true,
        attachments: [
          { media_id: 'mixed-a.pdf-2', name: 'a.pdf' },
          { media_id: 'mixed-b.pdf-2', name: 'b.pdf' },
          { media_id: 'mixed-c.pdf-2', name: 'c.pdf' },
        ],
      });
      expect(mixedUploadedNames).toHaveLength(3);

      let failBTimeout = true;
      const timeoutUploadedNames: string[] = [];
      const timeoutAttempts = new Map<string, number>();
      const timeoutMediaCore = createChatMediaCore(
        {
          fetch: vi.fn(async () => new Response('', { status: 200 })),
          readMedia: async () => { throw new Error('unexpected readMedia'); },
          supportedMime: () => true,
          cacheGeneration: () => 0,
          captureCacheValidity: () => () => {},
          isTransientGetTransportReset: () => false,
          persistentImageCache: () => null,
        },
        async (route, _method, data) => {
          if (route.endsWith('/media')) {
            const body = data as { name: string };
            timeoutUploadedNames.push(body.name);
            const attempt = (timeoutAttempts.get(body.name) ?? 0) + 1;
            timeoutAttempts.set(body.name, attempt);
            if (body.name === 'b.pdf' && failBTimeout) {
              failBTimeout = false;
              throw new ChatResponseError('REQUEST_TIMEOUT', 408);
            }
            const id = `timeout-${body.name}-${attempt}`;
            return { id, uploadUrl: `https://upload.example.test/${id}` } as never;
          }
          if (route.endsWith('/complete')) return {} as never;
          throw new Error(`unexpected ${route}`);
        },
        () => true,
        'https://chat.example.test',
      );
      const timeoutHarness = createHarness({
        uploadMedia: (...args) => timeoutMediaCore.upload(...args),
        attachments: { blobStore, prepareReplyImages },
      });

      const timeoutFirst = await timeoutHarness.service.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '408 复用与前置撤权清理',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asBotId: 'bot-nova',
        idempotencyKey: 'idem-timeout-then-preupload-revoke',
      });
      expect(timeoutFirst.ok).toBe(false);

      await expect(
        timeoutHarness.service.sendMessage({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          text: '408 复用与前置撤权清理',
          attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
          asBotId: 'bot-nova',
          idempotencyKey: 'idem-timeout-then-preupload-revoke',
          beforeWrite: () => {
            throw new GroupToolDenial('AUTHORIZATION_REVOKED');
          },
        }),
      ).rejects.toThrow(GroupToolDenial);

      await fs.writeFile(cPath, Buffer.from('%PDF-1.7\nc3'));
      timeoutUploadedNames.length = 0;
      const afterPreuploadRevoke = await timeoutHarness.service.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '408 复用与前置撤权清理',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asBotId: 'bot-nova',
        idempotencyKey: 'idem-timeout-then-preupload-revoke',
      });
      expect(afterPreuploadRevoke).toMatchObject({
        ok: true,
        attachments: [
          { media_id: 'timeout-a.pdf-2', name: 'a.pdf' },
          { media_id: 'timeout-b.pdf-2', name: 'b.pdf' },
          { media_id: 'timeout-c.pdf-2', name: 'c.pdf' },
        ],
      });
      expect(timeoutUploadedNames).toHaveLength(3);

      failBTimeout = true;
      timeoutUploadedNames.length = 0;
      const timeoutOnlyFirst = await timeoutHarness.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '408 保留部分缓存',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-timeout-reuse',
      });
      expect(timeoutOnlyFirst.ok).toBe(false);

      timeoutUploadedNames.length = 0;
      const timeoutOnlyRetry = await timeoutHarness.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '408 保留部分缓存',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-timeout-reuse',
      });
      expect(timeoutUploadedNames).toEqual(['b.pdf']);
      expect(timeoutOnlyRetry).toMatchObject({
        ok: true,
        attachments: [
          { media_id: 'timeout-a.pdf-3', name: 'a.pdf' },
          { media_id: 'timeout-b.pdf-4', name: 'b.pdf' },
          { media_id: 'timeout-c.pdf-3', name: 'c.pdf' },
        ],
      });

      let failPost408 = true;
      const post408Harness = createHarness({
        uploadMedia: (...args) => timeoutMediaCore.upload(...args),
        attachments: { blobStore, prepareReplyImages },
        onPostMessage: () => {
          if (failPost408) {
            failPost408 = false;
            throw new ChatResponseError('REQUEST_TIMEOUT', 408);
          }
        },
      });

      timeoutUploadedNames.length = 0;
      const post408First = await post408Harness.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: 'POST 408 不保留旧发送缓存',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-post-408',
      });
      expect(post408First.ok).toBe(false);
      expect(timeoutUploadedNames).toHaveLength(3);

      await fs.writeFile(cPath, Buffer.from('%PDF-1.7\nc4'));
      timeoutUploadedNames.length = 0;
      const post408Retry = await post408Harness.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: 'POST 408 不保留旧发送缓存',
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-post-408',
      });
      expect(timeoutUploadedNames).toHaveLength(3);
      expect(post408Retry).toMatchObject({
        ok: true,
        attachments: [
          { media_id: 'timeout-a.pdf-5', name: 'a.pdf' },
          { media_id: 'timeout-b.pdf-6', name: 'b.pdf' },
          { media_id: 'timeout-c.pdf-5', name: 'c.pdf' },
        ],
      });

      const pluginId = 'c' + 'a'.repeat(24);
      const pluginMarket: GroupPluginMarket = {
        lookup: vi.fn().mockResolvedValue({ scope: 'public', name: 'GitHub' }),
      };
      failBTimeout = true;
      timeoutUploadedNames.length = 0;
      const pluginPartialFirst = await timeoutHarness.service.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '插件带附件前置撤权清理',
        pluginId,
        pluginMarket,
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asBotId: 'bot-nova',
        idempotencyKey: 'idem-plugin-preupload-revoke',
      });
      expect(pluginPartialFirst.ok).toBe(false);

      await expect(
        timeoutHarness.service.sendMessage({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          text: '插件带附件前置撤权清理',
          pluginId,
          pluginMarket,
          attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
          asBotId: 'bot-nova',
          idempotencyKey: 'idem-plugin-preupload-revoke',
          beforeWrite: () => {
            throw new GroupToolDenial('AUTHORIZATION_REVOKED');
          },
        }),
      ).rejects.toThrow(GroupToolDenial);

      await fs.writeFile(cPath, Buffer.from('%PDF-1.7\nc5'));
      timeoutUploadedNames.length = 0;
      const afterPluginRevoke = await timeoutHarness.service.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '插件带附件前置撤权清理',
        pluginId,
        pluginMarket,
        attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
        asBotId: 'bot-nova',
        idempotencyKey: 'idem-plugin-preupload-revoke',
      });
      expect(timeoutUploadedNames).toHaveLength(3);
      expect(afterPluginRevoke).toMatchObject({
        ok: true,
        attachments: [
          { media_id: 'timeout-a.pdf-7', name: 'a.pdf' },
          { media_id: 'timeout-b.pdf-8', name: 'b.pdf' },
          { media_id: 'timeout-c.pdf-7', name: 'c.pdf' },
        ],
      });

      for (const failure of ['missing', 'empty', 'oversized']) {
        const send = () => timeoutHarness.callbacks.sendMessage({
          callerSessionId: 'bot-private',
          groupId: ROOM_ALPHA,
          text: '修复附件后重新上传',
          attachments: ['a.pdf', 'b.pdf', 'c.pdf'],
          asTeammate: true,
          idempotencyKey: 'idem-prepare-' + failure,
        });
        failBTimeout = true;
        timeoutUploadedNames.length = 0;
        expect((await send()).ok).toBe(false);
        expect([...timeoutUploadedNames].sort()).toEqual(['a.pdf', 'b.pdf', 'c.pdf']);

        if (failure === 'missing') await fs.unlink(bPath);
        else await fs.truncate(bPath, failure === 'empty' ? 0 : CHAT_MEDIA_MAX_BYTES + 1);
        timeoutUploadedNames.length = 0;
        expect(await send()).toMatchObject({
          ok: false,
          errorCode: failure === 'oversized' ? 'ATTACHMENT_TOO_LARGE' : 'ATTACHMENT_UNAVAILABLE',
        });
        expect(timeoutUploadedNames).toHaveLength(0);

        await fs.writeFile(bPath, Buffer.from('%PDF-1.7\nrepaired-' + failure));
        expect(await send()).toMatchObject({ ok: true });
        expect([...timeoutUploadedNames].sort()).toEqual(['a.pdf', 'b.pdf', 'c.pdf']);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads each attachment once per attempt on idempotent partial upload failure and retry reuse', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-single-read-'));
    const blobDir = path.join(tmpDir, 'blobs');
    await fs.mkdir(blobDir, { recursive: true });
    try {
      const makePng = (tag: number) => Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, tag,
      ]);
      const payloads = [makePng(0x51), makePng(0x52), makePng(0x53)];
      const blobs = payloads.map(bytes => {
        const hash = createHash('sha256').update(bytes).digest('hex');
        const name = `${hash}.png`;
        return {
          bytes,
          hash,
          name,
          url: `cindy-media://blobs/${name}`,
          absPath: path.join(blobDir, name),
        };
      });
      const now = Date.now();
      const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
      for (const blob of blobs) {
        await fs.writeFile(blob.absPath, blob.bytes);
        await db.exec(
          `INSERT INTO media_refs (hash, ref_kind, ref_id, origin_kind, origin_id, origin_session_id, created_at) VALUES (${sqlQuote(blob.hash)}, 'session-attachment', 'bot-private', 'tool', 'gen', 'bot-private', ${now})`,
        );
      }

      const readCounts = new Map<string, number>();
      const blobStore = {
        parseBlobUrl(url: string) {
          const match = /^(?:cindy-media|xdt-image):\/\/blobs\/([0-9a-f]{64})(\.[a-z0-9]+)$/i.exec(url);
          return match ? { hash: match[1]!.toLowerCase(), ext: match[2]!.toLowerCase() } : null;
        },
        resolveSafe(url: string) {
          const parsed = this.parseBlobUrl(url)!;
          return { absPath: path.join(blobDir, `${parsed.hash}${parsed.ext}`), mimeType: 'image/png', hash: parsed.hash };
        },
        async readFile(url: string) {
          readCounts.set(url, (readCounts.get(url) ?? 0) + 1);
          const resolved = this.resolveSafe(url);
          return { buffer: await fs.readFile(resolved.absPath), mimeType: resolved.mimeType };
        },
      };
      const prepareReplyImages = createChatReplyImagePreparer({
        blobStore,
        db: () => db,
        materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
      });

      const uploadedNames: string[] = [];
      const uploadAttempts = new Map<string, number>();
      let failSecond = true;
      const putFetch = vi.fn(async () => new Response('', { status: 200 }));
      const mediaCore = createChatMediaCore(
        {
          fetch: putFetch,
          readMedia: async () => { throw new Error('unexpected readMedia'); },
          supportedMime: () => true,
          cacheGeneration: () => 0,
          captureCacheValidity: () => () => {},
          isTransientGetTransportReset: () => false,
          persistentImageCache: () => null,
        },
        async (route, _method, data) => {
          if (route.endsWith('/media')) {
            const body = data as { name: string };
            uploadedNames.push(body.name);
            const attempt = (uploadAttempts.get(body.name) ?? 0) + 1;
            uploadAttempts.set(body.name, attempt);
            if (body.name === blobs[1]!.name && failSecond) {
              failSecond = false;
              throw new ChatResponseError('SERVICE_UNAVAILABLE', 503);
            }
            const id = `single-read-${body.name}-${attempt}`;
            return { id, uploadUrl: `https://upload.example.test/${id}` } as never;
          }
          if (route.endsWith('/complete')) return {} as never;
          throw new Error(`unexpected ${route}`);
        },
        () => true,
        'https://chat.example.test',
      );

      const uploadReadCountsPerCall: number[][] = [];
      const h = createHarness({
        uploadMedia: (roomId, source, attachments, actorId, assertCurrent, onFileOmitted, onUploaded, uploadOptions) => {
          const callCounts = attachments.map(() => 0);
          uploadReadCountsPerCall.push(callCounts);
          const instrumented = attachments.map((item, index) => (
            item.readBytes
              ? {
                ...item,
                readBytes: async () => {
                  callCounts[index] = (callCounts[index] ?? 0) + 1;
                  return item.readBytes!();
                },
              }
              : item
          ));
          return mediaCore.upload(
            roomId,
            source,
            instrumented,
            actorId,
            assertCurrent,
            onFileOmitted,
            onUploaded,
            uploadOptions,
          );
        },
        attachments: { blobStore, prepareReplyImages },
      });

      const urls = blobs.map(blob => blob.url);
      const first = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '单次读取校验',
        attachments: urls,
        asTeammate: true,
        idempotencyKey: 'idem-single-read-1',
      });
      expect(first.ok).toBe(false);
      expect(blobs.map(blob => readCounts.get(blob.url) ?? 0)).toEqual([1, 1, 1]);
      expect(uploadReadCountsPerCall).toEqual([[1, 1, 1]]);
      expect(h.requests.filter(r => r.method === 'POST' && r.route.endsWith('/messages'))).toHaveLength(0);

      readCounts.clear();
      uploadedNames.length = 0;
      putFetch.mockClear();
      const retry = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '单次读取校验',
        attachments: urls,
        asTeammate: true,
        idempotencyKey: 'idem-single-read-1',
      });
      expect(blobs.map(blob => readCounts.get(blob.url) ?? 0)).toEqual([1, 1, 1]);
      expect(uploadReadCountsPerCall).toEqual([[1, 1, 1], [0, 1, 0]]);
      expect(uploadedNames).toEqual([blobs[1]!.name]);
      expect(putFetch).toHaveBeenCalledTimes(1);
      expect(retry).toMatchObject({
        ok: true,
        attachments: [
          { media_id: `single-read-${blobs[0]!.name}-1`, name: blobs[0]!.name },
          { media_id: `single-read-${blobs[1]!.name}-2`, name: blobs[1]!.name },
          { media_id: `single-read-${blobs[2]!.name}-1`, name: blobs[2]!.name },
        ],
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not cache partial uploads when a failed attachment never produced a content fingerprint', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-agent-incomplete-fp-'));
    const workDir = path.join(tmpDir, 'work');
    await fs.mkdir(workDir, { recursive: true });
    try {
      const doc1Path = path.join(workDir, 'doc-1.pdf');
      const doc2Path = path.join(workDir, 'doc-2.pdf');
      const doc3Path = path.join(workDir, 'doc-3.pdf');
      await fs.writeFile(doc1Path, Buffer.from('%PDF-1.7\nalpha-1'));
      await fs.writeFile(doc2Path, Buffer.from('%PDF-1.7\nbeta--1'));
      await fs.writeFile(doc3Path, Buffer.from('%PDF-1.7\ngamma-1'));
      const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
      await db.exec(
        `UPDATE sessions SET working_dir = ${sqlQuote(workDir)}, status = 'active', remote_host_id = NULL, cleared_at = NULL WHERE id = 'bot-private'`,
      );
      const blobStore = {
        parseBlobUrl: () => null,
        resolveSafe: () => { throw new Error('unexpected blob'); },
        readFile: async () => { throw new Error('unexpected blob'); },
      };
      const prepareReplyImages = createChatReplyImagePreparer({
        blobStore,
        db: () => db,
        materializeTaskImageTextResult: async (_sid, text) => ({ text, replacements: new Map(), failures: [] }),
      });

      const uploadedNames: string[] = [];
      const uploadAttempts = new Map<string, number>();
      let failDoc2ReadOnce = true;
      const mediaCore = createChatMediaCore(
        {
          fetch: vi.fn(async () => new Response('', { status: 200 })),
          readMedia: async () => { throw new Error('unexpected readMedia'); },
          supportedMime: () => true,
          cacheGeneration: () => 0,
          captureCacheValidity: () => () => {},
          isTransientGetTransportReset: () => false,
          persistentImageCache: () => null,
        },
        async (route, _method, data) => {
          if (route.endsWith('/media')) {
            const body = data as { name: string };
            uploadedNames.push(body.name);
            const attempt = (uploadAttempts.get(body.name) ?? 0) + 1;
            uploadAttempts.set(body.name, attempt);
            const id = `fp-${body.name}-${attempt}`;
            return { id, uploadUrl: `https://upload.example.test/${id}` } as never;
          }
          if (route.endsWith('/complete')) return {} as never;
          throw new Error(`unexpected ${route}`);
        },
        () => true,
        'https://chat.example.test',
      );
      const h = createHarness({
        uploadMedia: (roomId, source, attachments, actorId, assertCurrent, onFileOmitted, onUploaded, uploadOptions) => {
          const instrumented = attachments.map(item => (
            item.name === 'doc-2.pdf' && item.readBytes
              ? {
                ...item,
                readBytes: async () => {
                  if (failDoc2ReadOnce) {
                    failDoc2ReadOnce = false;
                    throw Object.assign(new Error('EIO'), { code: 'EIO' });
                  }
                  return item.readBytes!();
                },
              }
              : item
          ));
          return mediaCore.upload(
            roomId,
            source,
            instrumented,
            actorId,
            assertCurrent,
            onFileOmitted,
            onUploaded,
            uploadOptions,
          );
        },
        attachments: { blobStore, prepareReplyImages },
      });

      const first = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '缺指纹不复用',
        attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-incomplete-fp-1',
      });
      expect(first.ok).toBe(false);
      expect(uploadedNames).toHaveLength(2);

      await fs.writeFile(doc2Path, Buffer.from('%PDF-1.7\nbeta--2'));
      uploadedNames.length = 0;
      const retry = await h.callbacks.sendMessage({
        callerSessionId: 'bot-private',
        groupId: ROOM_ALPHA,
        text: '缺指纹不复用',
        attachments: ['doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf'],
        asTeammate: true,
        idempotencyKey: 'idem-incomplete-fp-1',
      });
      expect(uploadedNames).toHaveLength(3);
      expect(retry).toMatchObject({
        ok: true,
        attachments: [
          { media_id: 'fp-doc-1.pdf-2', name: 'doc-1.pdf' },
          { media_id: 'fp-doc-2.pdf-1', name: 'doc-2.pdf' },
          { media_id: 'fp-doc-3.pdf-2', name: 'doc-3.pdf' },
        ],
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
