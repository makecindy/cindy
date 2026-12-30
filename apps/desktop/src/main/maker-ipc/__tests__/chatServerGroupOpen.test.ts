import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ handle: vi.fn(), latencyMs: 100, profiles: [] as unknown[], localGroupIds: [] as string[],
  sockets: [] as Array<import('ws').WebSocket>, routes: [] as string[], download: vi.fn(), cacheGeneration: 0, page: [] as unknown[],
  timing: null as null | ((route: string) => { serve: number; deliver: number }),
  offline: false, onFrame: null as null | ((socket: unknown, frame: Record<string, unknown>) => void),
  companionSettings: null as null | string, historyFlush: vi.fn(), historyDispose: vi.fn(), historySave: vi.fn(),
  shutdownHistory: null as null | (() => void), endpoint: 'https://chat.cindy.app',
  workspace: { projectDir: '/group/project', plans: {} } as Record<string, unknown> | null }));
vi.mock('../../authManager.js', () => ({ getAccessToken: () => 'isolated-test-token', refresh: vi.fn(async () => true) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => fixture.endpoint }));
vi.mock('../../lifecycle.js', () => ({ onQuit: (name: string, callback: () => void) => {
  if (name === 'chat-display-history') fixture.shutdownHistory = callback;
} }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: vi.fn(async () => []), download: fixture.download,
  get cacheGeneration() { return fixture.cacheGeneration; } }) }));
vi.mock('../chatServerWorkspaces.js', () => ({ chatServerWorkspaces: () => ({ read: () => fixture.workspace, save: vi.fn() }) }));
vi.mock('../chatSendJournal.js', () => ({ chatSendJournal: () => ({ read: () => null, save: vi.fn(), confirm: vi.fn(), forgetRoom: vi.fn() }) }));
vi.mock('../chatLocalHistory.js', () => ({ chatLocalHistory: () => ({ canDisplay: () => true, read: () => null,
  save: fixture.historySave, forget: vi.fn(), flush: fixture.historyFlush, dispose: fixture.historyDispose }) }));
vi.mock('../chatThreadIndexCache.js', () => ({ createChatThreadIndexCache: () => ({ peek: () => undefined, load: async () => null, save: vi.fn(), forget: vi.fn(), flush: async () => undefined, dispose: vi.fn() }), THREAD_INDEX_CACHE_MAX_ENTRIES: 120 }));
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/isolated' } }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      readFileSync: (file: string) => {
        if (fixture.companionSettings && file.includes('chat-group-bot-settings')) return fixture.companionSettings;
        throw Object.assign(new Error('No owner-local settings in fixture'), { code: 'ENOENT' });
      },
      existsSync: () => false,
    },
    existsSync: () => true, readFileSync: () => '{"baseUrl":"http://127.0.0.1:3018","auth":"cindy"}'
  };
});
vi.mock('../botGroupChatService.js', () => ({ readPersistedReplyText: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => null, getDbClient: () => ({ drizzle: {
  select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve(fixture.profiles), {
    limit: async () => fixture.localGroupIds.map(id => ({ id })),
  }) }) }),
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
}, tx: async () => undefined }) }));
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events');
  return { request: (url: string, options: { method: string }, callback: (response: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), {
      end: (data?: string) => {
        const route = new URL(url).pathname.slice(3) + new URL(url).search;
        fixture.routes.push(route);
        const { serve, deliver } = fixture.timing?.(route) ?? { serve: fixture.latencyMs, deliver: fixture.latencyMs };
        setTimeout(() => {
          if (fixture.offline) { setTimeout(() => req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), deliver - serve); return; }
          const answered = Promise.resolve(fixture.handle(route, options.method, data ? JSON.parse(data) : undefined));
          const answer = () => void answered.then(result => {
            const response = Object.assign(new EventEmitter(), { statusCode: result?.status ?? 200, headers: {} });
            callback(response);
            response.emit('data', Buffer.from(JSON.stringify(result?.body ?? {})));
            response.emit('end');
          }, error => req.emit('error', error));
          if (deliver > serve) setTimeout(answer, deliver - serve); else answer();
        }, serve);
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
    static OPEN = 1; readyState = 1;
    send = vi.fn((frame: string) => fixture.onFrame?.(this, JSON.parse(frame)));
    constructor() { super(); fixture.sockets.push(this as unknown as import('ws').WebSocket); }
    close() { this.emit('close'); }
  } };
});
import { withChatRoomAuthority, withChatServer } from '../chatServer.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';
import type { ChatHistoryState, ChatHistoryStore } from '@cindy/maker-shared/chat-history';

const selfId = '30000000-0000-4000-8000-000000000001';
const rooms = Array.from({ length: 8 }, (_, index) => `10000000-0000-4000-8000-00000000000${index + 1}`);
const room = (id: string) => ({ id, kind: 'group', name: `Room ${id.slice(-1)}`, state: 'joined', response_mode: 'all', speaking_mode: 'auto',
  created_at: '2026-10-03T00:00:00Z', updated_at: '2026-10-03T00:00:00Z', revision: 1, archived: false });
const message = { id: '50000000-0000-4000-8000-000000000001', seq: '1', authorId: selfId, author: { kind: 'human', name: 'Me' },
  content: [{ type: 'text', text: 'hello' }], createdAt: '2026-10-03T00:00:00Z', deleted: false, threadRootId: null };
function response(route: string) {
  if (route === '/me') return { body: { actor: { id: selfId } } };
  if (route === '/actors') return { body: [] };
  if (route.startsWith('/conversations?')) return { body: rooms.map(room) };
  if (route.endsWith('/snapshot')) return { body: { room: room(route.split('/')[2]), members: [], messages: [], cursor: '57' } };
  if (route === '/executions/claim') return { body: { execution: null } };
  if (route.includes('/messages?')) return { body: fixture.page };
  if (route.endsWith('/executions') || route.includes('/execution-failures?') || route.includes('/plans')) return { body: [] };
  return { body: {} };
}

async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value: T; routes: string[] }> {
  const start = Date.now();
  const from = fixture.routes.length;
  let settled: { value: T } | undefined;
  void run().then(value => { settled = { value }; });
  while (!settled) await vi.advanceTimersByTimeAsync(5);
  const routes = fixture.routes.slice(from).filter(route => !route.startsWith('/executions/'));
  return { ms: Date.now() - start, value: settled.value, routes };
}

describe('Chat Server group open latency (simulated 100ms per request)', () => {
  let service: BotGroupChatService;
  let local: { listGroups: ReturnType<typeof vi.fn>; settleLaneTurn: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };
  let onChanged: ReturnType<typeof vi.fn>;
  const warm = async () => { await timed(() => service.chatServer!.ownedBots()); };
  const sent = () => vi.mocked(fixture.sockets[0].send).mock.calls.map(([frame]) => JSON.parse(String(frame)));
  async function connected() {
    await vi.advanceTimersByTimeAsync(2500);
    fixture.sockets[0].emit('message', JSON.stringify({ type: 'ready' }));
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-10-03T00:00:00Z'));
    vi.stubEnv('XDT_ISOLATED', '1');
    fixture.routes = []; fixture.sockets = []; fixture.profiles = []; fixture.localGroupIds = []; fixture.latencyMs = 100;
    fixture.timing = null; fixture.offline = false; fixture.onFrame = null; fixture.cacheGeneration = 0;
    fixture.endpoint = 'https://chat.cindy.app';
    fixture.workspace = { projectDir: '/group/project', plans: {} };
    fixture.page = [message];
    fixture.handle.mockImplementation(response);
    fixture.download.mockResolvedValue(null);
    onChanged = vi.fn();
    local = { listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() };
    service = withChatServer(local as unknown as BotGroupChatService, { onChanged } as unknown as BotGroupChatServiceDeps);
  });
  afterEach(() => { service.dispose(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it('flushes display history before disposing the active chat server on quit', async () => {
    await warm();
    await timed(() => service.getGroup(rooms[0]));
    const canCommit = fixture.historySave.mock.lastCall?.[2] as () => boolean;
    const authorizedAtFlush: boolean[] = [];
    fixture.historyFlush.mockImplementationOnce(() => { authorizedAtFlush.push(canCommit()); });
    fixture.shutdownHistory!();
    expect(authorizedAtFlush).toEqual([true]);
    expect(canCommit()).toBe(false);
    expect(fixture.historyDispose).toHaveBeenCalledTimes(1);
    expect(local.dispose).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a historical detail page plan in the sidebar summary', async () => {
    const historicalPlanId = '60000000-0000-4000-8000-000000000001';
    const latestPlanId = '60000000-0000-4000-8000-000000000002';
    const historicalMessage = { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2', content: [
      { type: 'text', text: 'Historical plan' }, { namespace: 'cindy.plan', data: { planId: historicalPlanId } },
    ] };
    const latestMessage = { ...message, id: '50000000-0000-4000-8000-000000000003', seq: '3', content: [
      { type: 'text', text: 'Latest plan' }, { namespace: 'cindy.plan', data: { planId: latestPlanId } },
    ] };
    const plan = (id: string, sourceMessageId: string) => ({
      id, revision: 1, kind: 'work', source_message_id: sourceMessageId, request_text: 'Make a draft',
      organizer_id: '20000000-0000-4000-8000-000000000001', creator_id: selfId, status: 'waiting', current_step: 0,
      created_at: '2026-10-03T00:00:00Z', updated_at: '2026-10-03T00:00:01Z', steps: [],
    });
    fixture.page = [historicalMessage];
    fixture.handle.mockImplementation(route => {
      if (route.endsWith('/snapshot')) return { body: { room: room(rooms[0]), members: [], messages: [latestMessage], cursor: '57' } };
      if (route.includes('/messages?')) return { body: fixture.page };
      if (route.endsWith(`/plans?ids=${historicalPlanId}`)) return { body: [plan(historicalPlanId, historicalMessage.id)] };
      if (route.endsWith(`/plans?ids=${latestPlanId}`)) return { body: [plan(latestPlanId, latestMessage.id)] };
      return response(route);
    });

    await timed(() => service.getGroup(rooms[0], { beforeSequence: 2 }));
    const listed = await timed(() => service.listGroups());
    const listedPlans = listed.value.ok
      ? (listed.value.groups[0] as (typeof listed.value.groups)[number] & { plans?: Array<{ id: string }> })?.plans
      : undefined;

    expect(listedPlans?.map(item => item.id)).toEqual([latestPlanId]);
    expect(listed.routes).toContain(`/conversations/${rooms[0]}/plans?ids=${latestPlanId}`);
    expect(listed.routes).not.toContain(`/conversations/${rooms[0]}/plans?ids=${historicalPlanId}`);
  });

  it.each(['owner', 'endpoint'] as const)('cancels display history when changing %s', async (change) => {
    service.dispose();
    fixture.historyDispose.mockClear();
    vi.stubEnv('XDT_ISOLATED', '0');
    let owner = { ownerScopeKey: 'first' };
    service = withChatServer(local as unknown as BotGroupChatService, {
      ensureLane: vi.fn(), taskName: vi.fn(), dispatch: vi.fn(), abortLane: vi.fn(),
      captureOwnerScope: () => owner, isOwnerScopeCurrent: scope => scope === owner,
    });
    await warm();
    await timed(() => service.getGroup(rooms[0]));
    const canCommit = fixture.historySave.mock.lastCall?.[2] as () => boolean;
    expect(canCommit()).toBe(true);
    if (change === 'owner') owner = { ownerScopeKey: 'second' };
    else fixture.endpoint = 'https://other-chat.example';
    expect(canCommit()).toBe(false);
    expect(service.chatServer).toBeDefined();
    expect(fixture.historyDispose).toHaveBeenCalledTimes(1);
    expect(fixture.historyFlush).not.toHaveBeenCalled();
  });

  it('sends a reply in an already open group without another snapshot and preserves write refusals', async () => {
    fixture.handle.mockImplementation((route, method) => route.endsWith('/members') ? { body: [] }
      : route.endsWith(`/messages/${message.id}`) ? { body: message }
      : route.endsWith('/messages') && method === 'POST' ? { body: { id: message.id } } : response(route));
    await warm(); await timed(() => service.getGroup(rooms[0]));
    const input = { groupId: rooms[0], rootId: message.id, text: 'Timing regression', clientId: 'topic-timing-first',
      mentions: { all: false, botIds: [] } };
    const reply = await timed(() => service.chatServer!.reply(input));
    expect(reply.value).toMatchObject({ ok: true, messageId: message.id });
    expect(reply.ms).toBeLessThanOrEqual(200);
    expect(reply.routes.some(route => route.endsWith('/snapshot'))).toBe(false);
    await connected();
    const afterReconnect = await timed(() => service.chatServer!.reply({ ...input, clientId: 'topic-after-reconnect' }));
    expect(afterReconnect.value.ok).toBe(true);
    expect(afterReconnect.ms).toBeLessThanOrEqual(200);
    expect(afterReconnect.routes.some(route => route.endsWith('/snapshot'))).toBe(false);
    fixture.handle.mockImplementation((route, method) => route.endsWith(`/messages/${message.id}`)
      ? { body: { ...message, threadRootId: rooms[1] } }
      : route.endsWith('/members') ? { body: [] }
        : route.endsWith('/messages') && method === 'POST' ? { body: { id: message.id } } : response(route));
    const share = await timed(() => service.chatServer!.shareToMain({ groupId: rooms[0], messageId: message.id }));
    expect(share.value).toMatchObject({ ok: true, messageId: message.id });
    expect(share.ms).toBeLessThanOrEqual(200);
    expect(share.routes.some(route => route.endsWith('/snapshot'))).toBe(false);
    fixture.handle.mockImplementation((route, method) => route.endsWith('/members') ? { body: [] }
      : route.endsWith(`/messages/${message.id}`) ? { body: message }
        : route.endsWith('/messages') && method === 'POST' ? { status: 403, body: { error: { code: 'FORBIDDEN' } } } : response(route));
    expect((await timed(() => service.chatServer!.reply({ ...input, clientId: 'topic-timing-revoked' }))).value)
      .toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
  });

  it.each(['standard', 'topic'])('uses the current %s group mode for a bot-authored root after reconnect', async currentMode => {
    const botId = '20000000-0000-4000-8000-000000000001';
    const member = { id: botId, kind: 'bot', name: 'Bot', state: 'joined', role: 'member' };
    let mode = currentMode === 'topic' ? 'standard' : 'topic';
    fixture.handle.mockImplementation((route, method) => {
      if (route === '/me') return { body: { actor: { id: selfId }, capabilities: { groupTopicMode: 1 } } };
      if (route.endsWith('/snapshot')) return { body: { room: { ...room(rooms[0]), chat_mode: mode }, members: [member], messages: [], cursor: '57' } };
      if (route.endsWith('/members')) return { body: [member] };
      if (route.endsWith(`/messages/${message.id}`)) return { body: { ...message, authorId: botId, author: member } };
      if (route.endsWith('/messages') && method === 'POST') return { body: { id: message.id } };
      return response(route);
    });
    await warm(); await timed(() => service.getGroup(rooms[0]));
    mode = currentMode;
    await connected();
    const reply = await timed(() => service.chatServer!.reply({ groupId: rooms[0], rootId: message.id, text: 'Following along',
      clientId: 'after-mode-change', mentions: { all: false, botIds: [] } }));
    expect(reply.value).toMatchObject({ ok: true, messageId: message.id });
    const posts = fixture.handle.mock.calls.filter(([route, method]) => route.endsWith('/messages') && method === 'POST');
    expect(posts.map(([, , body]) => body.mentions)).toEqual([currentMode === 'topic' ? [] : [botId]]);
  });

  it('publishes a posted share directly from its server row before slow room metadata', async () => {
    const disk = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async key => structuredClone(disk.get(key)), write: async (key, state) => {
      if (state) disk.set(key, structuredClone(state)); else disk.delete(key);
    } };
    service.dispose(); service = withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    const source = { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2', threadRootId: message.id,
      content: [{ type: 'text', text: 'Authorized topic reply' }] };
    let posted = { ...message, id: '50000000-0000-4000-8000-000000000003', seq: '58' };
    let sourceUnavailable = false;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.endsWith('/snapshot')) return { body: { room: room(rooms[0]), members: [], messages: [source, message], reads: [], cursor: '57' } };
      if (route.startsWith('/changes?')) return { body: { cursor: '57', changes: [] } };
      if (route.endsWith(`/messages/${source.id}`)) return sourceUnavailable
        ? { status: 404, body: { error: { code: 'MESSAGE_NOT_FOUND' } } } : { body: source };
      if (route.endsWith(`/messages/${posted.id}`)) return { body: posted };
      if (route.endsWith('/messages') && method === 'POST') { posted = { ...posted, content: body.content }; return { body: { id: posted.id } }; }
      return response(route);
    });
    await warm(); await timed(() => service.getGroup(rooms[0])); onChanged.mockClear();
    fixture.timing = route => ({ serve: 100, deliver: route.endsWith('/snapshot') ? 5000 : 100 });
    const start = Date.now();
    const shared = await timed(() => service.chatServer!.shareToMain({ groupId: rooms[0], messageId: source.id }));
    expect(shared.value.ok).toBe(true); expect(shared.ms).toBeLessThanOrEqual(100);
    await vi.advanceTimersByTimeAsync(100);
    expect(Date.now() - start).toBeLessThanOrEqual(200);
    expect(onChanged.mock.calls.map(([payload]) => payload).find(payload => payload.messages?.length)).toMatchObject({
      groupId: rooms[0], historyRevision: disk.get(rooms[0])!.generation,
      messages: [{ id: posted.id, threadShare: { status: 'available', content: 'Authorized topic reply' } }],
    });
    expect(fixture.routes.slice(-3).some(route => route.endsWith('/members'))).toBe(false);
    await vi.advanceTimersByTimeAsync(30_001);
    const expired = await timed(() => service.chatServer!.shareToMain({ groupId: rooms[0], messageId: source.id }));
    expect(expired.value.ok).toBe(true); expect(expired.ms).toBeLessThanOrEqual(200);
    expect(expired.routes.some(route => route.endsWith(`/messages/${source.id}`))).toBe(true);
    sourceUnavailable = true;
    await connected();
    const revoked = await timed(() => service.chatServer!.shareToMain({ groupId: rooms[0], messageId: source.id }));
    expect(revoked.value).toMatchObject({ ok: false, errorCode: 'SHARE_UNAVAILABLE' });
    expect(revoked.routes.some(route => route.endsWith(`/messages/${source.id}`))).toBe(true);
    expect(revoked.routes).not.toContain(`/conversations/${rooms[0]}/messages`);
    sourceUnavailable = false;
    const live = await timed(() => service.chatServer!.shareToMain({ groupId: rooms[0], messageId: source.id }));
    expect(live.value.ok).toBe(true); expect(live.ms).toBeLessThanOrEqual(200);
    expect(live.routes.some(route => route.endsWith(`/messages/${source.id}`))).toBe(true);
  });

  it.each(['cold', 'cached', 'removed'])('opens two topics during a slow history read and checks current membership (%s)', async mode => {
    const groupId = rooms[0];
    const roots = [message, { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2' }];
    const replies = roots.map((root, index) => ({ ...message, threadRootId: root.id,
      id: `50000000-0000-4000-8000-00000000000${index + 3}`, seq: String(index + 3) }));
    const store: ChatHistoryStore = { read: async () => undefined, write: async () => undefined };
    service.dispose();
    service = withChatServer(local as unknown as BotGroupChatService, { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    let revoked = false;
    fixture.handle.mockImplementation(route => {
      if (route.endsWith('/snapshot')) return { body: { room: room(groupId), cursor: '57',
        messages: mode === 'cold' ? roots : [...roots.map(root => ({ ...root, replyCount: 1 })), ...replies],
        members: revoked ? [{ id: selfId, state: 'left' }] : [], reads: [] } };
      const root = roots.find(item => route.endsWith(`/messages/${item.id}`));
      if (root) return { body: root };
      if (route.includes('threadRootId=')) return { body: replies.filter(reply => route.includes(reply.threadRootId)) };
      return response(route);
    });
    await warm();
    fixture.timing = route => ({ serve: 100, deliver: route.includes('before=5') ? 8000 : 100 });
    const background = service.getGroup(groupId, { beforeSequence: 5 });
    await vi.advanceTimersByTimeAsync(350);
    expect(fixture.routes.some(route => route.includes('before=5'))).toBe(true);
    const cached = () => service.chatServer!.thread({ groupId, rootId: message.id, cacheOnly: true });
    expect((await cached()).ok).toBe(mode !== 'cold');
    revoked = mode === 'removed';
    const opened = await timed(() => Promise.all(roots.map(root => service.chatServer!.thread({ groupId, rootId: root.id }))));
    expect(opened.ms).toBeLessThan(1500);
    if (revoked) {
      expect(opened.value).toMatchObject(roots.map(() => ({ ok: false, errorCode: 'NOT_MEMBER' })));
      expect(opened.routes.some(route => route.includes('threadRootId='))).toBe(false);
      expect((await cached()).ok).toBe(false);
    } else {
      expect(opened.value).toMatchObject(roots.map((root, index) => ({
        ok: true, root: { id: root.id }, replies: [{ id: replies[index].id, threadRootId: root.id }],
      })));
    }
    await timed(() => background);
  });

  it('catches up before a cached topic refresh can restore replies older than a bypass result', async () => {
    const groupId = rooms[0];
    const root = { ...message, replyCount: 1, revision: 1 };
    const reply = { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2', threadRootId: root.id, revision: 1 };
    const editedReply = { ...reply, revision: 2, content: [{ type: 'text', text: 'Edited during the history read' }] };
    const store: ChatHistoryStore = { read: async () => undefined, write: async () => undefined };
    service.dispose();
    service = withChatServer(local as unknown as BotGroupChatService, { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    let edited = false;
    fixture.handle.mockImplementation((route: string) => {
      if (route.endsWith('/snapshot')) return { body: { room: room(groupId), members: [], messages: [root],
        cursor: edited ? '58' : '57', reads: [] } };
      if (route.startsWith('/changes?')) return { body: { cursor: edited ? '58' : '57',
        changes: edited ? [{ type: 'message.updated', data: { message: editedReply } }] : [], hasMore: false } };
      if (route.endsWith(`/messages/${root.id}`)) return { body: root };
      if (route.includes(`threadRootId=${root.id}`)) return { body: [edited ? editedReply : reply] };
      return response(route);
    });
    const open = (sourceMessageIds?: string[]) => service.chatServer!.thread({ groupId, rootId: root.id, sourceMessageIds });
    const initial = await timed(() => open());
    expect(initial.value).toMatchObject({ ok: true, replies: [{ id: reply.id, content: 'hello' }] });
    fixture.timing = route => ({ serve: 100, deliver: route.includes('before=5') ? 8000 : 100 });
    const background = service.getGroup(groupId, { beforeSequence: 5 });
    await vi.advanceTimersByTimeAsync(350);
    expect(fixture.routes.some(route => route.includes('before=5'))).toBe(true);
    edited = true;
    const bypass = await timed(() => open());
    expect(bypass.ms).toBeLessThan(1500);
    expect(bypass.value).toMatchObject({ ok: true, replies: [{ id: reply.id, content: 'Edited during the history read' }] });
    await timed(() => background);
    const refreshed = await timed(() => open([reply.id]));
    expect(refreshed.value).toMatchObject({ ok: true, replies: [{ id: reply.id, content: 'Edited during the history read' }] });
  });

  it.each(['subscribe', 'revoke'])('protects a topic read during cold history initialization (%s)', async scenario => {
    const groupId = rooms[0];
    const otherRoot = { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2' };
    const reply = { ...message, id: '50000000-0000-4000-8000-000000000003', seq: '3', threadRootId: message.id };
    const initialRead = Promise.withResolvers<ChatHistoryState | undefined>();
    const store: ChatHistoryStore = { read: vi.fn(() => initialRead.promise), write: vi.fn(async () => undefined) };
    service.dispose();
    service = withChatServer(local as unknown as BotGroupChatService, { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    let removed = false;
    fixture.handle.mockImplementation((route: string) => {
      if (route.endsWith('/snapshot')) return { body: { room: room(groupId), members: removed ? [{ id: selfId, state: 'left' }] : [],
        messages: [], reads: [], cursor: '57' } };
      if (route.endsWith(`/messages/${message.id}`)) return { body: message };
      if (route.includes(`threadRootId=${message.id}`)) return { body: [reply] };
      return response(route);
    });
    await warm();
    await connected();
    const background = service.getGroup(groupId, { beforeSequence: 5 });
    await vi.advanceTimersByTimeAsync(350);
    expect(store.read).toHaveBeenCalledWith(groupId);
    const subscription = { type: 'subscribe', scope: `conversation:${groupId}`, after: '57' };
    expect(sent()).not.toContainEqual(subscription);
    fixture.timing = route => ({ serve: 100, deliver: scenario === 'revoke' && route.includes(`sourceIds=${message.id}`) ? 3000 : 100 });
    const first = service.chatServer!.thread({ groupId, rootId: message.id });
    await vi.advanceTimersByTimeAsync(850);
    expect(fixture.routes.some(route => route.includes(`sourceIds=${message.id}`))).toBe(true);
    if (scenario === 'subscribe') {
      expect((await timed(() => first)).value).toMatchObject({ ok: true, replies: [{ id: reply.id }] });
      expect(sent()).toContainEqual(subscription);
      initialRead.resolve(undefined);
      await timed(() => background);
    } else {
      removed = true;
      const denied = await timed(() => service.chatServer!.thread({ groupId, rootId: otherRoot.id }));
      expect(denied.value).toMatchObject({ ok: false, errorCode: 'NOT_MEMBER' });
      initialRead.reject(new Error('REQUEST_TIMEOUT'));
      await timed(() => background);
      expect(store.write).toHaveBeenCalledWith(groupId, null);
      expect((await timed(() => first)).value).toEqual({ ok: false, errorCode: 'NOT_MEMBER' });
    }
  });

  it('reopens topics without downloading members, roots or covered pages and updates old replies', async () => {
    const disk = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async room => structuredClone(disk.get(room)), write: async (room, state) => {
      if (state) disk.set(room, structuredClone(state)); else disk.delete(room);
    } };
    const open = () => withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    const old = { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2', revision: 1, threadRootId: message.id };
    const latest = { ...old, id: '50000000-0000-4000-8000-000000000003', seq: '3' };
    let revoked = false;
    fixture.handle.mockImplementation(route => route.startsWith('/changes?')
      ? revoked ? { status: 403, body: { error: { code: 'NOT_MEMBER' } } }
        : { body: { cursor: '58', changes: [{ type: 'message.updated', data: { message: { ...old, revision: 2,
          content: [{ type: 'text', text: 'old reply edited' }] } } }], hasMore: false } }
      : route.endsWith(`/messages/${message.id}`) ? { body: message }
      : route.endsWith('/members') ? { body: [] }
      : revoked && route.includes('/execution-failures?') ? { status: 403, body: { error: { code: 'NOT_MEMBER' } } }
      : route.includes('/messages?') ? { body: route.includes('before=3') ? [old] : [latest] } : response(route));
    service.dispose(); service = open();
    const input = { groupId: rooms[0], rootId: message.id };
    const initial = await timed(() => service.chatServer!.thread(input));
    expect(initial.value).toMatchObject({ ok: true, root: { id: message.id }, replies: [{ id: latest.id }] });
    await timed(() => service.chatServer!.thread({ ...input, before: 3 }));
    const warm = await timed(() => service.chatServer!.thread(input));
    expect(warm.routes).toEqual([]);
    await connected();
    await timed(() => service.chatServer!.thread(input));
    expect((await timed(() => service.chatServer!.thread(input))).routes.some(route => route.includes('/execution-failures?'))).toBe(false);
    fixture.sockets.at(-1)!.emit('message', JSON.stringify({
      type: 'changes',
      scope: `conversation:${rooms[0]}`,
      cursor: '59',
      changes: [{ type: 'execution.changed', entityId: 'exec-1', data: { status: 'failed' } }],
    }));
    await vi.advanceTimersByTimeAsync(10);
    const cachedInstant = await timed(() => service.chatServer!.thread({ ...input, cacheOnly: true }));
    expect(cachedInstant.value).toMatchObject({ ok: true, root: { id: message.id }, replies: [{ id: latest.id }] });
    expect(cachedInstant.routes).toEqual([]);
    const cachedMiss = await timed(() => service.chatServer!.thread({ groupId: rooms[0], rootId: '50000000-0000-4000-8000-000000000098', cacheOnly: true }));
    expect(cachedMiss.value).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(cachedMiss.routes).toEqual([]);
    const afterExecutionChange = await timed(() => service.chatServer!.thread(input));
    expect(afterExecutionChange.routes.some(route => route.includes('/execution-failures?'))).toBe(true);
    service.dispose(); service = open();
    const restored = await timed(() => service.chatServer!.thread({ ...input, sourceMessageIds: [old.id] }));
    expect(restored.value).toMatchObject({ ok: true, historyRevision: expect.any(String),
      messageUpdates: [{ id: old.id, content: 'old reply edited' }] });
    expect(restored.routes.filter(route => /\/(snapshot|members|messages)(\?|\/|$)/.test(route))).toEqual([]);
    revoked = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await timed(() => service.chatServer!.thread(input))).value).toMatchObject({ ok: false, errorCode: 'NOT_MEMBER' });
    expect(disk.size).toBe(0);
  });

  it.each(['MESSAGE_NOT_FOUND', 'CONVERSATION_NOT_FOUND'])('scopes a topic HTTP 404 to its server error code (%s)', async code => {
    const disk = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async room => structuredClone(disk.get(room)), write: async (room, state) => {
      if (state) disk.set(room, structuredClone(state)); else disk.delete(room);
    } };
    const missingRoot = '50000000-0000-4000-8000-000000000099';
    const reply = { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2', threadRootId: message.id };
    fixture.handle.mockImplementation(route => route.startsWith('/changes?')
      ? { body: { cursor: '57', changes: [], hasMore: false } }
      : route.endsWith(`/messages/${missingRoot}`) ? { status: 404, body: { error: { code } } }
      : route.endsWith(`/messages/${message.id}`) ? { body: message }
      : route.includes('/messages?') ? { body: route.includes(missingRoot) ? [] : [reply] } : response(route));
    service.dispose(); service = withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    const input = { groupId: rooms[0], rootId: message.id };
    const initial = await timed(() => service.chatServer!.thread(input));
    expect(initial.value).toMatchObject({ ok: true, replies: [{ id: reply.id }] });
    expect((await timed(() => service.chatServer!.thread({ ...input, rootId: missingRoot }))).value)
      .toMatchObject({ ok: false, errorCode: code });
    if (code === 'CONVERSATION_NOT_FOUND') {
      expect(disk.size).toBe(0);
    } else {
      expect(disk.size).toBe(1);
      const resumed = await timed(() => service.chatServer!.thread(input));
      expect(resumed.value).toMatchObject({ ok: true, replies: [{ id: reply.id }],
        historyRevision: initial.value.ok && initial.value.historyRevision });
      expect(resumed.routes.filter(route => !route.includes(missingRoot) && /\/(snapshot|members|messages)(\?|\/|$)/.test(route))).toEqual([]);
    }
  });

  it('retries a topic if membership resets while execution failures are loading', async () => {
    const disk = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async room => structuredClone(disk.get(room)), write: async (room, state) => {
      if (state) disk.set(room, structuredClone(state)); else disk.delete(room);
    } };
    fixture.page = [{ ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2', threadRootId: message.id }];
    fixture.handle.mockImplementation(route => route.startsWith('/changes?')
      ? { body: { cursor: '57', changes: [], hasMore: false } }
      : route.endsWith(`/messages/${message.id}`) ? { body: message } : response(route));
    service.dispose(); service = withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    const input = { groupId: rooms[0], rootId: message.id };
    const before = await timed(() => service.chatServer!.thread(input)); await connected();
    fixture.timing = route => ({ serve: 100, deliver: route.includes('/execution-failures?') ? 500 : 100 });
    const pending = service.chatServer!.thread(input);
    await vi.advanceTimersByTimeAsync(120);
    fixture.page = [];
    fixture.sockets[0].emit('message', JSON.stringify({ type: 'changes', scope: `conversation:${rooms[0]}`, cursor: '58',
      changes: [{ type: 'membership.changed' }] }));
    const after = await timed(() => pending);
    expect(after.value).toMatchObject({ ok: true, replies: [] });
    expect(after.value.ok && after.value.historyRevision).not.toBe(before.value.ok && before.value.historyRevision);
  });

  it('retries a composed group view if its cached history resets during another HTTP read', async () => {
    const disk = new Map<string, ChatHistoryState>();
    fixture.handle.mockImplementation(route => route.startsWith('/changes?')
      ? { body: { cursor: '57', changes: [], hasMore: false } } : response(route));
    const store: ChatHistoryStore = { read: async room => structuredClone(disk.get(room)), write: async (room, state) => {
      if (state) disk.set(room, structuredClone(state)); else disk.delete(room);
    } };
    service.dispose(); service = withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    await timed(() => service.getGroup(rooms[0])); await connected();
    fixture.timing = route => ({ serve: 100, deliver: route.endsWith('/executions') ? 500 : 100 });
    const pending = service.getGroup(rooms[0]);
    await vi.advanceTimersByTimeAsync(120);
    fixture.page = [];
    fixture.sockets[0].emit('message', JSON.stringify({ type: 'changes', scope: `conversation:${rooms[0]}`, cursor: '58',
      changes: [{ type: 'membership.changed' }] }));
    const result = await timed(() => pending);
    expect(result.value).toMatchObject({ ok: true, group: { messages: [] } });
  });

  it('persists historical edits before ACK and reopens from disk with only an incremental read', async () => {
    const disk = new Map<string, ChatHistoryState>();
    let block: Promise<void> | undefined;
    let finish!: () => void;
    const store: ChatHistoryStore = { read: async room => structuredClone(disk.get(room)), write: async (room, state) => {
      await block; if (state) disk.set(room, structuredClone(state)); else disk.delete(room);
    } };
    const open = () => withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    service.dispose(); service = open();
    const old = { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2', revision: 1 };
    fixture.page = Array.from({ length: 100 }, (_, index) => ({ ...message, seq: String(200 - index),
      id: `50000000-0000-4000-8000-${String(200 - index).padStart(12, '0')}` }));
    let head = '57';
    fixture.handle.mockImplementation(route => route.startsWith('/changes?') ? { body: { cursor: head, changes: [], hasMore: false } }
      : route.includes('/messages?') && route.includes('before=5') ? { body: [old] } : response(route));
    await timed(() => service.getGroup(rooms[0]));
    await timed(() => service.getGroup(rooms[0], { beforeSequence: 5 }));
    await connected();
    await timed(() => service.getGroup(rooms[0]));
    block = new Promise(resolve => { finish = resolve; });
    const ws = fixture.sockets[0]; vi.mocked(ws.send).mockClear();
    ws.emit('message', JSON.stringify({ type: 'changes', scope: `conversation:${rooms[0]}`, cursor: '58', changes: [
      { type: 'message.updated', entityId: old.id, data: { message: { ...old, revision: 2, content: [{ type: 'text', text: 'edited remotely' }] } } },
    ] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent().some(frame => frame.type === 'ack')).toBe(false);
    expect(disk.get(rooms[0])?.cursor).toBe('57');
    head = '58'; finish(); block = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toContainEqual({ type: 'ack', scope: `conversation:${rooms[0]}`, cursor: '58' });
    const refreshed = await timed(() => service.getGroup(rooms[0], { sourceMessageIds: [old.id] }));
    expect(refreshed.value.ok && refreshed.value.group.messageUpdates?.[0]?.content).toBe('edited remotely');
    service.dispose(); service = open();
    const restart = await timed(() => service.getGroup(rooms[0], { beforeSequence: 5 }));
    expect(restart.value.ok && restart.value.group.messages[0]?.content).toBe('edited remotely');
    expect(restart.routes.filter(route => route.includes('/snapshot') || route.includes('/messages?'))).toEqual([]);
    expect(restart.routes.some(route => route.startsWith('/changes?') && route.includes('after=58'))).toBe(true);
  });

  it('decorates cached old-page message updates with thread references', async () => {
    const disk = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async room => structuredClone(disk.get(room)), write: async (room, state) => {
      if (state) disk.set(room, structuredClone(state)); else disk.delete(room);
    } };
    service.dispose(); service = withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    const root = { ...message, id: '50000000-0000-4000-8000-000000000003', replyCount: 1 };
    const reply = { ...message, id: '50000000-0000-4000-8000-000000000004', seq: '2', threadRootId: root.id, deleted: true, content: [] };
    const share = { ...message, id: '50000000-0000-4000-8000-000000000005', seq: '3', content: [{ type: 'card',
      namespace: 'cindy.thread-share', schemaRevision: 1, fallback: 'deleted private text', data: { messageId: reply.id, threadRootId: root.id } }] };
    fixture.handle.mockImplementation(route => route.startsWith('/changes?') ? { body: { cursor: '57', changes: [], hasMore: false } }
      : route.endsWith('/snapshot') ? { body: { room: room(rooms[0]), members: [], messages: [{ ...reply, id: '50000000-0000-4000-8000-000000000006', deleted: false, content: message.content }, reply, root], cursor: '57' } }
      : route.includes('/messages?') && route.includes('before=5') ? { body: [share, root] } : response(route));
    await timed(() => service.getGroup(rooms[0], { beforeSequence: 5 }));
    const result = await timed(() => service.getGroup(rooms[0], { sourceMessageIds: [share.id, root.id],
      shownShares: [{ id: share.id, messageId: reply.id, threadRootId: root.id }] }));
    expect(result.value.ok && result.value.group.messageUpdates?.find(view => view.id === share.id)?.threadShare)
      .toMatchObject({ messageId: reply.id, status: 'unavailable', content: '' });
    expect(result.value.ok && result.value.group.messageUpdates?.find(view => view.id === root.id)?.threadPreview?.replies[0]?.text).toBe('hello');
  });

  it.each(['main', 'thread', 'follow'] as const)('refreshes personal metadata after a local %s write without a socket notice', async action => {
    const disk = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async room => structuredClone(disk.get(room)), write: async (room, state) => {
      if (state) disk.set(room, structuredClone(state)); else disk.delete(room);
    } };
    service.dispose(); service = withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    const root = { ...message, authorId: '30000000-0000-4000-8000-000000000002', replyCount: 1 };
    const reply = { ...root, id: '50000000-0000-4000-8000-000000000002', seq: '2', threadRootId: root.id };
    let mainRead = '0', threadRead = '0', following = false;
    fixture.page = [root];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.endsWith('/read') && method === 'POST') {
        if (body.threadRootId) { threadRead = body.readSeq; following = body.following ?? following; }
        else mainRead = body.readSeq;
        return { body: { readSeq: body.readSeq, following, muted: false, markedUnread: false } };
      }
      if (route.endsWith('/snapshot')) return { body: { room: room(rooms[0]), members: [], messages: [reply, root], cursor: '57',
        reads: [{ thread_key: 'main', read_seq: mainRead }, { thread_key: root.id, read_seq: threadRead, following }] } };
      if (route.endsWith('/members')) return { body: [] };
      if (route.endsWith(`/messages/${root.id}`)) return { body: root };
      if (route.includes('threadRootId=')) return { body: [reply] };
      if (route.startsWith('/changes?')) return { body: { cursor: '57', changes: [], hasMore: false } };
      return response(route);
    });
    await timed(() => service.getGroup(rooms[0]));
    const result = await timed(async () => action === 'main'
      ? service.chatServer!.manage({ groupId: rooms[0], action: { type: 'read', messageId: root.id } })
      : action === 'thread' ? service.chatServer!.thread({ groupId: rooms[0], rootId: root.id, markRead: true })
        : service.chatServer!.followThread({ groupId: rooms[0], rootId: root.id, following: true }));
    expect(result.value.ok).toBe(true);
    const refreshed = await timed(() => service.getGroup(rooms[0]));
    if (action !== 'follow') expect(refreshed.routes.some(route => route.endsWith('/snapshot'))).toBe(false);
    expect(disk.get(rooms[0])?.snapshot).toMatchObject({ reads: [
      { thread_key: 'main', read_seq: action === 'main' ? '1' : '0' },
      { thread_key: root.id, read_seq: action === 'thread' ? '2' : '0', following: action === 'follow' },
    ] });
  });

  it('stops queued summaries after a snapshot timeout and lets an explicit refresh recover', async () => {
    await warm();
    const ids = Array.from({ length: 24 }, (_, index) => `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
    fixture.timing = route => route.endsWith('/snapshot') ? { serve: 15_000, deliver: 15_000 } : { serve: 100, deliver: 100 };
    fixture.handle.mockImplementation(route => route.startsWith('/conversations?') ? { body: ids.map(room) }
      : route.endsWith('/snapshot') ? Promise.reject(new Error('REQUEST_TIMEOUT')) : response(route));
    const start = Date.now();
    const pending = Promise.all([service.listGroups(), service.listGroups()]).then(results => ({ results, elapsed: Date.now() - start }));
    await vi.advanceTimersByTimeAsync(15_100);
    expect(fixture.routes.filter(route => route.endsWith('/snapshot'))).toHaveLength(8);
    const { results, elapsed } = await pending;
    expect(fixture.routes.filter(route => route.startsWith('/conversations?'))).toHaveLength(1);
    expect(elapsed).toBe(15_100);
    for (const result of results) expect(result).toMatchObject({ ok: false, errorCode: 'REQUEST_TIMEOUT', retryAt: start + elapsed + 2_000 });
    fixture.timing = null;
    fixture.handle.mockImplementation(route => route.startsWith('/conversations?') ? { body: ids.map(room) } : response(route));
    const recovered = await timed(() => service.listGroups());
    expect(recovered.value.ok && recovered.value.groups.map(group => group.id)).toEqual(ids);
  });

  it('gives passive sidebar refreshes a retry deadline after a list transport timeout', async () => {
    await warm();
    fixture.handle.mockImplementation(route => route.startsWith('/conversations?') ? Promise.reject(new Error('REQUEST_TIMEOUT')) : response(route));
    const failed = await timed(() => service.listGroups());
    expect(failed.value).toMatchObject({ ok: false, errorCode: 'REQUEST_TIMEOUT', retryAt: Date.now() + 2_000 });
    fixture.handle.mockImplementation(response);
    expect((await timed(() => service.listGroups())).value.ok).toBe(true);
  });

  it('opens a group in three request rounds and a followed group in two', async () => {
    const firstOpen = await timed(() => service.getGroup(rooms[0]));
    await warm();
    const firstVisit = await timed(() => service.getGroup(rooms[1]));
    await warm();
    const revisit = await timed(() => service.getGroup(rooms[0]));
    await warm();
    const firstList = await timed(() => service.listGroups());
    await warm();
    const nextList = await timed(() => service.listGroups());
    console.info(`[group-open-latency] ${JSON.stringify({ firstOpenMs: firstOpen.ms, firstVisitMs: firstVisit.ms, revisitMs: revisit.ms,
      firstSidebarListMs: firstList.ms, nextSidebarListMs: nextList.ms, revisitRequests: revisit.routes.length })}`);
    expect([firstOpen, firstVisit, revisit, firstList, nextList].every(read => read.value.ok)).toBe(true);
    expect(firstVisit.ms).toBe(300);
    expect(revisit.ms).toBe(200);
    expect(nextList.ms).toBe(200);
    expect(revisit.routes).toHaveLength(5);
  });

  it('answers a send after one parallel read round and its post', async () => {
    await timed(() => service.getGroup(rooms[0]));
    await warm();
    fixture.handle.mockImplementation((route, method) => route.endsWith('/messages') && method === 'POST'
      ? { body: { id: '50000000-0000-4000-8000-000000000099' } } : route.endsWith('/members') ? { body: [] } : response(route));
    const plain = await timed(() => service.sendMessage({ groupId: rooms[0], text: 'hello', clientId: 'open-latency-send-1', mentions: { all: false, botIds: [] } }));
    const everyone = await timed(() => service.sendMessage({ groupId: rooms[0], text: 'hello all', clientId: 'open-latency-send-2', mentions: { all: true, botIds: [] } }));
    console.info(`[group-send-latency] ${JSON.stringify({ plainMs: plain.ms, everyoneMs: everyone.ms, plainRequests: plain.routes.length, everyoneRequests: everyone.routes.length })}`);
    expect([plain.value, everyone.value]).toEqual([{ ok: true, messageId: '50000000-0000-4000-8000-000000000099' }, { ok: true, messageId: '50000000-0000-4000-8000-000000000099' }]);
    expect(plain.ms).toBe(200);
    expect(everyone.ms).toBe(200);
    expect(plain.routes).toHaveLength(3);
    expect(everyone.routes).toHaveLength(4);
  });

  it.each([
    { scenario: 'an untrusted requester', who: 'trusted', trusted: false, limit: false, count: 0, paused: false, blocked: true },
    { scenario: 'a trusted requester', who: 'trusted', trusted: true, limit: false, count: 0, paused: false, blocked: false },
    { scenario: 'a paused guest below the limit', who: 'all', trusted: false, limit: true, count: 0, paused: true, blocked: true },
    { scenario: 'a guest exactly at the limit without the pause flag', who: 'all', trusted: false, limit: true, count: 3, paused: false, blocked: true },
    { scenario: 'an unrestricted guest with an old pause', who: 'all', trusted: false, limit: false, count: 3, paused: true, blocked: false },
  ])('applies the guest admission policy to $scenario', async ({ who, trusted, limit, count, paused, blocked }) => {
    service.dispose();
    const botActor = '20000000-0000-4000-8000-000000000001';
    const requester = '30000000-0000-4000-8000-000000000001';
    const otherMember = '30000000-0000-4000-8000-000000000002';
    const request = { ...message, authorId: requester, author: { kind: 'human', name: 'Guest' }, origin: 'user' };
    fixture.page = [request];
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    fixture.companionSettings = JSON.stringify({
      bots: { 'local-bot': {
        settings: {
          whoCanAsk: who, trustedMemberIds: [trusted ? requester : otherMember],
          idleGuestLimitEnabled: limit, idleGuestLimitMax: 3,
        },
        runtime: { consecutiveGuestReplies: count, guestPaused: paused, lastOwnerSeq: request.seq },
      } },
    });
    const execution = {
      id: '40000000-0000-4000-8000-000000000002', conversation_id: rooms[0],
      source_message_id: request.id, bot_id: botActor, requester_id: requester,
      context_seq: request.seq, epoch: 1, status: 'running', access_mode: 'chat', access_revision: 1,
    };
    const members = [{ id: requester, kind: 'human', name: 'Guest', state: 'joined' },
      { id: otherMember, kind: 'human', name: 'Other', state: 'joined' }];
    let queued = true;
    fixture.handle.mockImplementation((route) => {
      if (route === '/actors') return { body: [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Bot' }] };
      if (route.endsWith('/snapshot')) return { body: { room: room(rooms[0]), members, messages: [request], cursor: '57' } };
      if (route.endsWith(`/messages/${request.id}`)) return { body: request };
      if (route === '/executions/claim' && queued) {
        queued = false;
        return { body: { execution } };
      }
      return response(route);
    });
    const ensureLane = vi.fn(async () => ({ ok: true as const, sessionId: 'guest-lane' }));
    const dispatch = vi.fn(async () => ({ ok: true as const }));
    service = withChatServer(local as unknown as BotGroupChatService, {
      onChanged, validateProjectDir: async (dir: string) => ({ ok: true as const, dir }),
      ensureLane, dispatch, abortLane: async () => {},
    } as unknown as BotGroupChatServiceDeps);
    try {
      await vi.advanceTimersByTimeAsync(3000);
    } finally {
      fixture.companionSettings = null;
    }
    const updates = fixture.handle.mock.calls.filter(([route, method]) => route === `/conversations/${rooms[0]}/executions/${execution.id}` && method === 'POST');
    const completions = updates.filter(([, , body]) => body?.action === 'complete');
    expect(updates.filter(([, , body]) => body?.action === 'fail')).toEqual([]);
    if (blocked) {
      expect(ensureLane).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(completions).toHaveLength(1);
      expect(completions[0]![2]).not.toHaveProperty('content');
    } else {
      expect(ensureLane).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(completions).toEqual([]);
    }
  });

  it.each([
    { scenario: 'untrusted bot requester', reason: 'guest-policy-trusted-requester',
      settings: { whoCanAsk: 'trusted', trustedMemberIds: ['30000000-0000-4000-8000-000000000002'] },
      runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: '2' } },
    { scenario: 'idle guest limit', reason: 'guest-policy-idle-limit',
      settings: { whoCanAsk: 'all', idleGuestLimitEnabled: true, idleGuestLimitMax: 3 },
      runtime: { consecutiveGuestReplies: 3, guestPaused: false, lastOwnerSeq: '2' } },
  ])('logs the silent completion reason when a claimed teammate turn is skipped by $scenario', async ({ settings, runtime, reason }) => {
    service.dispose();
    const botActor = '20000000-0000-4000-8000-000000000001';
    const requester = '20000000-0000-4000-8000-000000000002';
    const otherMember = '30000000-0000-4000-8000-000000000002';
    const source = { ...message, id: '50000000-0000-4000-8000-000000000002', seq: '2', authorId: requester,
      author: { kind: 'bot', name: 'Nova' }, origin: 'bot' };
    fixture.page = [source];
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    fixture.companionSettings = JSON.stringify({
      bots: { 'local-bot': { settings, runtime } },
    });
    const execution = {
      id: '40000000-0000-4000-8000-000000000002', conversation_id: rooms[0], source_message_id: source.id,
      bot_id: botActor, requester_id: requester, context_seq: source.seq, epoch: 1, status: 'running',
      access_mode: 'chat', access_revision: 1,
    };
    const members = [
      { id: botActor, kind: 'bot', name: 'Bot', state: 'joined', ownerActorId: selfId, ownerName: 'Me', role: 'member', guestAccess: 'chat', accessRevision: 1 },
      { id: requester, kind: 'bot', name: 'Nova', state: 'joined', ownerActorId: selfId, ownerName: 'Me', role: 'member', guestAccess: 'chat', accessRevision: 1 },
      { id: otherMember, kind: 'human', name: 'Other', state: 'joined', role: 'member' },
      { id: selfId, kind: 'human', name: 'Me', state: 'joined', role: 'owner' },
    ];
    let queued = true;
    fixture.handle.mockImplementation(route => {
      if (route === '/actors') return { body: [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Bot' }] };
      if (route.endsWith('/snapshot')) return { body: { room: room(rooms[0]), members, messages: [source], cursor: '57' } };
      if (route.endsWith(`/messages/${source.id}`)) return { body: source };
      if (route === '/executions/claim' && queued) { queued = false; return { body: { execution } }; }
      return response(route);
    });
    const info = vi.fn(), warn = vi.fn();
    const ensureLane = vi.fn(async () => ({ ok: true as const, sessionId: 'guest-lane' }));
    const dispatch = vi.fn(async () => ({ ok: true as const }));
    service = withChatServer(local as unknown as BotGroupChatService, {
      onChanged, log: { info, warn }, validateProjectDir: async (dir: string) => ({ ok: true as const, dir }),
      ensureLane, dispatch, abortLane: async () => {},
    } as unknown as BotGroupChatServiceDeps);
    try {
      await vi.advanceTimersByTimeAsync(3000);
    } finally {
      fixture.companionSettings = null;
    }
    expect(ensureLane).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(fixture.handle.mock.calls.filter(([route, method, body]) =>
      route === `/conversations/${rooms[0]}/executions/${execution.id}` && method === 'POST' && body?.action === 'complete')).toHaveLength(1);
    expect(info.mock.calls.filter(([text]) => text === 'Group execution completed without a reply'))
      .toEqual([['Group execution completed without a reply', { stage: 'settlement', reason }]]);
  });

  it('logs a fixed settlement reason when a dispatched group turn ends with NO_REPLY', async () => {
    service.dispose();
    const botActor = '20000000-0000-4000-8000-000000000001';
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    const execution = { id: '40000000-0000-4000-8000-000000000003', conversation_id: rooms[0],
      source_message_id: message.id, bot_id: botActor, requester_id: selfId,
      context_seq: message.seq, epoch: 1, status: 'running', access_mode: 'chat', access_revision: 1 };
    let queued = true;
    fixture.handle.mockImplementation(route => {
      if (route === '/actors') return { body: [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Bot' }] };
      if (route === '/executions/claim' && queued) { queued = false; return { body: { execution } }; }
      return response(route);
    });
    const info = vi.fn(), warn = vi.fn();
    const ensureLane = vi.fn(async () => ({ ok: true as const, sessionId: 'quiet-lane' }));
    const dispatch = vi.fn(async (input: Parameters<BotGroupChatServiceDeps['dispatch']>[0]) => {
      await input.onAccepted?.();
      return { ok: true as const };
    });
    service = withChatServer(local as unknown as BotGroupChatService, {
      onChanged, log: { info, warn }, validateProjectDir: async (dir: string) => ({ ok: true as const, dir }),
      ensureLane, dispatch, abortLane: async () => {},
    } as unknown as BotGroupChatServiceDeps);
    await vi.advanceTimersByTimeAsync(3000);
    expect(dispatch).toHaveBeenCalledOnce();
    const input = dispatch.mock.calls[0]![0];
    const settled = service.settleLaneTurn({ sessionId: input.targetSessionId, activeInputClientId: input.clientId,
      outcome: 'done', resultText: 'NO_REPLY' });
    await vi.advanceTimersByTimeAsync(500);
    expect(await settled).toBe(true);
    expect(info.mock.calls.filter(([text]) => text === 'Group execution completed without a reply'))
      .toEqual([['Group execution completed without a reply', { stage: 'settlement', reason: 'model-no-reply' }]]);
  });

  it('does not report an unsupported read-only engine notice as a model no-reply settlement', async () => {
    service.dispose();
    const botActor = '20000000-0000-4000-8000-000000000001';
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    const execution = { id: '40000000-0000-4000-8000-000000000004', conversation_id: rooms[0],
      source_message_id: message.id, bot_id: botActor, requester_id: selfId,
      context_seq: message.seq, epoch: 1, status: 'running', access_mode: 'chat', access_revision: 1 };
    let queued = true;
    fixture.handle.mockImplementation(route => {
      if (route === '/actors') return { body: [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Bot' }] };
      if (route === '/executions/claim' && queued) { queued = false; return { body: { execution } }; }
      return response(route);
    });
    const info = vi.fn(), warn = vi.fn();
    const ensureLane = vi.fn(async () => ({ ok: false as const, errorCode: 'READ_ONLY_ENGINE_UNSUPPORTED' as const, message: 'engine detail' }));
    const dispatch = vi.fn(async () => ({ ok: true as const }));
    service = withChatServer(local as unknown as BotGroupChatService, {
      onChanged, log: { info, warn }, validateProjectDir: async (dir: string) => ({ ok: true as const, dir }),
      ensureLane, dispatch, abortLane: async () => {},
    } as unknown as BotGroupChatServiceDeps);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ensureLane).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    const notices = fixture.handle.mock.calls.filter(([route, method, body]) => route === `/conversations/${rooms[0]}/messages` && method === 'POST'
      && body?.content?.some((block: { namespace?: string }) => block.namespace === 'cindy.capability-notice'));
    expect(notices).toHaveLength(1);
    const settlements = fixture.handle.mock.calls.filter(([, , body]) => body?.action === 'complete' || body?.action === 'fail');
    expect(settlements.map(([, , body]) => body.action)).toEqual(['complete']);
    expect(info.mock.calls.filter(([text]) => text === 'Group execution completed without a reply')).toEqual([]);
  });

  it.each([
    { mode: 'follow', expectedDir: '/group/project' },
    { mode: 'none', expectedDir: undefined },
  ])('starts a claimed $mode turn after context, scoped failures and the final lease check', async ({ mode, expectedDir }) => {
    service.dispose();
    const botActor = '20000000-0000-4000-8000-000000000001';
    fixture.profiles = [{ id: 'local-bot', displayName: 'Bot', avatar: null, status: 'active' }];
    const execution = { id: '40000000-0000-4000-8000-000000000001', conversation_id: rooms[0], source_message_id: message.id, bot_id: botActor,
      context_seq: '1', epoch: 1, status: 'running', access_mode: 'chat', access_revision: 1 };
    let queued = true;
    let claimedAt = 0;
    let dispatchedAt = 0;
    const order: string[] = [];
    fixture.handle.mockImplementation((route, method, body) => {
      if (route.includes('/execution-failures?')) order.push('failures');
      if (body?.action === 'heartbeat') order.push('heartbeat');
      if (route === '/actors') return { body: [{ id: botActor, kind: 'bot', externalId: 'local-bot', name: 'Bot' }] };
      if (route === '/executions/claim') {
        if (!queued) return { body: { execution: null } };
        queued = false; claimedAt = Date.now();
        return { body: { execution } };
      }
      return response(route);
    });
    fixture.companionSettings = mode === 'none' ? JSON.stringify({
      bots: { 'local-bot': { settings: { projectMode: 'none' }, runtime: { lastOwnerSeq: '1000' } } },
    }) : null;
    const validateProjectDir = vi.fn(async (dir: string) => mode === 'follow' ? { ok: true as const, dir } : { ok: false as const });
    const ensureLane = vi.fn(async (_input: Parameters<BotGroupChatServiceDeps['ensureLane']>[0]) => ({ ok: true, sessionId: 'lane' }));
    service = withChatServer(local as unknown as BotGroupChatService, { onChanged, validateProjectDir, ensureLane,
      abortLane: async () => {},
      dispatch: async () => { order.push('dispatch'); dispatchedAt = Date.now(); return { ok: true }; } } as unknown as BotGroupChatServiceDeps);
    try {
      await vi.advanceTimersByTimeAsync(3000);
    } finally {
      fixture.companionSettings = null;
    }
    expect(ensureLane).toHaveBeenCalledWith(expect.objectContaining({ botId: 'local-bot' }));
    expect(ensureLane.mock.calls[0]?.[0].projectDir).toBe(expectedDir);
    expect(validateProjectDir).toHaveBeenCalledTimes(mode === 'follow' ? 1 : 0);
    console.info(`[group-pickup-latency] ${JSON.stringify({ afterClaimMs: dispatchedAt - claimedAt })}`);
    expect(dispatchedAt).toBeGreaterThan(0);
    expect(dispatchedAt - claimedAt).toBe(300);
    expect(order).toEqual(['failures', 'heartbeat', 'dispatch']);
  });

  it('reads a new room only after the snapshot whose cursor it follows from', async () => {
    await warm();
    const from = fixture.routes.length;
    let snapshotAnswered = false;
    fixture.handle.mockImplementation(route => {
      if (route.endsWith('/snapshot')) snapshotAnswered = true;
      return response(route);
    });
    const early: string[] = [];
    const watch = setInterval(() => { if (!snapshotAnswered) early.push(...fixture.routes.slice(from)); }, 1);
    await timed(() => service.getGroup(rooms[2]));
    clearInterval(watch);
    expect(early.filter(route => !route.startsWith('/executions/') && !route.endsWith('/snapshot'))).toEqual([]);
  });

  it('follows a newly opened room from its snapshot cursor and resumes after the last acked cursor', async () => {
    await connected();
    await timed(() => service.getGroup(rooms[0]));
    expect(sent()).toContainEqual({ type: 'subscribe', scope: `conversation:${rooms[0]}`, after: '57' });
    fixture.sockets[0].emit('message', JSON.stringify({ type: 'changes', scope: `conversation:${rooms[0]}`, cursor: '58', changes: [] }));
    vi.mocked(fixture.sockets[0].send).mockClear();
    onChanged.mockClear();
    fixture.sockets[0].emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toContainEqual({ type: 'subscribe', scope: `conversation:${rooms[0]}`, after: '58' });
    await vi.advanceTimersByTimeAsync(150);
    expect(onChanged).toHaveBeenCalledWith({ groupId: rooms[0], change: 'messages' }, undefined);
  });

  it('keeps the membership answer when a parallel read of a followed room fails first', async () => {
    await timed(() => service.getGroup(rooms[0]));
    await warm();
    fixture.handle.mockImplementation(route => route.endsWith('/snapshot') ? { status: 404, body: { error: { code: 'CONVERSATION_NOT_FOUND' } } }
      : route.includes('/messages?') ? { status: 403, body: { error: { code: 'FORBIDDEN' } } } : response(route));
    fixture.timing = route => route.endsWith('/snapshot') ? { serve: 80, deliver: 80 } : { serve: 10, deliver: 10 };
    const left = await timed(() => service.getGroup(rooms[0]));
    expect(left.value).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  });

  it('reports the first failure in the former read order, not the fastest one', async () => {
    await timed(() => service.getGroup(rooms[0]));
    await warm();
    fixture.handle.mockImplementation(route => route.includes('/messages?') ? { status: 403, body: { error: { code: 'FORBIDDEN' } } }
      : route.endsWith('/executions') ? { status: 503, body: { error: { code: 'UNAVAILABLE' } } } : response(route));
    fixture.timing = route => route.includes('/messages?') ? { serve: 90, deliver: 90 } : { serve: 10, deliver: 10 };
    const denied = await timed(() => service.getGroup(rooms[0]));
    expect(denied.value).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });

  it('re-reads a room once for a page of attachments instead of once per file', async () => {
    const media = Array.from({ length: 20 }, (_, index) => ({ ...message, id: `50000000-0000-4000-8000-0000000001${String(index).padStart(2, '0')}`,
      content: [{ type: 'media', mediaId: `60000000-0000-4000-8000-0000000001${String(index).padStart(2, '0')}` }] }));
    fixture.page = media;
    fixture.download.mockImplementation((_room: string, mediaId: string) => new Promise(resolve => setTimeout(
      () => resolve({ id: mediaId, name: 'image.png', category: 'image', path: '/test/image.png', url: null }), 10 + Number(mediaId.slice(-2)) * 5)));
    await timed(() => service.getGroup(rooms[0]));
    onChanged.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onChanged.mock.calls.filter(([payload]) => payload.groupId === rooms[0])).toHaveLength(1);
    const reread = await timed(() => service.getGroup(rooms[0]));
    expect(reread.value.ok && reread.value.group.messages.every(item => item.attachments.length === 1)).toBe(true);
  });

  it('reloads only image attachments after their dedicated cache is cleared', async () => {
    const mediaId = '60000000-0000-4000-8000-000000000201';
    const fileId = '60000000-0000-4000-8000-000000000202';
    const file = { id: fileId, name: 'report.pdf', category: 'file', path: '/test/report.pdf', url: null };
    fixture.page = [{ ...message, content: [mediaId, fileId].map(mediaId => ({ type: 'media', mediaId })) }];
    let hash = 'a';
    fixture.download.mockImplementation(async (_room: string, id: string) => id === fileId ? file
      : { id, name: 'image.png', category: 'image', path: null, url: `cindy-media://blobs/${hash.repeat(64)}.png` });
    await timed(() => service.getGroup(rooms[0]));
    const loaded = await timed(() => service.getGroup(rooms[0]));
    expect(loaded.value.ok && loaded.value.group.messages[0].attachments[0].url).toContain('a'.repeat(64));
    expect(fixture.download).toHaveBeenCalledTimes(2);
    fixture.cacheGeneration++;
    hash = 'b';
    await timed(() => service.getGroup(rooms[0]));
    const reloaded = await timed(() => service.getGroup(rooms[0]));
    expect(reloaded.value.ok && reloaded.value.group.messages[0].attachments[0].url).toContain('b'.repeat(64));
    expect(reloaded.value.ok && reloaded.value.group.messages[0].attachments[1]).toEqual(file);
    expect(fixture.download.mock.calls.map(([, id]) => id)).toEqual([mediaId, fileId, mediaId]);
  });

  it('keeps a pending ordinary attachment projection across image cleanup', async () => {
    const mediaId = '60000000-0000-4000-8000-000000000202';
    const file = { id: mediaId, name: 'report.pdf', category: 'file', path: '/test/report.pdf', url: null };
    let complete!: (value: typeof file) => void;
    fixture.download.mockReturnValue(new Promise<typeof file>(resolve => { complete = resolve; }));
    fixture.page = [{ ...message, content: [{ type: 'media', mediaId }] }];
    await timed(() => service.getGroup(rooms[0]));
    fixture.cacheGeneration++;
    await timed(() => service.getGroup(rooms[0]));
    expect(fixture.download).toHaveBeenCalledTimes(1);
    complete(file);
    const loaded = await timed(() => service.getGroup(rooms[0]));
    expect(loaded.value.ok && loaded.value.group.messages[0].attachments[0]).toEqual(file);
  });

  it('retries a pending image immediately when it completes after cleanup', async () => {
    const mediaId = '60000000-0000-4000-8000-000000000201';
    const image = { id: mediaId, name: 'image.png', category: 'image', path: null,
      url: `cindy-media://blobs/${'a'.repeat(64)}.png` };
    let complete!: (value: typeof image) => void;
    fixture.download.mockReturnValueOnce(new Promise<typeof image>(resolve => { complete = resolve; }))
      .mockResolvedValue({ ...image, url: `cindy-media://blobs/${'b'.repeat(64)}.png` });
    fixture.page = [{ ...message, content: [{ type: 'media', mediaId }] }];
    await timed(() => service.getGroup(rooms[0]));
    fixture.cacheGeneration++;
    complete(image);
    const retrying = await timed(() => service.getGroup(rooms[0]));
    expect(retrying.value.ok && retrying.value.group.messages[0].attachments[0].url).not.toBe(image.url);
    const loaded = await timed(() => service.getGroup(rooms[0]));
    expect(loaded.value.ok && loaded.value.group.messages[0].attachments[0].url).toContain('b'.repeat(64));
    expect(fixture.download).toHaveBeenCalledTimes(2);
  });

  it('retries an image rejected during cleanup as soon as its generation changes', async () => {
    const mediaId = '60000000-0000-4000-8000-000000000201';
    fixture.page = [{ ...message, content: [{ type: 'media', mediaId }] }];
    fixture.download.mockRejectedValueOnce(new Error('REMOTE_MEDIA_CACHE_CLEARED'))
      .mockResolvedValue({ id: mediaId, name: 'image.png', category: 'image', path: null,
        url: `cindy-media://blobs/${'a'.repeat(64)}.png` });
    await timed(() => service.getGroup(rooms[0]));
    await timed(() => service.getGroup(rooms[0]));
    expect(fixture.download).toHaveBeenCalledTimes(1);
    fixture.cacheGeneration++;
    await timed(() => service.getGroup(rooms[0]));
    const loaded = await timed(() => service.getGroup(rooms[0]));
    expect(loaded.value.ok && loaded.value.group.messages[0].attachments[0].url).toContain('a'.repeat(64));
    expect(fixture.download).toHaveBeenCalledTimes(2);
  });

  it('keeps attachment order, failures and a later retry when completions share one re-read', async () => {
    const ids = ['60000000-0000-4000-8000-000000000201', '60000000-0000-4000-8000-000000000202', '60000000-0000-4000-8000-000000000203'];
    fixture.page = [{ ...message, content: [{ type: 'text', text: 'three files' }, ...ids.map(mediaId => ({ type: 'media', mediaId }))] }];
    const attachment = (mediaId: string) => ({ id: mediaId, name: `${mediaId.slice(-3)}.png`, category: 'image', path: `/test/${mediaId.slice(-3)}.png`, url: null });
    let secondFails = true;
    fixture.download.mockImplementation((_room: string, mediaId: string) => new Promise((resolve, reject) => setTimeout(() => {
      if (mediaId === ids[1] && secondFails) reject(new Error('OBJECT_STORE_UNAVAILABLE'));
      else resolve(attachment(mediaId));
    }, mediaId === ids[2] ? 10 : mediaId === ids[1] ? 40 : 60)));
    await timed(() => service.getGroup(rooms[0]));
    onChanged.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onChanged.mock.calls.filter(([payload]) => payload.groupId === rooms[0])).toHaveLength(1);
    const settled = await timed(() => service.getGroup(rooms[0]));
    expect(settled.value.ok && settled.value.group.messages[0].attachments.map(item => [item.id, item.state ?? 'ready']))
      .toEqual([[ids[0], 'ready'], [ids[1], 'unavailable'], [ids[2], 'ready']]);
    expect(fixture.download).toHaveBeenCalledTimes(3);
    secondFails = false;
    await vi.advanceTimersByTimeAsync(30_000);
    onChanged.mockClear();
    await timed(() => service.getGroup(rooms[0]));
    expect(fixture.download).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onChanged.mock.calls.filter(([payload]) => payload.groupId === rooms[0])).toHaveLength(1);
    const recovered = await timed(() => service.getGroup(rooms[0]));
    expect(recovered.value.ok && recovered.value.group.messages[0].attachments.map(item => [item.id, item.state ?? 'ready']))
      .toEqual(ids.map(mediaId => [mediaId, 'ready']));
  });

  it('notifies again for an attachment that settles after a coalesced re-read was sent', async () => {
    const ids = ['60000000-0000-4000-8000-000000000301', '60000000-0000-4000-8000-000000000302'];
    fixture.page = [{ ...message, content: ids.map(mediaId => ({ type: 'media', mediaId })) }];
    fixture.download.mockImplementation((_room: string, mediaId: string) => new Promise(resolve => setTimeout(
      () => resolve({ id: mediaId, name: 'late.png', category: 'image', path: '/test/late.png', url: null }), mediaId === ids[0] ? 10 : 900)));
    await timed(() => service.getGroup(rooms[0]));
    onChanged.mockClear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(onChanged.mock.calls.filter(([payload]) => payload.groupId === rooms[0])).toHaveLength(2);
    const read = await timed(() => service.getGroup(rooms[0]));
    expect(read.value.ok && read.value.group.messages[0].attachments.map(item => item.id)).toEqual(ids);
  });

  it('pushes incremental attachment updates, backs off from 2s, and supports manual retryAttachment', async () => {
    const mediaId = '60000000-0000-4000-8000-000000000399';
    const ready = { id: mediaId, name: 'clip.png', category: 'image' as const, mimeType: 'image/png', size: 4, url: 'cindy-media://blobs/clip.png', path: null };
    fixture.page = [{ ...message, content: [{ type: 'media', mediaId, caption: 'clip.png' }] }];
    fixture.download
      .mockRejectedValueOnce(new Error('OBJECT_STORE_UNAVAILABLE'))
      .mockResolvedValueOnce(ready);
    await timed(() => service.getGroup(rooms[0]));
    onChanged.mockClear();
    await vi.advanceTimersByTimeAsync(300);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({
      groupId: rooms[0],
      change: 'attachments',
      attachments: [expect.objectContaining({ id: mediaId, state: 'unavailable' })],
    }), undefined);
    onChanged.mockClear();
    const retried = await timed(() => service.chatServer!.manage({
      groupId: rooms[0],
      action: { type: 'retryAttachment', mediaId, name: 'clip.png' },
    }));
    expect(retried.value.ok).toBe(true);
    expect(fixture.download).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300);
    const pushes = onChanged.mock.calls.map(([payload]) => payload).filter(p => p.groupId === rooms[0]);
    expect(pushes[0]).toMatchObject({ change: 'attachments', attachments: [expect.objectContaining({ id: mediaId, state: 'loading' })] });
    expect(pushes.at(-1)).toMatchObject({ change: 'attachments', attachments: [ready] });
  });

  it('stops auto-retrying permanent attachment failures after 30s while keeping manual retryAttachment working', async () => {
    const mediaId = '60000000-0000-4000-8000-00000000039a';
    fixture.page = [{ ...message, content: [{ type: 'media', mediaId, caption: 'gone.png' }] }];
    fixture.download.mockRejectedValue(Object.assign(new Error('MEDIA_DOWNLOAD_FAILED'), { status: 404 }));
    await timed(() => service.getGroup(rooms[0]));
    await vi.advanceTimersByTimeAsync(300);
    expect(fixture.download).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    const reopened = await timed(() => service.getGroup(rooms[0]));
    expect(reopened.value.ok && reopened.value.group.messages[0].attachments[0]).toMatchObject({ id: mediaId, state: 'unavailable' });
    expect(fixture.download).toHaveBeenCalledTimes(1);

    const retried = await timed(() => service.chatServer!.manage({
      groupId: rooms[0],
      action: { type: 'retryAttachment', mediaId, name: 'gone.png' },
    }));
    expect(retried.value.ok).toBe(true);
    expect(fixture.download).toHaveBeenCalledTimes(2);
    expect(fixture.download).toHaveBeenLastCalledWith(rooms[0], mediaId, { forceRetry: true });
  });

  it('keeps the text, picture and failed file of one message across a reopen and fetches the file on request', async () => {
    const disk = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async key => structuredClone(disk.get(key)), write: async (key, state) => {
      if (state) disk.set(key, structuredClone(state)); else disk.delete(key);
    } };
    const open = () => withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    const fileId = '60000000-0000-4000-8000-00000000039b';
    const imageId = '60000000-0000-4000-8000-00000000039c';
    const picture = { id: imageId, name: 'chart.png', category: 'image' as const, mimeType: 'image/png', size: 4, url: 'cindy-media://blobs/chart.png', path: null };
    const report = { id: fileId, name: 'report.pdf', category: 'file' as const, mimeType: 'application/pdf', size: 9, url: null, path: '/isolated/report.pdf' };
    let fileReady = false;
    fixture.page = [{ ...message, content: [{ type: 'text', text: 'both files' },
      { type: 'media', mediaId: fileId, caption: 'report.pdf' }, { type: 'media', mediaId: imageId, caption: 'chart.png' }] }];
    fixture.download.mockImplementation(async (_room: string, mediaId: string) => {
      if (mediaId === imageId) return picture;
      if (!fileReady) throw Object.assign(new Error('MEDIA_DOWNLOAD_FAILED'), { status: 404 });
      return report;
    });
    fixture.handle.mockImplementation(route => route.startsWith('/changes?')
      ? { body: { cursor: '57', changes: [], hasMore: false } } : response(route));
    const shown = async () => {
      const result = await timed(() => service.getGroup(rooms[0]));
      if (!result.value.ok) throw new Error(result.value.errorCode);
      return result.value.group.messages[0];
    };
    for (let visit = 0; visit < 2; visit++) {
      service.dispose();
      service = open();
      await shown();
      await vi.advanceTimersByTimeAsync(300);
      expect(await shown()).toMatchObject({ content: 'both files', attachments: [{ id: fileId, name: 'report.pdf', state: 'unavailable' }, picture] });
    }
    expect(disk.get(rooms[0])).toBeDefined();
    fileReady = true;
    expect((await timed(() => service.chatServer!.manage({ groupId: rooms[0],
      action: { type: 'retryAttachment', mediaId: fileId, name: 'report.pdf' } }))).value.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(onChanged.mock.calls.at(-1)?.[0]).toMatchObject({ groupId: rooms[0], change: 'attachments', attachments: [report] });
    expect(await shown()).toMatchObject({ content: 'both files', attachments: [report, picture] });
  });

  it('opens the message already shown in the sidebar without another request', async () => {
    const states = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async key => states.get(key), write: async (key, state) => {
      if (state) states.set(key, structuredClone(state)); else states.delete(key);
    } };
    service.dispose();
    service = withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    fixture.handle.mockImplementation(route => {
      if (route.startsWith('/conversations?')) return { body: [room(rooms[0])] };
      if (route.endsWith('/snapshot')) return { body: { room: room(rooms[0]), members: [], messages: [message], cursor: '1' } };
      return response(route);
    });
    const list = await timed(() => service.listGroups());
    expect(list.value).toMatchObject({ ok: true, groups: [{ lastMessage: { messageId: message.id } }] });
    fixture.offline = true;
    const start = fixture.routes.length;
    const result = await service.getGroup(rooms[0], { cacheOnly: true });
    expect(result).toMatchObject({ ok: true, group: { messages: [{ id: message.id, content: 'hello' }] } });
    expect(fixture.routes.slice(start)).toEqual([]);
  });

  it('overlaps media prefetch and execution-failures with /executions when history page is cached', async () => {
    const disk = new Map<string, ChatHistoryState>();
    const store: ChatHistoryStore = { read: async key => structuredClone(disk.get(key)), write: async (key, state) => {
      if (state) disk.set(key, structuredClone(state)); else disk.delete(key);
    } };
    service.dispose();
    service = withChatServer(local as unknown as BotGroupChatService,
      { onChanged, chatHistoryStore: () => store } as unknown as BotGroupChatServiceDeps);
    const mediaId = '60000000-0000-4000-8000-000000000398';
    const imageAttachment = { id: mediaId, name: 'fast.png', category: 'image' as const, mimeType: 'image/png', size: 4, url: 'cindy-media://blobs/fast.png', path: null };
    fixture.page = [{ ...message, content: [{ type: 'media', mediaId, caption: 'fast.png' }] }];
    fixture.download.mockResolvedValue(imageAttachment);
    fixture.handle.mockImplementation(route => route.startsWith('/changes?')
      ? { body: { cursor: '57', changes: [], hasMore: false } } : response(route));
    await timed(() => service.getGroup(rooms[0]));
    let downloadStartedWhileExecutionsInFlight = false;
    let executionsFinished = false;
    fixture.cacheGeneration++;
    fixture.download.mockImplementation(() => {
      if (!executionsFinished) downloadStartedWhileExecutionsInFlight = true;
      return Promise.resolve(imageAttachment);
    });
    fixture.timing = route => route.endsWith('/executions') ? { serve: 400, deliver: 400 } : { serve: 100, deliver: 100 };
    fixture.handle.mockImplementation(route => {
      if (route.endsWith('/executions')) executionsFinished = true;
      return route.startsWith('/changes?') ? { body: { cursor: '57', changes: [], hasMore: false } } : response(route);
    });
    const reopen = await timed(() => service.getGroup(rooms[0]));
    expect(reopen.value.ok).toBe(true);
    expect(downloadStartedWhileExecutionsInFlight).toBe(true);
    expect(reopen.ms).toBeLessThanOrEqual(500);
  });

  it('recovers legacy execution failures after /executions 429 cooldown even when /execution-failures 404s first', async () => {
    await warm();
    let executionsAttempt = 0;
    const legacyFailure = {
      id: 'exec-legacy-1',
      epoch: 1,
      status: 'failed',
      source_message_id: message.id,
      bot_id: 'actor-mimi',
      failure_code: 'MODEL_UNAVAILABLE',
      failure_reason: 'temporary failure',
      updated_at: '2026-04-01T00:01:00.000Z',
    };
    fixture.timing = route => route.endsWith('/executions') ? { serve: 200, deliver: 200 } : { serve: 50, deliver: 50 };
    fixture.handle.mockImplementation(route => {
      if (route.includes('/execution-failures')) return { status: 404, body: { error: { code: 'NOT_FOUND' } } };
      if (route.endsWith('/executions')) {
        executionsAttempt += 1;
        if (executionsAttempt === 1) return { status: 429, headers: { 'retry-after': '1' }, body: { error: { code: 'RATE_LIMITED' } } };
        return { body: [legacyFailure] };
      }
      return response(route);
    });

    const rateLimited = await timed(() => service.getGroup(rooms[0]));
    expect(rateLimited.value.ok).toBe(true);
    if (!rateLimited.value.ok) throw new Error('expected ok');
    expect(rateLimited.value.group.executionFailures).toEqual([]);
    expect(rateLimited.value.group.metadataRetryAt).toBeGreaterThan(Date.now());

    await vi.advanceTimersByTimeAsync(Math.max(0, (rateLimited.value.group.metadataRetryAt ?? 0) - Date.now()) + 100);
    const recovered = await timed(() => service.getGroup(rooms[0]));
    expect(recovered.value.ok).toBe(true);
    if (!recovered.value.ok) throw new Error('expected ok');
    expect(recovered.value.group.executionFailures).toHaveLength(1);
    expect(recovered.value.group.executionFailures?.[0]).toMatchObject({
      executionId: 'exec-legacy-1',
      sourceMessageId: message.id,
    });
  });

  it.each([
    { code: 'ECONNRESET', expectedAttempts: 3 },
    { code: 'UPSTREAM_FAILED', expectedAttempts: 2 },
  ])('bounds GET retries and reports $code once after a 401 replay', async ({ code, expectedAttempts }) => {
    const warn = vi.fn();
    service.dispose();
    service = withChatServer(local as unknown as BotGroupChatService, { onChanged, log: { warn } } as unknown as BotGroupChatServiceDeps);
    await warm();
    let attempts = 0;
    fixture.handle.mockImplementation((route, method) => {
      if (method !== 'GET' || !route.endsWith('/executions')) return response(route);
      if (++attempts === 1) return { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } };
      if (code === 'UPSTREAM_FAILED') return { status: 500, body: { error: { code } } };
      return Promise.reject(Object.assign(new Error('socket hang up'), { code }));
    });
    await timed(() => service.getGroup(rooms[0]));
    const failures = warn.mock.calls.filter(([name, fields]) => name === 'Chat request failed' && fields.code === code);
    expect({ attempts, warnings: failures.length }).toEqual({ attempts: expectedAttempts, warnings: 1 });
  });

  it('retries idempotent GET once on transient ECONNRESET but never auto-retries POST', async () => {
    await warm();
    let getFailures = 1;
    let postCalls = 0;
    fixture.handle.mockImplementation((route, method) => {
      if (method === 'GET' && route.endsWith('/executions') && getFailures > 0) {
        getFailures -= 1;
        return Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      }
      if (method === 'POST' && route.endsWith('/messages')) {
        postCalls += 1;
        return Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      }
      return response(route);
    });
    const opened = await timed(() => service.getGroup(rooms[0]));
    expect(opened.value.ok).toBe(true);
    expect(getFailures).toBe(0);
    const sent = await timed(() => service.sendMessage({ groupId: rooms[0], text: 'no-retry', clientId: 'post-reset-1', mentions: { all: false, botIds: [] } }));
    expect(sent.value.ok).toBe(false);
    expect(postCalls).toBe(1);
  });

  it('auto-retries an image interrupted by cache cleanup without another getGroup read, and falls back to unavailable once bounded retries exhaust', async () => {
    const mediaId = '60000000-0000-4000-8000-000000000299';
    const staleImage = { id: mediaId, name: 'photo.png', category: 'image', path: null, url: `cindy-media://blobs/${'c'.repeat(64)}.png` };
    const freshImage = { id: mediaId, name: 'photo.png', category: 'image', path: null, url: `cindy-media://blobs/${'d'.repeat(64)}.png` };
    let resolveFirst!: (value: typeof staleImage) => void;
    fixture.download
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(freshImage);
    fixture.page = [{ ...message, content: [{ type: 'media', mediaId }] }];
    const pushed: Array<{ change?: string; attachments?: Array<{ id: string; url: string | null; state?: string }> }> = [];
    onChanged.mockImplementation((payload: { groupId: string; change?: string; attachments?: Array<{ id: string; url: string | null; state?: string }> }) => {
      if (payload.groupId === rooms[0]) pushed.push(payload);
    });

    const first = await timed(() => service.getGroup(rooms[0]));
    expect(first.value.ok && first.value.group.messages[0].attachments[0].state).toBe('loading');
    fixture.cacheGeneration++;
    resolveFirst(staleImage);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fixture.download).toHaveBeenCalledTimes(2);
    const settledPush = pushed.findLast(item => item.change === 'attachments');
    expect(settledPush?.attachments?.[0]).toMatchObject({ id: mediaId, url: freshImage.url });

    const exhaustedId = '60000000-0000-4000-8000-000000000300';
    fixture.page = [{ ...message, content: [{ type: 'media', mediaId: exhaustedId }] }];
    fixture.download.mockImplementation(() => {
      fixture.cacheGeneration++;
      return Promise.reject(new Error('REMOTE_MEDIA_CACHE_CLEARED'));
    });
    pushed.length = 0;
    await timed(() => service.getGroup(rooms[0]));
    await vi.advanceTimersByTimeAsync(2000);
    expect(fixture.download).toHaveBeenCalledTimes(5);
    const finalPush = pushed.findLast(item => item.change === 'attachments');
    expect(finalPush?.attachments?.[0]).toMatchObject({ id: exhaustedId, state: 'unavailable' });
  });

  describe('attachment notices across the coalescing window', () => {
    const media = (index: number) => `60000000-0000-4000-8000-0000000004${String(index).padStart(2, '0')}`;
    const attachment = (mediaId: string) => ({ id: mediaId, name: 'file.png', category: 'image', path: '/test/file.png', url: null });
    function scheduleDownloads(plan: Array<{ at: number; fails?: boolean }>) {
      fixture.page = [{ ...message, content: plan.map((_, index) => ({ type: 'media', mediaId: media(index) })) }];
      const settled: number[] = [];
      fixture.download.mockImplementation((_room: string, mediaId: string) => {
        const step = plan[Number(mediaId.slice(-2))]!;
        return new Promise((resolve, reject) => setTimeout(() => {
          settled.push(Date.now());
          if (step.fails) reject(new Error('OBJECT_STORE_UNAVAILABLE')); else resolve(attachment(mediaId));
        }, step.at));
      });
      return settled;
    }
    let notices: number[] = [];
    beforeEach(() => {
      notices = [];
      onChanged.mockImplementation((payload: { groupId: string }) => { if (payload.groupId === rooms[0]) notices.push(Date.now()); });
    });

    it.each([
      ['the last one succeeds', false],
      ['the last one fails', true],
    ])('delivers a notice after every settle when %s, across the window boundary', async (_name, lastFails) => {
      const settled = scheduleDownloads([{ at: 0 }, { at: 150 }, { at: 199 }, { at: 200 }, { at: 201 }, { at: 399 }, { at: 650 }, { at: 700, fails: lastFails }]);
      await timed(() => service.getGroup(rooms[0]));
      notices = [];
      await vi.advanceTimersByTimeAsync(2000);
      expect(settled).toHaveLength(8);
      for (const at of settled) expect(notices.some(time => time >= at)).toBe(true);
      expect(Math.max(...notices)).toBeGreaterThanOrEqual(Math.max(...settled));
      expect(notices.length).toBeLessThan(settled.length);
      const read = await timed(() => service.getGroup(rooms[0]));
      const attachments = read.value.ok ? read.value.group.messages[0].attachments : [];
      expect(attachments).toHaveLength(8);
      expect(attachments.map(item => item.state ?? 'ready')).toEqual([...Array(7).fill('ready'), lastFails ? 'unavailable' : 'ready']);
    });

    it('re-reads again when a download settles while the previous refresh is still in flight', async () => {
      scheduleDownloads([{ at: 0 }, { at: 260 }]);
      await timed(() => service.getGroup(rooms[0]));
      let shown: string[] = [];
      let version = 0;
      onChanged.mockImplementation((payload: { groupId: string }) => {
        if (payload.groupId !== rooms[0]) return;
        notices.push(Date.now());
        const current = ++version;
        void service.getGroup(rooms[0]).then(result => {
          if (current === version && result.ok) shown = result.group.messages[0].attachments.map(item => item.id);
        });
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(notices.length).toBe(2);
      expect(shown).toEqual([media(0), media(1)]);
    });

    it('keeps notices per group', async () => {
      fixture.page = [{ ...message, content: [{ type: 'media', mediaId: media(0) }] }];
      fixture.download.mockImplementation((_room: string, mediaId: string) => new Promise(resolve => setTimeout(() => resolve(attachment(mediaId)), 50)));
      await Promise.all([timed(() => service.getGroup(rooms[0])), timed(() => service.getGroup(rooms[1]))]);
      onChanged.mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      const groups = onChanged.mock.calls.map(([payload]) => payload.groupId);
      expect(groups.filter(id => id === rooms[0])).toHaveLength(1);
      expect(groups.filter(id => id === rooms[1])).toHaveLength(1);
    });

    it('drops a pending notice of the previous account after a switch', async () => {
      service.dispose();
      let epoch = 0;
      const ownerChanged = vi.fn();
      service = withChatServer(local as unknown as BotGroupChatService, {
        captureOwnerScope: () => ({ epoch }),
        isOwnerScopeCurrent: (scope: { epoch: number }) => scope.epoch === epoch,
        onChanged: ownerChanged,
      } as unknown as BotGroupChatServiceDeps);
      scheduleDownloads([{ at: 0 }, { at: 100 }]);
      await timed(() => service.getGroup(rooms[0]));
      await vi.advanceTimersByTimeAsync(50);
      ownerChanged.mockClear();
      epoch += 1;
      await vi.advanceTimersByTimeAsync(2000);
      expect(ownerChanged).not.toHaveBeenCalled();
    });
  });

  it('does not summarize every local history to open a server room', async () => {
    await timed(() => service.getGroup(rooms[0]));
    expect(local.listGroups).not.toHaveBeenCalled();
    fixture.localGroupIds = [rooms[1]];
    await warm();
    await timed(() => service.getGroup(rooms[1]));
    expect(local.listGroups).toHaveBeenCalled();
  });

  it('archives a room whose own local row appeared after the upgrade ran', async () => {
    await timed(() => service.listGroups());
    fixture.localGroupIds = [rooms[1]];
    fixture.workspace = null;
    local.listGroups.mockImplementation(async () => ({ ok: true, groups: [{
      id: rooms[1], name: 'Room 2', replyMode: 'all', speakingMode: 'auto', members: [], organizerBotId: null,
      projectDir: null, lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1 }] }));
    const { value } = await timed(() => service.chatServer!.manage({ groupId: rooms[1], action: { type: 'archive', archived: true, expectedRevision: 1 } }));
    expect(value).toEqual({ ok: true });
  });

  it('schedules bounded chat cache pruning after registration, protects open rooms, and cancels on dispose', async () => {
    service.dispose();
    const prune = vi.fn(async (_input: import('../chatHistoryStore.js').PruneChatHistoryCacheInput) => ({
      evictedRooms: 0,
      deletedMessages: 0,
      batches: 1,
      completed: true,
    }));
    const memory = new Map<string, unknown>();
    service = withChatServer(local as unknown as BotGroupChatService, {
      ensureLane: vi.fn(),
      taskName: vi.fn(),
      dispatch: vi.fn(),
      abortLane: vi.fn(),
      chatHistoryStore: () => ({
        read: async room => memory.get(room) as never,
        write: async (room, state) => { if (state) memory.set(room, state); else memory.delete(room); },
      }),
      pruneChatHistoryCache: prune,
    });
    await timed(() => service.getGroup(rooms[0]));
    expect(prune).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(prune).toHaveBeenCalledTimes(1);
    const call = prune.mock.calls[0]?.[0];
    expect(call?.humanActorId).toBe(selfId);
    expect(call?.activeReaderIds).toContain(selfId);
    expect(call?.protectedRooms).toEqual(expect.arrayContaining([{ readerActorId: selfId, roomId: rooms[0] }]));

    service.dispose();
    const cancelledPrune = vi.fn(async () => ({ evictedRooms: 0, deletedMessages: 0, batches: 1, completed: true }));
    service = withChatServer(local as unknown as BotGroupChatService, {
      ensureLane: vi.fn(),
      taskName: vi.fn(),
      dispatch: vi.fn(),
      abortLane: vi.fn(),
      pruneChatHistoryCache: cancelledPrune,
    });
    await timed(() => service.getGroup(rooms[0]));
    service.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cancelledPrune).not.toHaveBeenCalled();
  });

  it('runs the scheduled chat cache prune when the request that scheduled it is no longer current', async () => {
    service.dispose();
    const prune = vi.fn(async () => ({ evictedRooms: 0, deletedMessages: 0, batches: 1, completed: true }));
    service = withChatServer(local as unknown as BotGroupChatService, {
      ensureLane: vi.fn(),
      taskName: vi.fn(),
      dispatch: vi.fn(),
      abortLane: vi.fn(),
      pruneChatHistoryCache: prune,
    });
    let current = true;
    const assertCurrent = () => { if (!current) throw new Error('PERMISSION_DENIED'); };
    const authority = { assertReadable: assertCurrent, assertWritable: assertCurrent };
    await withChatRoomAuthority(authority, rooms[0], async () => {
      await timed(() => service.getGroup(rooms[0]));
      current = false;
      await vi.advanceTimersByTimeAsync(60_000);
      current = true;
    });
    expect(prune).toHaveBeenCalledTimes(1);
  });
});

describe('Chat Server realtime cursor against a server model', () => {
  const roomId = rooms[0];
  const peer = '30000000-0000-4000-8000-000000000002';
  let service: BotGroupChatService;
  let head = 0;
  let history: Array<Record<string, unknown>> = [];
  const subscriptions = new Map<unknown, Map<string, { cursor: number; pending?: number }>>();
  let shown: string[] = [];
  let requestVersion = 0;
  const show = () => {
    const version = ++requestVersion;
    void service.getGroup(roomId).then(result => {
      if (version === requestVersion && result.ok) shown = result.group.messages.map(item => item.content);
    });
  };
  const commit = (text: string) => {
    head += 1;
    history.push({ id: `50000000-0000-4000-8000-${String(head).padStart(12, '0')}`, seq: String(head), authorId: peer, author: { kind: 'human', name: 'Peer' },
      content: [{ type: 'text', text }], createdAt: '2026-10-03T00:00:00Z', deleted: false, threadRootId: null });
  };
  const socket = () => fixture.sockets.at(-1)!;
  const pump = () => {
    for (const [scope, entry] of subscriptions.get(socket()) ?? []) {
      if (entry.pending !== undefined || entry.cursor >= head) continue;
      entry.pending = head;
      socket().emit('message', JSON.stringify({ type: 'changes', scope, cursor: String(head), changes: [{ type: 'message.created' }] }));
    }
  };
  const ready = () => socket().emit('message', JSON.stringify({ type: 'ready' }));
  const subscribeFrames = () => fixture.sockets.flatMap(item => vi.mocked(item.send).mock.calls.map(([frame]) => JSON.parse(String(frame))))
    .filter(frame => frame.type === 'subscribe' && frame.scope === `conversation:${roomId}`);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-10-03T00:00:00Z'));
    vi.stubEnv('XDT_ISOLATED', '1');
    fixture.routes = []; fixture.sockets = []; fixture.profiles = []; fixture.localGroupIds = []; fixture.latencyMs = 20;
    fixture.timing = null; fixture.offline = false; fixture.workspace = { projectDir: '/group/project', plans: {} };
    head = 0; history = []; shown = []; requestVersion = 0; subscriptions.clear();
    for (const text of ['one', 'two', 'three']) commit(text);
    fixture.onFrame = (owner, frame) => {
      const scopes = subscriptions.get(owner) ?? new Map();
      subscriptions.set(owner, scopes);
      if (frame.type === 'subscribe') scopes.set(String(frame.scope), { cursor: Number(frame.after) });
      if (frame.type === 'ack') {
        const entry = scopes.get(String(frame.scope));
        if (entry?.pending === Number(frame.cursor)) { entry.cursor = entry.pending; entry.pending = undefined; }
      }
    };
    fixture.handle.mockImplementation(route => {
      if (route.endsWith('/snapshot')) return { body: { room: room(roomId), members: [], messages: [...history].reverse().slice(0, 100), cursor: String(head) } };
      if (route.includes('/messages?')) return { body: [...history].reverse().slice(0, 100) };
      return response(route);
    });
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService,
      { onChanged: vi.fn(payload => { if (payload.groupId === roomId) show(); }) } as unknown as BotGroupChatServiceDeps);
    await vi.advanceTimersByTimeAsync(2500);
    ready();
    show();
    await vi.advanceTimersByTimeAsync(500);
  });
  afterEach(() => { service.dispose(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it('shows a change that a parallel read missed, even when its refresh fails during a disconnect', async () => {
    expect(shown).toEqual(['one', 'two', 'three']);
    expect(subscribeFrames()).toEqual([{ type: 'subscribe', scope: `conversation:${roomId}`, after: '3' }]);
    fixture.timing = route => route.endsWith('/snapshot') ? { serve: 90, deliver: 100 } : { serve: 10, deliver: 20 };
    show();
    setTimeout(() => commit('four'), 50);
    await vi.advanceTimersByTimeAsync(200);
    expect(shown).toEqual(['one', 'two', 'three']);
    fixture.offline = true;
    pump();
    socket().emit('close');
    await vi.advanceTimersByTimeAsync(200);
    expect(shown).not.toContain('four');
    fixture.offline = false;
    fixture.timing = null;
    await vi.advanceTimersByTimeAsync(600);
    expect(fixture.sockets).toHaveLength(2);
    ready();
    await vi.advanceTimersByTimeAsync(500);
    expect(subscribeFrames().at(-1)).toEqual({ type: 'subscribe', scope: `conversation:${roomId}`, after: '4' });
    expect(shown).toEqual(['one', 'two', 'three', 'four']);
    commit('five');
    pump();
    await vi.advanceTimersByTimeAsync(500);
    expect(shown).toEqual(['one', 'two', 'three', 'four', 'five']);
  });

  it('follows a new room from the first snapshot answer and never rewinds to a late older one', async () => {
    service.dispose();
    fixture.sockets = []; subscriptions.clear(); shown = [];
    service = withChatServer({ listGroups: vi.fn(async () => ({ ok: true, groups: [] })), settleLaneTurn: vi.fn(async () => false), dispose: vi.fn() } as unknown as BotGroupChatService,
      { onChanged: vi.fn(payload => { if (payload.groupId === roomId) show(); }) } as unknown as BotGroupChatServiceDeps);
    await vi.advanceTimersByTimeAsync(2500);
    ready();
    let snapshots = 0;
    fixture.timing = route => {
      if (!route.endsWith('/snapshot')) return { serve: 10, deliver: 20 };
      snapshots += 1;
      return snapshots === 1 ? { serve: 10, deliver: 300 } : { serve: 60, deliver: 100 };
    };
    const results: string[][] = [];
    const read = () => void service.getGroup(roomId).then(result => { if (result.ok) results.push(result.group.messages.map(item => item.content)); });
    read();
    setTimeout(() => commit('four'), 30);
    setTimeout(read, 40);
    await vi.advanceTimersByTimeAsync(600);
    expect(subscribeFrames()).toEqual([{ type: 'subscribe', scope: `conversation:${roomId}`, after: '4' }]);
    expect(results).toEqual([['one', 'two', 'three', 'four'], ['one', 'two', 'three', 'four']]);
    fixture.timing = null;
    socket().emit('close');
    await vi.advanceTimersByTimeAsync(600);
    ready();
    expect(subscribeFrames().at(-1)).toEqual({ type: 'subscribe', scope: `conversation:${roomId}`, after: '4' });
    commit('five');
    pump();
    await vi.advanceTimersByTimeAsync(500);
    expect(shown.at(-1)).toBe('five');
  });

  it('starts a new room from a stale cursor only through the server reset path', async () => {
    commit('four');
    socket().emit('message', JSON.stringify({ type: 'scope_error', scope: `conversation:${roomId}`, error: { code: 'RESET_REQUIRED' } }));
    await vi.advanceTimersByTimeAsync(500);
    expect(subscribeFrames().at(-1)).toEqual({ type: 'subscribe', scope: `conversation:${roomId}`, after: '4' });
    expect(shown).toEqual(['one', 'two', 'three', 'four']);
  });
});

