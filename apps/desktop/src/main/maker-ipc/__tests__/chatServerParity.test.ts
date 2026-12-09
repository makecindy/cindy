import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ upload: vi.fn(async () => []), download: vi.fn(), packaged: true, urls: [] as string[], wsUrls: [] as string[], exists: vi.fn(), config: '', handle: vi.fn(), profiles: [] as unknown[], sockets: [] as import('ws').WebSocket[] }));
vi.mock('../../authManager.js', () => ({ getAccessToken: () => 'isolated-test-token', refresh: vi.fn(async () => true) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://chat.cindy.app' }));
vi.mock('../chatServerMedia.js', () => ({ createChatMedia: () => ({ upload: fixture.upload, download: fixture.download }) }));
vi.mock('../chatServerWorkspaces.js', () => ({ chatServerWorkspaces: () => ({ read: () => ({ projectDir: '/group/project', plans: {} }), save: vi.fn() }) }));
vi.mock('../chatMigrationReceipts.js', () => ({ chatMigrationReceipts: () => ({ read: () => null, save: vi.fn() }) }));
vi.mock('../chatLocalHistory.js', () => ({ chatLocalHistory: () => ({ read: () => null, save: vi.fn(), forget: vi.fn() }) }));
vi.mock('../chatSendJournal.js', () => ({ chatSendJournal: () => ({ read: () => null, save: vi.fn(), confirm: vi.fn(), forgetRoom: vi.fn() }) }));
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
    existsSync: fixture.exists, readFileSync: () => fixture.config || '{"baseUrl":"https://example.com","token":"test"}'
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
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events');
  return { request: (url: string, options: { method: string }, callback: (response: unknown) => void) => {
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
import { refresh as mockAuthRefresh } from '../../authManager.js';
import { withChatServer } from '../chatServer.js';
import { createHostGroupEntry } from '../../../../../host/src/agent/group-entry.js';
import { BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { buildBotGroupThreadShareCard } from '../../../shared/botGroupChat.js';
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
      requestQuote: { from: 'Peer (Me)', text: 'Landing page: hero, pricing, FAQ', attachments: 1, attachmentName: 'wireframe.png' } }), expect.any(AbortSignal));
    expect(planPosts()[0]?.[2]).toMatchObject({ request: 'Do this one\n\n> Peer (Me): Landing page: hero, pricing, FAQ 📎 wireframe.png' });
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
    expect(resumedAfterTimeout).toEqual({ ok: true, revision: 3, unchanged: true, rerun: 'restarted' });
    expect(continueCalls).toHaveLength(3);

    serverExecutions = [
      { id: execution.id, source_message_id: msgId, status: 'succeeded', plan_id: null },
      { id: '90000000-0000-4000-8000-000000000002', source_message_id: msgId, status: 'needs_input', plan_id: null },
      { id: '90000000-0000-4000-8000-000000000003', source_message_id: msgId, status: 'stopping', plan_id: null },
    ];
    const finishedNoRerun = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'after finish edit', expectedRevision: 3, clientId: 'edit-op-finished-1', rerunIfActive: true,
    });
    expect(finishedNoRerun).toEqual({ ok: true, revision: 4 });
    expect(continueCalls).toHaveLength(3);

    serverExecutions = [{ id: execution.id, source_message_id: msgId, status: 'running', plan_id: null }];
    continueErrorMode = 'plan_open';
    const planBlocked = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'plan blocked edit', expectedRevision: 4, clientId: 'edit-op-plan-1', rerunIfActive: true,
    });
    expect(planBlocked).toEqual({ ok: true, revision: 5, rerun: 'blocked_by_plan' });
    expect(continueCalls).toHaveLength(4);

    continueErrorMode = 'rate_limited';
    const rateLimited = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'rate limited edit', expectedRevision: 5, clientId: 'edit-op-rate-1', rerunIfActive: true,
    });
    expect(rateLimited).toEqual({ ok: true, revision: 6, rerun: 'stop_timeout' });
    expect(continueCalls).toHaveLength(5);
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

  it('checks server executions when rerunIfActive is omitted and retires superseded edit continuations', async () => {
    arrange();
    const roomId = '10000000-0000-4000-8000-000000000001';
    const selfId = '30000000-0000-4000-8000-000000000001';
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
    const continueOps: string[] = [];
    let executionId = '90000000-0000-4000-8000-000000000099';
    let executionStatus: 'running' | 'stopping' | 'succeeded' | 'cancelled' = 'running';
    let failExecutionsLookup = false;
    let rejectNextStop = false;
    let failNextPatchBeforeCommit = false;
    let failNextPatchAfterCommit = false;
    let patchCount = 0;
    let holdNextPatch: 'before_commit' | 'after_commit' | null = null;
    let releaseHeldPatch: (() => void) | null = null;
    let holdNextMessageGet = false;
    let releaseHeldMessageGet: (() => void) | null = null;
    let holdNextContinue: 'ok_succeeded' | 'ok_running' | '503' | '401' | '403' | 'econnreset' | null = null;
    let releaseHeldContinue: (() => void) | null = null;
    let firstContinueStarted: (() => void) | null = null;
    let moveExecutionToStoppingOnPatch = false;
    let firstContinueReturnsActive = false;
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === `/conversations/${roomId}/snapshot` && method === 'GET') {
        const snap = base(route, method, body) as { body: Record<string, unknown> };
        return {
          body: {
            ...snap.body,
            members: [
              { id: selfId, kind: 'human', name: 'Me', state: 'joined', role: 'owner' },
              { id: '30000000-0000-4000-8000-000000000009', kind: 'bot', name: 'Bot', ownerActorId: selfId, state: 'joined', role: 'member' },
            ],
            messages: [storedMessage],
          },
        };
      }
      if (route === `/conversations/${roomId}/executions` && method === 'GET') {
        if (failExecutionsLookup) {
          return { status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE' } } };
        }
        return {
          body: [{
            id: executionId,
            bot_id: '30000000-0000-4000-8000-000000000009',
            requester_id: selfId,
            source_message_id: msgId,
            status: executionStatus,
            plan_id: null,
          }],
        };
      }
      if (route === `/conversations/${roomId}/executions/${executionId}/control` && method === 'POST') {
        if (rejectNextStop) {
          rejectNextStop = false;
          return { status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE' } } };
        }
        executionStatus = 'stopping';
        return { body: { ok: true } };
      }
      if (route.includes('/messages?') && method === 'GET') {
        return { body: [storedMessage] };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'GET') {
        if (holdNextMessageGet) {
          holdNextMessageGet = false;
          const snap = storedMessage;
          return new Promise<{ body: typeof storedMessage }>((resolve) => {
            releaseHeldMessageGet = () => resolve({ body: snap });
          }) as unknown as { status?: number; body?: unknown };
        }
        return { body: storedMessage };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}` && method === 'PATCH') {
        patchCount += 1;
        if (failNextPatchBeforeCommit) {
          failNextPatchBeforeCommit = false;
          throw new Error('REQUEST_TIMEOUT');
        }
        if (holdNextPatch === 'before_commit') {
          holdNextPatch = null;
          const nextContent = (body as { content: typeof storedMessage.content }).content;
          return new Promise<{ body: { id: string; revision: number } }>((resolve) => {
            releaseHeldPatch = () => {
              storedMessage = { ...storedMessage, revision: storedMessage.revision + 1, content: nextContent };
              if (moveExecutionToStoppingOnPatch) {
                moveExecutionToStoppingOnPatch = false;
                executionStatus = 'stopping';
              }
              resolve({ body: { id: msgId, revision: storedMessage.revision } });
            };
          }) as unknown as { status?: number; body?: unknown };
        }
        storedMessage = { ...storedMessage, revision: storedMessage.revision + 1, content: (body as { content: typeof storedMessage.content }).content };
        if (failNextPatchAfterCommit) {
          failNextPatchAfterCommit = false;
          throw new Error('REQUEST_TIMEOUT');
        }
        if (moveExecutionToStoppingOnPatch) {
          moveExecutionToStoppingOnPatch = false;
          executionStatus = 'stopping';
        }
        const rev = storedMessage.revision;
        if (holdNextPatch === 'after_commit') {
          holdNextPatch = null;
          return new Promise<{ body: { id: string; revision: number } }>((resolve) => {
            releaseHeldPatch = () => resolve({ body: { id: msgId, revision: rev } });
          }) as unknown as { status?: number; body?: unknown };
        }
        return { body: { id: msgId, revision: rev } };
      }
      if (route === `/conversations/${roomId}/messages/${msgId}/continue` && method === 'POST') {
        const opId = String((body as { operationId?: string } | undefined)?.operationId ?? '');
        continueOps.push(opId);
        if (holdNextContinue) {
          const outcome = holdNextContinue;
          holdNextContinue = null;
          if (outcome === '401') {
            return { status: 401, body: { error: { code: 'TOKEN_EXPIRED' } } };
          }
          if (outcome === '403') {
            return { status: 403, body: { error: { code: 'FORBIDDEN' } } };
          }
          if (outcome === 'econnreset') {
            executionStatus = 'cancelled';
            firstContinueStarted?.();
            firstContinueStarted = null;
            throw new Error('ECONNRESET');
          }
          executionStatus = outcome === 'ok_succeeded' ? 'succeeded' : 'cancelled';
          return new Promise<{ status?: number; body: Record<string, unknown> }>((resolve) => {
            releaseHeldContinue = () => {
              if (outcome === 'ok_running') executionStatus = 'running';
              resolve(
                outcome === '503'
                  ? { status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE' } } }
                  : { body: { round: 2 } },
              );
            };
          }) as unknown as { status?: number; body?: unknown };
        }
        if (firstContinueReturnsActive) {
          firstContinueReturnsActive = false;
          firstContinueStarted?.();
          firstContinueStarted = null;
          return { status: 409, body: { error: { code: 'DISCUSSION_ACTIVE' } } };
        }
        return { body: { round: 2 } };
      }
      return base(route, method, body);
    });

    const stopOnly = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v2 stop only', expectedRevision: 1, clientId: 'edit-stop-only-1', rerunIfActive: false,
    });
    expect(stopOnly).toEqual({ ok: true, revision: 2 });
    expect(continueOps).toHaveLength(0);

    const laggingSpeakerEdit = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v3 lagging speaker', expectedRevision: 2, clientId: 'edit-lagging-1',
    });
    expect(laggingSpeakerEdit).toEqual({ ok: true, revision: 3, rerun: 'restarted' });
    expect(continueOps).toHaveLength(1);

    holdNextPatch = 'after_commit';
    const delayedEditPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v4 delayed', expectedRevision: 3, clientId: 'edit-delayed-1',
    });
    await vi.waitFor(() => expect(releaseHeldPatch).not.toBeNull());
    const newerEdit = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v5 newer', expectedRevision: 4, clientId: 'edit-newer-1',
    });
    expect(newerEdit).toEqual({ ok: true, revision: 5, rerun: 'restarted' });
    expect(continueOps).toHaveLength(2);
    releaseHeldPatch!();
    const delayedEdit = await delayedEditPromise;
    expect(delayedEdit).toEqual({ ok: true, revision: 4, rerun: 'skipped' });
    expect(continueOps).toHaveLength(2);

    firstContinueReturnsActive = true;
    const retryWaitPromise = new Promise<void>(resolve => { firstContinueStarted = resolve; });
    const waitingEditPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v6 waiting', expectedRevision: 5, clientId: 'edit-waiting-1',
    });
    await retryWaitPromise;
    const supersedingEdit = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v7 superseding', expectedRevision: 6, clientId: 'edit-superseding-1',
    });
    expect(supersedingEdit).toEqual({ ok: true, revision: 7, rerun: 'restarted' });
    await vi.advanceTimersByTimeAsync(200);
    const waitingEdit = await waitingEditPromise;
    expect(waitingEdit).toEqual({ ok: true, revision: 6, rerun: 'skipped' });
    expect(continueOps).toHaveLength(4);

    releaseHeldPatch = null;
    executionStatus = 'running';
    holdNextPatch = 'after_commit';
    moveExecutionToStoppingOnPatch = true;
    const delayedStoppingFirstPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v8 stopping transfer first', expectedRevision: 7, clientId: 'edit-transfer-1',
    });
    await vi.waitFor(() => expect(releaseHeldPatch).not.toBeNull());
    expect(executionStatus).toBe('stopping');
    const supersedingInheritsRerun = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v9 stopping transfer second', expectedRevision: 8, clientId: 'edit-transfer-2',
    });
    expect(supersedingInheritsRerun).toEqual({ ok: true, revision: 9, rerun: 'restarted' });
    expect(continueOps).toHaveLength(5);
    releaseHeldPatch!();
    const delayedStoppingFirst = await delayedStoppingFirstPromise;
    expect(delayedStoppingFirst).toEqual({ ok: true, revision: 8, rerun: 'skipped' });
    expect(continueOps).toHaveLength(5);

    releaseHeldPatch = null;
    executionStatus = 'running';
    holdNextPatch = 'after_commit';
    moveExecutionToStoppingOnPatch = true;
    const delayedVetoFirstPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v10 veto first', expectedRevision: 9, clientId: 'edit-veto-1',
    });
    await vi.waitFor(() => expect(releaseHeldPatch).not.toBeNull());
    const supersedingVeto = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v11 veto second', expectedRevision: 10, clientId: 'edit-veto-2', rerunIfActive: false,
    });
    expect(supersedingVeto).toEqual({ ok: true, revision: 11 });
    expect(continueOps).toHaveLength(5);
    releaseHeldPatch!();
    const delayedVetoFirst = await delayedVetoFirstPromise;
    expect(delayedVetoFirst).toEqual({ ok: true, revision: 10, rerun: 'skipped' });
    expect(continueOps).toHaveLength(5);

    releaseHeldPatch = null;
    executionStatus = 'running';
    holdNextPatch = 'after_commit';
    const delayedStoppedByUserPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v12 stopped while patching', expectedRevision: 11, clientId: 'edit-stopped-by-user-1',
    });
    await vi.waitFor(() => expect(releaseHeldPatch).not.toBeNull());
    const stopResult = await service.stopRound(roomId);
    expect(stopResult).toEqual({ ok: true });
    releaseHeldPatch!();
    const delayedStoppedByUser = await delayedStoppedByUserPromise;
    expect(delayedStoppedByUser).toEqual({ ok: true, revision: 12, rerun: 'skipped' });
    expect(continueOps).toHaveLength(5);

    releaseHeldContinue = null;
    executionStatus = 'running';
    holdNextContinue = 'ok_succeeded';
    const delayedContinueFirstPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v13 continue finishes before response', expectedRevision: 12, clientId: 'edit-continue-delay-1',
    });
    await vi.waitFor(() => expect(releaseHeldContinue).not.toBeNull());
    expect(executionStatus).toBe('succeeded');
    expect(continueOps).toHaveLength(6);
    const editAfterFinishedContinuePromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v14 edit finished task', expectedRevision: 13, clientId: 'edit-continue-delay-2',
    });
    releaseHeldContinue!();
    const [delayedContinueFirst, editAfterFinishedContinue] = await Promise.all([
      delayedContinueFirstPromise,
      editAfterFinishedContinuePromise,
    ]);
    expect(delayedContinueFirst).toEqual({ ok: true, revision: 13, rerun: 'restarted' });
    expect(editAfterFinishedContinue).toEqual({ ok: true, revision: 14 });
    expect(continueOps).toHaveLength(6);

    releaseHeldContinue = null;
    executionStatus = 'running';
    holdNextContinue = '503';
    const delayedContinue503Promise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v15 continue returns 503', expectedRevision: 14, clientId: 'edit-continue-503-1',
    });
    await vi.waitFor(() => expect(releaseHeldContinue).not.toBeNull());
    expect(executionStatus).toBe('cancelled');
    expect(continueOps).toHaveLength(7);
    const editWhileContinueInFlightPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v16 edit while continue in flight', expectedRevision: 15, clientId: 'edit-continue-503-2',
    });
    releaseHeldContinue!();
    const editWhileContinueInFlight = await editWhileContinueInFlightPromise;
    await vi.advanceTimersByTimeAsync(200);
    const delayedContinue503 = await delayedContinue503Promise;
    expect(editWhileContinueInFlight).toEqual({ ok: true, revision: 16, rerun: 'restarted' });
    expect(delayedContinue503).toEqual({ ok: true, revision: 15, rerun: 'skipped' });
    expect(continueOps).toHaveLength(8);

    releaseHeldContinue = null;
    executionStatus = 'running';
    holdNextContinue = 'ok_running';
    const delayedContinueStartsRunPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v17 continue starts new run before response', expectedRevision: 16, clientId: 'edit-continue-run-1',
    });
    await vi.waitFor(() => expect(releaseHeldContinue).not.toBeNull());
    expect(executionStatus).toBe('cancelled');
    expect(continueOps).toHaveLength(9);
    const editReconcilesNewRunPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v18 edit cancels newly started run and reruns', expectedRevision: 17, clientId: 'edit-continue-run-2',
    });
    releaseHeldContinue!();
    const [delayedContinueStartsRun, editReconcilesNewRun] = await Promise.all([
      delayedContinueStartsRunPromise,
      editReconcilesNewRunPromise,
    ]);
    expect(delayedContinueStartsRun).toEqual({ ok: true, revision: 17, rerun: 'restarted' });
    expect(editReconcilesNewRun).toEqual({ ok: true, revision: 18, rerun: 'restarted' });
    expect(continueOps).toHaveLength(10);

    failExecutionsLookup = true;
    const failedExecutionsCheck = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v19 blocked when executions lookup fails', expectedRevision: 18, clientId: 'edit-exec-503-1', rerunIfActive: true,
    });
    failExecutionsLookup = false;
    expect(failedExecutionsCheck.ok).toBe(false);
    expect(storedMessage.revision).toBe(18);
    expect(continueOps).toHaveLength(10);

    executionStatus = 'running';
    failNextPatchBeforeCommit = true;
    const losingTimedOutPatch = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v19 losing draft', expectedRevision: 18, clientId: 'edit-lose-same-rev-1',
    });
    expect(losingTimedOutPatch.ok).toBe(false);
    expect(storedMessage.revision).toBe(18);
    const winningSameRevPatch = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v19 winning draft', expectedRevision: 18, clientId: 'edit-win-same-rev-2',
    });
    expect(winningSameRevPatch).toEqual({ ok: true, revision: 19, rerun: 'restarted' });
    expect(continueOps).toHaveLength(11);
    executionStatus = 'succeeded';
    const editAfterWinningFinished = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v20 after finished winning edit', expectedRevision: 19, clientId: 'edit-after-win-3',
    });
    expect(editAfterWinningFinished).toEqual({ ok: true, revision: 20 });
    expect(continueOps).toHaveLength(11);

    executionStatus = 'running';
    failNextPatchBeforeCommit = true;
    const sameClientTimedOut = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v21 same client retry', expectedRevision: 20, clientId: 'edit-same-client-1',
    });
    expect(sameClientTimedOut.ok).toBe(false);
    expect(storedMessage.revision).toBe(20);
    executionStatus = 'succeeded';
    const sameClientNoRerun = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v21 same client retry', expectedRevision: 20, clientId: 'edit-same-client-1',
    });
    expect(sameClientNoRerun).toEqual({ ok: true, revision: 21 });
    expect(continueOps).toHaveLength(11);
    const laterEditAfterSameClient = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v22 no stale orphan rerun', expectedRevision: 21, clientId: 'edit-same-client-2',
    });
    expect(laterEditAfterSameClient).toEqual({ ok: true, revision: 22 });
    expect(continueOps).toHaveLength(11);

    let releaseRefresh: ((ok: boolean) => void) | null = null;
    vi.mocked(mockAuthRefresh).mockImplementationOnce(() => new Promise<boolean>(resolve => {
      releaseRefresh = resolve;
    }));
    executionStatus = 'running';
    holdNextContinue = '401';
    const authRetryEditPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v23 auth retry stopped', expectedRevision: 22, clientId: 'edit-auth-stop-1',
    });
    await vi.waitFor(() => expect(releaseRefresh).not.toBeNull());
    expect(continueOps).toHaveLength(12);
    const stopDuringRefreshPromise = service.stopRound(roomId);
    await Promise.resolve();
    releaseRefresh!(true);
    const [stopDuringRefresh, authRetryEdit] = await Promise.all([
      stopDuringRefreshPromise,
      authRetryEditPromise,
    ]);
    expect(stopDuringRefresh).toEqual({ ok: true });
    expect(authRetryEdit).toEqual({ ok: true, revision: 23, rerun: 'skipped' });
    expect(continueOps).toHaveLength(12);

    releaseHeldContinue = null;
    executionStatus = 'running';
    holdNextContinue = 'ok_running';
    const firstBeforeStopOnlyPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v24 continue before stop-only', expectedRevision: 23, clientId: 'edit-stop-only-wait-1',
    });
    await vi.waitFor(() => expect(releaseHeldContinue).not.toBeNull());
    const patchesBeforeStopOnly = patchCount;
    const stopOnlyAfterInFlightPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v25 stop-only waits for continue', expectedRevision: 24, clientId: 'edit-stop-only-wait-2', rerunIfActive: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(patchCount).toBe(patchesBeforeStopOnly);
    releaseHeldContinue!();
    const [firstBeforeStopOnly, stopOnlyAfterInFlight] = await Promise.all([
      firstBeforeStopOnlyPromise,
      stopOnlyAfterInFlightPromise,
    ]);
    expect(firstBeforeStopOnly).toEqual({ ok: true, revision: 24, rerun: 'restarted' });
    expect(stopOnlyAfterInFlight).toEqual({ ok: true, revision: 25 });
    expect(patchCount).toBe(patchesBeforeStopOnly + 1);
    expect(continueOps).toHaveLength(13);

    executionStatus = 'running';
    failNextPatchAfterCommit = true;
    const committedTimedOutPatch = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v26 committed timeout before manual continue', expectedRevision: 25, clientId: 'edit-manual-continue-1',
    });
    expect(committedTimedOutPatch.ok).toBe(false);
    expect(storedMessage.revision).toBe(26);
    const manualContinueResult = await service.continueRound(roomId);
    expect(manualContinueResult).toEqual({ ok: true });
    expect(continueOps).toHaveLength(14);
    executionStatus = 'succeeded';
    const editAfterManualContinue = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v27 edit after manual continue finished', expectedRevision: 26, clientId: 'edit-manual-continue-2',
    });
    expect(editAfterManualContinue).toEqual({ ok: true, revision: 27 });
    expect(continueOps).toHaveLength(14);

    releaseHeldContinue = null;
    executionStatus = 'cancelled';
    holdNextContinue = 'ok_running';
    const delayedManualContinuePromise = service.continueRound(roomId);
    await vi.waitFor(() => expect(releaseHeldContinue).not.toBeNull());
    expect(continueOps).toHaveLength(15);
    const editDuringManualContinuePromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v28 edit after manual continue starts run', expectedRevision: 27, clientId: 'edit-during-manual-continue-1',
    });
    releaseHeldContinue!();
    const [delayedManualContinue, editDuringManualContinue] = await Promise.all([
      delayedManualContinuePromise,
      editDuringManualContinuePromise,
    ]);
    expect(delayedManualContinue).toEqual({ ok: true });
    expect(editDuringManualContinue).toEqual({ ok: true, revision: 28, rerun: 'restarted' });
    expect(continueOps).toHaveLength(16);

    executionStatus = 'running';
    firstContinueReturnsActive = true;
    const backoffStarted = new Promise<void>(resolve => { firstContinueStarted = resolve; });
    const backoffEditPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v29 backoff before stop-only', expectedRevision: 28, clientId: 'edit-backoff-stop-only-1',
    });
    await backoffStarted;
    expect(continueOps).toHaveLength(17);
    releaseHeldPatch = null;
    holdNextPatch = 'after_commit';
    const stopOnlyDelayedPatchPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v30 stop-only cancels backoff before patch', expectedRevision: 29, clientId: 'edit-backoff-stop-only-2', rerunIfActive: false,
    });
    await vi.waitFor(() => expect(releaseHeldPatch).not.toBeNull());
    await vi.advanceTimersByTimeAsync(200);
    const backoffEdit = await backoffEditPromise;
    expect(backoffEdit).toEqual({ ok: true, revision: 29, rerun: 'skipped' });
    expect(continueOps).toHaveLength(17);
    releaseHeldPatch!();
    const stopOnlyDelayedPatch = await stopOnlyDelayedPatchPromise;
    expect(stopOnlyDelayedPatch).toEqual({ ok: true, revision: 30 });
    expect(continueOps).toHaveLength(17);

    releaseHeldContinue = null;
    executionStatus = 'running';
    holdNextContinue = 'ok_running';
    const continueBeforeStopPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v31 continue on wire when stop pressed', expectedRevision: 30, clientId: 'edit-stop-waits-continue-1',
    });
    await vi.waitFor(() => expect(releaseHeldContinue).not.toBeNull());
    expect(executionStatus).toBe('cancelled');
    const stopWaitingForContinuePromise = service.stopRound(roomId);
    await Promise.resolve();
    releaseHeldContinue!();
    const [continueBeforeStop, stopWaitingForContinue] = await Promise.all([
      continueBeforeStopPromise,
      stopWaitingForContinuePromise,
    ]);
    expect(continueBeforeStop).toEqual({ ok: true, revision: 31, rerun: 'restarted' });
    expect(stopWaitingForContinue).toEqual({ ok: true });
    expect(executionStatus).toBe('stopping');
    expect(continueOps).toHaveLength(18);

    releaseHeldPatch = null;
    executionStatus = 'running';
    holdNextPatch = 'before_commit';
    const delayedPatchDuringManualContinuePromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v32 delayed patch serializes manual continue', expectedRevision: 31, clientId: 'edit-patch-survives-manual-continue-1',
    });
    await vi.waitFor(() => expect(releaseHeldPatch).not.toBeNull());
    expect(storedMessage.revision).toBe(31);
    const manualContinueDuringBeforeCommitPromise = service.continueRound(roomId);
    await Promise.resolve();
    expect(continueOps).toHaveLength(18);
    releaseHeldPatch!();
    const [manualContinueBeforePatch, delayedPatchDuringManualContinue] = await Promise.all([
      manualContinueDuringBeforeCommitPromise,
      delayedPatchDuringManualContinuePromise,
    ]);
    expect(manualContinueBeforePatch).toEqual({ ok: true });
    expect(delayedPatchDuringManualContinue).toEqual({ ok: true, revision: 32, rerun: 'skipped' });
    expect(continueOps).toHaveLength(19);

    executionStatus = 'running';
    failNextPatchAfterCommit = true;
    const committedTimedOutRemoteFulfilled = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v33 remotely fulfilled before retry', expectedRevision: 32, clientId: 'edit-remote-fulfilled-1',
    });
    expect(committedTimedOutRemoteFulfilled.ok).toBe(false);
    expect(storedMessage.revision).toBe(33);
    executionId = '90000000-0000-4000-8000-000000000101';
    executionStatus = 'succeeded';
    const retryAfterRemoteFulfilled = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v33 remotely fulfilled before retry', expectedRevision: 32, clientId: 'edit-remote-fulfilled-1',
    });
    expect(retryAfterRemoteFulfilled).toEqual({ ok: true, revision: 33, unchanged: true });
    expect(continueOps).toHaveLength(19);

    releaseHeldPatch = null;
    executionStatus = 'running';
    holdNextPatch = 'after_commit';
    const delayedPatchManualContinueAfterCommitPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v34 manual continue fulfills after commit', expectedRevision: 33, clientId: 'edit-manual-after-commit-1',
    });
    await vi.waitFor(() => expect(releaseHeldPatch).not.toBeNull());
    expect(storedMessage.revision).toBe(34);
    const manualContinueAfterCommitPromise = service.continueRound(roomId);
    await Promise.resolve();
    expect(continueOps).toHaveLength(19);
    releaseHeldPatch!();
    const [manualContinueAfterCommit, delayedPatchManualContinueAfterCommit] = await Promise.all([
      manualContinueAfterCommitPromise,
      delayedPatchManualContinueAfterCommitPromise,
    ]);
    expect(manualContinueAfterCommit).toEqual({ ok: true });
    expect(delayedPatchManualContinueAfterCommit).toEqual({ ok: true, revision: 34, rerun: 'skipped' });
    expect(continueOps).toHaveLength(20);

    executionStatus = 'running';
    failNextPatchAfterCommit = true;
    const committedTimedOutBeforeConcurrentManual = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v35 matching retry awaits manual continue', expectedRevision: 34, clientId: 'edit-retry-waits-manual-1',
    });
    expect(committedTimedOutBeforeConcurrentManual.ok).toBe(false);
    expect(storedMessage.revision).toBe(35);
    releaseHeldContinue = null;
    executionStatus = 'cancelled';
    holdNextContinue = 'ok_succeeded';
    const concurrentManualContinuePromise = service.continueRound(roomId);
    await vi.waitFor(() => expect(releaseHeldContinue).not.toBeNull());
    expect(continueOps).toHaveLength(21);
    const matchingRetryDuringManualPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v35 matching retry awaits manual continue', expectedRevision: 34, clientId: 'edit-retry-waits-manual-1',
    });
    await Promise.resolve();
    expect(continueOps).toHaveLength(21);
    releaseHeldContinue!();
    const [concurrentManualContinue, matchingRetryDuringManual] = await Promise.all([
      concurrentManualContinuePromise,
      matchingRetryDuringManualPromise,
    ]);
    expect(concurrentManualContinue).toEqual({ ok: true });
    expect(matchingRetryDuringManual).toEqual({ ok: true, revision: 35, unchanged: true });
    expect(continueOps).toHaveLength(21);

    executionStatus = 'running';
    failNextPatchAfterCommit = true;
    const committedBeforeStopOnlyRetry = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v36 stop-only retry vetoes rerun', expectedRevision: 35, clientId: 'edit-stop-only-retry-1',
    });
    expect(committedBeforeStopOnlyRetry.ok).toBe(false);
    expect(storedMessage.revision).toBe(36);
    executionStatus = 'cancelled';
    const stopOnlyRetry = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v36 stop-only retry vetoes rerun', expectedRevision: 35, clientId: 'edit-stop-only-retry-1', rerunIfActive: false,
    });
    expect(stopOnlyRetry).toEqual({ ok: true, revision: 36, unchanged: true });
    expect(continueOps).toHaveLength(21);
    const followUpRetryAfterVeto = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v36 stop-only retry vetoes rerun', expectedRevision: 35, clientId: 'edit-stop-only-retry-1', rerunIfActive: true,
    });
    expect(followUpRetryAfterVeto).toEqual({ ok: true, revision: 36, unchanged: true });
    expect(continueOps).toHaveLength(21);

    releaseHeldPatch = null;
    executionStatus = 'running';
    executionId = '90000000-0000-4000-8000-000000000099';
    holdNextPatch = 'before_commit';
    const patchBeforeStopAndQueuedManualPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v37 stop cancels queued manual continue', expectedRevision: 36, clientId: 'edit-stop-cancels-queued-manual-1',
    });
    await vi.waitFor(() => expect(releaseHeldPatch).not.toBeNull());
    const queuedManualBeforeStopPromise = service.continueRound(roomId);
    await Promise.resolve();
    const stopDuringQueuedManual = await service.stopRound(roomId);
    expect(stopDuringQueuedManual).toEqual({ ok: true });
    expect(executionStatus).toBe('stopping');
    releaseHeldPatch!();
    const [queuedManualAfterStop, patchAfterStop] = await Promise.all([
      queuedManualBeforeStopPromise,
      patchBeforeStopAndQueuedManualPromise,
    ]);
    expect(queuedManualAfterStop).toEqual({ ok: true });
    expect(patchAfterStop).toEqual({ ok: true, revision: 37, rerun: 'skipped' });
    expect(continueOps).toHaveLength(21);

    executionStatus = 'running';
    holdNextContinue = '403';
    const permanentRerunFailure = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v38 permanent rerun rejection', expectedRevision: 37, clientId: 'edit-permanent-rerun-fail-1',
    });
    expect(permanentRerunFailure).toEqual({ ok: true, revision: 38, rerun: 'failed' });
    expect(continueOps).toHaveLength(22);

    executionStatus = 'running';
    failNextPatchBeforeCommit = true;
    const losingTimedOutEdit = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v39 local losing text', expectedRevision: 38, clientId: 'edit-losing-remote-win-1',
    });
    expect(losingTimedOutEdit.ok).toBe(false);
    expect(storedMessage.revision).toBe(38);
    storedMessage = {
      ...storedMessage,
      revision: 39,
      content: [{ type: 'text', text: 'v39 remote winning text' }],
    };
    executionStatus = 'succeeded';
    const editAfterRemoteWonSameRevision = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v40 ordinary edit after remote won', expectedRevision: 39, clientId: 'edit-after-remote-win-1',
    });
    expect(editAfterRemoteWonSameRevision).toEqual({ ok: true, revision: 40 });
    expect(continueOps).toHaveLength(22);

    executionId = '90000000-0000-4000-8000-000000000109';
    executionStatus = 'running';
    failNextPatchAfterCommit = true;
    const preEditFinishedBeforeRetry = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v41 pre-edit execution finished before retry', expectedRevision: 40, clientId: 'edit-pre-edit-terminal-1',
    });
    expect(preEditFinishedBeforeRetry.ok).toBe(false);
    expect(storedMessage.revision).toBe(41);
    executionStatus = 'succeeded';
    const retryAfterPreEditSucceeded = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v41 pre-edit execution finished before retry', expectedRevision: 40, clientId: 'edit-pre-edit-terminal-1',
    });
    expect(retryAfterPreEditSucceeded).toEqual({ ok: true, revision: 41, unchanged: true, rerun: 'restarted' });
    expect(continueOps).toHaveLength(23);

    releaseHeldMessageGet = null;
    executionId = '90000000-0000-4000-8000-000000000099';
    executionStatus = 'running';
    holdNextMessageGet = true;
    const editDuringInitialGetPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v42 stop during initial get', expectedRevision: 41, clientId: 'edit-stop-initial-get-1',
    });
    await vi.waitFor(() => expect(releaseHeldMessageGet).not.toBeNull());
    const stopDuringInitialGet = await service.stopRound(roomId);
    expect(stopDuringInitialGet).toEqual({ ok: true });
    executionStatus = 'running';
    releaseHeldMessageGet!();
    const editAfterStopDuringGet = await editDuringInitialGetPromise;
    expect(editAfterStopDuringGet).toEqual({ ok: true, revision: 42 });
    expect(continueOps).toHaveLength(23);

    executionId = '90000000-0000-4000-8000-000000000110';
    executionStatus = 'running';
    holdNextContinue = 'econnreset';
    const econnresetStarted = new Promise<void>(resolve => { firstContinueStarted = resolve; });
    const econnresetEditPromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v43 transport failed continue', expectedRevision: 42, clientId: 'edit-econnreset-1',
    });
    await econnresetStarted;
    expect(continueOps).toHaveLength(24);
    const newerEditDuringEconnresetBackoff = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v44 inherits uncertain continue', expectedRevision: 43, clientId: 'edit-econnreset-2',
    });
    expect(newerEditDuringEconnresetBackoff).toEqual({ ok: true, revision: 44, rerun: 'restarted' });
    expect(continueOps).toHaveLength(25);
    await vi.advanceTimersByTimeAsync(200);
    const econnresetEdit = await econnresetEditPromise;
    expect(econnresetEdit).toEqual({ ok: true, revision: 43, rerun: 'skipped' });
    expect(continueOps).toHaveLength(25);

    executionId = '90000000-0000-4000-8000-000000000111';
    executionStatus = 'running';
    failNextPatchAfterCommit = true;
    const committedBeforeRemoteStop = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v45 remote continued then stopped', expectedRevision: 44, clientId: 'edit-remote-stopped-rerun-1',
    });
    expect(committedBeforeRemoteStop.ok).toBe(false);
    expect(storedMessage.revision).toBe(45);
    executionId = '90000000-0000-4000-8000-000000000112';
    executionStatus = 'cancelled';
    const retryAfterRemoteStopped = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v45 remote continued then stopped', expectedRevision: 44, clientId: 'edit-remote-stopped-rerun-1',
    });
    expect(retryAfterRemoteStopped).toEqual({ ok: true, revision: 45, unchanged: true });
    expect(continueOps).toHaveLength(25);

    releaseHeldContinue = null;
    executionId = '90000000-0000-4000-8000-000000000113';
    executionStatus = 'running';
    holdNextContinue = 'ok_running';
    const firstContinueOnWirePromise = service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v46 stop-only stops in-flight continue', expectedRevision: 45, clientId: 'edit-stop-only-inflight-1',
    });
    await vi.waitFor(() => expect(releaseHeldContinue).not.toBeNull());
    expect(continueOps).toHaveLength(26);
    rejectNextStop = true;
    const stopOnlyMatching = () => service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text: 'v46 stop-only stops in-flight continue', expectedRevision: 45, clientId: 'edit-stop-only-inflight-2', rerunIfActive: false,
    });
    const stopOnlyMatchingPromise = stopOnlyMatching();
    await flush();
    executionId = '90000000-0000-4000-8000-000000000115';
    releaseHeldContinue!();
    const [firstContinueOnWire, rejectedStop] = await Promise.all([
      firstContinueOnWirePromise,
      stopOnlyMatchingPromise,
    ]);
    expect(firstContinueOnWire).toEqual({ ok: true, revision: 46, rerun: 'restarted' });
    expect(rejectedStop.ok).toBe(false);
    expect(executionStatus).toBe('running');
    expect(await stopOnlyMatching()).toEqual({ ok: true, revision: 46, unchanged: true });
    expect(executionStatus).toBe('stopping');
    executionId = '90000000-0000-4000-8000-000000000114';
    executionStatus = 'running';
    expect(await stopOnlyMatching()).toEqual({ ok: true, revision: 46, unchanged: true });
    expect(executionStatus).toBe('running');
    expect(continueOps).toHaveLength(26);
  });

  it.each(['planner first', 'edit first', 'edit fails', 'lost response', 'lost response after planner finishes', 'lost response and planner rejects'] as const)('orders edits and planner fallback for the same message: %s', async order => {
    arrange();
    const decision = Promise.withResolvers<void>();
    const planner = Promise.withResolvers<void>();
    const patch = Promise.withResolvers<void>();
    deps.decidePlan = async () => {
      await decision.promise;
      return { needsPlan: false };
    };
    const message = { id: execution.source_message_id, seq: '10', authorId: selfId,
      author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Make a draft' }],
      createdAt: '2026-10-03T00:00:00Z', deleted: false, threadRootId: null, revision: 1, origin: 'user' };
    const route = `/conversations/${roomId}/messages/${message.id}`;
    const events: string[] = [];
    const lostResponse = order.startsWith('lost response');
    let active = false;
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation(async (path, method, body) => {
      if (path === '/me') return { body: { actor: { id: selfId }, capabilities: { groupSingleSpeaker: 1 } } };
      if (path === `/conversations/${roomId}/executions`) return { body: active ? [{ ...execution,
        status: order === 'lost response after planner finishes' ? 'succeeded' : 'running' }] : [] };
      if (path === route && method === 'GET') return { body: message };
      if (path === route && method === 'PATCH') {
        events.push('patch');
        await patch.promise;
        if (order === 'edit fails') return { status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE' } } };
        active = false;
        message.revision++;
        message.content = body.content;
        if (lostResponse) throw new Error('REQUEST_TIMEOUT');
        return { body: { id: message.id, revision: message.revision } };
      }
      if (path === `${route}/continue` && method === 'POST') {
        const isPlanner = body.operationId === `discuss:${message.id}`;
        events.push(isPlanner ? 'planner' : 'rerun');
        if (isPlanner) {
          await planner.promise;
          if (order === 'lost response and planner rejects') return { status: 403, body: { error: { code: 'FORBIDDEN' } } };
        }
        active = true;
        return { body: { round: message.revision } };
      }
      return base(path, method, body);
    });

    expect((await send({ division: true })).ok).toBe(true);
    const plannerFirst = order === 'planner first';
    if (plannerFirst) decision.resolve();
    await flush();
    const save = () => service.chatServer!.editMessage!({ groupId: roomId, messageId: message.id,
      text: 'Make a better draft', expectedRevision: 1, clientId: 'edit-fence-planner-1' });
    const edit = save();
    await flush();
    decision.resolve();
    await flush();
    expect(events).toEqual([plannerFirst ? 'planner' : 'patch']);
    if (lostResponse) {
      patch.resolve();
      expect((await edit).ok).toBe(false);
      if (order === 'lost response after planner finishes') {
        planner.resolve();
        await flush();
      }
      const recovery = save();
      await flush();
      expect(events).toEqual(['patch', 'planner']);
      planner.resolve();
      expect(await recovery).toMatchObject({ ok: true, revision: 2, unchanged: true });
      expect(events).toEqual(order === 'lost response and planner rejects' ? ['patch', 'planner', 'rerun'] : ['patch', 'planner']);
      return;
    }
    planner.resolve();
    patch.resolve();
    const result = await edit;
    await flush();
    if (order === 'edit fails') {
      expect(result.ok).toBe(false);
      expect(events).toEqual(['patch', 'planner']);
    } else {
      expect(result).toEqual({ ok: true, revision: 2, rerun: 'restarted' });
      expect(events).toEqual(plannerFirst ? ['planner', 'patch', 'rerun'] : ['patch', 'rerun']);
    }
  });

  it.each([
    { snapshotFirst: true, committed: true, recovering: false },
    { snapshotFirst: false, committed: true, recovering: false },
    { snapshotFirst: false, committed: true, recovering: true },
    { snapshotFirst: true, committed: false, recovering: false },
  ])('reconciles a lost manual Continue receipt (snapshotFirst=$snapshotFirst, committed=$committed, recovering=$recovering)', async ({
    snapshotFirst, committed, recovering,
  }) => {
    arrange();
    const message = { id: execution.source_message_id, seq: '10', authorId: selfId, origin: 'user',
      author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Original' }], revision: 1 };
    const route = `/conversations/${roomId}/messages/${message.id}`;
    const runs = [{ ...execution }];
    const snapshotStarted = Promise.withResolvers<void>();
    const releaseSnapshot = Promise.withResolvers<void>();
    const manualPosted = Promise.withResolvers<void>();
    const loseReceipt = Promise.withResolvers<void>();
    const base = fixture.handle.getMockImplementation()!;
    let snapshotHeld = false;
    let posts = 0;
    fixture.handle.mockImplementation(async (path, method, body) => {
      if (path === route && method === 'GET') return { body: message };
      if (path === route && method === 'PATCH') {
        message.content = body.content;
        message.revision++;
        runs[0]!.status = 'cancelled';
        if (recovering) throw new Error('REQUEST_TIMEOUT');
        return { body: { id: message.id, revision: message.revision } };
      }
      if (path.includes('/messages?')) return { body: [message] };
      if (path.endsWith('/executions')) {
        const snapshot = structuredClone(runs);
        if (message.revision === 2 && !snapshotHeld) {
          snapshotHeld = true;
          snapshotStarted.resolve();
          await releaseSnapshot.promise;
        }
        return { body: snapshot };
      }
      if (path === `${route}/continue`) {
        posts++;
        if (committed || posts > 1) runs.push({ ...execution, id: crypto.randomUUID(), status: 'succeeded' });
        if (posts === 1) {
          manualPosted.resolve();
          await loseReceipt.promise;
          throw new Error('ECONNRESET');
        }
        return { body: { round: 2 } };
      }
      return base(path, method, body);
    });
    const save = () => service.chatServer!.editMessage!({ groupId: roomId, messageId: message.id, text: 'Revised',
      expectedRevision: 1, clientId: 'edit-lost-manual-receipt' });
    if (recovering) expect((await save()).ok).toBe(false);
    const edit = save();
    await snapshotStarted.promise;
    const manual = service.continueRound(roomId);
    await manualPosted.promise;
    if (snapshotFirst) {
      releaseSnapshot.resolve();
      await flush();
    }
    loseReceipt.resolve();
    expect((await manual).ok).toBe(false);
    releaseSnapshot.resolve();
    const saved = await edit;
    expect(saved).toMatchObject({ ok: true, revision: 2 });
    if (!recovering) expect(saved).toHaveProperty('rerun', committed ? 'skipped' : 'restarted');
    expect(posts).toBe(committed ? 1 : 2);
    expect(runs.filter(e => e.status === 'succeeded')).toHaveLength(1);
  });

  it.each(['same', 'different'] as const)('honors a stop-only save retry while manually continuing a %s source', async source => {
    arrange();
    const message = { id: execution.source_message_id, seq: '10', authorId: selfId, origin: 'user',
      author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Original' }],
      createdAt: '2026-10-03T00:00:00Z', revision: 1 };
    const manualSource = source === 'same' ? message.id : '50000000-0000-4000-8000-000000000002';
    const manualPosted = Promise.withResolvers<void>();
    const finishManual = Promise.withResolvers<void>();
    const saveRoute = `/conversations/${roomId}/messages/${message.id}`;
    const stops: string[] = [];
    let runs = [{ ...execution }];
    const manualExecutionId = '40000000-0000-4000-8000-000000000099';
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation(async (path, method, body) => {
      if (path === saveRoute && method === 'GET') return { body: message };
      if (path === saveRoute && method === 'PATCH') {
        message.content = body.content;
        message.revision++;
        runs = [];
        throw new Error('REQUEST_TIMEOUT');
      }
      if (path.includes('/messages?')) return { body: [{ ...message, id: manualSource }] };
      if (path.endsWith('/executions')) return { body: runs };
      if (path === `/conversations/${roomId}/messages/${manualSource}/continue`) {
        manualPosted.resolve();
        await finishManual.promise;
        runs.push({ ...execution, id: manualExecutionId, source_message_id: manualSource });
        if (source === 'different') runs.push({ ...execution });
        return { body: { round: 2 } };
      }
      const controlled = runs.find(run => path.includes(`/executions/${run.id}/control`));
      if (controlled && body.action === 'stop') {
        stops.push(controlled.id);
        controlled.status = 'stopping';
        return { body: {} };
      }
      return base(path, method, body);
    });
    const input = { groupId: roomId, messageId: message.id, text: 'Revised', expectedRevision: 1 };
    expect((await service.chatServer!.editMessage!({ ...input, clientId: 'edit-manual-timeout' })).ok).toBe(false);
    const manual = service.continueRound(roomId);
    await manualPosted.promise;
    const retry = service.chatServer!.editMessage!({ ...input, clientId: 'edit-another-window', rerunIfActive: false });
    await flush();
    finishManual.resolve();
    expect(await manual).toEqual({ ok: true });
    expect(await retry).toEqual({ ok: true, unchanged: true, revision: 2 });
    expect(stops).toEqual(source === 'same' ? [manualExecutionId] : []);
    expect(runs.map(run => run.status)).toEqual(source === 'same' ? ['stopping'] : ['running', 'running']);
  });

  it('keeps another message pending edit rerun when manual continue resumes a different source', async () => {
    arrange();
    const msgAId = '20000000-0000-4000-8000-000000000081';
    const msgBId = '20000000-0000-4000-8000-000000000082';
    let msgA = {
      id: msgAId,
      seq: '10',
      authorId: selfId,
      author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text: 'msg A' }],
      createdAt: '2026-10-03T00:00:00Z',
      deleted: false,
      threadRootId: null,
      revision: 1,
      origin: 'user',
    };
    let msgB = {
      id: msgBId,
      seq: '11',
      authorId: selfId,
      author: { kind: 'human', name: 'Me' },
      content: [{ type: 'text', text: 'msg B' }],
      createdAt: '2026-10-03T00:00:01Z',
      deleted: false,
      threadRootId: null,
      revision: 1,
      origin: 'user',
    };
    let executionsBody: Array<Record<string, unknown>> = [{
      id: '90000000-0000-4000-8000-000000000182',
      bot_id: '30000000-0000-4000-8000-000000000009',
      requester_id: selfId,
      source_message_id: msgBId,
      status: 'running',
      plan_id: null,
    }];
    let failNextPatchBAfterCommit = true;
    const continuedSources: string[] = [];
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((route, method, body) => {
      if (route === `/conversations/${roomId}/executions` && method === 'GET') {
        return { body: executionsBody };
      }
      if (route.includes('/messages?') && method === 'GET') {
        return { body: [msgA, msgB] };
      }
      if (route === `/conversations/${roomId}/messages/${msgAId}` && method === 'GET') {
        return { body: msgA };
      }
      if (route === `/conversations/${roomId}/messages/${msgBId}` && method === 'GET') {
        return { body: msgB };
      }
      if (route === `/conversations/${roomId}/messages/${msgBId}` && method === 'PATCH') {
        msgB = { ...msgB, revision: msgB.revision + 1, content: (body as { content: typeof msgB.content }).content };
        if (failNextPatchBAfterCommit) {
          failNextPatchBAfterCommit = false;
          throw new Error('REQUEST_TIMEOUT');
        }
        return { body: { id: msgBId, revision: msgB.revision } };
      }
      if (route === `/conversations/${roomId}/messages/${msgAId}/continue` && method === 'POST') {
        continuedSources.push(msgAId);
        return { body: { round: 2 } };
      }
      if (route === `/conversations/${roomId}/messages/${msgBId}/continue` && method === 'POST') {
        continuedSources.push(msgBId);
        return { body: { round: 2 } };
      }
      return base(route, method, body);
    });

    const timedOutEditB = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgBId, text: 'msg B edited', expectedRevision: 1, clientId: 'edit-msg-b-1',
    });
    expect(timedOutEditB.ok).toBe(false);
    expect(msgB.revision).toBe(2);

    executionsBody = [{
      id: '90000000-0000-4000-8000-000000000181',
      bot_id: '30000000-0000-4000-8000-000000000009',
      requester_id: selfId,
      source_message_id: msgAId,
      status: 'succeeded',
      plan_id: null,
    }];
    expect(await service.continueRound(roomId)).toEqual({ ok: true });
    expect(continuedSources).toEqual([msgAId]);

    executionsBody = [];
    const retriedEditB = await service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgBId, text: 'msg B edited', expectedRevision: 1, clientId: 'edit-msg-b-1',
    });
    expect(retriedEditB).toEqual({ ok: true, revision: 2, unchanged: true, rerun: 'restarted' });
    expect(continuedSources).toEqual([msgAId, msgBId]);
  });

  it.each([
    { scope: 'same message', editAgain: false },
    { scope: 'another message', editAgain: false },
    { scope: 'plan', editAgain: false },
    { scope: 'same message', editAgain: true },
    { scope: 'another message', editAgain: true },
    { scope: 'plan', editAgain: true },
  ])('checks for a remote run before continuing a delayed edit, scope=$scope editAgain=$editAgain', async ({ scope, editAgain }) => {
    arrange();
    const msgId = execution.source_message_id;
    const message = { id: msgId, seq: '10', authorId: selfId, revision: 1, origin: 'user',
      content: [{ type: 'text', text: 'Original' }], createdAt: '2026-10-03T00:00:00Z' };
    const route = `/conversations/${roomId}/messages/${msgId}`;
    const runs = [{ ...execution, plan_id: null as string | null }];
    const patchResponse = Promise.withResolvers<void>();
    const continued = vi.fn();
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation(async (path, method, body) => {
      if (path === route && method === 'GET') return { body: message };
      if (path === route && method === 'PATCH') {
        message.content = body.content;
        const revision = ++message.revision;
        runs[0]!.status = 'cancelled';
        if (revision === 2) await patchResponse.promise;
        return { body: { id: msgId, revision } };
      }
      if (path.endsWith('/executions')) return { body: runs };
      if (path === `${route}/continue` && method === 'POST') {
        continued();
        return { body: { round: 2 } };
      }
      return base(path, method, body);
    });
    const edit = service.chatServer!.editMessage!({ groupId: roomId, messageId: msgId,
      text: 'Edited', expectedRevision: 1, clientId: 'edit-before-first-continue' });
    await flush();
    expect(message.revision).toBe(2);
    runs.push({ ...execution, id: '40000000-0000-4000-8000-000000000099', status: 'succeeded',
      source_message_id: scope === 'another message' ? '50000000-0000-4000-8000-000000000099' : msgId,
      plan_id: scope === 'plan' ? '60000000-0000-4000-8000-000000000099' : null });
    if (editAgain) {
      const next = await service.chatServer!.editMessage!({ groupId: roomId, messageId: msgId,
        text: 'Edited again', expectedRevision: 2, clientId: 'edit-while-first-response-pending' });
      expect(next).toEqual(scope === 'same message' ? { ok: true, revision: 3 } : { ok: true, revision: 3, rerun: 'restarted' });
    }
    patchResponse.resolve();
    expect(await edit).toEqual({ ok: true, revision: 2, rerun: editAgain || scope === 'same message' ? 'skipped' : 'restarted' });
    expect(continued).toHaveBeenCalledTimes(scope === 'same message' ? 0 : 1);
  });

  it.each([
    { phase: 'patch response', changedText: false },
    { phase: 'continue backoff', changedText: false },
    { phase: 'patch response', changedText: true },
    { phase: 'continue backoff', changedText: true },
  ])('preserves a newer edit during a stale stop-only save, phase=$phase changedText=$changedText', async ({ phase, changedText }) => {
    arrange();
    const msgId = execution.source_message_id;
    const route = `/conversations/${roomId}/messages/${msgId}`;
    let message = { id: msgId, seq: '10', authorId: selfId, author: { kind: 'human', name: 'Me' }, revision: 2, origin: 'user',
      content: [{ type: 'text', text: 'Previous edit' }], createdAt: '2026-10-03T00:00:00Z' };
    const stopRead = Promise.withResolvers<void>();
    const patchResponse = Promise.withResolvers<void>();
    const base = fixture.handle.getMockImplementation()!;
    let delayRead = true;
    let posts = 0;
    fixture.handle.mockImplementation(async (path, method, body) => {
      if (path === route && method === 'GET') {
        const snapshot = message;
        if (delayRead) {
          delayRead = false;
          await stopRead.promise;
        }
        return { body: snapshot };
      }
      if (path === route && method === 'PATCH') {
        if (body.expectedRevision !== message.revision) return { status: 409, body: { error: { code: 'REVISION_CONFLICT' } } };
        message = { ...message, revision: 3, content: body.content };
        if (phase === 'patch response') await patchResponse.promise;
        return { body: { id: msgId, revision: 3 } };
      }
      if (path.endsWith('/executions')) return { body: [execution] };
      if (path === `${route}/continue` && method === 'POST') {
        posts++;
        if (phase === 'continue backoff' && posts === 1) return { status: 409, body: { error: { code: 'DISCUSSION_ACTIVE' } } };
        return { body: { round: 2 } };
      }
      return base(path, method, body);
    });
    const staleStop = service.chatServer!.editMessage!({ groupId: roomId, messageId: msgId, text: changedText ? 'Stale edit' : 'Previous edit',
      expectedRevision: changedText ? 2 : 1, clientId: 'edit-stale-stop', rerunIfActive: false });
    await flush();
    expect(delayRead).toBe(false);
    const newer = service.chatServer!.editMessage!({ groupId: roomId, messageId: msgId, text: 'New edit',
      expectedRevision: 2, clientId: 'edit-after-stale-stop' });
    await flush();
    expect(message.revision).toBe(3);
    expect(posts).toBe(phase === 'patch response' ? 0 : 1);
    stopRead.resolve();
    expect(await staleStop).toMatchObject(changedText
      ? { ok: false, errorCode: 'REVISION_CONFLICT', latestRevision: 3, latestText: 'New edit' }
      : { ok: true, unchanged: true });
    patchResponse.resolve();
    await vi.advanceTimersByTimeAsync(500);
    expect(await newer).toEqual({ ok: true, revision: 3, rerun: 'restarted' });
    expect(posts).toBe(phase === 'patch response' ? 1 : 2);
  });

  it.each([
    { sameSource: true, newEdit: false, readFails: false },
    { sameSource: true, newEdit: false, readFails: true },
    { sameSource: true, newEdit: true, readFails: false },
    { sameSource: false, newEdit: false, readFails: false },
  ])('rechecks remote executions during edit backoff, sameSource=$sameSource, newEdit=$newEdit, readFails=$readFails', async ({ sameSource, newEdit, readFails }) => {
    arrange();
    const msgId = execution.source_message_id;
    const message = { id: msgId, seq: '10', authorId: selfId, revision: 1, origin: 'user',
      content: [{ type: 'text', text: 'Original' }], createdAt: '2026-10-03T00:00:00Z' };
    const route = `/conversations/${roomId}/messages/${msgId}`;
    const runs = [{ ...execution }];
    const posts: string[] = [];
    let failNextRead = false;
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation((path, method, body) => {
      if (path === route && method === 'GET') return { body: message };
      if (path === route && method === 'PATCH') {
        message.content = body.content;
        runs[0]!.status = 'stopping';
        return { body: { id: msgId, revision: ++message.revision } };
      }
      if (path.endsWith('/executions')) {
        if (failNextRead) {
          failNextRead = false;
          return { status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE' } } };
        }
        return { body: runs };
      }
      if (path === `${route}/continue` && method === 'POST') {
        posts.push(body.operationId);
        if (posts.length === 1) return { status: 409, body: { error: { code: 'DISCUSSION_ACTIVE' } } };
        return { body: { round: 2 } };
      }
      return base(path, method, body);
    });
    const edit = (text: string, expectedRevision: number) => service.chatServer!.editMessage!({
      groupId: roomId, messageId: msgId, text, expectedRevision, clientId: `edit-backoff-remote-${expectedRevision}`,
    });
    const saved = edit('First edit', 1);
    await flush();
    expect(posts).toHaveLength(1);
    runs[0]!.status = 'cancelled';
    runs.push({ ...execution, id: '40000000-0000-4000-8000-000000000099', status: 'succeeded',
      source_message_id: sameSource ? msgId : '50000000-0000-4000-8000-000000000099' });
    if (readFails) {
      failNextRead = true;
      await vi.advanceTimersByTimeAsync(150);
      expect(failNextRead).toBe(false);
      expect(posts).toHaveLength(1);
    }
    if (newEdit) expect(await edit('Second edit', 2)).toEqual({ ok: true, revision: 3 });
    await vi.advanceTimersByTimeAsync(500);
    expect(await saved).toEqual({ ok: true, revision: 2, rerun: sameSource ? 'skipped' : 'restarted' });
    expect(posts).toEqual(sameSource ? [posts[0]] : [posts[0], posts[0]]);
  });

  it('stops a rerun acknowledged entirely during a matching stop-only lookup', async () => {
    arrange();
    const message = { id: execution.source_message_id, seq: '10', authorId: selfId, revision: 1, origin: 'user',
      content: [{ type: 'text', text: 'Original' }], createdAt: '2026-10-03T00:00:00Z' };
    const route = `/conversations/${roomId}/messages/${message.id}`;
    const patchResponse = Promise.withResolvers<void>();
    const lookupStarted = Promise.withResolvers<void>();
    const lookupResponse = Promise.withResolvers<void>();
    const newRun = { ...execution, id: '40000000-0000-4000-8000-000000000099' };
    const runs = [{ ...execution }];
    const stopped: string[] = [];
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation(async (path, method, body) => {
      if (path === route && method === 'GET') {
        if (message.revision === 2) {
          lookupStarted.resolve();
          await lookupResponse.promise;
        }
        return { body: message };
      }
      if (path === route && method === 'PATCH') {
        message.content = body.content;
        message.revision++;
        await patchResponse.promise;
        return { body: { id: message.id, revision: message.revision } };
      }
      if (path.endsWith('/executions')) return { body: runs };
      if (path === `${route}/continue`) {
        runs.push(newRun);
        return { body: { round: 2 } };
      }
      const run = runs.find(e => path.includes(`/executions/${e.id}/control`));
      if (run && body.action === 'stop') {
        stopped.push(run.id);
        run.status = 'stopping';
        return { body: {} };
      }
      return base(path, method, body);
    });
    const input = { groupId: roomId, messageId: message.id, expectedRevision: 1, text: 'Edited' };
    const edit = service.chatServer!.editMessage!({ ...input, clientId: 'edit-before-lookup' });
    await flush();
    expect(message.revision).toBe(2);
    const stop = service.chatServer!.editMessage!({ ...input, clientId: 'stop-during-lookup', rerunIfActive: false });
    await lookupStarted.promise;
    patchResponse.resolve();
    expect(await edit).toEqual({ ok: true, revision: 2, rerun: 'restarted' });
    lookupResponse.resolve();
    expect(await stop).toEqual({ ok: true, revision: 2, unchanged: true });
    expect(stopped).toEqual([newRun.id]);
    expect(newRun.status).toBe('stopping');
  });

  it.each([
    { committed: true, readFails: false },
    { committed: true, readFails: true },
    { committed: false, readFails: false },
  ])('reconciles a stop-only retry after an uncertain continue, committed=$committed, readFails=$readFails', async ({ committed, readFails }) => {
    arrange();
    const message = { id: execution.source_message_id, seq: '10', authorId: selfId,
      author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Original' }],
      createdAt: '2026-10-03T00:00:00Z', revision: 1, origin: 'user' };
    const route = `/conversations/${roomId}/messages/${message.id}`;
    const newRun = { ...execution, id: '40000000-0000-4000-8000-000000000099' };
    const runs = [execution];
    const stopped: string[] = [];
    let posts = 0;
    let failNextRead = false;
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation(async (path, method, body) => {
      if (path === route && method === 'GET') return { body: message };
      if (path === route && method === 'PATCH') {
        message.content = body.content;
        return { body: { id: message.id, revision: ++message.revision } };
      }
      if (path === `${route}/continue`) {
        posts++;
        if (committed) runs.push(newRun);
        throw new Error('ECONNRESET');
      }
      if (path.endsWith('/executions')) {
        if (failNextRead) {
          failNextRead = false;
          return { status: 503, body: { error: { code: 'SERVICE_UNAVAILABLE' } } };
        }
        return { body: runs };
      }
      const target = runs.find(run => path.includes(`/executions/${run.id}/control`));
      if (target && body.action === 'stop') {
        stopped.push(target.id);
        return { body: {} };
      }
      return base(path, method, body);
    });
    const input = { groupId: roomId, messageId: message.id, text: 'Edited', expectedRevision: 1 };
    const edit = service.chatServer!.editMessage!({ ...input, clientId: 'edit-uncertain-continue' });
    await flush();
    expect(posts).toBe(1);
    const stop = () => service.chatServer!.editMessage!({ ...input, clientId: 'edit-uncertain-stop', rerunIfActive: false });
    if (readFails) {
      failNextRead = true;
      expect((await stop()).ok).toBe(false);
    }
    expect(await stop()).toEqual({ ok: true, unchanged: true, revision: 2 });
    expect(stopped).toEqual(committed ? [newRun.id] : []);
    await vi.advanceTimersByTimeAsync(500);
    expect(await edit).toEqual({ ok: true, revision: 2, rerun: 'skipped' });
    expect(posts).toBe(1);
  });

  it.each(['message.updated', 'message.deleted'])('stops an already sent edit continuation after remote %s', async type => {
    arrange();
    const message = { id: execution.source_message_id, seq: '10', authorId: selfId,
      author: { kind: 'human', name: 'Me' }, content: [{ type: 'text', text: 'Original draft' }],
      createdAt: '2026-10-03T00:00:00Z', revision: 1, deleted: false, origin: 'user' };
    const route = `/conversations/${roomId}/messages/${message.id}`;
    const posted = Promise.withResolvers<void>();
    const allowContinue = Promise.withResolvers<void>();
    const events: string[] = [];
    let status = 'running';
    const base = fixture.handle.getMockImplementation()!;
    fixture.handle.mockImplementation(async (path, method, body) => {
      if (path === route && method === 'GET') return { body: message };
      if (path === route && method === 'PATCH') {
        message.content = body.content;
        status = 'cancelled';
        return { body: { id: message.id, revision: ++message.revision } };
      }
      if (path === `${route}/continue` && method === 'POST') {
        posted.resolve();
        await allowContinue.promise;
        events.push('continued');
        status = 'running';
        return { body: { round: 2 } };
      }
      if (path.endsWith('/executions')) return { body: [{ ...execution, requester_id: selfId, status }] };
      if (path.includes(`/executions/${execution.id}/control`) && body.action === 'stop') {
        events.push('stopped');
        status = 'stopping';
        return { body: {} };
      }
      return base(path, method, body);
    });
    expect((await service.getGroup(roomId)).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = fixture.sockets.at(-1)!;
    Object.defineProperty(socket, 'readyState', { value: 1 });
    socket.emit('open');
    await flush();

    const edit = service.chatServer!.editMessage!({ groupId: roomId, messageId: message.id,
      text: 'Edited draft', expectedRevision: 1, clientId: 'edit-continue-before-remote-change' });
    await posted.promise;
    message.revision++;
    message.deleted = type === 'message.deleted';
    socket.emit('message', JSON.stringify({ type: 'changes', scope: `conversation:${roomId}`, cursor: '11',
      changes: [{ type, entityId: message.id, data: { message } }] }));
    await flush();
    const stop = service.stopRound(roomId);
    await flush();
    allowContinue.resolve();
    expect((await edit).ok).toBe(true);
    expect(await stop).toEqual({ ok: true });
    expect(events).toEqual(['continued', 'stopped']);
    expect(status).toBe('stopping');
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

});
