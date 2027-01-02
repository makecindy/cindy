import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRemoteText } from '@cindy/device-link';
import { i18n } from '@/i18n';
import { botGroupNewMessageCount, chatGroupMentionRoster, interleaveBotGroupWork } from '@cindy/maker-shared/botGroupPresentation';
import { ambiguousBotGroupMentionLabels, resolveBotGroupMentions } from '@cindy/maker-shared/botGroupMentions';
import { createChatHistory, type ChatHistoryState } from '@cindy/maker-shared/chat-history';
import { CHAT_LOAD_MAX_BACKFILL_PAGES, CHAT_REACTORS_PAGE_LIMIT, chatGroupView, chatRateLimitDeadline, chatRoomRow, chatReadAt, createChatServerClient, resolveChatRowPreview, type ChatMessage, type ChatPage, type ChatRoom, type ChatSnapshot } from '@/chat/chatServerClient';
import type { ChatHistory } from '@cindy/maker-shared/chat-history';
import { buildBotGroupCapabilityNotice, botGroupQuoteFromMessage, resolveBotGroupQuote, buildBotGroupQuoteCard, buildBotGroupTaskCard, botGroupProcessCard } from '@cindy/maker-shared/botGroupChat';
import { orderedBotGroups } from '@/session/botGroupRemote';
import { createChatInviteShares } from '@/chat/chatInviteShare';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const room = (n = 1, state = 'joined'): ChatRoom => ({ id: id(n), name: 'Discussion', kind: 'group', state, archived: false,
  revision: 1, created_at: '2026-10-01', updated_at: '2026-10-09', response_mode: 'all', speaking_mode: 'auto' });
const message = (n: number): ChatMessage => ({ id: id(n), seq: String(9007199254740992n + BigInt(n)), authorId: id(10),
  author: { kind: 'human', name: 'Other member' }, createdAt: '2026-10-09', deleted: false, threadRootId: null,
  content: [{ type: 'text', text: String(n) }] });
const snapshot = (): ChatSnapshot => ({ room: room(), cursor: '9007199254741099', messages: [], members: [
  { id: id(10), kind: 'human', name: 'Other member', state: 'joined', ownerActorId: id(10), ownerName: '', avatar: null, role: 'member' },
] });

describe('mobile invitation share transport', () => {
  const token = 'A'.repeat(43), shareId = 'b'.repeat(32), base = 'https://share.example.invalid';
  const response = () => ({ schemaVersion: 1, kind: 'chat-invite', includeAttribution: true,
    shareId, url: `${base}/chat-invite/${shareId}` });
  function fixture(region: 'cn' | 'global' = 'global', realm: 'cn' | 'global' = region) {
    const state = { current: true, base };
    const apiFetch = vi.fn().mockResolvedValue(response());
    const shares = createChatInviteShares({ baseUrl: () => state.base, region, realm, current: () => state.current, apiFetch });
    return { state, apiFetch, shares };
  }
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  it.each(['cn', 'global'] as const)('publishes a %s web link using the captured account realm', async region => {
    const realm = region === 'cn' ? 'global' : 'cn';
    const { shares, apiFetch } = fixture(region, realm);
    expect(await shares.create(id(1), token, id(10))).toBe(response().url);
    expect(apiFetch).toHaveBeenCalledExactlyOnceWith('/api/shares', expect.objectContaining({
      baseUrl: base, method: 'POST', cache: 'no-store', redirect: 'error', timeoutMs: 20_000,
      body: { kind: 'chat-invite', reference: id(1), token, actorId: id(10), region, authRealm: realm,
        lang: region === 'cn' ? 'zh-CN' : 'en', includeAttribution: true },
    }));
  });
  it.each([
    { url: `https://another.example.invalid/chat-invite/${shareId}` },
    { url: `cindy://chat-invite/${token}` }, { shareId: token },
    { schemaVersion: 2 }, { includeAttribution: false }, { kind: 'other' },
  ])('rejects a malformed or foreign share response: %j', async invalid => {
    const { shares, apiFetch } = fixture(); apiFetch.mockResolvedValue({ ...response(), ...invalid });
    await expect(shares.create(id(1), token, id(10))).rejects.toThrow('CHAT_RESPONSE_INVALID');
  });
  it.each(['http://share.example.invalid', 'https://user:password@share.example.invalid',
    `${base}/other`, `${base}/?query=1`, `${base}/#fragment`])('refuses an invalid configured origin before transport: %s', async configured => {
    const { shares, apiFetch, state } = fixture(); state.base = configured;
    await expect(shares.create(id(1), token, id(10))).rejects.toThrow('CHAT_ENDPOINT_UNAVAILABLE');
    expect(apiFetch).not.toHaveBeenCalled();
  });
  it('rejects late share results and prevents old-account authentication retries', async () => {
    const { shares, apiFetch, state } = fixture();
    let complete!: (value: unknown) => void;
    apiFetch.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const pending = shares.create(id(1), token, id(10)); state.current = false;
    complete(response()); await expect(pending).rejects.toThrow('OWNER_CHANGED');
    expect(() => apiFetch.mock.calls[0][1].assertCurrent()).toThrow('OWNER_CHANGED');
    await expect(shares.create(id(1), token, id(10))).rejects.toThrow('OWNER_CHANGED');
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
  it('resolves an opaque id only at the captured configured origin without account credentials', async () => {
    const { shares, apiFetch } = fixture();
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ token }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    expect(await shares.resolve(shareId)).toBe(token);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${base}/api/chat-invites/${shareId}/token`, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal),
    });
    expect(apiFetch).not.toHaveBeenCalled();
  });
  it('bounds revocation projection retries without undoing a successful Chat Server revocation', async () => {
    const { shares, apiFetch, state } = fixture(); apiFetch.mockRejectedValue(new Error('offline'));
    await expect(shares.revoked(shareId)).resolves.toBeUndefined();
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(apiFetch.mock.calls[0]).toEqual([`/api/chat-invites/${shareId}/revoked`, expect.objectContaining({ body: { authRealm: 'global' } })]);
    apiFetch.mockClear(); state.current = false;
    await shares.revoked(shareId); expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe('direct group plans', () => {
  const plan = () => ({ id: id(40), revision: 3, source_message_id: id(20), request_text: 'Build it',
    organizer_id: id(12), creator_id: id(10), status: 'proposed', current_step: null,
    steps: [{ position: 0, botId: id(12), botName: 'Builder', task: 'Build', status: 'pending' },
      { position: 1, botId: id(13), botName: 'Reviewer', task: 'Review', status: 'pending' }],
    kind: 'work', created_at: '2026-10-09', updated_at: '2026-10-09' });
  const card = () => ({ ...message(21), content: [{ type: 'card', namespace: 'cindy.plan', schemaRevision: 1,
    data: { planId: id(40) }, fallback: '1. Builder: Build 2. Reviewer: Review' }] });
  function fixture() {
    const state = { plan: plan(), snapshot: { ...snapshot(), members: [...snapshot().members, ...[12, 13].map(n => ({ ...snapshot().members[0]!, id: id(n), kind: 'bot' as const }))] } };
    const request = vi.fn(async (path: string, method = 'GET') => {
      if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
      if (path.endsWith('/snapshot')) return state.snapshot;
      if (path.includes('/messages?')) return [card()];
      if (path.includes('/plans') && method === 'GET') return [state.plan];
      if (method === 'POST') return { ok: true };
      return [];
    });
    return { state, request, client: createChatServerClient(request as any) };
  }
  it('projects the card and refreshes cancellation without a new message', async () => {
    const { client, state } = fixture();
    const first = chatGroupView(await client.load(id(1)), id(10));
    expect(first.messages[0]).toMatchObject({ kind: 'plan', planId: id(40), authorKind: 'user' });
    expect(first.plans[0]).toMatchObject({ status: 'proposed', canManage: true, workDir: null, steps: [{ task: 'Build' }, { task: 'Review' }] });
    expect(first.openPlan).toMatchObject({ id: id(40), status: 'proposed' });
    state.plan = { ...state.plan, status: 'dismissed', revision: 4 };
    const reopened = chatGroupView(await client.load(id(1)), id(10));
    expect(reopened.plans[0].status).toBe('dismissed');
    expect(reopened.openPlan).toBeNull();
  });
  it('refuses to end another creator?s plan through an admin companion', async () => {
    const { client, state, request } = fixture();
    state.plan = { ...state.plan, status: 'waiting', creator_id: id(99) };
    state.snapshot.members.push({ ...state.snapshot.members[0], id: id(12), kind: 'bot', role: 'admin', ownerActorId: id(10) });
    const page = await client.load(id(1));
    expect(chatGroupView(page, id(10)).plans[0].canManage).toBe(true);
    const controller = new AbortController();
    await expect(client.actPlan(id(1), page.plans![0], { action: 'dismiss' }, 'operation-plan-dismiss', () => true, controller.signal)).rejects.toThrow('ROLE_REQUIRED');
    expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false);
  });
  it('refuses another member’s plan and rejects a lost manager role before writing', async () => {
    const { client, state, request } = fixture();
    state.plan.creator_id = id(99);
    const page = await client.load(id(1));
    expect(chatGroupView(page, id(10)).plans[0].canManage).toBe(false);
    state.snapshot = { ...state.snapshot, members: state.snapshot.members.map(member => ({ ...member, role: 'admin' })) };
    const manageable = await client.load(id(1));
    expect(chatGroupView(manageable, id(10)).plans[0].canManage).toBe(true);
    state.snapshot = snapshot();
    await expect(client.actPlan(id(1), manageable.plans![0], { action: 'start' }, 'operation-plan-start')).rejects.toThrow('ROLE_REQUIRED');
    expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false);
  });
  it.each([
    ['start', 'proposed', 'pending'], ['dismiss', 'proposed', 'pending'],
    ['continue', 'waiting', 'done'], ['retry', 'waiting', 'failed'],
  ])('submits %s with revision protection and preserves a server conflict', async (action, status, stepStatus) => {
    const { client, state, request } = fixture();
    Object.assign(state.plan, { status, current_step: status === 'waiting' ? 0 : null });
    state.plan.steps[0].status = stepStatus;
    const page = await client.load(id(1));
    const original = request.getMockImplementation()!;
    request.mockImplementation((path, method) => method === 'POST'
      ? Promise.reject(Object.assign(new Error('REVISION_CONFLICT'), { status: 409 })) : original(path, method));
    await expect(client.actPlan(id(1), page.plans![0], { action: action as any }, 'operation-plan-conflict')).rejects.toThrow('REVISION_CONFLICT');
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(1)}/plans/${id(40)}`, 'POST',
      { operationId: 'operation-plan-conflict', expectedRevision: 3, action }, undefined, undefined);
  });
  it('keeps unsupported plan cards distinct from own messages without hiding access errors', async () => {
    const { client, request } = fixture();
    const original = request.getMockImplementation()!;
    request.mockImplementation((path, method) => path.includes('/plans')
      ? Promise.reject(Object.assign(new Error('NOT_FOUND'), { status: 404, code: 'NOT_FOUND' })) : original(path, method));
    const view = chatGroupView(await client.load(id(1)), id(10));
    expect(view.messages[0]).toMatchObject({ kind: 'plan', planId: id(40), content: '1. Builder: Build 2. Reviewer: Review' });
    expect(view.plans).toEqual([]);
    request.mockImplementation((path, method) => path.includes('/plans')
      ? Promise.reject(Object.assign(new Error('FORBIDDEN'), { status: 403 })) : original(path, method));
    await expect(client.load(id(1))).rejects.toThrow('FORBIDDEN');
  });
  it('reads historical plans for cards newly loaded by pagination', async () => {
    const { client, state, request } = fixture();
    const first = await client.load(id(1));
    const original = request.getMockImplementation()!;
    const older = { ...card(), id: id(19), seq: '19', content: [{ ...card().content[0], data: { planId: id(41) } }] };
    request.mockImplementation((path, method) => path.includes('/messages?') ? Promise.resolve([older]) : original(path, method));
    state.plan = { ...state.plan, id: id(41), status: 'done' };
    const next = await client.older(id(1), { ...first, before: '21' });
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}/plans?ids=${id(40)},${id(41)}`);
    expect(chatGroupView(next, id(10)).plans[0]).toMatchObject({ id: id(41), status: 'done' });
  });
  it('projects future-skip support and sends only a pending position while the current bot runs', async () => {
    const { client, state, request } = fixture();
    Object.assign(state.plan, { kind: 'talk', status: 'running', current_step: 0, supportsPendingSkip: true,
      activeExecution: { id: id(50), status: 'running' } });
    state.plan.steps[0].status = 'running';
    state.plan.steps.push({ ...state.plan.steps[0], position: 1, status: 'pending' });
    const page = await client.load(id(1));
    expect(chatGroupView(page, id(10)).plans[0].supportsPendingSkip).toBe(true);
    await client.actPlan(id(1), page.plans![0], { action: 'skip', position: 1 }, 'future-skip');
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(1)}/plans/${id(40)}`, 'POST',
      { action: 'skip', position: 1, expectedRevision: 3, operationId: 'future-skip' }, undefined, undefined);
    await expect(client.actPlan(id(1), { ...page.plans![0], supportsPendingSkip: undefined },
      { action: 'skip', position: 1 }, 'old-server')).rejects.toThrow('PLAN_CLOSED');
  });
  it('projects live Cindy requester names from members rather than companion ownership', async () => {
    const { client } = fixture();
    const page = await client.load(id(1));
    page.snapshot.members = page.snapshot.members.filter(member => member.id !== id(12));
    page.snapshot.members.push({ ...page.snapshot.members[0]!, id: id(12), kind: 'bot', name: 'Cindy', assistant: true });
    const requester = page.snapshot.members.find(member => member.id === id(10))!;
    requester.name = 'Ann'; requester.displayName = 'Ann'; requester.nickname = null;
    page.executions = [{ id: id(50), bot_id: id(12), requester_id: id(10), source_message_id: id(20), threadRootId: null, epoch: 1, status: 'running' }];
    expect(chatGroupView(page, id(10)).round.speakers[0]).toMatchObject({ requesterName: 'Ann', isSelfRequested: true });
    page.snapshot.members.at(-1)!.assistant = false;
    expect(chatGroupView(page, id(10)).round.speakers[0]).not.toHaveProperty('requesterName');
  });

  it('shows the group Cindy with Cindy artwork whatever avatar the server sends', () => {
    const base = snapshot();
    const human = base.members[0]!;
    const members = chatGroupView({ snapshot: { ...base, members: [human,
      { ...human, id: id(12), kind: 'bot', name: 'Cindy', ownerActorId: '', assistant: true, avatar: null },
      { ...human, id: id(13), kind: 'bot', name: 'Cindy', ownerActorId: '', assistant: true, groupAvatar: 'https://images.example.invalid/a.png' },
      { ...human, id: id(14), kind: 'bot', name: 'Cindy', avatar: 'https://images.example.invalid/b.png' },
    ] }, messages: [], before: null }, id(10)).members;
    expect(members.filter(member => member.assistant).map(member => [member.avatar, member.avatarUrl]))
      .toEqual([['cindy://avatar/preset/cindy', null], ['cindy://avatar/preset/cindy', null]]);
    expect(members.find(member => member.botId === id(14))).toMatchObject({ avatar: '', avatarUrl: 'https://images.example.invalid/b.png' });
  });

  it('projects the exact queued attempt and sends it with the displayed revision', async () => {
    const { client, state, request } = fixture();
    Object.assign(state.plan, { kind: 'talk', status: 'running', current_step: 0,
      activeExecution: { id: id(50), status: 'queued' } });
    state.plan.steps[0].status = 'running';
    const page = await client.load(id(1));
    expect(chatGroupView(page, id(10)).plans[0].steps[0]).toMatchObject({ executionId: id(50), executionStatus: 'queued' });
    await client.actPlan(id(1), page.plans![0], { action: 'skip', position: 0, executionId: id(50) }, 'skip');
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(1)}/plans/${id(40)}`, 'POST',
      { action: 'skip', position: 0, executionId: id(50), expectedRevision: 3, operationId: 'skip' }, undefined, undefined);
    await expect(client.actPlan(id(1), { ...page.plans![0], activeExecution: { id: id(50), status: 'running' } },
      { action: 'skip', position: 0, executionId: id(50) }, 'claimed')).rejects.toThrow('TURN_ALREADY_STARTED');
    await expect(client.actPlan(id(1), { ...page.plans![0], kind: 'work' },
      { action: 'skip', position: 0, executionId: id(50) }, 'work')).rejects.toThrow('PLAN_CLOSED');
    expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1);
  });
  it('reassigns only eligible work steps and refuses talk-plan edits', async () => {
    const { client, state, request } = fixture();
    Object.assign(state.plan, { status: 'waiting', current_step: 0 });
    state.plan.steps[0].status = 'failed';
    state.snapshot.members.push({ ...state.snapshot.members[0], id: id(14), kind: 'bot' });
    const page = await client.load(id(1));
    await client.actPlan(id(1), page.plans![0], { action: 'reassign', position: 0, botId: id(14) }, 'reassign');
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(1)}/plans/${id(40)}`, 'POST',
      { action: 'reassign', position: 0, botId: id(14), expectedRevision: 3, operationId: 'reassign' }, undefined, undefined);
    await expect(client.actPlan(id(1), { ...page.plans![0], kind: 'talk' }, { action: 'remove', position: 0 }, 'remove')).rejects.toThrow('PLAN_CLOSED');
    expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1);
  });
});

describe('group list activity', () => {
  it('never fetches missing plans for failed executions in rosterActivity', async () => {
    const value = { ...snapshot(), messages: [{ ...message(1), createdAt: '2026-10-10T00:00:00Z' }] };
    const executions = [
      { status: 'failed', plan_id: id(40), mask_owner_id: id(12), updated_at: '2026-10-09T00:00:00Z' },
      { status: 'failed', plan_id: id(41), updated_at: 'invalid' },
      { status: 'failed', plan_id: id(42), updated_at: value.messages[0]!.createdAt },
    ];
    const request = vi.fn().mockImplementation(async (path: string) => path.endsWith('/executions') ? executions : []);
    const client = createChatServerClient(request);
    expect(await client.rosterActivity(id(1), value)).toEqual({ phase: 'idle' });
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/conversations/${id(1)}/executions`, `/conversations/${id(1)}/plans`,
    ]);
  });

  it('keeps failed executions idle in roster activity while surfacing waiting plans', async () => {
    const failed = { id: id(50), epoch: 1, status: 'failed', requester_id: id(11), plan_id: id(40), updated_at: '2026-10-10T00:00:00Z' };
    let planStatus = 'stopped';
    let executions = [failed];
    const request = vi.fn().mockImplementation(async (path: string) => path.endsWith('/executions') ? executions
      : planStatus === 'waiting' ? [{ id: id(40), status: planStatus }] : []);
    const client = createChatServerClient(request, undefined, undefined, undefined, { known: { id: id(11), at: 0, capabilities: {} } });
    expect(await client.rosterActivity(id(1), snapshot())).toEqual({ phase: 'idle' });
    executions = [failed, { ...failed, plan_id: id(41) }];
    expect(await client.rosterActivity(id(1), snapshot())).toEqual({ phase: 'idle' });
    planStatus = 'waiting';
    expect(await client.rosterActivity(id(1), snapshot())).toEqual({ phase: 'needs-interaction' });
  });

  it('ignores peer needs_input and peer waiting plans while surfacing own needs_input', async () => {
    const baseSnapshot = {
      ...snapshot(),
      members: [
        { id: id(11), kind: 'human' as const, name: 'Me', state: 'joined' as const, role: 'member' as const, ownerActorId: id(11), ownerName: 'Me', avatar: null },
        { id: id(21), kind: 'bot' as const, name: 'MyBot', state: 'joined' as const, role: 'member' as const, ownerActorId: id(11), ownerName: 'Me', avatar: null },
        { id: id(22), kind: 'bot' as const, name: 'PeerBot', state: 'joined' as const, role: 'member' as const, ownerActorId: id(12), ownerName: 'Peer', avatar: null },
      ],
    };
    const peerOnly = vi.fn().mockImplementation(async (path: string) => path.endsWith('/executions')
      ? [{ status: 'needs_input', bot_id: id(22), requester_id: id(12) }]
      : [{ id: id(40), status: 'waiting', creator_id: id(12) }]);
    const clientA = createChatServerClient(peerOnly, undefined, undefined, undefined, { known: { id: id(11), at: 0, capabilities: {} } });
    expect(await clientA.rosterActivity(baseSnapshot.room.id, baseSnapshot)).toEqual({ phase: 'idle' });

    const ownInput = vi.fn().mockImplementation(async (path: string) => path.endsWith('/executions')
      ? [{ status: 'needs_input', bot_id: id(22), requester_id: id(11) }]
      : []);
    const clientB = createChatServerClient(ownInput, undefined, undefined, undefined, { known: { id: id(11), at: 0, capabilities: {} } });
    expect(await clientB.rosterActivity(baseSnapshot.room.id, baseSnapshot)).toEqual({ phase: 'needs-interaction' });
  });

  it('excludes mentionReadIds from mobile chatUnread mentioned flags', () => {
    const peerMention = { ...message(30), authorId: id(12), mentions: [id(11)] };
    const readSnapshot = {
      ...snapshot(),
      messages: [peerMention],
      reads: [{ thread_key: 'main', read_seq: '0' }],
      mentionReadIds: [peerMention.id],
    };
    expect(chatRoomRow(readSnapshot.room, readSnapshot, id(11)).chatUnread).toEqual({
      count: 1, mentioned: false, threadCount: 0, threadMentioned: false,
    });
  });

  it('propagates effective notificationMode on group rows from room default and main read state', () => {
    const base = snapshot();
    expect(chatRoomRow(base.room, { ...base, reads: [{ thread_key: 'main', read_seq: '0' }] }, id(11)).notificationMode).toBe('all');
    expect(chatRoomRow(
      { ...base.room, default_notification_scope: 'mentions' },
      { ...base, room: { ...base.room, default_notification_scope: 'mentions' }, reads: [{ thread_key: 'main', read_seq: '0', notification_scope: null }] },
      id(11),
    ).notificationMode).toBe('mentions');
    expect(chatRoomRow(
      base.room,
      { ...base, reads: [{ thread_key: 'main', read_seq: '0', muted: true }] },
      id(11),
    ).notificationMode).toBe('none');
  });

  it('keeps in-progress executions idle outside the group while surfacing needs_input and tolerating an older server', async () => {
    const request = vi.fn().mockResolvedValueOnce([{ status: 'running' }]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ status: 'needs_input' }]).mockResolvedValueOnce([])
      .mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 })).mockResolvedValueOnce([]);
    const client = createChatServerClient(request);
    const value = snapshot();
    expect(await client.rosterActivity(value.room.id, value)).toEqual({ phase: 'idle' });
    const awaiting = await client.rosterActivity(value.room.id, value);
    expect(chatRoomRow(value.room, value, undefined, awaiting).item.display.teammateActivity)
      .toEqual({ phase: 'needs-interaction' });
    expect(await client.rosterActivity(value.room.id, value)).toBeUndefined();
    expect(request.mock.calls.every(([path]) => /\/(executions|plans)$/.test(path))).toBe(true);
  });

  it.each([
    { label: 'peer-requested Cindy', execution: { status: 'running', bot_id: id(20), requester_id: id(12) } },
    { label: 'self-requested Cindy', execution: { status: 'running', bot_id: id(20), requester_id: id(11) } },
    { label: 'peer companion', execution: { status: 'running', bot_id: id(22), requester_id: id(11) } },
    { label: 'own companion requested by peer', execution: { status: 'running', bot_id: id(21), requester_id: id(12) } },
  ])('reports idle roster activity for $label', async ({ execution }) => {
    const request = vi.fn().mockImplementation(async (path: string) => path.endsWith('/executions') ? [execution] : []);
    const client = createChatServerClient(request);
    const value: ChatSnapshot = {
      ...snapshot(),
      members: [
        { id: id(11), kind: 'human', name: 'Self', state: 'joined', ownerActorId: id(11), ownerName: 'Self', avatar: null, role: 'owner' },
        { id: id(12), kind: 'human', name: 'Peer', state: 'joined', ownerActorId: id(12), ownerName: 'Peer', avatar: null, role: 'member' },
        { id: id(20), kind: 'bot', assistant: true, name: 'Cindy', state: 'joined', ownerActorId: '', ownerName: '', avatar: null, role: 'member' },
        { id: id(21), kind: 'bot', name: 'MyBot', state: 'joined', ownerActorId: id(11), ownerName: 'Self', avatar: null, role: 'member' },
        { id: id(22), kind: 'bot', name: 'PeerBot', state: 'joined', ownerActorId: id(12), ownerName: 'Peer', avatar: null, role: 'member' },
      ],
    };
    expect(await client.rosterActivity(value.room.id, value)).toEqual({ phase: 'idle' });
  });

  it.each([[id(11), true], [id(12), false]] as const)('keeps a request waiting for %s to choose a computer out of group activity', async (requester, own) => {
    const source: ChatMessage = { ...message(30), authorId: requester, content: [{ type: 'text', text: 'Weekly report' }] };
    const notice = (n: number, reason: 'unbound' | 'offline'): ChatMessage => ({ ...message(n), authorId: id(20), author: { kind: 'bot', name: 'Cindy' },
      origin: 'bot', content: [{ type: 'card', namespace: 'cindy.group-assistant', schemaRevision: 1, fallback: 'notice',
        data: { type: 'executor_unavailable', reason, requesterId: requester, sourceMessageId: source.id } }] });
    const value: ChatSnapshot = { ...snapshot(), assistantComputers: [{ id: 'mac', name: 'Mac' }], messages: [source, notice(31, 'unbound'), notice(32, 'offline')], members: [
      { id: id(11), kind: 'human', name: 'Self', state: 'joined', ownerActorId: id(11), ownerName: 'Self', avatar: null, role: 'owner' },
      { id: id(12), kind: 'human', name: 'Peer', state: 'joined', ownerActorId: id(12), ownerName: 'Peer', avatar: null, role: 'member' },
      { id: id(20), kind: 'bot', assistant: true, name: 'Cindy', state: 'joined', ownerActorId: '', ownerName: '', avatar: null, role: 'member' },
    ] };
    const executions = [{ id: id(50), bot_id: id(20), requester_id: requester, source_message_id: source.id, epoch: 1, status: 'needs_input' }];
    const view = chatGroupView({ snapshot: value, messages: value.messages, before: null, executions }, id(11), [], 'group');
    expect(view.round).toMatchObject({ status: 'idle', speakers: [], othersActive: false });
    expect(view.messages.map(m => m.id)).toEqual(own ? [source.id, id(32)] : [source.id]);
    expect(view.assistantDeviceWaits).toEqual(own ? [{ executionId: id(50), sourceMessageId: source.id, requestText: 'Weekly report' }] : undefined);
    if (!own) expect(await createChatServerClient(vi.fn().mockImplementation(async (path: string) => path.endsWith('/executions') ? executions : []))
      .rosterActivity(value.room.id, value)).toEqual({ phase: 'idle' });
  });

  it('never fetches historical failure sources or emits error phase in rosterActivity', async () => {
    const source = message(41);
    const request = vi.fn().mockImplementation(async (path: string) => {
      if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
      if (path.endsWith('/executions')) return [
        { id: id(51), epoch: 1, requester_id: id(11), bot_id: id(21), source_message_id: source.id, status: 'failed', updated_at: '2026-10-10T00:05:00Z' },
      ];
      return [];
    });
    const client = createChatServerClient(request);
    await client.me();
    expect(await client.rosterActivity(id(1), snapshot())).toEqual({ phase: 'idle' });
    expect(request.mock.calls.some(([path]) => path.includes('/messages/'))).toBe(false);
  });

  it.each([
    { bound: null, choice: true, code: 'GROUP_ASSISTANT_DEVICE_REQUIRED' },
    { bound: 'mac', choice: false, code: 'GROUP_ASSISTANT_UNAVAILABLE' },
  ] as const)('resolves a notice without reason from the room binding (bound=$bound)', ({ bound, choice, code }) => {
    const source: ChatMessage = { ...message(40), authorId: id(11), content: [{ type: 'text', text: 'Weekly report' }] };
    const notice: ChatMessage = { ...message(41), authorId: id(20), author: { kind: 'bot', name: 'Cindy' }, origin: 'bot',
      content: [{ type: 'card', namespace: 'cindy.group-assistant', schemaRevision: 1, fallback: 'notice',
        data: { type: 'executor_unavailable', requesterId: id(11), sourceMessageId: source.id } }] };
    const value: ChatSnapshot = { ...snapshot(), room: { ...snapshot().room, assistant_device_id: bound },
      assistantComputers: [{ id: 'mac', name: 'Mac' }], messages: [source, notice], members: [
        { id: id(11), kind: 'human', name: 'Self', state: 'joined', ownerActorId: id(11), ownerName: 'Self', avatar: null, role: 'owner' },
        { id: id(20), kind: 'bot', assistant: true, name: 'Cindy', state: 'joined', ownerActorId: '', ownerName: '', avatar: null, role: 'member' },
      ] };
    const view = chatGroupView({ snapshot: value, messages: value.messages, before: null }, id(11), [], 'group');
    const shown = view.messages.find(m => m.id === id(41));
    expect(shown).toMatchObject({ capabilityNoticeCode: code });
    expect(shown?.canChooseAssistantDevice).toBe(choice ? true : undefined);
  });

  it('places a newly created empty group ahead of an older main chat, and never moves a group for a topic reply', () => {
    const old = chatRoomRow(room(1), { ...snapshot(), messages: [{ ...message(20), createdAt: '2026-10-10T12:00:00Z' }] });
    const fresh = chatRoomRow({ ...room(2), created_at: '2026-10-11T12:00:00Z' }, { ...snapshot(), messages: [] });
    const topic = chatRoomRow(room(3), { ...snapshot(), messages: [message(19), { ...message(21), threadRootId: id(19), createdAt: '2026-10-12T12:00:00Z' }] });
    expect(orderedBotGroups([old, fresh, topic], '', 'zh-CN').map(row => row.item.ref.id)).toEqual([id(2), id(1), id(3)]);
  });

  it('carries an HTTPS group picture to the list row and the group view, and ignores other values', () => {
    const picture = 'https://cdn.example.invalid/group.png';
    const pictured = { ...room(), avatar: picture };
    expect(chatRoomRow(pictured, { ...snapshot(), room: pictured }).item.display.avatar).toEqual({ kind: 'image', value: picture, fallbackText: 'D' });
    expect(chatGroupView({ snapshot: { ...snapshot(), room: pictured }, messages: [], before: null }, id(10)).avatarUrl).toBe(picture);
    for (const other of [{ ...room(), avatar: 'http://cdn.example.invalid/group.png' }, { ...room(), avatar: null }, { ...room(), kind: 'direct', avatar: picture }]) {
      expect(chatRoomRow(other, { ...snapshot(), room: other }).item.display.avatar).toBeUndefined();
      expect(chatGroupView({ snapshot: { ...snapshot(), room: other }, messages: [], before: null }, id(10))).not.toHaveProperty('avatarUrl');
    }
  });

  it('orders a new empty group by creation, without inventing a creation message or bumping on edits', () => {
    const empty = { ...room(), created_at: '2026-10-10T12:00:00Z', updated_at: '2026-10-20T12:00:00Z' };
    const row = chatRoomRow(empty, { ...snapshot(), room: empty });
    expect(row.item.display.timestamp).toBe(Date.parse(empty.created_at));
    expect(row.item.display.preview).toBe('');
    expect(chatRoomRow(empty).item.display.timestamp).toBe(Date.parse(empty.created_at));
  });

  it('quotes the newest main-chat message with its speaker, skipping topic replies and deleted messages in any order', () => {
    const main = { ...message(20), createdAt: '2026-10-10T12:00:00Z' };
    const topic = { ...message(21), authorId: id(30), author: { kind: 'bot' as const, name: 'Abu' }, threadRootId: main.id,
      createdAt: '2026-10-11T12:00:00Z', content: [{ type: 'text', text: "Bobo hasn't answered about the Firebase setup yet" }] };
    const deleted = { ...message(22), deleted: true, createdAt: '2026-10-12T12:00:00Z' };
    const row = chatRoomRow(room(), { ...snapshot(), messages: [topic, deleted, main] }, id(11));
    expect(row.item.display.timestamp).toBe(Date.parse(main.createdAt));
    expect(resolveChatRowPreview(row, 'en')).toBe('Other member: 20');
    expect(resolveChatRowPreview(row, 'zh-CN')).toBe('Other member：20');
    const own = chatRoomRow(room(), { ...snapshot(), messages: [{ ...main, authorId: id(11) }] }, id(11));
    expect(resolveChatRowPreview(own, 'zh-CN')).toBe('你：20');
  });

  it('finds the last main-chat message behind a page of joins and caches the result', async () => {
    const main = { ...message(20), createdAt: '2026-10-10T12:00:00Z' };
    const topic = { ...message(21), threadRootId: main.id, createdAt: '2026-10-11T12:00:00Z' };
    const joins = Array.from({ length: 20 }, (_, i) => ({ ...message(41 - i), origin: 'system' as const }));
    const request = vi.fn().mockImplementation(async (path: string) => {
      if (path.endsWith('/messages?limit=20')) return joins;
      if (path.endsWith('/messages?limit=20&before=9007199254741014')) return [main];
      return [];
    });
    const client = createChatServerClient(request);
    const busy = { ...snapshot(), messages: [topic] };
    const reads = () => request.mock.calls.filter(([path]) => String(path).includes('/messages?')).map(([path]) => path);
    const mainChat = await client.rowMainChat(id(1), busy);
    await client.rowMainChat(id(1), busy);
    expect(reads()).toEqual([
      `/conversations/${id(1)}/messages?limit=20`,
      `/conversations/${id(1)}/messages?limit=20&before=9007199254741014`,
    ]);
    const row = chatRoomRow(room(), busy, id(11), undefined, mainChat).item.display;
    expect(row.timestamp).toBe(Date.parse(main.createdAt));
    expect(resolveRemoteText(row.preview!, 'en')).toBe('Other member: 20');
    expect(await client.rowMainChat(id(1), { ...busy, messages: [main, topic] })).toBeUndefined();
    await client.rowMainChat(id(1), busy);
    expect(reads()).toHaveLength(4);
  });

  it('keeps shared joins out of the list row preview and timestamp without affecting later or user messages', () => {
    const reply = { ...message(20), createdAt: '2026-10-10T12:00:00Z' };
    const joined: ChatMessage = { ...message(21), origin: 'system', createdAt: '2026-10-11T12:00:00Z',
      content: [{ type: 'card', namespace: 'cindy.membership', schemaRevision: 1, fallback: 'Taylor joined the group',
        data: { type: 'member.joined', actorId: id(12), displayName: 'Taylor' } }] };
    const value = { ...snapshot(), messages: [reply, joined] };
    for (const self of [id(11), id(12)]) {
      const display = chatRoomRow(room(), value, self).item.display;
      expect(display).toMatchObject({
        timestamp: Date.parse(reply.createdAt), lastReplyAt: Date.parse(reply.createdAt),
      });
      expect(resolveRemoteText(display.preview!, 'en')).toBe('Other member: 20');
    }
    const joinOnly = chatRoomRow(room(), { ...snapshot(), messages: [joined] }, id(11)).item.display;
    expect(joinOnly.preview).toBe('');
    expect(joinOnly.timestamp).toBe(Date.parse(room().created_at));
    const later = { ...message(22), createdAt: '2026-10-12T12:00:00Z' };
    const afterJoin = chatRoomRow(room(), { ...value, messages: [reply, joined, later] }).item.display;
    expect(afterJoin.timestamp).toBe(Date.parse(later.createdAt));
    expect(resolveRemoteText(afterJoin.preview!, 'en')).toBe('Other member: 22');
    expect(resolveRemoteText(chatRoomRow(room(), { ...value, messages: [{ ...joined, origin: 'user' }] }).item.display.preview!, 'en'))
      .toBe('Other member: Taylor joined the group');
  });
});

it('retains fresh executions when cached history changes during load', async () => {
  const stored = {
    snapshot: vi.fn().mockResolvedValueOnce({ ...snapshot(), cacheGeneration: 'old' })
      .mockResolvedValue({ ...snapshot(), cacheGeneration: 'current' }),
    page: vi.fn(async () => [message(20)]),
    projection: vi.fn(async () => ({ generation: 'current', messages: [] })),
  };
  let reads = 0;
  const request = vi.fn(async (path: string) => {
    if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
    if (path.endsWith('/executions')) return [{ id: id(++reads === 1 ? 30 : 31), bot_id: id(12), status: 'stopping', epoch: 1, source_message_id: id(20) }];
    if (path.includes('/execution-failures?')) return [];
    if (path.endsWith('/plans')) return [];
    throw new Error(path);
  });
  const client = createChatServerClient(request as any, undefined, async () => stored as unknown as ChatHistory);
  const page = await client.load(id(1));
  expect(stored.snapshot).toHaveBeenCalledTimes(2);
  expect(page.historyRevision).toBe('current');
  expect(chatGroupView(page, id(11)).round.speakers.map(speaker => [speaker.executionId, speaker.executionStatus])).toEqual([[id(31), 'stopping']]);
});

describe('direct Chat Server client', () => {
  it('reuses the durable root and reply page while refreshing executions when reopening a topic', async () => {
    let executionStatus = 'running';
    const request = vi.fn().mockImplementation(async (path: string) => {
      if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
      if (path.endsWith('/snapshot')) return snapshot();
      if (path.endsWith('/executions')) return [{ id: id(30), bot_id: id(12), status: executionStatus, epoch: 1, source_message_id: id(21) }];
      if (path.endsWith(`/messages/${id(20)}`)) return message(20);
      if (path.includes('/messages?')) return [{ ...message(21), threadRootId: id(20) }];
      return [];
    });
    let saved: ChatHistoryState | undefined;
    const history = createChatHistory({ api: request, current: () => true, newGeneration: () => 'topic',
      store: { read: async () => saved, write: async (_, state) => { saved = state ?? undefined; } } });
    const client = createChatServerClient(request, undefined, async () => history);
    const first = await client.load(id(1), undefined, id(20));
    expect(chatGroupView(first, id(10)).round.speakers).toMatchObject([{ executionId: id(30), executionStatus: 'running' }]);
    executionStatus = 'stopping';
    request.mockClear();
    const reopened = await client.load(id(1), undefined, id(20));
    expect(reopened.messages).toEqual(first.messages);
    expect(first.messages.map(m => m.id)).toEqual([id(21), id(20)]);
    expect(chatGroupView(reopened, id(10)).round.speakers).toMatchObject([{ executionId: id(30), executionStatus: 'stopping' }]);
    const refreshedPaths = request.mock.calls.map(([path]) => path.split('?')[0]);
    expect(refreshedPaths).toHaveLength(2);
    expect(refreshedPaths).toEqual(expect.arrayContaining([
      `/conversations/${id(1)}/executions`, `/conversations/${id(1)}/execution-failures`,
    ]));
  });
  it('keeps owner names scoped to each group and follows refreshed names without adding suffixes to unique companions', () => {
    const human = { ...snapshot().members[0], name: 'Nickname A' };
    const bot = { ...human, id: id(12), kind: 'bot' as const, name: 'Companion X', ownerName: 'Account B' };
    const messages = [message(20), { ...message(21), authorId: bot.id, author: { kind: 'bot', name: bot.name } }];
    const group = (name: string, roomNumber = 1) => ({ ...snapshot(), room: room(roomNumber), members: [{ ...human, name }, bot], messages });
    const project = (s: ChatSnapshot) => chatGroupView({ snapshot: s, messages, before: null }, id(11));
    const first = group('Nickname A');
    expect(project(first).messages.map(m => m.authorName)).toEqual(['Nickname A', 'Companion X']);
    expect(chatRoomRow(first.room, first).item.display.subtitle).toBe('Nickname A · Companion X');
    expect(project(first).members.find(m => m.actorId === bot.id)).toMatchObject({ botId: bot.id, name: 'Companion X', ownerName: 'Nickname A', isOwned: false });
    expect(project(group('Nickname C')).members.find(m => m.actorId === bot.id)?.ownerName).toBe('Nickname C');
    expect(project(group('Nickname D', 2)).members.find(m => m.actorId === bot.id)?.ownerName).toBe('Nickname D');
    for (const name of ['Account B', '   ']) expect(project(group(name)).members.find(m => m.actorId === bot.id)?.ownerName).toBe('Account B');
    expect(project({ ...first, members: [bot] }).members.find(m => m.actorId === bot.id)?.ownerName).toBe('Account B');
    expect(project({ ...first, members: [{ ...human, state: 'left' }, bot] }).members.find(m => m.actorId === bot.id)?.ownerName).toBe('Account B');
    expect(project({ ...first, members: [{ ...bot, ownerName: '   ' }] }).members.find(m => m.actorId === bot.id)?.ownerName).toBe('');
    expect(bot).toMatchObject({ name: 'Companion X', ownerName: 'Account B', ownerActorId: human.id });
  });
  it.each(['Account B', ''])('keeps direct companion plain while preserving account ownerName %s', ownerName => {
    const human = { ...snapshot().members[0], name: 'Nickname A' };
    const bot = { ...human, id: id(12), kind: 'bot' as const, name: 'Companion X', ownerName };
    const source = { ...snapshot(), room: { ...room(), kind: 'direct' }, members: [human, bot] };
    const messages = [{ ...message(20), authorId: bot.id, author: { kind: 'bot', name: bot.name } }];
    const view = chatGroupView({ snapshot: source, messages, before: null }, human.id);
    expect(view).toMatchObject({ name: 'Companion X', messages: [{ authorName: 'Companion X' }] });
    expect(view.members.find(m => m.actorId === bot.id)?.name).toBe('Companion X');
    expect(chatRoomRow(source.room, source).groupMembers?.find(m => m.botId === bot.id)?.name).toBe('Companion X');
  });
  it('shows unique companions plainly in timeline, roster and list row and disambiguates collisions', () => {
    const self = { ...snapshot().members[0], id: id(11), name: 'Me', ownerActorId: id(11) };
    const mine = { ...self, id: id(12), kind: 'bot' as const, name: '蓝杉' };
    const theirs = { ...snapshot().members[0], id: id(13), kind: 'bot' as const, name: '青禾' };
    const source = { ...snapshot(), members: [...snapshot().members, self, mine, theirs] };
    const messages = [mine, theirs].map((bot, n) => ({ ...message(20 + n), authorId: bot.id, author: { kind: 'bot', name: bot.name } }));
    const view = chatGroupView({ snapshot: source, messages, before: null }, self.id);
    expect(view.messages.map(m => m.authorName)).toEqual(['蓝杉', '青禾']);
    expect(view.members.map(m => m.name)).toEqual(['Other member', 'Me', '蓝杉', '青禾']);
    expect(chatRoomRow(source.room, source, self.id).item.display.subtitle).toBe('Other member · Me · 蓝杉 · 青禾');
    const namesake = { ...source, members: [...source.members, { ...mine, id: id(14), name: '青禾' }] };
    expect(chatGroupView({ snapshot: namesake, messages: [], before: null }, self.id).members.map(m => m.name).slice(-2))
      .toEqual(['青禾 (Other member)', '青禾 (Me)']);
  });
  it('does not retarget legacy complete mentions when the server only sends member names', () => {
    const self = { ...snapshot().members[0], name: 'Chris' };
    const first = { ...self, id: id(12), kind: 'bot' as const, name: 'Pico (Chris)' };
    const second = { ...first, id: id(13), name: 'Pico (Chris) (Chris)' };
    const view = chatGroupView({ snapshot: { ...snapshot(), members: [self, first, second] }, before: null, messages: [] }, self.id);
    expect(view.members.slice(1).map(member => member.name)).toEqual([first.name, `${second.name} (Chris)`]);
    const members = chatGroupMentionRoster(view.members);
    const input = { members, allLabels: [] };
    expect(resolveBotGroupMentions('@Pico (Chris) (Chris) 请检查', input).botIds).toEqual([first.id]);
    expect(resolveBotGroupMentions('@Pico (Chris) (Chris) (Chris) 请检查', input).botIds).toEqual([second.id]);
    expect(resolveBotGroupMentions('@Pico (Chris) (Chris) 请检查', {
      ...input, tracked: [{ start: 0, botId: second.id, label: second.name }],
    }).botIds).toEqual([second.id]);
  });

  it('preserves thread identity through projection into the history new-message counter', () => {
    const view = chatGroupView({ snapshot: snapshot(), before: null, messages: [message(20),
      { ...message(21), threadRootId: id(20) }, { ...message(22), threadRootId: id(99) }] }, id(11));
    expect(botGroupNewMessageCount(view.messages, message(20).seq, id(20))).toBe(1);
    expect(botGroupNewMessageCount(view.messages, message(20).seq)).toBe(0);
  });
  it('reads a 引用回复 card as the quote, keeps it out of text and previews, and marks a deleted original', () => {
    const card = buildBotGroupQuoteCard({ messageId: id(20), authorName: 'Other member', authorKind: 'user', excerpt: 'original words',
      attachmentCount: 0, attachmentName: null, sequence: 20 });
    const replying = { ...message(21), content: [card, { type: 'text', text: 'Agreed' }] };
    const future = { ...message(22), content: [{ ...card, schemaRevision: 2 }, { type: 'text', text: 'Later' }] };
    const page = { snapshot: snapshot(), messages: [message(20), replying, future], before: null };
    const view = chatGroupView(page, id(11));
    expect(view.messages[1]).toMatchObject({ content: 'Agreed', quote: { messageId: id(20), excerpt: 'original words' } });
    expect(view.messages[1].quote?.originalDeleted).toBeUndefined();
    expect(view.messages[2].quote).toBeUndefined();
    expect(view.messages[2].content).toBe(`${card.fallback}\nLater`);
    expect(resolveRemoteText(chatRoomRow(room(), { ...snapshot(), messages: [replying] }, id(11)).item.display.preview!, 'en')).toBe('Other member: Agreed');
    const deleted = chatGroupView({ ...page, messages: [{ ...message(20), deleted: true, content: [] }, replying] }, id(11));
    expect(deleted.messages).toHaveLength(1);
    expect(deleted.messages[0].quote).toMatchObject({ messageId: id(20), originalDeleted: true });
  });

  it('opens a direct notification with the peer identity and no group leave control', () => {
    const source = snapshot();
    const peer = { ...source.members[0]!, id: id(12), kind: 'human' as const, name: 'Chris', state: 'joined' };
    const view = chatGroupView({ snapshot: { ...source, room: { ...source.room, kind: 'direct', name: '' }, members: [...source.members, peer] },
      messages: [message(20)], before: null }, source.members[0]!.id);
    expect(view).toMatchObject({ conversationKind: 'direct', name: 'Chris', supportsGroupLeave: false });
    expect(view.messages).toHaveLength(1);
  });

  it('names the home computer of my own companions from the account actors, never of other members', () => {
    const mine = { id: id(12), kind: 'bot' as const, name: 'Mine', state: 'joined', ownerActorId: id(11), ownerName: '', avatar: null, role: 'member' as const };
    const theirs = { id: id(13), kind: 'bot' as const, name: 'Theirs', state: 'joined', ownerActorId: id(10), ownerName: '', avatar: null, role: 'member' as const };
    const page: ChatPage = { snapshot: { ...snapshot(), members: [...snapshot().members, mine, theirs] }, messages: [], before: null };
    const actors = [{ id: id(12), kind: 'bot', externalId: 'mine', name: 'Mine', avatar: null, homeDeviceId: 'pc' }];
    const members = chatGroupView(page, id(11), actors).members;
    expect(members.find(member => member.botId === id(12))).toMatchObject({ isOwned: true, homeDeviceId: 'pc' });
    expect(members.find(member => member.botId === id(13))).not.toHaveProperty('homeDeviceId');
    expect(chatGroupView(page, id(11)).members.find(member => member.botId === id(12))).toMatchObject({ homeDeviceId: null });
  });

  it('reads a task card on a teammate message as its task, and only there (bot-group-chat.md §10)', () => {
    const card = buildBotGroupTaskCard({ meta: { v: 1, role: 'delegation-request', delegationId: 'task-1', fromBotId: 'bot', fromBotName: 'Bot',
      toBotId: null, toBotName: 'Cindy', parentSessionId: 'lane', childSessionId: 'child', objective: 'Launch post' }, state: 'started', title: 'Launch post' },
    { task: 'Task', untitled: 'Background task', states: { started: 'In progress', waiting: 'Waiting', completed: 'Done', failed: 'Failed', cancelled: 'Cancelled', 'timed-out': 'Timed out' } });
    const fromBot = { ...message(20), authorId: id(12), author: { kind: 'bot', name: 'Bot' }, content: [{ type: 'text', text: 'Started it.' }, card] };
    const fromHuman = { ...message(21), content: [card, { type: 'text', text: 'Pasted a card' }] };
    const view = chatGroupView({ snapshot: snapshot(), messages: [fromBot, fromHuman], before: null }, id(11));
    expect(view.messages[0]).toMatchObject({ authorKind: 'bot', content: 'Started it.', task: { state: 'started', title: 'Launch post' } });
    expect(view.messages[1].task).toBeUndefined();
    expect(view.messages[1].content).toBe(`${card.fallback}\nPasted a card`);
    for (const state of ['started', 'waiting'] as const) {
      const onlyCard = { ...fromBot, content: [{ ...card, data: { ...card.data, state } }] };
      const single = chatGroupView({ snapshot: snapshot(), messages: [onlyCard], before: null }, id(11));
      expect(single.messages[0]).toMatchObject({ content: '', task: { state, title: 'Launch post' } });
      expect(single.lastMessage?.preview).toBe('Launch post');
      expect(resolveRemoteText(chatRoomRow(room(), { ...snapshot(), messages: [onlyCard] }, id(11)).item.display.preview!, 'en')).toBe('Bot: [Session] Launch post');
      const quote = botGroupQuoteFromMessage(single.messages[0]);
      expect(quote.excerpt).toBe('Launch post');
      expect(resolveBotGroupQuote({ ...quote, excerpt: 'stale' }, single.messages)).toMatchObject({ state: 'live', excerpt: 'Launch post' });
      expect(resolveBotGroupQuote(quote, [])).toMatchObject({ state: 'snapshot', excerpt: 'Launch post' });
    }
    expect(botGroupQuoteFromMessage(view.messages[0]).excerpt).toBe('Started it.');
  });

  it('reads a live task card as a card and a reply failure as a notice, never as the teammate speaking', () => {
    const live = { type: 'card', namespace: 'cindy.task', schemaRevision: 2, fallback: "[Task] Fix login · Running · Bobo hasn't answered",
      data: { taskId: 'task-1', deviceId: null, title: 'Fix login', state: 'running', requesterName: 'Lin', botName: 'Abu' } };
    const card = { ...message(20), authorId: id(12), author: { kind: 'bot' as const, name: 'Abu' }, content: [live] };
    const failed = { ...message(21), authorId: id(12), author: { kind: 'bot' as const, name: 'Abu' }, origin: 'integration',
      content: [{ type: 'card', namespace: 'cindy.group-notice', schemaRevision: 1, fallback: 'Abu could not reply', data: { noticeCode: 'member-failed' } }] };
    const [cardView, failedView] = chatGroupView({ snapshot: snapshot(), messages: [card, failed], before: null }, id(11)).messages;
    expect(cardView).toMatchObject({ kind: 'message', content: '', liveTask: { title: 'Fix login', state: 'running', requesterName: 'Lin' } });
    expect(failedView).toMatchObject({ kind: 'notice', authorKind: 'system', noticeCode: 'member-failed', authorName: 'Abu' });
  });

  it('reconciles all loaded message pages in bounded requests and clears an old-source failure on refresh', async () => {
    const latest = Array.from({ length: 100 }, (_, n) => message(200 - n));
    const older = Array.from({ length: 100 }, (_, n) => message(100 - n));
    let status = 'failed';
    const request = vi.fn().mockImplementation(async (path: string) => {
      if (path.endsWith('/snapshot')) return snapshot();
      if (path.endsWith('/plans')) return [];
      if (path.includes('/execution-failures?')) {
        const ids = new URLSearchParams(path.split('?')[1]).get('sourceIds')!.split(',');
        return ids.includes(id(1)) ? [{ id: id(500), source_message_id: id(1), bot_id: id(10), epoch: 1, status,
          failure_code: 'AUTH_REQUIRED' }] : [];
      }
      return path.includes('&before=') ? older : latest;
    });
    const client = createChatServerClient(request);
    const first = await client.load(id(1));
    expect(first.failures).toEqual([]);
    const loaded = await client.older(id(1), first);
    expect(chatGroupView(loaded, id(11)).messages[1]).toMatchObject({ runtimeFailureCode: 'AUTH_REQUIRED' });
    const scopes = request.mock.calls.filter(([path]) => path.includes('/execution-failures?'))
      .map(([path]) => new URLSearchParams(path.split('?')[1]).get('sourceIds')!.split(','));
    expect(scopes.map(ids => ids.length)).toEqual([100, 100, 100]);
    expect(scopes.slice(1).flat()).toEqual([...latest, ...older].map(message => message.id));
    status = 'queued';
    expect(chatGroupView(await client.load(id(1), older.at(-1)!.seq), id(11)).messages).toHaveLength(200);
  });

  it.each(['structured', 'old-marker', 'chat-forgery'])('projects imported runtime notices safely: %s', shape => {
    const source = { ...message(20), origin: shape === 'chat-forgery' ? 'chat' : 'import',
      content: [{ type: 'text', text: shape === 'structured' ? 'group activity' : 'cindy-runtime-error:AUTH_REQUIRED' },
        { type: 'card', namespace: 'cindy.local-history', schemaRevision: 1, fallback: 'group activity',
          data: { kind: 'notice', authorKind: 'system', authorName: 'Bot', noticeCode: 'member-failed',
            ...(shape !== 'old-marker' ? { runtimeFailureCode: 'AUTH_REQUIRED' } : {}) } }] };
    const view = chatGroupView({ snapshot: snapshot(), messages: [source], before: null }, id(11));
    if (shape === 'chat-forgery') {
      expect(view.messages[0]).toMatchObject({ kind: 'message', authorKind: 'user' });
      expect(view.messages[0].runtimeFailureCode).toBeUndefined();
    } else {
      expect(view.messages[0]).toMatchObject({ kind: 'notice', authorKind: 'system', authorBotId: null, authorName: 'Bot', runtimeFailureCode: 'AUTH_REQUIRED', content: '' });
      expect(JSON.stringify(view.messages)).not.toContain('cindy-runtime-error:');
      expect(chatRoomRow(room(), { ...snapshot(), messages: [source] }, id(11)).item.display.preview).not.toContain('cindy-runtime-error:');
    }
  });
  it('names a media block the server sent without a caption, in the attachment and the list preview', () => {
    const untitled = i18n.t('groupChat.files.untitled');
    expect(untitled).not.toBe('groupChat.files.untitled');
    const unnamed = { ...message(22), content: [{ type: 'media', mediaId: id(33) }] };
    const view = chatGroupView({ snapshot: snapshot(), messages: [unnamed], before: null }, id(11));
    expect(view.messages[0]!.attachments.map(attachment => attachment.name)).toEqual([untitled]);
    expect(resolveRemoteText(chatRoomRow(room(), { ...snapshot(), messages: [unnamed] }, id(11)).item.display.preview!, 'en')).toBe(`Other member: ${untitled}`);
  });
  it('shows media as the message attachments, not as caption text, and keeps typed look-alike text', () => {
    const withText = { ...message(20), content: [{ type: 'text', text: '我写的 [附件: a.png]' }, { type: 'media', mediaId: id(30), caption: 'clipboard-1.png' }] };
    const onlyMedia = { ...message(21), content: [{ type: 'media', mediaId: id(31), caption: 'a.png' }, { type: 'media', mediaId: id(32), caption: 'b.pdf' }] };
    const view = chatGroupView({ snapshot: snapshot(), messages: [onlyMedia, withText], before: null }, id(11));
    expect(view.messages.map(({ content, attachments }) => ({ content, names: attachments.map(attachment => attachment.name) }))).toEqual([
      { content: '我写的 [附件: a.png]', names: ['clipboard-1.png'] },
      { content: '', names: ['a.png', 'b.pdf'] },
    ]);
    expect(resolveRemoteText(chatRoomRow(room(), { ...snapshot(), messages: [onlyMedia] }, id(11)).item.display.preview!, 'en')).toBe('Other member: a.png, b.pdf');
    const blankText = { ...onlyMedia, content: [{ type: 'text', text: ' \n' }, ...onlyMedia.content] };
    expect(resolveRemoteText(chatRoomRow(room(), { ...snapshot(), messages: [blankText] }, id(11)).item.display.preview!, 'en')).toBe('Other member: a.png, b.pdf');
  });
  it.each(['AUTH_REQUIRED', 'RUNTIME_TIMEOUT', 'private diagnostic', undefined])('reads executions and projects a safe notice beside its visible source: %s', async failure_code => {
    const source = message(20);
    let status = 'failed';
    const request = vi.fn();
    request.mockImplementation(async (path: string) => path.endsWith('/snapshot') ? snapshot()
      : path.endsWith('/plans') ? []
      : path.includes('/execution-failures?') ? [{ id: id(30), source_message_id: source.id, bot_id: id(10), epoch: 1, status, failure_code, failure_reason: 'unclaimed_timeout' }]
      : [source]);
    const client = createChatServerClient(request);
    const page = await client.load(id(1));
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}/execution-failures?sourceIds=${source.id}`);
    const view = chatGroupView(page, id(11));
    expect(view.messages).toHaveLength(2);
    expect(view.messages[0]).toMatchObject({ id: source.id, kind: 'message' });
    expect(view.messages[1]).toMatchObject({ id: `execution-failure:${id(30)}:1`, sequence: view.messages[0].sequence,
      kind: 'notice', runtimeFailureCode: failure_code === 'AUTH_REQUIRED' || failure_code === 'RUNTIME_TIMEOUT' ? failure_code : 'RUNTIME_ERROR' });
    expect(view.messages[1].runtimeFailureReason).toBe(failure_code === 'RUNTIME_TIMEOUT' ? 'unclaimed_timeout' : undefined);
    expect(view.lastMessage?.preview).toBe('20');
    expect(JSON.stringify(view.messages)).not.toContain('private diagnostic');
    status = 'queued';
    expect(chatGroupView(await client.load(id(1)), id(11)).messages).toHaveLength(1);
    expect(chatGroupView({ ...page, messages: [] }, id(11)).messages).toHaveLength(0);
    expect(chatGroupView({ ...page, messages: [{ ...source, deleted: true }] }, id(11)).messages).toHaveLength(0);
  });
  it('keeps simultaneous failures distinct without changing the source cursor or leaking detail', () => {
    const source = message(20);
    const execution = { id: id(30), source_message_id: source.id, bot_id: id(10), epoch: 2, status: 'failed',
      failure_code: 'RUNTIME_TIMEOUT', detail: { message: 'private diagnostic' } };
    const view = chatGroupView({ snapshot: snapshot(), messages: [source, message(21)], before: source.seq,
      failures: [execution, { ...execution, id: id(31), bot_id: id(11), failure_code: 'AUTH_REQUIRED' },
        { ...execution, id: id(32), conversation_id: id(99) }, { ...execution, id: id(33), epoch: NaN }] }, id(11));
    expect(view.messages.map(entry => entry.id)).toEqual([source.id, `execution-failure:${id(30)}:2`, `execution-failure:${id(31)}:2`, id(21)]);
    expect(view.messages.slice(0, 3).map(entry => entry.sequence)).toEqual([1, 1, 1]);
    expect(view.messages[1].noticeCode).toBe('member-timeout');
    expect(view.hasMoreBefore).toBe(true);
    expect(view.lastMessage?.preview).toBe('21');
    expect(JSON.stringify(view.messages)).not.toContain('private diagnostic');
  });
  it('keeps inline executionFailures without fetching off-window failure sources in load()', async () => {
    const mainMsg = message(20);
    const offWindowId = id(25);
    const snap = { ...snapshot(), messages: [mainMsg] };
    const request = vi.fn(async (path: string) => {
      if (path.endsWith('/snapshot')) return snap;
      if (path.includes('/messages?')) return [mainMsg];
      if (path.endsWith('/executions')) return [
        { id: id(40), source_message_id: offWindowId, bot_id: id(10), requester_id: id(11), epoch: 1, status: 'failed', failure_code: 'RUNTIME_TIMEOUT', updated_at: '2026-04-01T00:02:00Z' },
      ];
      if (path.includes('/execution-failures?')) return [
        { id: id(32), source_message_id: mainMsg.id, bot_id: id(10), requester_id: id(11), epoch: 1, status: 'failed', failure_code: 'RATE_LIMITED', updated_at: '2026-04-01T00:03:00Z' },
      ];
      if (path.endsWith('/plans')) return [];
      throw new Error(`unexpected route: ${path}`);
    });
    const page = await createChatServerClient(request as never).load(id(1));
    const view = chatGroupView(page, id(11));
    expect(view.executionFailures).toEqual([
      expect.objectContaining({ executionId: id(32), sourceMessageId: mainMsg.id, code: 'RATE_LIMITED' }),
    ]);
    expect(request.mock.calls.some(([path]) => path.includes(`/messages/${offWindowId}`))).toBe(false);
  });
  it('falls back only for a missing endpoint on an older server', async () => {
    const source = message(20);
    const request = vi.fn().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce([]).mockResolvedValueOnce([source])
      .mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 })).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: id(30), source_message_id: source.id, bot_id: id(10), epoch: 1, status: 'failed', failure_code: 'AUTH_REQUIRED' }]);
    const page = await createChatServerClient(request).load(id(1));
    expect(request.mock.calls.at(-1)?.[0]).toBe(`/conversations/${id(1)}/executions`);
    expect(chatGroupView(page, id(11)).messages[1].runtimeFailureCode).toBe('AUTH_REQUIRED');
  });
  it('requests executions, failure notices and plans together once the page is known', async () => {
    const pending: Array<{ path: string; resolve(value: unknown): void }> = [];
    const request = vi.fn((path: string) => path.endsWith('/snapshot') ? Promise.resolve(snapshot())
      : path.includes('/messages?') ? Promise.resolve([message(20)])
      : new Promise(resolve => { pending.push({ path: path.replace(/\?.*/, ''), resolve }); }));
    const loading = createChatServerClient(request as never).load(id(1));
    await vi.waitFor(() => expect(pending).toHaveLength(3), { interval: 1 });
    expect(pending.map(read => read.path.split('/').at(-1)).sort()).toEqual(['execution-failures', 'executions', 'plans']);
    for (const read of pending) read.resolve([]);
    expect(await loading).toMatchObject({ messages: [{ id: message(20).id }], executions: [], failures: [], plans: [] });
  });
  it('surfaces execution read denial or malformed success through the existing load error path', async () => {
    const request = vi.fn().mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(Object.assign(new Error('NOT_MEMBER'), { status: 403 })).mockResolvedValueOnce([message(20)]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce(snapshot()).mockResolvedValueOnce([]).mockResolvedValueOnce([message(20)]).mockResolvedValueOnce({}).mockResolvedValueOnce([]);
    const client = createChatServerClient(request);
    await expect(client.load(id(1))).rejects.toMatchObject({ status: 403 });
    await expect(client.load(id(1))).rejects.toThrow('INVALID_CHAT_EXECUTIONS');
  });
  it('uses the account human actor and rejects a companion identity', async () => {
    const request = vi.fn().mockResolvedValueOnce({ actor: { id: id(10), kind: 'human' } })
      .mockResolvedValueOnce({ actor: { id: id(11), kind: 'bot' } });
    const client = createChatServerClient(request);
    expect(await client.me()).toBe(id(10));
    await expect(client.me()).rejects.toThrow('INVALID_CHAT_IDENTITY');
    expect(request.mock.calls.every(([path]) => path === '/me')).toBe(true);
  });
  it('pages joined groups without devices, local bots, registration, imports or duplicated host copies', async () => {
    const first = Array.from({ length: 100 }, (_, n) => room(n + 1, n === 0 ? 'invited' : 'joined'));
    const request = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce([room(101)]);
    const groups = await createChatServerClient(request).list();
    expect(groups).toHaveLength(100);
    expect(groups.some(group => group.id === id(1))).toBe(false);
    expect(request.mock.calls.map(call => call[0])).toEqual(['/conversations?limit=100', `/conversations?limit=100&after=${id(100)}`]);
    expect(chatRoomRow(groups[0]).host.deviceId).toBe('');
  });
  it('rejects a cyclic group list instead of paging forever', async () => {
    const first = Array.from({ length: 100 }, (_, n) => room(n + 1));
    const second = Array.from({ length: 100 }, (_, n) => room(101 + n));
    let reads = 0;
    const request = vi.fn(async () => {
      if (++reads > 5) throw new Error('CHAT_LIST_PAGE_LOOP');
      return reads % 2 ? first : second;
    });
    await expect(createChatServerClient(request as never).list()).rejects.toThrow('INVALID_CHAT_PAGE');
    expect(reads).toBe(3);
  });
  it('keeps empty success distinct from denied/failed list reads', async () => {
    const request = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(Object.assign(new Error('FORBIDDEN'), { status: 403 }));
    const client = createChatServerClient(request);
    expect(await client.list()).toEqual([]);
    await expect(client.list()).rejects.toMatchObject({ status: 403 });
  });
  it('opens and paginates main history, preserving exact sequence cursors and author identity', async () => {
    const messages = Array.from({ length: 100 }, (_, n) => message(200 - n));
    const request = vi.fn().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce([]).mockResolvedValueOnce(messages).mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([message(100)]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const client = createChatServerClient(request);
    const page = await client.load(id(1));
    expect(page.before).toBe(messages.at(-1)!.seq);
    const older = await client.older(id(1), page);
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}/messages?limit=100&before=${messages.at(-1)!.seq}`);
    expect(older.before).toBeNull();
    const view = chatGroupView(older, id(11));
    expect(view.messages).toHaveLength(101);
    expect(view.messages[0]).toMatchObject({ content: '100', authorKind: 'user', isSelf: false });
    expect(view.members[0].actorKind).toBe('human');
  });
  it('continues a reading page from its newest sequence when the server lists newest first and from its oldest for older pages', async () => {
    const messages = Array.from({ length: 50 }, (_, n) => message(250 - n));
    const request = vi.fn(async (path: string) => {
      if (path.includes('/messages?')) return messages;
      if (path.includes('/plans')) return [];
      if (path.includes('/execution-failures?')) return [];
      throw new Error(`unexpected route: ${path}`);
    });
    const client = createChatServerClient(request as never);
    const page: ChatPage = { snapshot: snapshot(), messages: [], before: null };
    const forward = await client.readingPage(id(1), page, '200', 'after');
    expect(forward.next).toBe(messages[0]!.seq);
    const backward = await client.readingPage(id(1), page, '300', 'before');
    expect(backward.next).toBe(messages.at(-1)!.seq);
  });
  it('preserves public, preset and emoji avatars while rejecting private or credentialed addresses', () => {
    const data = snapshot();
    const avatars = ['https://avatars.example.invalid/a.png', 'cindy://avatar/preset/cindy', '🐱',
      'http://avatars.example.invalid/a.png', 'https://user:secret@avatars.example.invalid/a.png', 'cindy-media://avatar/a.png'];
    data.members = avatars.map((avatar, index) => ({ ...data.members[0], id: id(index + 10), avatar }));
    const members = chatGroupView({ snapshot: data, messages: [], before: null }, id(1)).members;
    expect(chatRoomRow(data.room, data, id(1)).groupMembers).toEqual(members.map(({ botId, name, avatar, avatarUrl, avatarColor }) => ({ botId, name, avatar, avatarUrl, avatarColor })));
    expect(members.map(member => ({ avatar: member.avatar, avatarUrl: member.avatarUrl }))).toEqual([
      { avatar: '', avatarUrl: avatars[0] }, { avatar: avatars[1], avatarUrl: null }, { avatar: '🐱', avatarUrl: null },
      ...Array.from({ length: 3 }, () => ({ avatar: '', avatarUrl: null })),
    ]);
  });
  it('rechecks media authorization on every open and accepts only HTTPS signed downloads', async () => {
    const request = vi.fn().mockResolvedValueOnce({ name: 'report.pdf', type: 'application/pdf', size: '42', url: 'https://media.example.invalid/report?signature=test' })
      .mockRejectedValueOnce(Object.assign(new Error('NOT_MEMBER'), { status: 403 }))
      .mockResolvedValueOnce({ name: 'bad', type: 'text/plain', size: 1, url: 'file:///private/test' });
    const client = createChatServerClient(request);
    expect(await client.media(id(1), id(2))).toMatchObject({ category: 'file', path: null, size: 42 });
    await expect(client.media(id(1), id(2))).rejects.toMatchObject({ status: 403 });
    await expect(client.media(id(1), id(2))).rejects.toThrow('INVALID_CHAT_URL');
    expect(request).toHaveBeenCalledTimes(3);
  });
  it('round trips a plugin-only post and keeps the topic caption separate from the card', async () => {
    const request = vi.fn().mockResolvedValue({ id: id(9) });
    const client = createChatServerClient(request);
    const pluginCard = { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
      data: { pluginId: 'c' + 'p'.repeat(24), scope: 'public' }, fallback: '[插件] GitHub' } as const;
    const input = { clientId: 'card-group', text: '', pluginCard, mentions: { all: false, botIds: [] } };
    await client.send(id(1), input);
    const body = request.mock.calls[0]![2];
    expect(body.content).toEqual([pluginCard]);
    const view = chatGroupView({ snapshot: snapshot(), messages: [{ ...message(9), content: body.content }], before: null }, id(10));
    expect(view.messages[0]).toMatchObject({ pluginCard, content: pluginCard.fallback });
    await client.send(id(1), { ...input, clientId: 'card-topic', threadRootId: id(9), text: 'Try this' });
    expect(request.mock.calls.at(-1)![2]).toMatchObject({ threadRootId: id(9), content: [{ type: 'text', text: 'Try this' }, pluginCard] });
  });

  it('sends text with the original operation ID and never registers an executor', async () => {
    const request = vi.fn().mockResolvedValue({ id: id(9) });
    const client = createChatServerClient(request);
    const input = { text: 'hello', clientId: 'same-operation', mentions: { all: false, botIds: [id(3)] } };
    await client.send(id(1), input); await client.send(id(1), input);
    expect(request).toHaveBeenNthCalledWith(1, `/conversations/${id(1)}/messages`, 'POST', {
      operationId: 'same-operation', content: [{ type: 'text', text: 'hello' }], mentions: [id(3)],
    });
    expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
  });
  it.each([true, false])('keeps human broadcasts directed with server capability=%s', async supported => {
    const original = { ...message(20), authorId: id(12), author: { kind: 'bot', name: 'Companion' } };
    const member = { ...snapshot().members[0], id: id(12), kind: 'bot', state: 'joined' };
    const request = vi.fn(async (path: string, method?: string) => {
      if (path === '/me') return { actor: { id: id(11), kind: 'human' }, capabilities: supported ? { groupMentionAudiences: 1 } : {} };
      if (method === 'POST') return { id: id(21) };
      return path.endsWith('/members') ? [member] : original;
    });
    const client = createChatServerClient(request as any);
    const input = { clientId: 'broadcast', text: '@Everyone', mentions: { all: true, botIds: [] }, quote: { messageId: id(20) } };
    await client.send(id(1), input);
    const posted = request.mock.calls.at(-1) as unknown as [string, string, Record<string, unknown>];
    expect(posted[2].mentions).toEqual(supported ? [] : [id(11)]);
    expect(posted[2].mentionAudience).toBe(supported ? 'humans' : undefined);
    const bots = { ...input, clientId: 'bots', mentions: { all: false, allBots: true, botIds: [] } };
    if (supported) {
      await client.send(id(1), bots);
      expect((request.mock.calls.at(-1) as unknown as [string, string, Record<string, unknown>])[2]).toMatchObject({ mentionAudience: 'bots', mentions: [] });
    } else {
      await expect(client.send(id(1), bots)).rejects.toThrow('ALL_BOTS_MENTION_DISABLED');
      expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1);
    }
  });
  it('sends a fresh quote with the companion recipient and rejects a deleted original', async () => {
    const original = { ...message(20), authorId: id(12), author: { kind: 'bot', name: 'Before rename' } };
    const owner = { ...snapshot().members[0], name: 'Nickname A' };
    const member = { ...owner, id: id(12), kind: 'bot', state: 'joined', name: 'Current name', ownerName: 'Account B' };
    const request = vi.fn().mockImplementation(async (path: string, method?: string) => {
      if (method === 'POST') return { id: id(21) };
      return path.endsWith('/members') ? [member, owner] : original;
    });
    const client = createChatServerClient(request);
    const input = { clientId: 'quote-reply-operation', text: 'Agreed', mentions: { all: false, botIds: [] }, quote: { messageId: id(20) } };
    await client.send(id(1), input);
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(1)}/messages`, 'POST', expect.objectContaining({
      mentions: [id(12)], content: [expect.objectContaining({ type: 'card', data: expect.objectContaining({ authorName: 'Current name' }) }), { type: 'text', text: 'Agreed' }],
    }));
    original.deleted = true;
    request.mockClear();
    await expect(client.send(id(1), input)).rejects.toThrow('QUOTE_UNAVAILABLE');
    expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false);
  });
  it.each([
    ['@Beta', [id(13)], [id(13)]],
    ['@Beta @Gamma', [id(13), id(14)], [id(13), id(14)]],
    ['@Owner', [id(11)], [id(11)]],
    ['Please continue', [], [id(12)]],
  ])('uses the intended recipients for a main-timeline quote with %s', async (text, picked, expected) => {
    const original = { ...message(20), authorId: id(12), author: { kind: 'bot', name: 'Alpha' } };
    const owner = { ...snapshot().members[0], id: id(11), ownerActorId: id(11), name: 'Owner' };
    const members = [owner, ...['Alpha', 'Beta', 'Gamma'].map((name, index) => ({
      ...owner, id: id(12 + index), name, kind: 'bot',
    }))];
    const request = vi.fn().mockImplementation(async (path: string, method?: string) => {
      if (method === 'POST') return { id: id(21) };
      return path.endsWith('/members') ? members : original;
    });
    await createChatServerClient(request).send(id(1), {
      text, clientId: 'main-timeline-quote', mentions: { all: false, botIds: picked }, quote: { messageId: id(20) },
    });
    const bodies = request.mock.calls.filter(([, method]) => method === 'POST').map(([, , body]) => body);
    expect(bodies).toEqual([expect.objectContaining({ mentions: expected, content: [
      expect.objectContaining({ type: 'card', data: expect.objectContaining({ messageId: id(20) }) }), { type: 'text', text },
    ] })]);
  });
  it.each([null, id(2), id(3)])('rejects a thread quote outside the requested root (%s)', async threadRootId => {
    const request = vi.fn().mockImplementation(async (path: string) => path.endsWith('/members') ? snapshot().members : { ...message(20), threadRootId });
    const client = createChatServerClient(request);
    await expect(client.send(id(1), { clientId: 'invalid-thread-quote', text: 'Continue', threadRootId: id(10),
      mentions: { all: false, botIds: [] }, quote: { messageId: id(20) } })).rejects.toThrow('QUOTE_UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, id(10)])('retries a lost quoted-send response with the identical posted content (thread %s)', async threadRootId => {
    const original = { ...message(20), threadRootId: threadRootId ?? null };
    let lost = true;
    const request = vi.fn().mockImplementation(async (path: string, method?: string) => {
      if (method === 'POST') {
        if (lost) { lost = false; throw new Error('NETWORK_ERROR'); }
        return { id: id(21) };
      }
      return path.endsWith('/members') ? snapshot().members : original;
    });
    const client = createChatServerClient(request);
    const input = { threadRootId, clientId: 'lost-quote-operation', text: 'Agreed', mentions: { all: false, botIds: [] }, quote: { messageId: id(20) } };
    await expect(client.send(id(1), input)).rejects.toThrow('NETWORK_ERROR');
    const posted = request.mock.calls.at(-1);
    original.deleted = true;
    await client.send(id(1), input);
    expect(request.mock.calls.at(-1)).toEqual(posted);
    expect(request.mock.calls.filter(([, method]) => method !== 'POST')).toHaveLength(2);
  });
  it.each(['', 'with files'])('sends sealed attachment IDs with text=%s and preserves the retry body', async text => {
    const request = vi.fn().mockResolvedValue({ id: id(9) });
    const client = createChatServerClient(request);
    const input = { text, clientId: 'same-media-message', mentions: { all: false, botIds: [] },
      attachments: [{ id: id(2), name: 'report.pdf', category: 'file' as const, path: '', ext: 'pdf', mimeType: 'application/pdf', size: 42 }] };
    await client.send(id(1), input); await client.send(id(1), input);
    expect(request.mock.calls[0][2]).toEqual({ operationId: 'same-media-message', mentions: [],
      content: [...(text ? [{ type: 'text', text }] : []), { type: 'media', mediaId: id(2), caption: 'report.pdf' }] });
    expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
    expect(chatGroupView({ snapshot: snapshot(), messages: [], before: null }, id(10)).supportsAttachments).toBe(true);
  });
  it('reauthorizes and replaces loaded older history on refresh instead of retaining deleted text', async () => {
    const recent = Array.from({ length: 100 }, (_, n) => message(200 - n));
    const request = vi.fn().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce([]).mockResolvedValueOnce(recent)
      .mockResolvedValueOnce([{ ...message(100), content: [{ type: 'text', text: 'edited' }] }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const page = await createChatServerClient(request).load(id(1), message(100).seq);
    expect(chatGroupView(page, id(10)).messages[0].content).toBe('edited');
    expect(request.mock.calls[3][0]).toContain(`before=${message(101).seq}`);
  });

  it('counts only other members as unread and maps the server read cursor exactly', () => {
    const incoming = { ...message(101), createdAt: '2026-10-09T01:00:00Z' };
    const mine = { ...message(102), authorId: id(11), createdAt: '2026-10-09T02:00:00Z' };
    const notice = { ...message(103), origin: 'system', createdAt: '2026-10-09T03:00:00Z' };
    const value = { ...snapshot(), messages: [notice, mine, incoming], reads: [{ thread_key: 'main', read_seq: message(100).seq }] };
    expect(chatRoomRow(value.room, value, id(11)).item.display.lastReplyAt).toBe(Date.parse(incoming.createdAt));
    expect(chatRoomRow(value.room, value, id(11)).lastReplySequence).toBe(incoming.seq);
    expect(chatReadAt(value, id(11))).toBe(0);
    value.reads[0].read_seq = incoming.seq;
    expect(chatReadAt(value, id(11))).toBe(Date.parse(incoming.createdAt));
  });

  it('reports malformed list contracts instead of silently treating them as an empty roster', async () => {
    const request = vi.fn().mockResolvedValue([{ ...room(), kind: undefined }]);
    await expect(createChatServerClient(request).list()).rejects.toThrow('INVALID_CHAT_LIST');
  });

});

describe('group lifecycle contract', () => {
  function lifecycle(options: { supported?: boolean; kind?: string; role?: string; reject?: boolean } = {}) {
    const request = vi.fn().mockImplementation(async (path: string, method?: string) => {
      if (path === '/me') return { actor: { id: id(11), kind: 'human' }, ...(options.supported === false ? {} : { capabilities: { groupLifecycleVersion: 1, conversationListStateVersion: 1 } }) };
      if (path.startsWith('/conversation-list-state?')) return [];
      if (path.endsWith('/snapshot')) return { ...snapshot(), room: { ...room(), kind: options.kind ?? 'group' },
        members: [{ id: id(12), ownerActorId: id(11), state: 'joined', kind: 'bot', role: options.role ?? 'owner' }] };
      if (path.endsWith('/list-state')) {
        if (options.reject) throw new Error('REVISION_CONFLICT');
        return { conversationId: id(1), hidden: true, revision: 1 };
      }
      if (method === 'POST') return { revision: 2, dissolvedAt: '2026-10-15T00:00:00Z', dissolvedBy: id(12) };
      return [];
    });
    return { client: createChatServerClient(request), request };
  }
  it('uses the owned companion owner and an explicit revision for dissolution and auto-hides from the list', async () => {
    const { client, request } = lifecycle();
    await client.dissolve(id(1), 1, 'fixture-dissolve');
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}/dissolve`, 'POST', { operationId: 'fixture-dissolve', expectedRevision: 1 }, id(12));
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(1)}/list-state`, 'POST', { operationId: 'fixture-dissolve:hide', hidden: true, expectedRevision: 0 });
    expect(request.mock.calls.some(([, method]) => method === 'PATCH')).toBe(false);
  });
  it('uses atomic hideFromList on dissolve when server advertises groupDissolveHide', async () => {
    const request = vi.fn(async (path: string, method = 'GET') => {
      if (path === '/me') return { actor: { id: id(11), kind: 'human' }, capabilities: { groupLifecycleVersion: 1, conversationListStateVersion: 1, groupDissolveHide: 1 } };
      if (path.endsWith('/snapshot')) return {
        ...snapshot(),
        room: { ...room(), kind: 'group' },
        members: [{ id: id(11), ownerActorId: id(11), state: 'joined', kind: 'human', role: 'owner' }],
      };
      if (path === `/conversations/${id(1)}/dissolve` && method === 'POST') {
        return {
          revision: 2,
          dissolvedAt: '2026-10-15T00:00:00Z',
          dissolvedBy: id(11),
          listState: { conversationId: id(1), hidden: true, revision: 4 },
        };
      }
      return [];
    });
    const client = createChatServerClient(request as any);
    await client.dissolve(id(1), 1, 'fixture-atomic-dissolve');
    expect(request).toHaveBeenCalledWith(
      `/conversations/${id(1)}/dissolve`,
      'POST',
      { operationId: 'fixture-atomic-dissolve', expectedRevision: 1, hideFromList: true },
      id(11),
    );
    expect(request.mock.calls.some(([path]) => path.endsWith('/list-state'))).toBe(false);
  });
  it('transfers ownership before leaving when transferToActorId is provided', async () => {
    const steps: string[] = [];
    const request = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      if (path === '/me') return { actor: { id: id(11), kind: 'human' }, capabilities: { groupLifecycleVersion: 1 } };
      if (path === `/conversations/${id(1)}/snapshot`) {
        return {
          room: room(),
          members: [
            { id: id(11), kind: 'human', name: 'Me', state: 'joined', role: 'owner', ownerActorId: id(11) },
            { id: id(12), kind: 'human', name: 'Peer', state: 'joined', role: 'admin', ownerActorId: id(12) },
          ],
          messages: [],
          cursor: '0',
        };
      }
      if (path === `/conversations/${id(1)}/transfer` && method === 'POST') {
        steps.push(`transfer:${(body as { actorId?: string }).actorId}`);
        return {};
      }
      if (path === `/conversations/${id(1)}/members` && method === 'POST') {
        steps.push(`leave:${(body as { actorId?: string; action?: string }).actorId}:${(body as { action?: string }).action}`);
        return {};
      }
      return [];
    });
    const client = createChatServerClient(request as any);
    await client.leave(id(1), 'fixture-leave', id(12));
    expect(steps).toEqual([`transfer:${id(12)}`, `leave:${id(11)}:leave`]);
  });
  it('uses atomic transferOwnerTo on leave when server advertises groupOwnerTransferLeave', async () => {
    const steps: string[] = [];
    const request = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
      if (path === '/me') return { actor: { id: id(11), kind: 'human' }, capabilities: { groupLifecycleVersion: 1, groupOwnerTransferLeave: 1 } };
      if (path === `/conversations/${id(1)}/snapshot`) {
        return {
          room: room(),
          members: [
            { id: id(11), kind: 'human', name: 'Me', state: 'joined', role: 'owner', ownerActorId: id(11) },
            { id: id(12), kind: 'human', name: 'Peer', state: 'joined', role: 'admin', ownerActorId: id(12) },
          ],
          messages: [],
          cursor: '0',
        };
      }
      if (path === `/conversations/${id(1)}/transfer` && method === 'POST') {
        steps.push('transfer');
        return {};
      }
      if (path === `/conversations/${id(1)}/members` && method === 'POST') {
        const b = body as { actorId?: string; action?: string; transferOwnerTo?: string };
        steps.push(`atomic:${b.actorId}:${b.action}:${b.transferOwnerTo}`);
        return { actorId: id(11), state: 'left', ownerId: id(12) };
      }
      return [];
    });
    const client = createChatServerClient(request as any);
    await client.leave(id(1), 'fixture-atomic-leave', id(12));
    expect(steps).toEqual([`atomic:${id(11)}:leave:${id(12)}`]);
  });
  it.each([{ kind: 'direct', code: 'GROUP_REQUIRED' }, { role: 'admin', code: 'OWNER_REQUIRED' }, { supported: false, code: 'LIFECYCLE_UNAVAILABLE' }])('refuses unsupported or unauthorized dissolution %j', async ({ code, ...options }) => {
    const { client, request } = lifecycle(options);
    await expect(client.dissolve(id(1), 1, 'fixture-dissolve')).rejects.toThrow(code);
    expect(request.mock.calls.some(([, method]) => method === 'POST' || method === 'PATCH')).toBe(false);
  });
  it('restores a hidden group to the ordinary mobile roster with the existing visibility write', async () => {
    let hidden = true;
    const request = vi.fn(async (path: string, method?: string, body?: unknown) => {
      if (path === '/me') return { actor: { id: id(11), kind: 'human' }, capabilities: { conversationListStateVersion: 1 } };
      if (path === '/conversations?limit=100&includeHidden=true') {
        return [{ ...room(), state: 'joined', list_hidden: hidden, list_revision: hidden ? 1 : 2 }];
      }
      if (path === '/conversations/' + id(1) + '/list-state' && method === 'POST') {
        expect(body).toEqual({ operationId: 'restore-fixture', hidden: false, expectedRevision: 1 });
        hidden = false;
        return { conversationId: id(1), hidden, revision: 2 };
      }
      if (path === '/conversations?limit=100') return hidden ? [] : [{ ...room(), state: 'joined' }];
      throw new Error(path);
    });
    const client = createChatServerClient(request as any);
    expect(await client.list()).toEqual([]);
    const [group] = await client.listHiddenGroups();
    expect(group).toMatchObject({ id: id(1), revision: 1 });
    await client.restoreHiddenGroup(group!.id, group!.revision, 'restore-fixture');
    expect(await client.list()).toEqual([expect.objectContaining({ id: id(1) })]);
    expect(await client.listHiddenGroups()).toEqual([]);
  });
  it('hides after leave without snapshot access and does not hide a failed write', async () => {
    const failed = lifecycle({ reject: true });
    await expect(failed.client.hide(id(1), 'fixture-hide')).rejects.toThrow('REVISION_CONFLICT');
    expect(failed.client.personalList.hidden(id(1))).toBe(false);
    const { client, request } = lifecycle();
    await client.hide(id(1), 'fixture-hide');
    expect(client.personalList.hidden(id(1))).toBe(true);
    expect(request.mock.calls.some(([path]) => path.endsWith('/snapshot'))).toBe(false);
    expect(request).toHaveBeenLastCalledWith(`/conversations/${id(1)}/list-state`, 'POST', { operationId: 'fixture-hide', hidden: true, expectedRevision: 0 });
  });
});

it('stops only my companions even when they work for another member', async () => {
  const ownBot = { ...snapshot().members[0], id: id(12), kind: 'bot', ownerActorId: id(11) };
  const planId = id(40);
  const execution = (n: number, bot: number, requester: number, plan_id: string | null = null) => ({ id: id(n), bot_id: id(bot), requester_id: id(requester), status: 'running', epoch: 3, plan_id });
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
    if (path.endsWith('/snapshot')) return { ...snapshot(), members: [...snapshot().members, ownBot, { ...ownBot, id: id(13), ownerActorId: id(10) }] };
    if (path.endsWith('/plans')) return [{ id: planId, creator_id: id(11), status: 'running', revision: 7, steps: [{ botId: id(12), status: 'running' }] }];
    if (path.endsWith('/executions')) return [execution(30, 12, 10), execution(31, 13, 11), execution(32, 13, 10), execution(33, 12, 11, planId)];
    throw new Error(path);
  });
  await createChatServerClient(request as any).stop(id(1), 'stop-operation');
  const writes = request.mock.calls.filter(([, method]) => method === 'POST');
  expect(writes).toEqual([
    [`/conversations/${id(1)}/plans/${planId}`, 'POST', { operationId: `stop-operation:plan:${planId}`, expectedRevision: 7, action: 'stop' }, undefined],
    [`/conversations/${id(1)}/executions/${id(30)}/control?runEpoch=3`, 'POST', { operationId: `stop-operation:execution:${id(30)}`, action: 'stop' }, undefined],
  ]);
});

it.each([id(99), undefined])('stops only my public Cindy turn, with peer requester %s', async peer => {
  const data = snapshot();
  data.members[0]!.role = 'admin';
  data.members.push({ ...data.members[0]!, id: id(12), kind: 'bot', assistant: true, ownerActorId: '' });
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (path.endsWith('/snapshot')) return data;
    if (path.endsWith('/plans')) return [];
    if (path.endsWith('/executions')) return [
      { id: id(30), bot_id: id(12), requester_id: id(10), status: 'running' },
      { id: id(31), bot_id: id(12), requester_id: peer, status: 'running' },
    ];
    throw new Error(path);
  });
  const stopped = createChatServerClient(request as any).stop(id(1), 'public-stop');
  if (peer) await stopped;
  else await expect(stopped).rejects.toThrow('STOP_OWNERSHIP_UNKNOWN');
  expect(request.mock.calls.filter(([, method]) => method === 'POST').map(([path]) => path))
    .toEqual([`/conversations/${id(1)}/executions/${id(30)}/control`]);
});

it('stops my step without stopping a mixed-owner plan or skipping the foreign step', async () => {
  const data = snapshot();
  data.members[0]!.role = 'admin';
  data.members.push(...[12, 13].map(n => ({ ...data.members[0]!, id: id(n), kind: 'bot' as const, ownerActorId: id(n === 12 ? 10 : 99) })));
  const plan = { id: id(40), revision: 3, creator_id: id(10), status: 'running', kind: 'talk', current_step: 0,
    steps: [{ position: 0, botId: id(12), status: 'running' }, { position: 1, botId: id(13), status: 'pending' }] };
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (path.endsWith('/snapshot')) return data;
    if (path.endsWith('/plans')) return [plan];
    if (path.endsWith('/executions')) return [{ id: id(30), bot_id: id(12), requester_id: id(10), plan_id: plan.id, status: 'running' }];
    throw new Error(path);
  });
  const client = createChatServerClient(request as any);
  await client.stop(id(1), 'mixed-stop');
  await expect(client.actPlan(id(1), { ...plan, status: 'waiting' } as any, { action: 'dismiss' }, 'end')).rejects.toThrow('ROLE_REQUIRED');
  await expect(client.actPlan(id(1), plan as any, { action: 'skip', position: 1 }, 'skip')).rejects.toThrow('ROLE_REQUIRED');
  expect(request.mock.calls.filter(([, method]) => method === 'POST').map(([path]) => path))
    .toEqual([`/conversations/${id(1)}/executions/${id(30)}/control`]);
});

it('projects waiting and stopping executions without inventing task IDs or losing concurrent turns', () => {
  const common = { source_message_id: id(20), bot_id: id(12), epoch: 1 };
  const page = { snapshot: snapshot(), messages: [message(20)], before: null, executions: [
    { ...common, id: id(30), status: 'needs_input', requester_id: id(11), created_at: '2026-11-13T00:00:00Z' }, { ...common, id: id(31), status: 'stopping' },
    { ...common, id: id(32), status: 'succeeded' },
  ] };
  const view = chatGroupView(page, id(11));
  expect(view.round.speakers[0]).toMatchObject({ sourceMessageId: id(20), isSelfRequested: true, timelineAt: Date.parse('2026-11-13T00:00:00Z') });
  expect(view.round.speakers[1]?.isSelfRequested).toBe(false);
  expect(view.round.status).toBe('running');
  expect(view.round.speakers.map(speaker => [speaker.executionId, speaker.executionStatus, speaker.sessionId])).toEqual([
    [id(30), 'needs_input', null], [id(31), 'stopping', null],
  ]);
});

it('positions direct-server work by enqueue time without inventing elapsed time across refreshes', () => {
  const messages = [message(20), message(21), message(22)].map((row, index) => ({ ...row,
    createdAt: new Date([10_000, 30_000, 50_000][index]!).toISOString() }));
  const execution = { source_message_id: id(21), bot_id: id(12), epoch: 1, id: id(30),
    status: 'queued', created_at: new Date(40_000).toISOString() };
  for (const status of ['queued', 'running', 'needs_input', 'stopping']) {
    const view = chatGroupView({ snapshot: snapshot(), messages, before: null,
      executions: [{ ...execution, status, updated_at: new Date(100_000).toISOString() }] }, id(11));
    expect(view.round.speakers[0]?.startedAt).toBeUndefined();
    expect(interleaveBotGroupWork(view.messages, view.round.speakers).map(row =>
      row.kind === 'work' ? row.value.executionId : row.value.id)).toEqual([id(20), id(21), id(30), id(22)]);
  }
});

it('reads Cindy preset identity without inferring from names and retains known IDs on transient failure', async () => {
  const { CINDY_DEFAULT_IDENTITY } = await import('@cindy/maker-shared/bot-template-preset');
  const request = vi.fn(async (_path: string, _method?: string, _body?: unknown, actorId?: string) => {
    if (actorId === id(4)) throw new Error('offline');
    return [{ key: 'companion.profile.v1', value: actorId === id(1) ? { templateId: 'cindy' }
      : actorId === id(2) ? { soul: CINDY_DEFAULT_IDENTITY } : { name: 'Cindy', soul: 'custom' } }];
  });
  const actors = [1, 2, 3, 4].map(n => ({ id: id(n), externalId: `bot-${n}`, kind: 'bot', name: 'Cindy', avatar: null, homeDeviceId: 'mac' }));
  const ids = await createChatServerClient(request as any).cindyCompanionIds(actors, ['bot-4']);
  expect(ids).toEqual(['bot-1', 'bot-2', 'bot-4']);
  expect(request.mock.calls.every(call => call[0] === '/preferences?key=companion.profile.v1' && call[1] === 'GET')).toBe(true);
});

it('keeps process metadata out of the reply and preview, and exposes it only for a bot', () => {
  const ref = { groupId: id(1), executionId: id(40), sessionId: 'lane', clientId: 'source' };
  const reply = { ...message(20), author: { kind: 'bot' as const, name: 'Cindy' },
    threadRootId: id(15), content: [{ type: 'text', text: 'Result' }, botGroupProcessCard(ref)] };
  const page = { snapshot: snapshot(), messages: [reply], before: null } as ChatPage;
  const [view] = chatGroupView(page, id(11)).messages;
  expect(view).toMatchObject({ content: 'Result', process: ref, threadRootId: id(15) });
  expect(chatRoomRow(room(), { ...snapshot(), messages: [reply] }, id(11)).item.display.preview).toBe('');
  expect(resolveRemoteText(chatRoomRow(room(), { ...snapshot(), messages: [{ ...reply, threadRootId: null }] }, id(11)).item.display.preview!, 'en')).toBe('Other member: Result');
  for (const changed of [{ ...reply, author: { kind: 'human' as const, name: 'Other' } }, { ...reply, deleted: true }]) {
    expect(chatGroupView({ ...page, messages: [changed] }, id(11)).messages[0]?.process).toBeUndefined();
  }
});

describe('invitation preview and explicit acceptance', () => {
  const token = 'A'.repeat(43);
  const preview = { groupId: id(1), name: 'Weekend', inviterName: 'Lin', joined: false, expiresAt: null, reusable: true };
  it('creates a web share and preserves the server invitation lifetime', async () => {
    const link = `https://share.example.invalid/chat-invite/${'b'.repeat(32)}`;
    const request = vi.fn().mockResolvedValue({ token, expiresAt: null, reusable: true });
    const shares = { create: vi.fn().mockResolvedValue(link), resolve: vi.fn(), revoked: vi.fn(), publicAddress: vi.fn() };
    const client = createChatServerClient(request, undefined, undefined, shares);
    await expect(client.createInvite(id(1), id(10), 'create-operation')).resolves.toEqual({ link, expiresAt: null, reusable: true });
    expect(shares.create).toHaveBeenCalledExactlyOnceWith(id(1), token, id(10));
    expect(request).toHaveBeenCalledExactlyOnceWith(`/conversations/${id(1)}/invite-links`, 'POST', { operationId: 'create-operation' }, id(10));
  });
  it('does not fall back to a native link when sharing fails', async () => {
    const request = vi.fn().mockResolvedValue({ token, expiresAt: null, reusable: true });
    const shares = { create: vi.fn().mockRejectedValue(new Error('offline')), resolve: vi.fn(), revoked: vi.fn(), publicAddress: vi.fn() };
    await expect(createChatServerClient(request, undefined, undefined, shares).createInvite(id(1), id(10), 'op')).rejects.toThrow('offline');
    await expect(createChatServerClient(request).createInvite(id(1), id(10), 'op')).rejects.toThrow('CHAT_ENDPOINT_UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('previews and joins a group public address by the address itself', async () => {
    const request = vi.fn().mockResolvedValueOnce({ groupId: id(1), name: 'Cindy', description: 'Feedback', joined: false, avatar: null, memberCount: 245, memberAvatars: [] })
      .mockResolvedValueOnce({ groupId: id(1) });
    const shares = { create: vi.fn(), resolve: vi.fn(), revoked: vi.fn(), publicAddress: vi.fn() };
    const client = createChatServerClient(request, undefined, undefined, shares);
    await expect(client.previewInvite('https://share.example.invalid/g/cindy')).resolves.toMatchObject({ groupId: id(1), name: 'Cindy', joined: false,
      publicAddress: 'cindy', expiresAt: null, reusable: true, memberCount: 245 });
    expect(request).toHaveBeenLastCalledWith('/public-addresses/preview', 'POST', { address: 'cindy' }, undefined, undefined);
    await expect(client.acceptInvite('cindy://public-group/cindy', 'join-operation')).resolves.toEqual({ groupId: id(1) });
    expect(request).toHaveBeenLastCalledWith('/public-addresses/join', 'POST', { address: 'cindy', operationId: 'join-operation' }, undefined, undefined);
    expect(shares.resolve).not.toHaveBeenCalled();
  });
  it('revokes the token behind a web link before notifying the share service', async () => {
    const request = vi.fn().mockResolvedValue({ revoked: true });
    const shares = { create: vi.fn(), resolve: vi.fn().mockResolvedValue(token), revoked: vi.fn(), publicAddress: vi.fn() };
    const shareId = 'b'.repeat(32);
    const client = createChatServerClient(request, undefined, undefined, shares);
    await client.revokeInvite(id(1), id(10), `https://share.example.invalid/chat-invite/${shareId}`, 'revoke-operation');
    expect(shares.resolve).toHaveBeenCalledExactlyOnceWith(shareId);
    expect(request).toHaveBeenCalledExactlyOnceWith(`/conversations/${id(1)}/invite-links/revoke`, 'POST', { token, operationId: 'revoke-operation' }, id(10));
    expect(shares.revoked).toHaveBeenCalledExactlyOnceWith(shareId);
    request.mockRejectedValueOnce(new Error('FORBIDDEN')); shares.revoked.mockClear();
    await expect(client.revokeInvite(id(1), id(10), `https://share.example.invalid/chat-invite/${shareId}`, 'denied')).rejects.toThrow('FORBIDDEN');
    expect(shares.revoked).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({});
    await expect(client.revokeInvite(id(1), id(10), `https://share.example.invalid/chat-invite/${shareId}`, 'invalid-receipt')).rejects.toThrow('CHAT_RESPONSE_INVALID');
    expect(shares.revoked).not.toHaveBeenCalled();
  });
  it.each(['cindy', 'cindycn', 'cindydev'])('still revokes an existing %s native invitation without the share service', async scheme => {
    const request = vi.fn().mockResolvedValue({ revoked: true });
    await createChatServerClient(request).revokeInvite(id(1), id(10), `${scheme}://chat-invite/${token}`, 'old-operation');
    expect(request).toHaveBeenCalledExactlyOnceWith(`/conversations/${id(1)}/invite-links/revoke`, 'POST', { token, operationId: 'old-operation' }, id(10));
  });
  it('previews only and preserves real optional identity without guessing missing counts', async () => {
    const request = vi.fn().mockResolvedValueOnce({ ...preview, avatar: 'https://images.example.invalid/group.png', memberCount: 8 })
      .mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, memberCount: -1 });
    const client = createChatServerClient(request);
    expect(await client.previewInvite(`cindy://chat-invite/${token}`)).toMatchObject({ memberCount: 8, avatar: 'https://images.example.invalid/group.png' });
    expect(request).toHaveBeenCalledExactlyOnceWith('/invite-links/preview', 'POST', { token }, undefined, undefined);
    expect((await client.previewInvite(token)).memberCount).toBeUndefined();
    expect((await client.previewInvite(token)).memberCount).toBeUndefined();
  });
  it('keeps ordered avatar slots and Unicode initials without granting a member-roster read', async () => {
    const memberAvatars = [
      { avatar: 'https://images.example.invalid/a.png', initial: '林' },
      { avatar: 'cindy://avatar/preset/cindy', initial: 'C' },
      { avatar: '🐱', initial: 'é' }, { avatar: null, initial: '👩🏽‍💻' }, { avatar: null, initial: '' },
    ];
    const request = vi.fn().mockResolvedValueOnce({ ...preview, memberAvatars, memberCount: 19 })
      .mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, memberAvatars: [] })
      .mockResolvedValueOnce({ ...preview, memberAvatars: 'invalid' })
      .mockResolvedValueOnce({ ...preview, memberAvatars: [...memberAvatars, memberAvatars[0]] })
      .mockResolvedValueOnce({ ...preview, memberAvatars: [{ avatar: {}, initial: '林' }, null] });
    const client = createChatServerClient(request);
    expect(await client.previewInvite(token)).toMatchObject({ memberAvatars, memberCount: 19 });
    expect((await client.previewInvite(token)).memberAvatars).toBeUndefined();
    expect((await client.previewInvite(token)).memberAvatars).toEqual([]);
    expect((await client.previewInvite(token)).memberAvatars).toBeUndefined();
    expect((await client.previewInvite(token)).memberAvatars).toEqual(memberAvatars);
    expect((await client.previewInvite(token)).memberAvatars).toEqual([{ avatar: null, initial: '林' }, { avatar: null, initial: '' }]);
    expect(request.mock.calls.every(call => call[0] === '/invite-links/preview' && call[1] === 'POST')).toBe(true);
  });
  it('rejects malformed links before HTTP and invalid responses before navigation', async () => {
    const request = vi.fn().mockResolvedValue({ ...preview, groupId: 'not-a-room' });
    const client = createChatServerClient(request);
    await expect(client.previewInvite('https://example.invalid/other#secret')).rejects.toThrow('INVALID_INVITATION_LINK');
    expect(request).not.toHaveBeenCalled();
    await expect(client.previewInvite(token)).rejects.toThrow('INVALID_CHAT_ID');
    request.mockResolvedValue({ ...preview, expiresAt: 'invalid' });
    await expect(client.previewInvite(token)).rejects.toThrow('INVALID_CHAT_RESPONSE');
  });
  it('accepts through the existing operation contract and validates its room receipt', async () => {
    const request = vi.fn().mockResolvedValueOnce({ groupId: id(1) }).mockResolvedValueOnce({ groupId: 'bad' });
    const client = createChatServerClient(request);
    const signal = new AbortController().signal;
    expect(await client.acceptInvite(token, 'operation-1', signal)).toEqual({ groupId: id(1) });
    expect(request).toHaveBeenCalledExactlyOnceWith('/invite-links/accept', 'POST', { token, operationId: 'operation-1' }, undefined, signal);
    await expect(client.acceptInvite(token, 'operation-1')).rejects.toThrow('INVALID_CHAT_ID');
  });
});

it.each([false, true])('keeps authorized thread replies when the root is missing (stored=%s)', async stored => {
  const reply = { ...message(21), threadRootId: id(20) };
  const request = vi.fn().mockImplementation(async (path: string) => {
    if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
    if (path.endsWith('/snapshot')) return snapshot();
    if (path.startsWith('/changes?')) return { cursor: snapshot().cursor, changes: [], hasMore: false };
    if (path.endsWith(`/messages/${id(20)}`)) throw { status: 404, code: 'MESSAGE_NOT_FOUND' };
    if (path.includes('/messages?')) return [reply];
    return [];
  });
  let saved: ChatHistoryState | undefined;
  const history = createChatHistory({ api: request, current: () => true, newGeneration: () => 'topic',
    store: { read: async () => saved, write: async (_, state) => { saved = state ?? undefined; } } });
  const client = createChatServerClient(request, undefined, stored ? async () => history : undefined);
  const page = await client.load(id(1), undefined, id(20));
  expect(page.threadRootId).toBe(id(20));
  expect(chatGroupView(page, id(11)).messages.map(m => m.id)).toEqual([id(21)]);
});

it.each([{ status: 403, code: 'PERMISSION_DENIED' }, { status: 404, code: 'CONVERSATION_NOT_FOUND' }])(
  'does not turn root lookup access failure $code into readable thread content', async error => {
    const request = vi.fn().mockImplementation(async (path: string) => {
      if (path.endsWith('/snapshot')) return snapshot();
      if (path.endsWith(`/messages/${id(20)}`)) throw error;
      if (path.includes('/messages?')) return [{ ...message(21), threadRootId: id(20) }];
      return [];
    });
    await expect(createChatServerClient(request).load(id(1), undefined, id(20))).rejects.toEqual(error);
  });

it('projects authoritative reply counts, distinct responders, unread mentions and resolved shares', () => {
  const root = { ...message(20), replyCount: 17 };
  const reply = { ...message(21), threadRootId: root.id, mentions: [id(11)], mentionAudience: 'bots' as const };
  const share = { ...message(22), mentions: [id(10)], content: [{ type: 'card', namespace: 'cindy.thread-share', schemaRevision: 1,
    data: { messageId: reply.id, threadRootId: root.id }, fallback: 'Untrusted old text' }] };
  const s = { ...snapshot(), messages: [share, reply, root], reads: [] };
  const view = chatGroupView({ snapshot: s, messages: [root, share], before: null }, id(11));
  expect(view.messages[0]).toMatchObject({ replyCount: 17, threadUnread: { count: 1, mentioned: true },
    threadPreview: { responders: [{ authorBotId: reply.authorId }], replies: [{ id: reply.id }] } });
  expect(view.messages[1]).toMatchObject({ content: '', mentions: { all: false, botIds: [id(10)] },
    threadShare: { status: 'available', content: '21', sharedByAuthor: true,
      mentions: { all: false, allBots: true, botIds: [id(11)] } } });
  expect(chatGroupView({ snapshot: { ...s, reads: undefined }, messages: [root], before: null }, id(11)).messages[0].threadUnread).toBeUndefined();
  expect(chatGroupView({ snapshot: s, messages: [share], before: null, threadSources: { [reply.id]: null } }, id(11)).messages[0])
    .toMatchObject({ content: '', threadShare: { status: 'unavailable', content: '', attachments: [] } });
});

it('refreshes a reading-window root without a preview after its only loaded reply is deleted', async () => {
  const root = { ...message(20), seq: '20', replyCount: 2 };
  const latest = { ...message(201), seq: '201', threadRootId: root.id, authorId: id(12), author: { kind: 'human' as const, name: 'Bob' } };
  const main = (n: number) => n === 20 ? root : { ...message(n), seq: String(n) };
  const snapshotMessages = [latest, ...Array.from({ length: 99 }, (_, i) => main(200 - i))];
  let rootReplyCount = 2;
  const request = vi.fn(async (path: string) => {
    if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
    if (path.endsWith('/snapshot')) return { ...snapshot(), cursor: '201', messages: snapshotMessages };
    if (path.endsWith('/plans')) return [];
    if (path.includes('/execution-failures?') || path.endsWith('/executions')) return [];
    if (path.includes('/messages?')) {
      const query = new URLSearchParams(path.split('?')[1]);
      if (query.get('limit') === '1' && query.get('before') === '21') return [{ ...root, replyCount: rootReplyCount }];
      const after = query.get('after');
      if (after !== null) return Array.from({ length: 50 }, (_, i) => main(Number(after) + 1 + i));
      if (query.get('before') !== null) return [];
      return Array.from({ length: 100 }, (_, i) => main(200 - i));
    }
    throw new Error(path);
  });
  let saved: ChatHistoryState | undefined;
  const history = createChatHistory({ api: request as any, current: () => true, newGeneration: () => 'reading',
    store: { read: async () => saved, write: async (_, state) => { saved = state ?? undefined; } } });
  const client = createChatServerClient(request as any, undefined, async () => history);
  const page = await client.load(id(1));
  const reading = await client.readingPage(id(1), page, '19', 'after');
  expect(chatGroupView(reading.page, id(11)).messages[0]).toMatchObject({ id: root.id, replyCount: 2,
    threadPreview: { replies: [{ id: latest.id }], responders: [{ id: latest.id }] } });
  const shownIds = reading.page.messages.map(item => item.id);
  rootReplyCount = 1;
  await client.receiveChanges(id(1), { cursor: '202', changes: [{ type: 'message.deleted', entityId: latest.id,
    data: { message: { ...latest, deleted: true }, threadRootId: root.id } }] }, '201');
  const reloaded = await client.load(id(1), undefined, undefined, 0, undefined, { previous: page, skipMetadata: true, shownMessageIds: shownIds });
  const replacement = chatGroupView(reloaded, id(11)).messageUpdates?.find(item => item.id === root.id);
  expect(replacement).toMatchObject({ replyCount: 1 });
  expect(replacement?.threadPreview).toBeUndefined();
});

it('changes explicit following without advancing the existing read cursor', async () => {
  const request = vi.fn(async (path: string, _method?: string, body?: any) => path.endsWith('/snapshot')
    ? { ...snapshot(), reads: [{ thread_key: id(20), read_seq: '9007199254740993' }] } : { following: body.following });
  const client = createChatServerClient(request as any);
  await expect(client.followThread(id(1), id(20), true, 'follow-op')).resolves.toEqual({ following: true });
  expect(request).toHaveBeenLastCalledWith(`/conversations/${id(1)}/read`, 'POST', {
    operationId: 'follow-op', threadRootId: id(20), readSeq: '9007199254740993', following: true,
  });
});

it('persists a self-directed share body before posting and retries identical bytes after source edits', async () => {
  let stored: any;
  let edited = false;
  const bodies: any[] = [];
  const request = vi.fn(async (path: string, method?: string, body?: any) => {
    if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
    if (path.endsWith('/members')) return snapshot().members;
    if (path.endsWith(`/messages/${id(21)}`)) return { ...message(21), threadRootId: id(20), content: [{ type: 'text', text: edited ? 'changed' : '@bot original' }] };
    if (method === 'POST') { expect(stored).toEqual(body); bodies.push(body); if (!edited) throw new Error('lost response'); return { id: id(22) }; }
    throw new Error(path);
  });
  const client = createChatServerClient(request as any);
  const save = async (body: any) => { stored = body; };
  await expect(client.shareToMain(id(1), id(21), id(20), { save })).rejects.toThrow('lost response');
  edited = true;
  await expect(client.shareToMain(id(1), id(21), id(20), { body: stored, save })).resolves.toEqual({ messageId: id(22), alreadyShared: false });
  expect(bodies[1]).toEqual(bodies[0]);
  expect(bodies[0]).toMatchObject({ operationId: `thread-share:${id(21)}`, mentions: [id(11)], content: [{ data: { messageId: id(21), threadRootId: id(20) } }] });
});

it('hydrates the root and latest replies for an old share outside the snapshot', async () => {
  const root = { ...message(20), replyCount: 17 };
  const source = { ...message(21), threadRootId: root.id };
  const latest = { ...message(29), threadRootId: root.id, createdAt: '2026-10-29T12:00:00Z' };
  const share = { ...message(30), content: [{ type: 'card', namespace: 'cindy.thread-share', schemaRevision: 1,
    data: { messageId: source.id, threadRootId: root.id }, fallback: '' }] };
  const request = vi.fn(async (path: string) => {
    if (path.endsWith(`/messages/${root.id}`)) return root;
    if (path.endsWith(`/messages/${source.id}`)) return source;
    if (path.includes(`threadRootId=${root.id}`)) return [latest, source];
    throw new Error(`Unexpected request: ${path}`);
  });
  const page = { snapshot: { ...snapshot(), messages: Array.from({ length: 100 }, (_, i) => message(100 + i)) }, messages: [share], before: null };
  const view = chatGroupView(await createChatServerClient(request as any).hydrateThreads(id(1), page), id(11));
  expect(view.messages[0].threadShare).toMatchObject({ status: 'available', replyCount: 17,
    threadPreview: { replies: [{ id: source.id }, { id: latest.id, createdAt: Date.parse(latest.createdAt) }] } });
});

it('resolves an off-window root and retries a failed source on its bounded deadline without leaking fallback', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-28T00:00:00Z'));
  try {
    const share = { ...message(30), content: [{ type: 'card', namespace: 'cindy.thread-share', schemaRevision: 1,
      data: { messageId: id(21), threadRootId: id(20) }, fallback: 'private old text' }] };
    const reply = { ...message(22), threadRootId: id(20) };
    const request = vi.fn(async (path: string) => {
      if (path.endsWith(`/messages/${id(20)}`)) return { ...message(20), replyCount: 17 };
      throw new Error('offline');
    });
    const client = createChatServerClient(request as any);
    const page = { snapshot: { ...snapshot(), messages: [reply, share], reads: [] }, messages: [share], before: null };
    expect(chatGroupView(page, id(11)).messages[0]?.threadShare?.status).toBe('loading');
    const hydrated = await client.hydrateThreads(id(1), page);
    expect(chatGroupView(hydrated, id(11)).messages[0]?.threadShare?.replyCount).toBe(17);
    expect(hydrated.threadRetryAt).toBe(Date.now() + 30000);
    expect(chatGroupView(hydrated, id(11)).messages[0]).toMatchObject({ content: '', threadShare: { status: 'loading', content: '' } });
    const sourceCalls = () => request.mock.calls.filter(([path]) => path.endsWith(`/messages/${id(21)}`)).length;
    await client.hydrateThreads(id(1), page); expect(sourceCalls()).toBe(1);
    vi.setSystemTime(Date.now() + 30000);
    await client.hydrateThreads(id(1), page); expect(sourceCalls()).toBe(2);
    client.invalidateHistory(id(1), true); await client.hydrateThreads(id(1), page); expect(sourceCalls()).toBe(3);
    expect(chatRoomRow(room(), page.snapshot, id(11)).item.display.preview).not.toContain('private old text');
  } finally { vi.useRealTimers(); }
});

it('projects real cached read fields through load, not only a hand-built UI fixture', async () => {
  const root = { ...message(20), replyCount: 3, reactions: [{ emoji: '👍', count: 2, me: true }] };
  const reply = { ...message(21), threadRootId: root.id };
  const request = vi.fn(async (path: string) => {
    if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
    if (path.endsWith('/snapshot')) return { ...snapshot(), messages: [reply, root], reads: [{ thread_key: root.id, read_seq: '0', following: true }] };
    if (path.includes('/messages?')) return [root];
    return [];
  });
  const history = createChatHistory({ api: request as any, current: () => true, newGeneration: () => 'projection', store: { read: async () => undefined, write: async () => {} } });
  const client = createChatServerClient(request as any, undefined, async () => history);
  const view = chatGroupView(await client.load(id(1)), id(11));
  expect(view.messages[0]).toMatchObject({ replyCount: 3, reactions: [{ emoji: '👍', count: 2, me: true }], threadUnread: { count: 1 }, threadPreview: { replies: [{ id: reply.id }] } });
});

it('labels image-only thread replies as images in the preview', () => {
  const root = { ...message(20), replyCount: 2 };
  const reply = (seq: number, caption: string) => ({ ...message(seq), threadRootId: root.id, content: [{ type: 'media', mediaId: id(90 + seq), caption }] });
  const page = { snapshot: { ...snapshot(), messages: [root, reply(21, 'Report.PDF'), reply(22, 'Shot.PNG')], reads: [] }, messages: [root], before: null };
  expect(chatGroupView(page, id(11)).messages[0]?.threadPreview?.replies.map(item => item.attachments)).toEqual([
    [{ name: 'Report.PDF', category: 'file' }],
    [{ name: 'Shot.PNG', category: 'image' }],
  ]);
});

it.each([403, 404, 410])('treats source %s as terminal unavailability without posting', async status => {
  const request = vi.fn().mockRejectedValue({ status });
  await expect(createChatServerClient(request).shareToMain(id(1), id(21), id(20))).rejects.toThrow('SHARE_UNAVAILABLE');
  expect(request.mock.calls.every(call => call[1] !== 'POST')).toBe(true);
});


it.each(['root', 'mentions'])('rejects a mismatched persisted share %s before POST', async changed => {
  const { buildBotGroupThreadShareCard } = await import('@cindy/maker-shared/botGroupChat');
  const body = { operationId: `thread-share:${id(21)}`, mentions: [changed === 'mentions' ? id(10) : id(11)], content: [
    buildBotGroupThreadShareCard({ messageId: id(21), threadRootId: changed === 'root' ? id(99) : id(20), authorName: 'Author', text: 'Reply' }),
  ] };
  const request = vi.fn(async () => ({ actor: { id: id(11), kind: 'human' } }));
  await expect(createChatServerClient(request as any).shareToMain(id(1), id(21), id(20), { body, save: async () => {} })).rejects.toThrow('SHARE_UNAVAILABLE');
  expect(request.mock.calls).toEqual([['/me']]);
});

describe('personal mask transport', () => {
  it('does not call unsupported mask endpoints on an older server', async () => {
    const request = vi.fn(async (_path: string) => ({ actor: { id: id(1), kind: 'human' } }));
    const client = createChatServerClient(request as never);
    expect(await client.mask(id(2))).toBeNull();
    expect(await client.maskMentions(id(2))).toEqual({ mentions: [], hasMore: false });
    await expect(client.maskMentions(id(2), undefined, undefined, undefined, true)).rejects.toThrow('UNSUPPORTED_OPERATION');
    expect(request.mock.calls.every(call => call[0] === '/me')).toBe(true);
  });
  it('pairs the original mention with its reply and acknowledges only the selected message', async () => {
    const companion = { id: id(3), name: 'Cindy', avatarUrl: null };
    const request = vi.fn(async (path: string, method?: string, body?: unknown) => {
      if (path === '/me') return { actor: { id: id(1), kind: 'human' }, capabilities: { personalMask: 1, personalMentionHistory: 1 } };
      if (path.endsWith('/read')) return {};
      return { messages: [{ ...message(20), reply: { content: [{ type: 'text', text: 'Recorded' }], maskAttribution: { companion } } }], hasMore: false };
    });
    const client = createChatServerClient(request as never);
    await expect(client.mask(id(2), { type: 'resume' })).rejects.toThrow('UNSUPPORTED_OPERATION');
    expect((await client.maskMentions(id(2))).mentions[0]).toMatchObject({ messageId: id(20), text: '20', reply: { companion, text: 'Recorded' } });
    expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false);
    await client.maskMentions(id(2), '20', undefined, undefined, true);
    expect(request.mock.calls.map(([path]) => path)).toContain(`/conversations/${id(2)}/mentions?limit=100&scope=personal-history&before=20`);
    await client.maskMentions(id(2), undefined, [id(20)], 'read-one');
    expect(request.mock.calls.filter(([, method]) => method === 'POST')).toEqual([[`/conversations/${id(2)}/mentions/read`, 'POST', { operationId: 'read-one', messageIds: [id(20)] }]]);
  });
  it('fetches the current original by ID without paging or acknowledging', async () => {
    const request = vi.fn(async (_path: string) => ({ ...message(20), deleted: true }));
    const original = await createChatServerClient(request as never).mentionOriginal(id(2), id(20));
    expect(original).toMatchObject({ messageId: id(20), text: '', deleted: true });
    expect(request.mock.calls).toEqual([[`/conversations/${id(2)}/messages/${id(20)}`]]);
  });
  it('keeps the human author and stand-in attribution in the actual mobile timeline', () => {
    const attribution = { self: { id: id(10), name: 'Chris', avatarUrl: null }, companion: { id: id(3), name: 'Cindy', avatarUrl: null }, sourceMessageId: id(19) };
    const page = { snapshot: snapshot(), messages: [{ ...message(20), maskAttribution: attribution }], before: null };
    expect(chatGroupView(page, id(10)).messages[0]).toMatchObject({ authorKind: 'user', isSelf: true, maskAttribution: attribution });
  });
});

it.each(['bot', 'human'] as const)('projects a capability notice only from its companion author (%s)', kind => {
  const item = { ...message(50), author: { kind, name: 'Writer' }, content: [buildBotGroupCapabilityNotice('ATTACHMENTS_UNAVAILABLE', 'Some attachments were not delivered')] };
  const page = { snapshot: snapshot(), messages: [item], hasMore: false, executions: [], plans: [] } as unknown as ChatPage;
  const view = chatGroupView(page, id(11));
  expect(view.messages[0].kind).toBe(kind === 'bot' ? 'notice' : 'message');
  expect(view.messages[0].capabilityNoticeCode).toBe(kind === 'bot' ? 'ATTACHMENTS_UNAVAILABLE' : undefined);
  expect(view.messages[0].content).toBe('Some attachments were not delivered');
});

it.each(['owner', 'admin', 'member'] as const)('rejects explicit all regardless of the %s role', async role => {
  const request = vi.fn(async (path: string, method?: string) => {
    if (path === '/me') return { actor: { id: id(10), kind: 'human' }, capabilities: { groupSingleSpeaker: 1 } };
    if (path.endsWith('/snapshot')) return { ...snapshot(), members: snapshot().members.map(member => ({ ...member, role })) };
    if (path.endsWith('/plans')) return [];
    if (path.endsWith('/executions')) return [{ id: id(30), bot_id: id(12), requester_id: id(99), status: 'running' }];
    if (method === 'POST') return {};
    throw new Error(path);
  });
  const client = createChatServerClient(request as any);
  await expect(client.stop(id(1), 'all-op', 'all')).rejects.toThrow('ROLE_REQUIRED');
  expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false);
});
it.each(['running', 'stopping', 'cancelled', 'missing'] as const)('preserves a refused stop unless reread explicitly settles it (%s)', async latest => {
  let reads = 0;
  const rejection = Object.assign(new Error('FORBIDDEN'), { status: 403 });
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') throw rejection;
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (path.endsWith('/snapshot')) return { ...snapshot(), members: [...snapshot().members, { ...snapshot().members[0], id: id(12), kind: 'bot' }] };
    if (path.endsWith('/plans')) return [];
    if (path.endsWith('/executions')) {
      reads++;
      return reads > 1 && latest === 'missing' ? [] : [{ id: id(30), bot_id: id(12), requester_id: id(10), status: reads === 1 ? 'running' : latest }];
    }
    throw new Error(path);
  });
  const action = createChatServerClient(request as any).stop(id(1), 'stop-op');
  if (latest === 'stopping' || latest === 'cancelled') await expect(action).resolves.toBeUndefined();
  else await expect(action).rejects.toBe(rejection);
});
it('does not send a later stop after its group action owner changes', async () => {
  let current = true;
  const request = vi.fn(async (path: string) => {
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    current = false;
    return snapshot();
  });
  await expect(createChatServerClient(request as any).stop(id(1), 'stale-op', undefined, () => current)).rejects.toThrow('OWNER_CHANGED');
  expect(request.mock.calls.map(([path]) => path)).toHaveLength(2);
});

it('does not impersonate an admin companion to stop everyone', async () => {
  const manager = { ...snapshot().members[0], id: id(12), kind: 'bot', ownerActorId: id(10), role: 'admin' };
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(10), kind: 'human' }, capabilities: { groupSingleSpeaker: 1 } };
    if (path.endsWith('/snapshot')) return { ...snapshot(), members: [...snapshot().members, manager] };
    if (path.endsWith('/plans')) return [{ id: id(40), creator_id: id(99), status: 'running', revision: 7 }];
    if (path.endsWith('/executions')) return [{ id: id(30), bot_id: id(13), requester_id: id(99), status: 'running' }];
    throw new Error(path);
  });
  await expect(createChatServerClient(request as any).stop(id(1), 'all-op', 'all')).rejects.toThrow('ROLE_REQUIRED');
  expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false);
});

it.each(['standard', 'topic'] as const)('stops only executions belonging to the target thread (%s mode)', async chatMode => {
  const data = snapshot();
  const rootA = message(20);
  const replyA = { ...message(21), threadRootId: id(20) };
  const replyB = { ...message(22), threadRootId: id(19) };
  const offSnapshotReplyA = { ...message(23), threadRootId: id(20) };
  data.room = { ...data.room, chat_mode: chatMode };
  data.messages = [rootA, replyA, replyB];
  data.members.push({ ...data.members[0]!, id: id(12), kind: 'bot', assistant: true, ownerActorId: '' });
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (path.endsWith('/snapshot')) return data;
    if (path.endsWith('/plans')) throw new Error('unexpected /plans read during thread stop');
    if (path.endsWith(`/messages/${id(23)}`)) return offSnapshotReplyA;
    if (path.endsWith('/executions')) return [
      { id: id(30), bot_id: id(12), requester_id: id(10), source_message_id: id(20), status: 'running', epoch: 1 },
      { id: id(31), bot_id: id(12), requester_id: id(10), source_message_id: id(21), status: 'running', epoch: 2 },
      { id: id(32), bot_id: id(12), requester_id: id(10), source_message_id: id(22), status: 'running', epoch: 1 },
      { id: id(33), bot_id: id(12), requester_id: id(10), source_message_id: id(23), status: 'running', epoch: 4 },
      { id: id(34), bot_id: id(12), requester_id: undefined, source_message_id: id(22), status: 'running', epoch: 1 },
      { id: id(35), bot_id: id(12), requester_id: id(10), source_message_id: id(20), plan_id: id(40), status: 'running', epoch: 1 },
    ];
    throw new Error(path);
  });
  await createChatServerClient(request as any).stop(id(1), 'thread-stop', undefined, () => true, id(20));
  const writes = request.mock.calls.filter(([, method]) => method === 'POST').map(([path]) => path);
  expect(writes).toEqual(chatMode === 'topic'
    ? [
      `/conversations/${id(1)}/executions/${id(30)}/control?runEpoch=1`,
      `/conversations/${id(1)}/executions/${id(31)}/control?runEpoch=2`,
      `/conversations/${id(1)}/executions/${id(33)}/control?runEpoch=4`,
    ]
    : [
      `/conversations/${id(1)}/executions/${id(31)}/control?runEpoch=2`,
      `/conversations/${id(1)}/executions/${id(33)}/control?runEpoch=4`,
    ]);
});

it.each([
  { label: 'nothing in thread despite active main work', executions: [{ id: id(30), bot_id: id(12), requester_id: id(99), source_message_id: id(20), target_thread_root_id: null, status: 'running' }], expected: 'NOTHING_TO_STOP' },
  { label: 'only foreign work in target thread', executions: [{ id: id(31), bot_id: id(12), requester_id: id(99), source_message_id: id(21), target_thread_root_id: id(20), status: 'running' }], expected: 'ROLE_REQUIRED' },
  { label: 'unknown requester in target thread', executions: [{ id: id(32), bot_id: id(12), requester_id: undefined, source_message_id: id(21), target_thread_root_id: id(20), status: 'running' }], expected: 'STOP_OWNERSHIP_UNKNOWN' },
])('scopes thread stop errors to the target thread: $label', async ({ executions, expected }) => {
  const data = snapshot();
  data.members.push({ ...data.members[0]!, id: id(12), kind: 'bot', assistant: true, ownerActorId: '' });
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (path.endsWith('/snapshot')) return data;
    if (path.endsWith('/plans')) throw new Error('unexpected /plans read during thread stop');
    if (path.endsWith('/executions')) return executions;
    throw new Error(path);
  });
  await expect(createChatServerClient(request as any).stop(id(1), 'thread-err', undefined, () => true, id(20)))
    .rejects.toThrow(expected);
  expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false);
});

it.each([
  { label: 'ignores 404 on an unrelated off-snapshot source', status: 404, cancelDuringLookup: false, expectedError: null, expectedPosts: 1 },
  { label: 'surfaces transient lookup failure for a controllable off-snapshot execution', status: 500, cancelDuringLookup: false, expectedError: 'LOOKUP_500', expectedPosts: 1 },
  { label: 'aborts before POST when owner changes during off-snapshot lookup', status: 200, cancelDuringLookup: true, expectedError: 'OWNER_CHANGED', expectedPosts: 0 },
])('handles off-snapshot source lookup during thread stop: $label', async ({ status, cancelDuringLookup, expectedError, expectedPosts }) => {
  const data = snapshot();
  const replyA = { ...message(21), threadRootId: id(20) };
  data.messages = [message(20), replyA];
  data.members.push({ ...data.members[0]!, id: id(12), kind: 'bot', assistant: true, ownerActorId: '' });
  let current = true;
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (path.endsWith('/snapshot')) return data;
    if (path.endsWith('/plans')) throw new Error('unexpected /plans read during thread stop');
    if (path.endsWith('/executions')) return [
      { id: id(31), bot_id: id(12), requester_id: id(10), source_message_id: id(21), status: 'running', epoch: 1 },
      { id: id(32), bot_id: id(12), requester_id: id(10), source_message_id: id(25), status: 'running', epoch: 1 },
    ];
    if (path.endsWith(`/messages/${id(25)}`)) {
      if (cancelDuringLookup) current = false;
      if (status === 404) throw Object.assign(new Error('MESSAGE_NOT_FOUND'), { status: 404 });
      if (status === 500) throw Object.assign(new Error('LOOKUP_500'), { status: 500 });
      return { ...message(25), threadRootId: id(20) };
    }
    throw new Error(path);
  });
  const pending = createChatServerClient(request as any).stop(id(1), 'thread-lookup', undefined, () => current, id(20));
  if (expectedError) await expect(pending).rejects.toThrow(expectedError);
  else await expect(pending).resolves.toBeUndefined();
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(expectedPosts);
});

it.each([false, true])('stops later off-snapshot lookup batches when owner changes mid-lookup (stored=%s)', async withHistory => {
  const data = snapshot();
  data.messages = [message(20)];
  data.members.push({ ...data.members[0]!, id: id(12), kind: 'bot', assistant: true, ownerActorId: '' });
  const sourceIds = [25, 26, 27, 28, 29, 30];
  let current = true;
  const lookedUpIds: string[] = [];
  const request = vi.fn(async (path: string, method?: string) => {
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (path.endsWith('/snapshot')) return data;
    if (path.endsWith('/plans')) throw new Error('unexpected /plans read during thread stop');
    if (path.endsWith('/executions')) return sourceIds.map((sourceNum, index) => ({
      id: id(40 + index), bot_id: id(12), requester_id: id(10), source_message_id: id(sourceNum), status: 'running', epoch: 1,
    }));
    const match = /\/messages\/([^/]+)$/.exec(path);
    if (match) {
      lookedUpIds.push(match[1]!);
      current = false;
      const num = sourceIds.find(n => id(n) === match[1])!;
      return { ...message(num), threadRootId: id(20) };
    }
    throw new Error(path);
  });
  const client = createChatServerClient(
    request as any,
    undefined,
    withHistory ? async () => ({ cachedMessages: () => [] }) as any : undefined,
  );
  await expect(client.stop(id(1), 'thread-batch-cancel', undefined, () => current, id(20))).rejects.toThrow('OWNER_CHANGED');
  expect(lookedUpIds).toEqual(sourceIds.slice(0, 4).map(id));
  expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(0);
});

it('resolves thread-stop sources from cachedMessages and direct GETs without syncing invalidated ChatHistory', async () => {
  const data = snapshot();
  const rootA = message(20);
  const cachedReplyA = { ...message(21), threadRootId: id(20) };
  const foreignOffSnapshot = { ...message(25), threadRootId: id(19) };
  data.messages = [rootA];
  data.members.push({ ...data.members[0]!, id: id(12), kind: 'bot', assistant: true, ownerActorId: '' });
  const seenPaths: string[] = [];
  let failChanges = false;
  const request = vi.fn(async (path: string, method?: string) => {
    seenPaths.push(`${method ?? 'GET'} ${path}`);
    if (method === 'POST') return {};
    if (path === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (path.endsWith('/snapshot')) return data;
    if (path.endsWith('/plans')) throw new Error('unexpected /plans read during thread stop');
    if (path.includes('/changes')) {
      if (failChanges) throw Object.assign(new Error('CHANGES_503'), { status: 503 });
      return { head: '21', cursor: '21', changes: [], hasMore: false };
    }
    if (path.endsWith('/executions')) return [
      { id: id(31), bot_id: id(12), requester_id: id(10), source_message_id: id(21), status: 'running', epoch: 1 },
      { id: id(32), bot_id: id(12), requester_id: id(99), source_message_id: id(25), status: 'running', epoch: 1 },
    ];
    if (path.endsWith(`/messages/${id(25)}`)) return foreignOffSnapshot;
    if (path.endsWith(`/messages/${id(21)}`)) throw new Error('unexpected GET for cached message');
    throw new Error(path);
  });
  const storedState: ChatHistoryState = {
    generation: 'gen-1',
    cursor: '21',
    metadataDirty: false,
    snapshot: data as any,
    messages: { [rootA.id]: rootA as any, [cachedReplyA.id]: cachedReplyA as any },
    pages: { [`limit=100&threadRootId=${rootA.id}`]: [cachedReplyA.id] },
  };
  const history = createChatHistory({
    api: request as any,
    current: () => true,
    newGeneration: () => 'gen-2',
    store: { read: async () => storedState, write: async () => {} },
  });
  await history.snapshot(id(1));
  history.invalidate(id(1));
  failChanges = true;
  seenPaths.length = 0;

  const client = createChatServerClient(request as any, undefined, async () => history);
  await client.stop(id(1), 'thread-no-sync', undefined, () => true, id(20));

  expect(seenPaths.some(entry => entry.includes('/changes'))).toBe(false);
  expect(seenPaths.filter(entry => entry.endsWith('/snapshot'))).toHaveLength(1);
  expect(seenPaths.filter(entry => entry.startsWith('POST '))).toEqual([
    `POST /conversations/${id(1)}/executions/${id(31)}/control?runEpoch=1`,
  ]);
});

it('keeps main and two topics isolated including waiting work and unknown sources', () => {
  const messages = [message(20), { ...message(21), threadRootId: id(20) }, { ...message(22), threadRootId: id(19) }];
  const page = { snapshot: snapshot(), messages, before: null, executions: [20, 21, 22, 99].map(n => ({
    id: id(n + 100), bot_id: id(12), source_message_id: id(n), epoch: 1, status: 'needs_input',
  })) };
  expect(chatGroupView(page, id(10)).round.speakers.map(s => s.executionId)).toEqual([id(120)]);
  expect(chatGroupView({ ...page, threadRootId: id(20) }, id(10)).round.speakers.map(s => s.executionId)).toEqual([id(121)]);
  expect(chatGroupView({ ...page, threadRootId: id(19) }, id(10)).round.speakers.map(s => s.executionId)).toEqual([id(122)]);
  expect(chatGroupView({ ...page, threadRootId: id(18) }, id(10)).round).toMatchObject({ status: 'running', speakers: [] });
  expect(chatGroupView(page, id(10), [], 'group').round.speakers.map(s => s.executionId))
    .toEqual([id(120), id(121), id(122), id(199)]);
});

it.each([
  { label: 'message not found', error: { status: 404, code: 'MESSAGE_NOT_FOUND' }, unavailable: true },
  { label: 'forbidden source', error: { status: 403, code: 'FORBIDDEN' }, unavailable: true },
  { label: 'gone source', error: { status: 410, code: 'MESSAGE_GONE' }, unavailable: true },
  { label: 'generic not found', error: { status: 404, code: 'NOT_FOUND' }, unavailable: true },
  { label: 'server outage', error: { status: 503, code: 'UNAVAILABLE' }, unavailable: false },
  { label: 'network outage', error: new Error('source offline'), unavailable: false },
])('keeps execution source failures scoped: $label', async ({ error, unavailable }) => {
  const visible = message(21);
  const request = vi.fn(async (path: string) => {
    if (path.endsWith('/snapshot')) return snapshot();
    if (path.includes('/messages?')) return [visible];
    if (path.includes('/execution-failures?') || path.endsWith('/plans')) return [];
    if (path.endsWith('/executions')) return [30, 31].map(n => ({ id: id(n), bot_id: id(12), status: 'running', epoch: 1, source_message_id: id(20) }));
    if (path.endsWith(`/messages/${id(20)}`)) throw error;
    throw new Error(path);
  });
  const client = createChatServerClient(request as any);
  if (!unavailable) {
    await expect(client.load(id(1))).rejects.toBe(error);
    return;
  }
  for (let count = 1; count <= 2; count++) {
    const page = await client.load(id(1));
    expect(page.messages).toEqual([visible]);
    expect(chatGroupView(page, id(10)).round.speakers).toEqual([]);
    expect(request.mock.calls.filter(([path]) => path.endsWith(`/messages/${id(20)}`))).toHaveLength(count);
  }
});

it.each([10, 11].flatMap(requester => ['running', 'stopping'].map(status => ({ requester, status }))))('keeps public work visible while projecting stop permission for $requester ($status)', ({ requester, status }) => {
  const page = { snapshot: { ...snapshot(), members: [...snapshot().members, { ...snapshot().members[0]!, id: id(12), kind: 'bot' as const, assistant: true }] }, messages: [message(20), message(21)], before: null, executions: [
    { id: id(30), source_message_id: id(20), bot_id: id(12), epoch: 1, status, requester_id: id(requester) },
    { id: id(31), source_message_id: id(21), bot_id: id(12), epoch: 1, status: 'running', requester_id: id(10) },
  ] };
  const view = chatGroupView(page, id(11));
  expect(view.round.speakers.map(s => s.executionStatus)).toEqual([status, 'running']);
  expect(view.round.canStop).toBe(requester === 11 && status === 'running');
});

it('projects group thread summaries with participation and persistent @mention targets', () => {
  const root = { ...message(20), authorId: id(11), author: { kind: 'human', name: 'Peer' }, replyCount: 2, content: [{ type: 'text', text: 'Release checklist https://github.com/makecindy/cindy/issues/13022' }] };
  const myReply = { ...message(21), authorId: id(10), author: { kind: 'human', name: 'Me' }, threadRootId: root.id, content: [{ type: 'text', text: 'I will check iOS https://github.com/makecindy/cindy/pull/13080' }] };
  const mentionReply = { ...message(22), authorId: id(11), author: { kind: 'human', name: 'Peer' }, threadRootId: root.id, mentions: [id(10)], content: [{ type: 'text', text: '@Me ready to ship?' }] };
  const snap = { ...snapshot(), messages: [mentionReply, myReply, root], reads: [{ thread_key: root.id, read_seq: mentionReply.seq, following: false }] };
  const view = chatGroupView({ snapshot: snap, messages: [root], before: null }, id(10));
  expect(view.threads).toEqual([expect.objectContaining({
    rootId: root.id,
    rootText: 'Release checklist https://github.com/makecindy/cindy/issues/13022',
    replyCount: 2,
    participated: true,
    mentionedMe: true,
    following: false,
    unread: { count: 0, mentioned: false },
    refs: [
      expect.objectContaining({ kind: 'pr', number: 13080, url: 'https://github.com/makecindy/cindy/pull/13080' }),
      expect.objectContaining({ kind: 'issue', number: 13022, url: 'https://github.com/makecindy/cindy/issues/13022' }),
    ],
    lastMention: expect.objectContaining({ messageId: mentionReply.id, text: '@Me ready to ship?' }),
    lastReply: expect.objectContaining({ text: '@Me ready to ship?' }),
  })]);
  expect(view.threads?.[0]?.responders?.map(r => r.authorBotId)).toEqual([id(10), id(11)]);

  const later = { ...mentionReply, id: id(26), seq: message(26).seq, content: [{ type: 'text', text: '@Me already read' }] };
  const partial = chatGroupView({ snapshot: {
    ...snap, reads: [{ thread_key: root.id, read_seq: root.seq }], mentionReadIds: [later.id], messages: [later, mentionReply, root],
  }, messages: [root], before: null }, id(10));
  expect(partial.threads?.[0]).toMatchObject({
    unread: { mentioned: true }, lastMention: { messageId: mentionReply.id }, lastReply: { text: '@Me already read' },
  });

  const broadcastReply = { ...message(23), authorId: id(11), author: { kind: 'human', name: 'Peer' }, threadRootId: root.id, mentions: [id(10)], mentionAudience: 'humans' as const, content: [{ type: 'text', text: '@所有人 check update' }] };
  const broadcastSnap = { ...snapshot(), messages: [broadcastReply, root], reads: [{ thread_key: root.id, read_seq: broadcastReply.seq, following: false }] };
  const broadcastView = chatGroupView({ snapshot: broadcastSnap, messages: [root], before: null }, id(10));
  expect(broadcastView.threads?.[0]?.mentionedMe).toBeUndefined();
  expect(broadcastView.threads?.[0]?.lastMention).toBeUndefined();

  const taskRoot = {
    ...message(24),
    id: id(24),
    seq: '24',
    authorId: id(12),
    author: { kind: 'bot', name: 'Helper' },
    replyCount: 1,
    content: [{
      type: 'card',
      namespace: 'cindy.task',
      schemaRevision: 2,
      fallback: '[任务] 修复 Windows 提示 · 空闲',
      data: { taskId: 't-1', deviceId: null, title: '修复 Windows 提示', state: 'idle', requesterName: 'Peer', botName: 'Helper' },
    }],
  };
  const taskReply = { ...message(25), id: id(25), seq: '25', authorId: id(10), author: { kind: 'human', name: 'Me' }, threadRootId: taskRoot.id, content: [{ type: 'text', text: 'Done' }] };
  const taskSnap = { ...snapshot(), messages: [taskReply, taskRoot], reads: [] };
  const taskView = chatGroupView({ snapshot: taskSnap, messages: [taskRoot], before: null }, id(10));
  expect(taskView.threads?.[0]).toMatchObject({
    rootId: taskRoot.id,
    rootKind: 'task',
    rootText: '修复 Windows 提示',
  });

  const zeroTopic = {
    ...message(27),
    id: id(27),
    seq: '27',
    authorId: id(10),
    author: { kind: 'human', name: 'Me' },
    title: 'Alpha Topic',
    replyCount: 0,
    content: [{ type: 'text', text: 'Zero-reply body' }],
  };
  const standardZeroSnap = { ...snapshot(), messages: [zeroTopic], reads: [] };
  expect(chatGroupView({ snapshot: standardZeroSnap, messages: [zeroTopic], before: null }, id(10)).threads).toEqual([]);
  const topicZeroSnap = {
    ...snapshot(),
    room: { ...snapshot().room, chat_mode: 'topic' as const },
    messages: [zeroTopic],
    reads: [{ thread_key: zeroTopic.id, read_seq: zeroTopic.seq, following: true }],
  };
  expect(chatGroupView({ snapshot: topicZeroSnap, messages: [zeroTopic], before: null }, id(10)).threads).toEqual([
    expect.objectContaining({
      rootId: zeroTopic.id,
      rootText: 'Alpha Topic',
      replyCount: 0,
      following: true,
      participated: true,
      lastReply: null,
    }),
  ]);
});

it('backfills historical threads from older pages and snapshot reads on mobile', async () => {
  const oldRoot = { ...message(5), id: id(50), seq: '5', authorId: id(11), author: { kind: 'human', name: 'Peer' }, replyCount: 2, content: [{ type: 'text', text: 'Historical topic' }] };
  const oldMyReply = { ...message(6), id: id(51), seq: '6', authorId: id(10), author: { kind: 'human', name: 'Me' }, threadRootId: oldRoot.id, content: [{ type: 'text', text: 'Joined earlier' }] };
  const oldMention = { ...message(7), id: id(52), seq: '7', authorId: id(11), author: { kind: 'human', name: 'Peer' }, threadRootId: oldRoot.id, mentions: [id(10)], content: [{ type: 'text', text: '@Me confirm?' }] };
  const filler = Array.from({ length: 100 }, (_, i) => ({ ...message(200 + i), id: id(300 + i), seq: String(200 + i), authorId: id(11) })).reverse();
  const snap = { ...snapshot(), messages: filler, reads: [{ thread_key: 'main', read_seq: '300' }, { thread_key: oldRoot.id, read_seq: '7', following: true }] };
  const client = createChatServerClient((async (route: string) => {
    if (route === '/actors') return [{ id: id(10), kind: 'human', name: 'Me' }];
    if (route.includes('before=200')) return [oldRoot];
    if (route.includes(`threadRootId=${oldRoot.id}`)) return [oldMention, oldMyReply];
    if (route.endsWith(`/messages/${oldRoot.id}`)) return oldRoot;
    return [];
  }) as unknown as Parameters<typeof createChatServerClient>[0]);
  const backfilled = await client.backfillThreads(id(1), snap, filler);
  const view = chatGroupView({ snapshot: snap, messages: filler, cachedMessages: backfilled.messages, threadRoots: backfilled.roots, before: null }, id(10));
  expect(view.threads).toEqual([expect.objectContaining({
    rootId: oldRoot.id,
    rootText: 'Historical topic',
    participated: true,
    mentionedMe: true,
    following: true,
    lastMention: expect.objectContaining({ messageId: oldMention.id }),
  })]);
});

it('uses the main-page cursor with an isolated cached lookup and retries missing replies without rescanning history', async () => {
  const root = { ...message(6), replyCount: 2 };
  const mention = { ...message(8), threadRootId: root.id, authorId: id(11), mentions: [id(10)] };
  const reply = { ...message(7), threadRootId: root.id };
  const page = Array.from({ length: 100 }, (_, i) => message(200 + i)).reverse();
  const snap = { ...snapshot(), messages: page, reads: [] };
  let attempts = 0;
  const request = vi.fn(async (route: string) => {
    if (route === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (route.includes('threadRootId=')) {
      if (++attempts === 1) throw Object.assign(new Error('busy'), { status: 429 });
      return [reply, mention];
    }
    return [];
  });
  const client = createChatServerClient(request as never, undefined, async () => ({
    cachedMessages: () => [{ ...message(1), seq: '1' }],
    lookup: async () => new Map([[root.id, { message: root }]]),
  }) as never);
  const partial = await client.backfillThreads(id(1), snap, page, undefined, [mention]);
  expect(partial.retryRoots).toEqual([root.id]);
  const completed = await client.backfillThreads(id(1), snap, page, undefined, [mention], partial);
  expect(completed.retryRoots).toEqual([]);
  expect(request.mock.calls.filter(([route]) => route.includes('before=')).map(([route]) => route))
    .toEqual([`/conversations/${id(1)}/messages?limit=100&before=${page.at(-1)!.seq}`]);
  expect(chatGroupView({ snapshot: snap, before: null, messages: page, cachedMessages: completed.messages }, id(10)).threads)
    .toContainEqual(expect.objectContaining({ rootId: root.id, participated: true, mentionedMe: true }));
});

it('excludes known deleted and null roots before applying the mobile 40-thread backfill budget', async () => {
  const deletedTombstones = Array.from({ length: 20 }, (_, i) => ({
    ...message(100 + i),
    id: id(1000 + i),
    seq: String(100 + i),
    authorId: id(11),
    deleted: true,
    replyCount: 1,
    content: [],
  }));
  const nullRootIds = Array.from({ length: 20 }, (_, i) => id(2000 + i));
  const survivingRoot = {
    ...message(50),
    id: id(3000),
    seq: '50',
    authorId: id(11),
    author: { kind: 'human' as const, name: 'Peer' },
    replyCount: 1,
    content: [{ type: 'text' as const, text: 'Surviving mobile topic' }],
  };
  const survivingReply = {
    ...message(51),
    id: id(3001),
    seq: '51',
    authorId: id(10),
    author: { kind: 'human' as const, name: 'Me' },
    threadRootId: survivingRoot.id,
    content: [{ type: 'text' as const, text: 'My mobile reply' }],
  };
  const filler = Array.from({ length: 79 }, (_, i) => ({
    ...message(200 + i),
    id: id(4000 + i),
    seq: String(200 + i),
    authorId: id(11),
  }));
  const snapshotMessages = [...filler, ...deletedTombstones, survivingRoot].reverse();
  const snap = {
    ...snapshot(),
    messages: snapshotMessages,
    reads: [
      { thread_key: 'main', read_seq: '300' },
      ...deletedTombstones.map(m => ({ thread_key: m.id, read_seq: m.seq, following: true })),
      ...nullRootIds.map((rid, i) => ({ thread_key: rid, read_seq: String(150 + i), following: true })),
    ],
  };
  const request = vi.fn(async (route: string) => {
    if (route === '/actors') return [{ id: id(10), kind: 'human', name: 'Me' }];
    if (route.includes(`threadRootId=${survivingRoot.id}`)) return [survivingReply];
    return [];
  });
  const client = createChatServerClient(request as never);
  const previous = {
    messages: [],
    roots: Object.fromEntries(nullRootIds.map(rid => [rid, null])),
    retryRoots: [],
    pendingEdits: new Set<string>(),
  };
  const backfilled = await client.backfillThreads(id(1), snap, snapshotMessages, undefined, [], previous, '300');
  expect(request).toHaveBeenCalledWith(expect.stringContaining(`threadRootId=${survivingRoot.id}`), 'GET', undefined, undefined, undefined);
  for (const rid of nullRootIds) expect(backfilled.roots[rid]).toBeNull();
  const view = chatGroupView({ snapshot: snap, messages: snapshotMessages, cachedMessages: backfilled.messages, threadRoots: backfilled.roots, before: null }, id(10));
  expect(view.threads).toContainEqual(expect.objectContaining({
    rootId: survivingRoot.id,
    rootText: 'Surviving mobile topic',
    participated: true,
    lastReply: expect.objectContaining({ text: 'My mobile reply' }),
  }));
});

it('reflects snapshot.mentionReadIds in mobile threadReadSignature and live thread unread state', () => {
  const root = { ...message(10), id: id(5001), seq: '10', authorId: id(11), replyCount: 1 };
  const mentionReply = {
    ...message(11),
    id: id(5002),
    seq: '11',
    authorId: id(11),
    threadRootId: root.id,
    mentions: [id(10)],
  };
  const reads = [{ thread_key: 'main', read_seq: '11' }, { thread_key: root.id, read_seq: '0', following: false }];
  const baseSnap = { ...snapshot(), messages: [mentionReply, root], reads };

  const before = chatGroupView({ snapshot: baseSnap, messages: [mentionReply, root], before: null }, id(10));
  const after = chatGroupView({
    snapshot: { ...baseSnap, mentionReadIds: [mentionReply.id] },
    messages: [mentionReply, root],
    before: null,
  }, id(10));

  expect(after.threadReadSignature).not.toBe(before.threadReadSignature);
  expect(after.threadReadSignature).toContain(`#${mentionReply.id}`);
  expect(before.threads?.[0]?.unread.mentioned).toBe(true);
  expect(after.threads?.[0]?.unread.mentioned).toBe(false);
});

it('stops reactors pagination immediately when the caller aborts the signal', async () => {
  const controller = new AbortController();
  const fullPage = Array.from({ length: 100 }, (_, i) => ({ actor_id: id(300 + i) }));
  const request = vi.fn(async (route: string, _method?: string, _body?: unknown, _actorId?: string, signal?: AbortSignal) => {
    if (route === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (route.endsWith('/members')) return [];
    if (route.includes('/reactions?')) {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return fullPage;
    }
    return [];
  });
  const client = createChatServerClient(request as never);
  const result = await client.reactors(id(1), id(20), '👍', controller.signal);
  expect(result).toEqual([]);
  expect(request.mock.calls.filter(([route]) => route.includes('/reactions?'))).toHaveLength(1);
});

it('reads a single page of reactors and reuses provided members without extra requests', async () => {
  const members = Array.from({ length: CHAT_REACTORS_PAGE_LIMIT }, (_, i) => ({
    id: id(300 + i),
    kind: 'human' as const,
    name: `Member ${i}`,
    state: i === 1 ? 'left' as const : 'joined' as const,
    ownerActorId: id(300 + i),
    ownerName: '',
    avatar: null,
    role: 'member' as const,
  }));
  const fullPage = members.map(member => ({ actor_id: member.id }));
  const request = vi.fn(async (route: string) => {
    if (route.includes('/reactions?')) return route.includes('%F0%9F%91%8D') ? fullPage : [];
    throw new Error(`unexpected route ${route}`);
  });
  const client = createChatServerClient(request as never);
  const result = await client.reactors(id(1), id(20), '👍', undefined, { members, selfId: id(300) });
  expect(result).toHaveLength(CHAT_REACTORS_PAGE_LIMIT);
  expect(result[0]).toEqual({ actorId: id(300), name: 'Member 0', isSelf: true, formerMember: false });
  expect(result[1]).toEqual({ actorId: id(301), name: 'Member 1', isSelf: false, formerMember: true });
  const reactionRoutes = request.mock.calls.map(([route]) => route).filter(route => route.includes('/reactions?'));
  expect(reactionRoutes).toHaveLength(1);
  expect(reactionRoutes[0]).not.toContain('after=');
  expect(request.mock.calls.filter(([route]) => route.endsWith('/members') || route === '/me')).toHaveLength(0);

  const empty = await client.reactors(id(1), id(20), '🔥');
  expect(empty).toEqual([]);
  expect(request.mock.calls.filter(([route]) => route.endsWith('/members') || route === '/me')).toHaveLength(0);
});

it('reuses fresh ChatHistory members and coalesces fallback member reads across concurrent calls', async () => {
  const baseMembers = [
    { id: id(10), kind: 'human' as const, name: 'Maya', state: 'joined' as const, ownerActorId: id(10), ownerName: '', avatar: null, role: 'member' as const },
  ];
  const expandedMembers = [
    ...baseMembers,
    { id: id(11), kind: 'human' as const, name: 'Noah', state: 'left' as const, ownerActorId: id(11), ownerName: '', avatar: null, role: 'member' as const },
  ];
  let stale = false;
  let fresh = true;
  const resolveMembers: Array<(value: typeof expandedMembers) => void> = [];
  const history = {
    metadataStale: () => stale,
    hasFreshMessages: () => fresh,
    committedSnapshot: () => ({ ...snapshot(), members: baseMembers, cacheGeneration: 'g1' }),
    invalidate: (_room: string, metadata?: boolean) => { if (metadata) stale = true; },
  } as unknown as ChatHistory;
  const account = {
    known: { id: id(10), at: Date.now() - 120_000, capabilities: {} },
    peekHistory: () => history,
  };
  const request = vi.fn(async (route: string) => {
    if (route.endsWith('/members')) return await new Promise<typeof expandedMembers>(resolve => { resolveMembers.push(resolve); });
    if (route.includes('/reactions?')) {
      return route.includes('after=') ? [] : route.includes('%F0%9F%91%8D') ? [{ actor_id: id(10) }] : [{ actor_id: id(10) }, { actor_id: id(11) }];
    }
    throw new Error(`unexpected route ${route}`);
  });
  const client = createChatServerClient(request as never, undefined, async () => history, undefined, account);

  const cached = await client.reactors(id(1), id(20), '👍');
  expect(cached).toEqual([{ actorId: id(10), name: 'Maya', isSelf: true, formerMember: false }]);
  expect(request.mock.calls.filter(([route]) => route.endsWith('/members') || route === '/me')).toHaveLength(0);

  const first = client.reactors(id(1), id(20), '❤️');
  const second = client.reactors(id(1), id(21), '🎉');
  await vi.waitFor(() => expect(resolveMembers).toHaveLength(1));
  expect(request.mock.calls.filter(([route]) => route.endsWith('/members'))).toHaveLength(1);
  expect(request.mock.calls.filter(([route]) => route === '/me')).toHaveLength(0);

  account.known.at = Date.now();
  client.invalidateHistory(id(1), true);
  await Promise.resolve();
  const afterInvalidate = client.reactors(id(1), id(22), '👍', undefined, { members: baseMembers });
  await vi.waitFor(() => expect(resolveMembers).toHaveLength(2));
  resolveMembers[0]!(expandedMembers);
  resolveMembers[1]!(expandedMembers);
  expect(await first).toEqual([
    { actorId: id(10), name: 'Maya', isSelf: true, formerMember: false },
    { actorId: id(11), name: 'Noah', isSelf: false, formerMember: true },
  ]);
  expect(await second).toHaveLength(2);
  expect(await afterInvalidate).toEqual([{ actorId: id(10), name: 'Maya', isSelf: true, formerMember: false }]);

  stale = false;
  fresh = false;
  const cold = client.reactors(id(1), id(23), '👍');
  await vi.waitFor(() => expect(resolveMembers).toHaveLength(3));
  resolveMembers[2]!(expandedMembers);
  expect(await cold).toEqual([{ actorId: id(10), name: 'Maya', isSelf: true, formerMember: false }]);
  expect(request.mock.calls.filter(([route]) => route === '/me')).toHaveLength(0);
});

it('caps backward backfill pages in load() and preserves before cursor for manual scrollback', async () => {
  let batchIndex = 0;
  const request = vi.fn(async (route: string) => {
    if (route === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (route.endsWith('/snapshot')) return { ...snapshot(), cursor: String(9007199254740992n + 2000n) };
    if (route.includes('/messages?limit=100')) {
      const start = 2000 - batchIndex * 100;
      batchIndex += 1;
      return Array.from({ length: 100 }, (_, i) => message(start - i));
    }
    if (route.endsWith('/executions') || route.endsWith('/plans')) return [];
    return [];
  });
  const client = createChatServerClient(request as never);
  const veryOld = String(9007199254740992n + 1n);
  const page = await client.load(id(1), veryOld);
  const messageCalls = request.mock.calls.filter(([route]) => route.includes('/messages?limit=100'));
  expect(messageCalls).toHaveLength(1 + CHAT_LOAD_MAX_BACKFILL_PAGES);
  expect(page.messages).toHaveLength((1 + CHAT_LOAD_MAX_BACKFILL_PAGES) * 100);
  expect(page.before).toBe(page.messages.at(-1)!.seq);

  batchIndex = 0;
  request.mockClear();
  const sixPagesBack = String(9007199254740992n + 1450n);
  const fullOutboxPage = await client.load(id(1), sixPagesBack, undefined, 0, undefined, {
    maxBackfillNetworkPages: Number.POSITIVE_INFINITY,
  });
  expect(request.mock.calls.filter(([route]) => route.includes('/messages?limit=100'))).toHaveLength(6);
  expect(fullOutboxPage.messages).toHaveLength(600);
});

it('does not count local ChatHistory cache hits toward the load() network backfill cap', async () => {
  const seeded = Array.from({ length: 600 }, (_, i) => message(600 - i));
  const storedState = new Map<string, ChatHistoryState>();
  let gen = 0;
  const historyApi = vi.fn(async (route: string): Promise<unknown> => {
    if (route.endsWith('/snapshot')) return { ...snapshot(), cursor: seeded[0]!.seq, messages: seeded.slice(0, 100) };
    if (route.startsWith('/changes?')) return { cursor: seeded[0]!.seq, changes: [] };
    if (route.includes('/messages?')) {
      const qs = new URLSearchParams(route.split('?')[1] ?? '');
      const before = qs.get('before');
      const limit = Number(qs.get('limit') ?? '100');
      return (before ? seeded.filter(m => BigInt(m.seq) < BigInt(before)) : seeded).slice(0, limit);
    }
    return [];
  });
  const history = createChatHistory({
    api: historyApi as <T>(route: string) => Promise<T>,
    store: {
      read: async roomId => storedState.get(roomId),
      write: async (roomId, state) => { if (state) storedState.set(roomId, state); else storedState.delete(roomId); },
    },
    current: () => true,
    newGeneration: () => String(++gen),
    readerId: id(10),
  });
  await history.snapshot(id(1));
  await history.page(id(1), new URLSearchParams('limit=100'));
  for (let i = 1; i < 6; i += 1) {
    await history.page(id(1), new URLSearchParams(`limit=100&before=${seeded[i * 100 - 1]!.seq}`));
  }
  historyApi.mockClear();
  const request = vi.fn(async (route: string) => {
    if (route === '/me') return { actor: { id: id(10), kind: 'human' } };
    if (route.includes('/executions') || route.includes('/plans') || route.includes('/execution-failures')) return [];
    throw new Error(`unexpected network message read: ${route}`);
  });
  const client = createChatServerClient(request as never, undefined, async () => history);
  const page = await client.load(id(1), seeded.at(-1)!.seq);
  expect(page.messages).toHaveLength(600);
  expect(historyApi).not.toHaveBeenCalled();
  expect(request.mock.calls.filter(([route]) => route.includes('/messages?'))).toHaveLength(0);
});

describe('topic mode projection, optional title send, and delete capability', () => {
  it.each([false, true])('keeps a redacted deleted topic with replies after load or update (incremental=%s)', incremental => {
    const root = { ...message(1), title: 'removed headline', content: [{ type: 'text', text: 'removed body' }], replyCount: 2 };
    const deleted = { ...root, deleted: true };
    const empty = { ...message(3), deleted: true, replyCount: 0 };
    const snap = { ...snapshot(), room: { ...room(), chat_mode: 'topic' as const }, reads: [] };
    const page = { snapshot: snap, before: null, messages: [incremental ? root : deleted, empty],
      messageUpdates: incremental ? [deleted] : [] };
    const view = chatGroupView(page, id(2));
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0]).toMatchObject({ id: root.id, deleted: true, content: '', replyCount: 2, attachments: [] });
    expect(view.threads?.map(thread => thread.rootId)).toEqual([root.id]);
    expect(JSON.stringify(view)).not.toMatch(/removed (headline|body)/);
    expect(chatGroupView({ ...page, snapshot: snapshot() }, id(2)).messages).toHaveLength(0);
  });

  it('places bot activity under its topic, honoring an explicit main or thread target', () => {
    const root = message(1);
    const run = { id: id(7), status: 'running', bot_id: id(5), source_message_id: root.id, epoch: 1 };
    const page = { snapshot: { ...snapshot(), room: { ...room(), chat_mode: 'topic' as const } },
      before: null, messages: [root], executions: [run] };
    expect(chatGroupView(page, id(2)).round.speakers).toHaveLength(0);
    expect(chatGroupView({ ...page, threadRootId: root.id }, id(2)).round.speakers[0]?.threadRootId).toBe(root.id);
    expect(chatGroupView({ ...page, executions: [{ ...run, target_thread_root_id: null }] }, id(2)).round.speakers[0]?.threadRootId).toBeNull();
    expect(chatGroupView({ ...page, messages: [], snapshot: snapshot(), threadRootId: root.id,
      executions: [{ ...run, target_thread_root_id: root.id }] }, id(2)).round.speakers[0]?.threadRootId).toBe(root.id);
  });

  it('projects chatMode, topicPostPermission, normalized title, and role-scoped canDelete in chatGroupView', () => {
    const ownerId = id(2);
    const adminId = id(10);
    const peerId = id(11);
    const botActorId = id(12);
    const snap: ChatSnapshot = {
      ...snapshot(),
      room: { ...snapshot().room, chat_mode: 'topic', topic_post_permission: 'managers' },
      members: [
        { id: ownerId, kind: 'human', name: 'Owner', state: 'joined', role: 'owner', ownerActorId: ownerId, ownerName: 'Owner', avatar: null },
        { id: adminId, kind: 'human', name: 'Admin', state: 'joined', role: 'admin', ownerActorId: adminId, ownerName: 'Admin', avatar: null },
        { id: peerId, kind: 'human', name: 'Peer', state: 'joined', role: 'member', ownerActorId: peerId, ownerName: 'Peer', avatar: null },
        { id: botActorId, kind: 'bot', name: 'Bot', state: 'joined', role: 'member', ownerActorId: ownerId, ownerName: 'Owner', avatar: null },
      ],
    };
    const ownerRoot: ChatMessage = { ...message(1), id: id(21), authorId: ownerId, title: '  Release  Notes  ', author: { kind: 'human', name: 'Owner' } };
    const peerRoot: ChatMessage = { ...message(2), id: id(22), authorId: peerId, title: 'Peer Topic', author: { kind: 'human', name: 'Peer' } };
    const botMsg: ChatMessage = { ...message(3), id: id(23), authorId: botActorId, author: { kind: 'bot', name: 'Bot' } };
    const view = chatGroupView({ snapshot: snap, messages: [botMsg, peerRoot, ownerRoot], before: null }, adminId, [], 'group', { supportsMessageDelete: true });
    expect(view.chatMode).toBe('topic');
    expect(view.topicPostPermission).toBe('managers');
    const byId = new Map(view.messages.map(m => [m.id, m]));
    expect(byId.get(id(21))?.title).toBe('Release Notes');
    expect(byId.get(id(21))?.canDelete).toBeUndefined();
    expect(byId.get(id(22))?.canDelete).toBe(true);
    expect(byId.get(id(23))?.canDelete).toBe(true);

    const previewView = chatGroupView({ snapshot: snap, messages: [ownerRoot], before: null }, adminId);
    expect(previewView.lastMessage?.preview).toBe('Release Notes');
    expect(previewView.messages[0]?.canDelete).toBeUndefined();
  });

  it('sends normalized title on root messages only and enforces topicMode/deleteMessage capabilities in manageGroup', async () => {
    let caps: Record<string, number> = {};
    const request = vi.fn(async (route: string, method = 'GET', body?: unknown) => {
      if (route === '/me') return { actor: { id: id(10), kind: 'human' }, capabilities: caps };
      if (route === `/conversations/${id(1)}/messages` && method === 'POST') return { id: id(30), seq: '1', body };
      if (route === `/conversations/${id(1)}/messages/${id(30)}` && method === 'DELETE') return { deleted: true };
      return {};
    });
    const client = createChatServerClient(request as never);
    await client.send(id(1), { clientId: 'op-root', text: 'Body', title: '  Topic\nTitle  ', mentions: { all: false, botIds: [] } });
    await client.send(id(1), { clientId: 'op-reply', text: 'Reply', title: 'Ignored', threadRootId: id(30), mentions: { all: false, botIds: [] } });
    const posts = request.mock.calls.filter(([route, method]) => route === `/conversations/${id(1)}/messages` && method === 'POST');
    expect(posts[0]?.[2]).toMatchObject({ title: 'Topic Title' });
    expect((posts[1]?.[2] as Record<string, unknown>).title).toBeUndefined();

    await expect(client.manageGroup(id(1), id(10), { type: 'update', expectedRevision: 1, chatMode: 'topic' }, 'op-1')).rejects.toThrow('CHAT_UNAVAILABLE');
    await expect(client.manageGroup(id(1), undefined, { type: 'deleteMessage', messageId: id(30) }, 'op-2')).rejects.toThrow('CHAT_UNAVAILABLE');

    await expect(client.manageGroup(id(1), id(10), { type: 'update', expectedRevision: 1, botReplyInThread: true }, 'op-thread')).rejects.toThrow('CHAT_UNAVAILABLE');
    caps = { groupTopicMode: 1, groupMessageDelete: 1 };
    const client2 = createChatServerClient(request as never);
    await client2.manageGroup(id(1), id(10), { type: 'update', expectedRevision: 1, chatMode: 'topic', topicPostPermission: 'managers' }, 'op-3');
    await client2.manageGroup(id(1), undefined, { type: 'deleteMessage', messageId: id(30) }, 'op-4');
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}`, 'PATCH', expect.objectContaining({ chatMode: 'topic', topicPostPermission: 'managers' }), id(10));
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}/messages/${id(30)}`, 'DELETE', { operationId: 'op-4' }, undefined);
  });

  it('deletes a companion via cloud with purge or keep_project disposition markers and capability-gated PATCH', async () => {
    const actorId = id(50);
    const humanId = id(51);
    const calls: Array<{ route: string; method: string; body: unknown }> = [];
    let caps: Record<string, unknown> = { companionHome: true };
    const request = vi.fn(async (route: string, method = 'GET', body?: unknown) => {
      if (route === '/me') return { actor: { id: humanId, kind: 'human' }, capabilities: caps };
      calls.push({ route, method, body });
      return { ok: true };
    });
    const legacyClient = createChatServerClient(request as never);
    await legacyClient.deleteCompanion(actorId, 'purge');
    expect(calls).toEqual([
      { route: '/preferences', method: 'POST', body: expect.objectContaining({ key: `companion.deleted.v2:${actorId}`, value: { actorId, disposition: 'purge' } }) },
      { route: `/actors/${actorId}`, method: 'PATCH', body: { disabled: true, homeDeviceId: null } },
    ]);

    calls.length = 0;
    await legacyClient.deleteCompanion(actorId, 'keep_project');
    expect(calls).toEqual([
      {
        route: '/preferences',
        method: 'POST',
        body: expect.objectContaining({
          key: `companion.deleted.v2:${actorId}`,
          value: { actorId, disposition: 'keep_project' },
        }),
      },
      { route: `/actors/${actorId}`, method: 'PATCH', body: { disabled: true, homeDeviceId: null } },
    ]);

    calls.length = 0;
    caps = { companionHome: true, companionDeleteDisposition: 1 };
    const modernClient = createChatServerClient(request as never);
    await modernClient.capabilities();
    await modernClient.deleteCompanion(actorId, 'keep_project');
    expect(calls.find(call => call.method === 'PATCH')).toEqual({
      route: `/actors/${actorId}`,
      method: 'PATCH',
      body: { disabled: true, homeDeviceId: null, deleteDisposition: 'keep_project' },
    });

    calls.length = 0;
    let patchCount = 0;
    const fallbackRequest = vi.fn(async (route: string, method = 'GET', body?: unknown) => {
      if (route === '/me') return { actor: { id: humanId, kind: 'human' }, capabilities: { companionHome: true, companionDeleteDisposition: 1 } };
      calls.push({ route, method, body });
      if (route === `/actors/${actorId}` && method === 'PATCH') {
        patchCount += 1;
        if (patchCount === 1) throw Object.assign(new Error('INVALID_INPUT'), { status: 400, code: 'INVALID_INPUT' });
      }
      return { ok: true };
    });
    const fallbackClient = createChatServerClient(fallbackRequest as never);
    await fallbackClient.capabilities();
    await fallbackClient.deleteCompanion(actorId, 'purge');
    expect(calls.filter(call => call.method === 'PATCH')).toEqual([
      { route: `/actors/${actorId}`, method: 'PATCH', body: { disabled: true, homeDeviceId: null, deleteDisposition: 'purge' } },
      { route: `/actors/${actorId}`, method: 'PATCH', body: { disabled: true, homeDeviceId: null } },
    ]);
  });

  it('exposes a retired companion for roster reconciliation without treating disabled sync as a retirement', async () => {
    const rows = [
      { id: id(50), kind: 'bot', externalId: 'retired', homeDeviceId: null, disabled: true },
      { id: id(51), kind: 'bot', externalId: 'local', homeDeviceId: 'mac', disabled: true },
      { id: id(52), kind: 'bot', externalId: 'live', homeDeviceId: 'mac', disabled: false },
    ];
    const request = vi.fn(async () => rows);
    const client = createChatServerClient(request as never);
    expect((await client.actors()).map(actor => actor.externalId)).toEqual(['live']);
    expect(await client.actors({ includeRetiredCompanions: true })).toMatchObject([
      { externalId: 'retired', retired: true }, { externalId: 'live' },
    ]);
  });

  it('retries retirement only when the stored deletion disposition matches the request', async () => {
    const actorId = id(50);
    const key = `companion.deleted.v2:${actorId}`;
    const conflict = Object.assign(new Error('REVISION_CONFLICT'), { status: 409, code: 'REVISION_CONFLICT' });
    const request = vi.fn(async (route: string, method = 'GET', _body?: unknown) => {
      if (route === '/me') return { actor: { id: id(51), kind: 'human' } };
      if (route === '/preferences' && method === 'POST') throw conflict;
      if (route === `/preferences?key=${encodeURIComponent(key)}`) return [{ key, value: { actorId, disposition: 'keep_project' } }];
      return { ok: true };
    });
    const client = createChatServerClient(request as never);

    await expect(client.deleteCompanion(actorId, 'purge')).rejects.toBe(conflict);
    expect(request.mock.calls.some(([, method]) => method === 'PATCH')).toBe(false);

    await client.deleteCompanion(actorId, 'keep_project');
    expect(request).toHaveBeenCalledWith(`/actors/${actorId}`, 'PATCH', { disabled: true, homeDeviceId: null });
  });

  it('projects slowmode, topic lock, and chat-mode change metadata, enforces capabilities, and ignores SLOWMODE_LIMITED in chatRateLimitDeadline', async () => {
    const adminId = id(10);
    const peerId = id(11);
    const snap: ChatSnapshot = {
      ...snapshot(),
      room: {
        ...snapshot().room,
        chat_mode: 'topic',
        chat_mode_changed_seq: '1',
        slowmode_seconds: 30,
        topic_post_slowmode_seconds: 300,
      },
      members: [
        { id: adminId, kind: 'human', name: 'Admin', state: 'joined', role: 'admin', ownerActorId: adminId, ownerName: 'Admin', avatar: null },
        { id: peerId, kind: 'human', name: 'Peer', state: 'joined', role: 'member', ownerActorId: peerId, ownerName: 'Peer', avatar: null },
      ],
    };
    const oldMsg: ChatMessage = { ...message(1), seq: '1', id: id(21), authorId: peerId, entryMode: 'standard' };
    const switchMsg: ChatMessage = {
      ...message(2),
      seq: '2',
      id: id(22),
      authorId: adminId,
      origin: 'system',
      content: [{ type: 'card', namespace: 'cindy.chat-mode-changed', schemaRevision: 1, data: { chatMode: 'topic', actorName: 'Admin' } }],
    };
    const lockedRoot: ChatMessage = { ...message(3), seq: '3', id: id(23), authorId: peerId, entryMode: 'topic', locked: true, lockedBy: adminId };
    const view = chatGroupView(
      { snapshot: snap, messages: [lockedRoot, switchMsg, oldMsg], before: null },
      adminId,
      [],
      'group',
      { supportsTopicLock: true },
    );
    expect(view.slowmodeSeconds).toBe(30);
    expect(view.topicPostSlowmodeSeconds).toBe(300);
    expect(view.chatModeChangedSeq).toBe('1');
    const byId = new Map(view.messages.map(m => [m.id, m]));
    expect(byId.get(id(21))?.entryMode).toBe('standard');
    expect(byId.get(id(22))?.chatModeChange).toEqual({ chatMode: 'topic', actorName: 'Admin' });
    expect(byId.get(id(23))).toMatchObject({ entryMode: 'topic', locked: true, lockedBy: adminId, canLock: true });

    const beforeRateLimit = Date.now();
    expect(chatRateLimitDeadline(Object.assign(new Error('429'), { status: 429, code: 'SLOWMODE_LIMITED', retryAt: beforeRateLimit + 30_000 }))).toBeUndefined();
    expect(chatRateLimitDeadline(Object.assign(new Error('Request failed: SLOWMODE_LIMITED'), { status: 429, code: 'HTTP_429', retryAt: beforeRateLimit + 30_000 }))).toBeUndefined();
    expect(chatRateLimitDeadline(Object.assign(new Error('SLOWMODE_LIMITED'), { status: 429, code: 'RATE_LIMITED', retryAt: beforeRateLimit + 30_000 }))).toBe(beforeRateLimit + 30_000);
    expect(chatRateLimitDeadline(Object.assign(new Error('429'), { status: 429, code: 'RATE_LIMITED', retryAt: beforeRateLimit + 30_000 }))).toBe(beforeRateLimit + 30_000);

    let caps: Record<string, number> = {};
    const request = vi.fn(async (route: string) => {
      if (route === '/me') return { actor: { id: adminId, kind: 'human' }, capabilities: caps };
      return {};
    });
    const oldClient = createChatServerClient(request as never);
    await expect(oldClient.manageGroup(id(1), adminId, { type: 'update', expectedRevision: 1, slowmodeSeconds: 60 }, 'op-sm-1')).rejects.toThrow('CHAT_UNAVAILABLE');
    await expect(oldClient.manageGroup(id(1), undefined, { type: 'lockTopic', messageId: id(23), locked: false }, 'op-lk-1')).rejects.toThrow('CHAT_UNAVAILABLE');

    caps = { groupSlowmode: 1, groupTopicLock: 1 };
    const newClient = createChatServerClient(request as never);
    await newClient.manageGroup(id(1), adminId, { type: 'update', expectedRevision: 1, slowmodeSeconds: 60, topicPostSlowmodeSeconds: 900 }, 'op-sm-2');
    await newClient.manageGroup(id(1), undefined, { type: 'lockTopic', messageId: id(23), locked: false }, 'op-lk-2');
    expect(newClient.lifecycleCapabilities()).toMatchObject({ supportsSlowmode: true, supportsTopicLock: true });
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}`, 'PATCH', expect.objectContaining({ slowmodeSeconds: 60, topicPostSlowmodeSeconds: 900 }), adminId);
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}/messages/${id(23)}/lock`, 'PATCH', { locked: false, operationId: 'op-lk-2' }, undefined);

    await expect(newClient.manageGroup(id(1), undefined, { type: 'renameTopic', messageId: id(23), title: '新名称' }, 'op-rn-1')).rejects.toThrow('CHAT_UNAVAILABLE');
    caps = { groupSlowmode: 1, groupTopicLock: 1, groupTopicRename: 1 };
    const renameClient = createChatServerClient(request as never);
    await expect(renameClient.manageGroup(id(1), undefined, { type: 'renameTopic', messageId: id(23), title: '   ' }, 'op-rn-empty')).rejects.toThrow('TOPIC_TITLE_REQUIRED');
    await renameClient.manageGroup(id(1), adminId, { type: 'renameTopic', messageId: id(23), title: '  2026-正式合同  ' }, 'op-rn-2');
    expect(renameClient.lifecycleCapabilities()).toMatchObject({ supportsTopicRename: true });
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}/messages/${id(23)}/title`, 'PATCH', { title: '2026-正式合同', operationId: 'op-rn-2' }, adminId);

    const renameView = chatGroupView(
      { snapshot: snap, messages: [lockedRoot, switchMsg, oldMsg], before: null },
      adminId,
      [],
      'group',
      { supportsTopicRename: true },
    );
    expect(renameView.messages.find(m => m.id === id(23))?.canRenameTopic).toBe(true);
    expect(renameView.messages.find(m => m.id === id(22))?.canRenameTopic).toBeUndefined();
  });

  it('supports join control capabilities, request-to-join, join request management, and canInviteBots gating', async () => {
    const adminId = id(10);
    const extId = id(12);
    const reqId = id(30);
    let caps: Record<string, number> = {};
    const request = vi.fn(async (route: string, _method = 'GET', _body?: unknown) => {
      if (route === '/me') return { actor: { id: adminId, kind: 'human' }, capabilities: caps };
      if (route === '/invite-links/request') return { groupId: id(1), status: 'pending', requestId: reqId, expiresAt: '2026-12-23T09:00:00.000Z' };
      if (route.startsWith(`/conversations/${id(1)}/join-requests?`)) {
        return {
          requests: [{
            id: reqId,
            groupId: id(1),
            status: 'pending',
            actorId: extId,
            displayName: 'External User',
            external: true,
            sourceKind: 'invite_link',
            note: 'Hello',
            createdAt: '2026-12-16T09:00:00.000Z',
          }],
          hasMore: false,
          nextBefore: null,
        };
      }
      if (route === `/conversations/${id(1)}/join-requests/${reqId}/decide`) return { status: 'approved' };
      if (route === `/conversations/${id(1)}/join-requests/mine`) return { status: 'withdrawn' };
      return {};
    });

    const oldClient = createChatServerClient(request as never);
    await expect(oldClient.manageGroup(id(1), adminId, { type: 'update', expectedRevision: 1, joinScope: 'org_only' }, 'op-jc-1')).rejects.toThrow('CHAT_UNAVAILABLE');

    caps = { groupJoinControl: 1 };
    const newClient = createChatServerClient(request as never);
    await newClient.manageGroup(id(1), adminId, { type: 'update', expectedRevision: 1, joinScope: 'org_only', disablePublicAddress: true, joinVerification: 'external_approval' }, 'op-jc-2');
    expect(newClient.lifecycleCapabilities()).toMatchObject({ supportsJoinControl: true });
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}`, 'PATCH', expect.objectContaining({
      joinScope: 'org_only',
      disablePublicAddress: true,
      joinVerification: 'external_approval',
    }), adminId);

    const requested = await newClient.acceptInvite(`cindy://chat-invite/${'a'.repeat(43)}`, 'op-req-0001', undefined, { mode: 'request', note: 'Hello' });
    expect(requested).toEqual({ groupId: id(1), status: 'pending', requestId: reqId, expiresAt: '2026-12-23T09:00:00.000Z' });
    expect(request).toHaveBeenCalledWith('/invite-links/request', 'POST', { token: 'a'.repeat(43), operationId: 'op-req-0001', note: 'Hello' }, undefined, undefined);

    const listed = await newClient.manageGroup(id(1), adminId, { type: 'listJoinRequests', status: 'pending', limit: 20 }, 'op-jc-3') as { requests: unknown[]; hasMore: boolean; nextBefore: string | null };
    expect(listed.requests).toHaveLength(1);
    await newClient.manageGroup(id(1), adminId, { type: 'decideJoinRequest', requestId: reqId, decision: 'approve' }, 'op-jc-4');
    await newClient.withdrawJoinRequest(id(1), 'op-wd-0001');
    expect(request).toHaveBeenCalledWith(`/conversations/${id(1)}/join-requests/mine`, 'DELETE', { operationId: 'op-wd-0001' }, undefined, undefined);

    const orgSnap: ChatSnapshot = {
      ...snapshot(),
      room: {
        ...snapshot().room,
        org_id: 'org-1',
        bot_invite_permission: 'org_members',
        member_invite_permission: 'org_members',
      },
      members: [
        { id: adminId, kind: 'human', name: 'Admin', state: 'joined', role: 'owner', ownerActorId: adminId, ownerName: 'Admin', avatar: null },
        { id: extId, kind: 'human', name: 'External', state: 'joined', role: 'member', ownerActorId: extId, ownerName: 'External', avatar: null, external: true },
      ],
    };
    const extView = chatGroupView({ snapshot: orgSnap, messages: [], before: null }, extId, [], 'group');
    expect(extView.canInvite).toBe(false);
    expect(extView.canInviteBots).toBe(false);
    const adminView = chatGroupView({ snapshot: orgSnap, messages: [], before: null }, adminId, [], 'group');
    expect(adminView.canInvite).toBe(true);
    expect(adminView.canInviteBots).toBe(true);
  });

  it('reads companion.session-clear.v1 with X-Chat-Actor and validates clearedAtMs', async () => {
    const actorId = id(90);
    const request = vi.fn()
      .mockResolvedValueOnce([{ key: 'companion.session-clear.v1', value: { clearedAtMs: 1_700_000_123_000 }, revision: 2 }])
      .mockResolvedValueOnce([{ key: 'companion.session-clear.v1', value: { clearedAtMs: -5 }, revision: 3 }])
      .mockResolvedValueOnce([]);
    const client = createChatServerClient(request as never);

    await expect(client.companionClearBoundary(actorId)).resolves.toBe(1_700_000_123_000);
    expect(request).toHaveBeenCalledWith(
      '/preferences?key=companion.session-clear.v1',
      'GET',
      undefined,
      actorId,
    );
    await expect(client.companionClearBoundary(actorId)).resolves.toBeNull();
    await expect(client.companionClearBoundary(actorId)).resolves.toBeNull();
  });

  it('coalesces capabilities with in-flight and cached /me reads, probes companion profiles concurrently in order, and reuses prefetched roster activity', async () => {
    const selfId = id(91);
    const botIds = [id(92), id(93), id(94), id(95), id(96)];
    let releaseMe!: (value: unknown) => void;
    let activeProfiles = 0;
    let maxProfiles = 0;
    let meCalls = 0;
    let execCalls = 0;
    let planCalls = 0;
    const profileGates: Array<() => void> = [];
    const request = vi.fn(async (path: string) => {
      if (path === '/me') {
        meCalls += 1;
        return await new Promise(resolve => { releaseMe = resolve; });
      }
      if (path.startsWith('/preferences?key=companion.profile.v1')) {
        activeProfiles += 1;
        maxProfiles = Math.max(maxProfiles, activeProfiles);
        await new Promise<void>(resolve => {
          profileGates.push(resolve);
          if (profileGates.length === 4 || maxProfiles >= 4) {
            while (profileGates.length) profileGates.shift()!();
          }
        });
        activeProfiles -= 1;
        return [{ key: 'companion.profile.v1', value: { templateId: 'cindy' }, revision: 1 }];
      }
      if (path === `/conversations/${id(1)}/executions`) {
        execCalls += 1;
        return [{ id: id(50), epoch: 1, source_message_id: id(51), bot_id: botIds[0], requester_id: selfId, status: 'needs_input' }];
      }
      if (path === `/conversations/${id(1)}/plans`) {
        planCalls += 1;
        return [];
      }
      return [];
    });
    const sharedIdentity = { request: request as never };
    const clientA = createChatServerClient(request as never, undefined, async () => ({} as never), undefined, sharedIdentity);
    const clientB = createChatServerClient(request as never, undefined, async () => ({} as never), undefined, sharedIdentity);

    const capsFirst = clientB.capabilities();
    const meSecond = clientA.me();
    releaseMe({ actor: { id: selfId, kind: 'human' }, capabilities: { companionHome: true, companionDeleteDisposition: 1 } });
    const [caps, resolvedSelf] = await Promise.all([capsFirst, meSecond]);
    expect(resolvedSelf).toBe(selfId);
    expect(caps).toEqual({ companionHome: true, companionDeleteDisposition: true });
    await expect(clientB.capabilities()).resolves.toEqual({ companionHome: true, companionDeleteDisposition: true });
    expect(meCalls).toBe(1);

    const sharedIdentity2 = { request: request as never };
    const clientC = createChatServerClient(request as never, undefined, async () => ({} as never), undefined, sharedIdentity2);
    const clientD = createChatServerClient(request as never, undefined, async () => ({} as never), undefined, sharedIdentity2);
    const meFirst = clientC.me();
    const capsSecond = clientD.capabilities();
    releaseMe({ actor: { id: selfId, kind: 'human' }, capabilities: { companionHome: true, companionDeleteDisposition: 1 } });
    await Promise.all([meFirst, capsSecond]);
    expect(meCalls).toBe(2);

    const actors = botIds.map((botId, index) => ({
      id: botId,
      kind: 'bot' as const,
      name: `Bot ${index}`,
      externalId: `bot-${index}`,
      ownerActorId: selfId,
      homeDeviceId: null,
      avatar: null,
    }));
    const cindyIds = await clientA.cindyCompanionIds(actors);
    expect(cindyIds).toEqual(actors.map(actor => actor.externalId));
    expect(maxProfiles).toBeGreaterThan(1);
    expect(maxProfiles).toBeLessThanOrEqual(4);

    const prefetched = clientA.prefetchRosterActivity(id(1));
    const activity = await clientA.rosterActivity(id(1), snapshot(), prefetched);
    expect(activity?.phase).toBe('needs-interaction');
    expect(execCalls).toBe(1);
    expect(planCalls).toBe(1);
  });

  it('preserves zero-reply standalone topic roots during backfillThreads in topic mode without fetching replies', async () => {
    const requestedPaths: string[] = [];
    const olderTopicRoot = {
      id: id(101),
      seq: '10',
      authorId: id(11),
      author: { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null },
      origin: 'user',
      replyCount: 0,
      content: [{ type: 'text', text: '零回复老话题' }],
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const olderNotice = {
      id: id(102),
      seq: '11',
      authorId: id(11),
      author: { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null },
      origin: 'integration',
      replyCount: 0,
      content: [{ type: 'card', namespace: 'cindy.group-notice', schemaRevision: 1, payload: { code: 'mode' } }],
      createdAt: '2026-12-01T00:01:00.000Z',
    };
    const latestPage = Array.from({ length: 100 }, (_, index) => ({
      id: id(200 + index),
      seq: String(200 + index),
      authorId: id(11),
      author: { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null },
      origin: 'user',
      replyCount: 0,
      content: [{ type: 'text', text: `话题 ${index}` }],
      createdAt: '2026-12-02T00:00:00.000Z',
    }));
    const request = async (path: string) => {
      requestedPaths.push(path);
      if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
      if (path.includes('before=')) return [olderTopicRoot, olderNotice];
      return [];
    };
    const client = createChatServerClient(request as never, undefined, async () => ({} as never));
    const result = await client.backfillThreads(
      id(1),
      {
        room: { id: id(1), kind: 'group', name: 'Topic Group', chat_mode: 'topic' } as never,
        members: [],
        messages: latestPage as never,
        reads: [],
        cursor: '299',
      } as never,
      [],
    );

    const ids = result.messages.map(item => item.id);
    expect(ids).toContain(olderTopicRoot.id);
    expect(ids).not.toContain(olderNotice.id);
    expect(requestedPaths.some(path => path.includes(`threadRootId=${olderTopicRoot.id}`))).toBe(false);
  });

  it('does not let recent zero-reply topic roots starve hydration or evict older replied threads', async () => {
    const requestedPaths: string[] = [];
    const olderRepliedRoot = {
      id: id(101),
      seq: '10',
      authorId: id(11),
      author: { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null },
      origin: 'user',
      replyCount: 1,
      content: [{ type: 'text', text: '老活跃话题' }],
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const olderReply = {
      id: id(102),
      seq: '11',
      threadRootId: olderRepliedRoot.id,
      authorId: id(11),
      author: { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null },
      origin: 'user',
      replyCount: 0,
      content: [{ type: 'text', text: '老活跃话题的回复' }],
      createdAt: '2026-12-01T00:01:00.000Z',
    };
    const latestPage = Array.from({ length: 100 }, (_, index) => ({
      id: id(500 + index),
      seq: String(500 + index),
      authorId: id(11),
      author: { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null },
      origin: 'user',
      replyCount: 0,
      content: [{ type: 'text', text: `零回复新话题 ${index}` }],
      createdAt: '2026-12-02T00:00:00.000Z',
    }));
    const fillerPages = Array.from({ length: 350 }, (_, index) => ({
      id: id(1000 + index),
      seq: String(100 + index),
      authorId: id(11),
      author: { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null },
      origin: 'user',
      replyCount: 0,
      content: [{ type: 'text', text: `零回复中间话题 ${index}` }],
      createdAt: '2026-12-01T12:00:00.000Z',
    }));
    const request = async (path: string) => {
      requestedPaths.push(path);
      if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
      if (path.includes('before=')) return [olderRepliedRoot];
      if (path.includes(`threadRootId=${olderRepliedRoot.id}`)) return [olderReply];
      return [];
    };
    const client = createChatServerClient(request as never, undefined, async () => ({} as never));
    const result = await client.backfillThreads(
      id(1),
      {
        room: { id: id(1), kind: 'group', name: 'Topic Group', chat_mode: 'topic' } as never,
        members: [],
        messages: latestPage as never,
        reads: [],
        cursor: '599',
      } as never,
      fillerPages as never,
    );

    expect(requestedPaths.some(path => path.includes(`threadRootId=${olderRepliedRoot.id}`))).toBe(true);
    const ids = result.messages.map(item => item.id);
    expect(ids).toContain(olderRepliedRoot.id);
    expect(ids).toContain(olderReply.id);
  });

  it('excludes pre-switch standard messages from topic backfill but keeps post-switch zero-reply topics', async () => {
    const author = { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null };
    const older = (idNo: number, seq: string, extra: Record<string, unknown> = {}) => ({
      id: id(idNo), seq, authorId: id(11), author, origin: 'user', replyCount: 0,
      content: [{ type: 'text', text: `历史消息 ${seq}` }], createdAt: '2026-12-01T00:00:00.000Z', ...extra,
    });
    const explicitStandard = older(101, '10', { entry_mode: 'standard' });
    const implicitPreSwitch = older(102, '12');
    const postSwitchTopic = older(103, '160');
    const latestPage = Array.from({ length: 100 }, (_, index) => older(200 + index, String(200 + index)));
    const room = { id: id(1), kind: 'group', name: 'Topic Group', chat_mode: 'topic', chat_mode_changed_seq: '150' } as never;
    const request = async (path: string) => {
      if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
      if (path.includes('before=')) return [postSwitchTopic, implicitPreSwitch, explicitStandard];
      return [];
    };
    const client = createChatServerClient(request as never, undefined, async () => ({} as never));
    const snap = { room, members: [], messages: latestPage, reads: [], cursor: '299' } as never as Parameters<typeof client.backfillThreads>[1];
    const result = await client.backfillThreads(id(1), snap, []);

    const ids = result.messages.map(item => item.id);
    expect(ids).toContain(postSwitchTopic.id);
    expect(ids).not.toContain(explicitStandard.id);
    expect(ids).not.toContain(implicitPreSwitch.id);
    const view = chatGroupView({ snapshot: { ...snap, messages: [] }, messages: [], cachedMessages: [explicitStandard, implicitPreSwitch, postSwitchTopic] as never, before: null }, id(11));
    expect(view.threads?.map(thread => thread.rootId)).toEqual([postSwitchTopic.id]);
  });

  it('still backfills replies of a followed topic root whose replyCount is unknown', async () => {
    const author = { id: id(11), kind: 'human' as const, name: 'Dash', avatar: null, externalId: null };
    const root = {
      id: id(101), seq: '10', authorId: id(11), author, origin: 'user',
      content: [{ type: 'text', text: '未携带回复数的话题' }], createdAt: '2026-12-01T00:00:00.000Z',
    };
    const reply = { ...root, id: id(102), seq: '11', threadRootId: root.id, content: [{ type: 'text', text: '历史回复' }] };
    const latestPage = Array.from({ length: 100 }, (_, index) => ({
      ...root, id: id(200 + index), seq: String(200 + index), replyCount: 0, content: [{ type: 'text', text: `话题 ${index}` }],
    }));
    const requestedPaths: string[] = [];
    const request = async (path: string) => {
      requestedPaths.push(path);
      if (path === '/me') return { actor: { id: id(11), kind: 'human' } };
      if (path.includes(`threadRootId=${root.id}`)) return [reply];
      return [];
    };
    const client = createChatServerClient(request as never, undefined, async () => ({} as never));
    const result = await client.backfillThreads(
      id(1),
      {
        room: { id: id(1), kind: 'group', name: 'Topic Group', chat_mode: 'topic' } as never,
        members: [],
        messages: latestPage as never,
        reads: [{ thread_key: root.id, read_seq: '10', following: true }],
        cursor: '299',
      } as never,
      [root] as never,
    );

    expect(requestedPaths.some(path => path.includes(`threadRootId=${root.id}`))).toBe(true);
    expect(result.messages.map(item => item.id)).toContain(reply.id);
  });
});
