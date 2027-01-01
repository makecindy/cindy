import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createChatExecutionCore, type ChatExecutionCorePorts, type Execution } from '../chatExecutionCore.js';
import { HELD_LOGINS, holdLogin, unavailable } from '../../maker-host/__tests__/heldLoginFixture.js';
import type { Member, Message, Room, Snapshot } from '../chatServerGroupCore.js';
import type { ChatAssistantSessionRecord, ChatLiveTaskCardRecord, ChatPendingTaskCardRecord, ChatPrivateTaskReturnRecord } from '../chatServerWorkspaces.js';

const ref = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const ROOM_ID = '10000000-0000-4000-8000-000000000001';
const SELF_ID = '10000000-0000-4000-8000-000000000002';
const CINDY_ID = '10000000-0000-4000-8000-000000000003';
const MESSAGE_A = '20000000-0000-4000-8000-000000000001';
const MESSAGE_B = '20000000-0000-4000-8000-000000000002';
const MESSAGE_CORRECT_B = '20000000-0000-4000-8000-000000000003';
const MESSAGE_FOLLOW_A = '20000000-0000-4000-8000-000000000004';
const MESSAGE_CARD_ROOT = '20000000-0000-4000-8000-000000000010';
const MESSAGE_CARD_ONE = '20000000-0000-4000-8000-000000000011';
const MESSAGE_CARD_TWO = '20000000-0000-4000-8000-000000000012';
const CARD_TASK_ID = 'task-card-77';

const members: Member[] = [
  { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', state: 'joined', role: 'owner', avatar: null,
    nickname: null, ownerActorId: SELF_ID, ownerName: 'Owner', guestAccess: 'none', accessRevision: 1 },
  { id: CINDY_ID, kind: 'bot', assistant: true, name: 'Cindy', displayName: 'Cindy', state: 'joined', role: 'member',
    avatar: null, nickname: null, ownerActorId: CINDY_ID, ownerName: 'Cindy', guestAccess: 'none', accessRevision: 1 },
];

function message(id: string, seq: number, text: string, extra: Partial<Message> = {}): Message {
  return { id, seq: String(seq), authorId: SELF_ID, author: { kind: 'human', name: 'Owner' },
    content: [{ type: 'text', text }], origin: 'user', createdAt: '2026-12-01T00:00:00.000Z',
    deleted: false, threadRootId: null, ...extra };
}

function request(id: string, sourceMessageId: string, contextSeq: string, extra: Partial<Execution> = {}): Execution {
  return { id, conversation_id: ROOM_ID, source_message_id: sourceMessageId, bot_id: CINDY_ID,
    requester_id: SELF_ID, context_seq: contextSeq, epoch: 1, status: 'running', access_mode: 'owner',
    access_revision: 1, ...extra };
}

function createHarness(options: { isGroupInputLive?: (id: string, input: string) => boolean; chatMode?: 'standard' | 'topic'; cards?: Record<string, ChatLiveTaskCardRecord> } = {}) {
  const chatMode = options.chatMode ?? 'standard';
  const history: Message[] = [];
  let assistantSessions: Record<string, ChatAssistantSessionRecord> = {};
  let liveCards: Record<string, ChatLiveTaskCardRecord> = structuredClone(options.cards ?? {});
  let pendingCards: Record<string, ChatPendingTaskCardRecord> = {};
  let privateOpeners: Record<string, ChatPrivateTaskReturnRecord> = {};
  const assistantSessionsCalls: Array<{ sessionId?: string; title: string; projectDir: string | null }> = [];
  const diagnostics: Array<Record<string, unknown>> = [];
  const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const executionUpdates: Array<{ executionId: string; body: Record<string, unknown> }> = [];
  let assistantTaskCount = 0;

  const snapshot = async (): Promise<Snapshot> => ({
    room: { id: ROOM_ID, kind: 'group', name: 'Secret Group Name', topic: '', description: '',
      response_mode: 'all', speaking_mode: 'auto', chat_mode: chatMode,
      created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z', revision: 1, archived: false } as Room,
    members,
    messages: [],
    cursor: '1',
  });

  const requestApi = vi.fn(async (route: string, method = 'GET', body?: Record<string, unknown>) => {
    if (method === 'GET') {
      if (route === `/conversations/${ROOM_ID}/members`) return members;
      const single = new RegExp(`^/conversations/${ROOM_ID}/messages/([0-9a-f-]{36})$`).exec(route);
      if (single) return history.find(item => item.id === single[1]);
      if (route.startsWith(`/conversations/${ROOM_ID}/messages?`)) {
        const params = new URLSearchParams(route.slice(route.indexOf('?') + 1));
        const before = BigInt(params.get('before') ?? '0');
        const root = params.get('threadRootId');
        return history.filter(item => (root ? item.threadRootId === root : !item.threadRootId) && BigInt(item.seq) < before);
      }
      return [];
    }
    const executionRoute = new RegExp(`^/conversations/${ROOM_ID}/executions/([^/]+)$`).exec(route);
    if (method === 'POST' && executionRoute) {
      executionUpdates.push({ executionId: executionRoute[1]!, body: body ?? {} });
      return {};
    }
    if (method === 'POST') return { id: '70000000-0000-4000-8000-000000000001', revision: 1 };
    return {};
  });

  const dispatch = vi.fn(async (input: { targetSessionId: string; onAccepted?: () => Promise<void> }) => {
    await input.onAccepted?.();
    return { ok: true as const, targetSessionId: input.targetSessionId, wakeKind: 'queued' as const };
  });

  const log = {
    info: vi.fn((entry: string, meta?: Record<string, unknown>) => {
      if (entry === 'Group Cindy dispatch diagnostic' && meta) diagnostics.push(meta);
    }),
    warn: vi.fn((entry: string, meta?: Record<string, unknown>) => { warnings.push({ message: entry, meta }); }),
  };

  const taskCardStore = {
    read: () => structuredClone(liveCards),
    save: (value: Record<string, ChatLiveTaskCardRecord>) => { liveCards = structuredClone(value); },
    readPendingCards: () => structuredClone(pendingCards),
    savePendingCards: (value: Record<string, ChatPendingTaskCardRecord>) => { pendingCards = structuredClone(value); },
    readPrivateOpeners: () => structuredClone(privateOpeners),
    savePrivateOpeners: (value: Record<string, ChatPrivateTaskReturnRecord>) => { privateOpeners = structuredClone(value); },
  };

  const core = createChatExecutionCore({
    current: () => true,
    request: requestApi,
    workRequest: requestApi,
    runtime: {
      dispatch,
      isGroupInputLive: options.isGroupInputLive,
      abortLane: vi.fn(async () => {}),
      closeLanes: vi.fn(async () => {}),
      syncLanePermission: vi.fn(async () => {}),
      ensureGroupAssistantSession: vi.fn(async (input: { sessionId?: string; title: string; projectDir: string | null }) => {
        assistantSessionsCalls.push(input);
        return { ok: true as const, sessionId: input.sessionId ?? `assistant-task-${++assistantTaskCount}`, created: !input.sessionId };
      }),
      readGroupTaskStatus: vi.fn(async (taskId: string) => taskId === CARD_TASK_ID ? { title: 'Secret Card Title', state: 'running' as const } : null),
      log,
    },
    selfId: SELF_ID,
    selfDeviceId: null,
    actors: [],
    executorId: 'executor-test',
    assistantActorId: CINDY_ID,
    boundAssistantDevice: true,
    supportsExecutor: false,
    supportsTeammateMentions: false,
    singleSpeaker: false,
    companionHome: false,
    directRoomClaims: false,
    personalMask: false,
    personalMaskTools: false,
    localBot: () => undefined,
    disableTeammateMentions: () => {},
    deviceName: () => 'Test Device',
    readSnapshot: snapshot,
    snapshot,
    recentSnapshot: snapshot,
    groupRoom: async () => ROOM_ID,
    subscribe: () => {},
    changed: vi.fn(),
    wakeWork: vi.fn(),
    hasPlanning: () => false,
    replacePlanIntent: async () => ({}),
    quoteSnapshot: vi.fn(async () => ({ messageId: '', authorName: '', authorKind: 'user', excerpt: '',
      attachmentCount: 0, attachmentName: null, sequence: null })),
    projection: {
      memberName: (member: Member) => member.displayName ?? member.name,
      publicMemberName: (member: Member) => member.displayName ?? member.name,
      agentMemberName: (member: Member) => member.displayName ?? member.name,
      messageView: (item: Message) => item as never,
      isAssistant: (member: Member) => member.assistant === true,
    },
    workspaces: () => ({ read: () => null, save: () => {}, remove: () => {} }) as never,
    projectFolders: {
      forWork: async () => ({ dir: null, continueConversation: false }),
      registered: async () => false,
    } as never,
    ensureLaneRoom: async () => {},
    joinLaneRoom: async () => {},
    media: { download: vi.fn(), upload: vi.fn(async () => []) } as never,
    prepareReplyFiles: async (text: string) => ({ text, attachments: [] }) as never,
    prepareReplyImages: async (text: string) => ({ text, attachments: [] }) as never,
    statFile: async () => ({ isFile: () => false, size: 0 }),
    translate: (key: string) => key,
    taskCardStore: () => taskCardStore,
    assistantSessionStore: () => ({
      read: () => structuredClone(assistantSessions),
      save: (value: Record<string, ChatAssistantSessionRecord>) => { assistantSessions = structuredClone(value); },
    }),
    storedReply: async () => null,
    inputSender: async () => null,
    registerToolAuthority: () => () => {},
    denyTool: () => new Error('denied') as never,
  } as unknown as ChatExecutionCorePorts);

  const dispatchAndWait = async (execution: Execution) => {
    const dispatchCount = dispatch.mock.calls.length;
    const diagnosticCount = diagnostics.length;
    core.acceptClaim(execution);
    await vi.waitFor(() => expect(dispatch.mock.calls.length).toBe(dispatchCount + 1));
    await vi.waitFor(() => expect(diagnostics.length).toBe(diagnosticCount + 1));
    return dispatch.mock.calls.at(-1)![0] as {
      targetSessionId: string; clientId: string; message: string; origin: Record<string, unknown>;
    };
  };

  const reply = async (input: { targetSessionId: string; clientId: string }, text: string) => {
    expect(await core.settleLaneTurn({ sessionId: input.targetSessionId, activeInputClientId: input.clientId,
      outcome: 'done', resultText: text })).toBe(true);
  };

  return { core, history, dispatch, dispatchAndWait, reply, diagnostics, warnings, executionUpdates,
    assistantSessionsCalls, assistantSessions: () => assistantSessions, liveCards: () => liveCards };
}

describe('renewing a sign-in for a group request', () => {
  it.each(HELD_LOGINS)('renews once per user message while %s', async (_state, respond) => {
    const login = await holdLogin(respond);
    const f = createHarness();
    const source = randomUUID();
    f.history.push(message(source, 1, 'hello'));
    const first = request('60000000-0000-4000-8000-000000000001', source, '1');
    await f.reply(await f.dispatchAndWait(first), 'done');
    expect(await login.renewalsSince()).toBe(1);
    await f.dispatchAndWait({ ...first, id: '60000000-0000-4000-8000-000000000002' });
    expect(await login.renewalsSince()).toBe(1);
  });

  it.each([
    ['a companion', { author: { kind: 'bot', name: 'Mimi' } }],
    ['an imported message', { origin: 'import' }],
    ['a reply sent on the user’s behalf', { maskAttribution: { name: 'Mimi' } }],
  ])('does not renew early for %s', async (_source, extra) => {
    const login = await holdLogin(unavailable);
    const f = createHarness();
    const source = randomUUID();
    f.history.push(message(source, 1, 'hello', extra as unknown as Partial<Message>));
    await f.dispatchAndWait(request('60000000-0000-4000-8000-000000000001', source, '1'));
    expect(await login.renewalsSince()).toBe(0);
  });
});

describe('group Cindy dispatch diagnostics', () => {
  it.each(['none', 'success', 'failed', 'blocked', 'expired', 'unauthorized', 'consecutive', 'merged', 'error', 'new turn',
    'late screen retry', 'late screen retry failed', 'late screen stop',
    'late success', 'late error', 'late failure', 'late next turn', 'late cancelled', 'late stopped', 'late queued', 'late replaced'])(
    'group steering settles only accepted inputs once (%s)', async mode => {
      let running = false;
      let generation = 1;
      let runtime = {};
      const stopDuringScreen = mode.startsWith('late screen');
      const agentKind = stopDuringScreen ? 'codex' : 'claude-code';

      const item = (clientId: string, text: string): AgentInputQueuedMessage => ({
        clientId, text, persistedContent: text, model: 'm', effort: 'medium', permissionMode: 'default', workingDir: '/repo',
        chatMessage: { clientId, role: 'user', content: text, isStreaming: false, createdAt: new Date().toISOString() },
        createOpts: { agentKind, workingDir: '/repo', model: 'm', effort: 'medium',
          permissionMode: 'default', userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
      });
      const screen = Promise.withResolvers<void>();
      const abort = Promise.withResolvers<void>();
      const send = vi.fn(async () => {});
      const onSteerAccepted = vi.fn();
      const coordinator = new AgentInputCoordinator({
        isTurnRunning: () => running, getTurnGeneration: () => generation, getTurnSessionIdentity: () => runtime,
        getAgentKind: () => agentKind, getSdkSessionId: async () => 'sdk', hasPendingInteraction: () => false,
        sendToAgent: async (_id, _message, _opts, opts) => {
          running = true;
          opts.onVendorTurnReserved?.(generation);
          opts.persistUserMessage?.onPersisting?.();
          await opts.persistUserMessage?.onPersisted?.();
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
        onSteerAccepted, steerToAgent: send, abortSession: async () => { if (stopDuringScreen) await abort.promise; }, closeSessionForRebuild: async () => {},
        createUserMessage: vi.fn(), touchUserSend: vi.fn(async () => {}), emitProjection: vi.fn(),
        loadQueueSnapshot: async () => [], persistQueueSnapshot: vi.fn(),
        screenUserMessage: async (_id, text) => {
          if (text === 'first attempt') await screen.promise;
          return mode === 'blocked' && text.includes('private')
            ? { action: 'block', ghostId: 'test', ghostName: 'test', reason: 'blocked' } : { action: 'allow' };
        },
      });
      vi.useFakeTimers();
      const { core, history, executionUpdates } = createHarness({
        isGroupInputLive: (id, input) => coordinator.isInputLive(id, input),
      });
      onTestFinished(() => {
        abort.resolve();
        core.dispose();
        vi.useRealTimers();
      });
      history.push(message(MESSAGE_A, 1, 'summary'), message(MESSAGE_B, 2, 'more'));
      core.acceptClaim(request('first', MESSAGE_A, '1'));
      await vi.advanceTimersByTimeAsync(1);
      const { sessionId, clientId: original } = core.runLocation('first')!;
      let expectedId = original;
      await coordinator.ensureQueueRestored(sessionId);
      coordinator.enqueue(sessionId, item(original, 'summary'));
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getActiveInputClientId(sessionId, generation)).toBe(original);
      const steer = item('human', 'private');
      if (mode.startsWith('late')) {
        core.acceptClaim(request('second', MESSAGE_B, '2'));
        await vi.advanceTimersByTimeAsync(1);
        const second = core.runLocation('second')!;
        expect(second.sessionId).toBe(sessionId);
        const pending = () => coordinator.getPendingSteerAcceptance(sessionId, second.clientId, generation);
        const stopped = stopDuringScreen ? coordinator.steer(sessionId, item(second.clientId, 'first attempt')) : null;
        const previous = pending();
        if (stopped) {
          await vi.advanceTimersByTimeAsync(1);
          expect(previous).toBeDefined();
          expect(send).not.toHaveBeenCalled();
          coordinator.stop(sessionId);
          if (mode === 'late screen stop') {
            screen.resolve();
            expect(await stopped).toBe(false);
            expect(coordinator.getActiveInputClientId(sessionId, generation)).toBe(original);
            expect(pending()).toBeUndefined();
            return;
          }
        }
        const ack = Promise.withResolvers<void>();
        send.mockImplementationOnce(() => ack.promise);
        const sending = coordinator.steer(sessionId, item(second.clientId, 'more'));
        await vi.advanceTimersByTimeAsync(1);
        expect(send).toHaveBeenCalledOnce();
        if (stopped) {
          const retry = pending();
          expect(retry).toBeDefined();
          expect(retry).not.toBe(previous);
          screen.resolve();
          expect(await stopped).toBe(false);
          expect(await previous).toBe(false);
          expect(coordinator.getActiveInputClientId(sessionId, generation)).toBe(second.clientId);
          expect(pending()).toBe(retry);
          if (mode === 'late screen retry failed') {
            ack.reject(new Error('failed'));
            expect(await sending).toBe(false);
            expect(coordinator.getActiveInputClientId(sessionId, generation)).toBe(original);
            expect(pending()).toBeUndefined();
            return;
          }
        }
        expect(coordinator.getPendingSteerAcceptance(sessionId, second.clientId, generation + 1)).toBeUndefined();
        expect(coordinator.getPendingSteerAcceptance(sessionId, original, generation)).toBeUndefined();
        const activeInputClientId = coordinator.getActiveInputClientId(sessionId, generation);
        const activeInputClientIds = coordinator.getActiveInputClientIds(sessionId, generation);
        expect(activeInputClientId).toBe(second.clientId);
        expect(activeInputClientIds).toEqual([original]);
        const outcome = mode === 'late error' ? 'error' as const : 'done' as const;
        const ended = { sessionId, activeInputClientId, activeInputClientIds, outcome, resultText: 'Final answer',
          pendingSteerAcceptance: coordinator.getPendingSteerAcceptance(sessionId, second.clientId, generation) };
        running = false;
        coordinator.onTurnEvent(sessionId, outcome);
        await core.settleLaneTurn(ended);
        const results = () => executionUpdates.filter(u => u.body.action !== 'heartbeat').map(u => [u.executionId, u.body.action]);
        const action = outcome === 'done' ? 'complete' : 'fail';
        expect(results()).toEqual([['first', action]]);
        if (mode === 'late next turn') generation++;
        if (mode === 'late replaced') runtime = {};
        if (mode === 'late stopped') coordinator.stop(sessionId);
        if (mode === 'late cancelled') await core.abortRoomRuns(ROOM_ID);
        if (mode === 'late failure') ack.reject(new Error('failed'));
        else if (mode === 'late queued') ack.reject(new Error('[NO_ACTIVE_TURN] ended'));
        else ack.resolve();
        await sending;
        if (mode === 'late stopped') expect(onSteerAccepted).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        const delivered = mode === 'late success' || mode === 'late error' || mode === 'late screen retry';
        if (delivered) {
          expect(onSteerAccepted).toHaveBeenCalledOnce();
          expect(results()).toEqual([['first', action], ['second', action]]);
          for (let beat = 0; beat < 4; beat++) {
            core.heartbeat();
            await vi.advanceTimersByTimeAsync(15_000);
          }
          expect(results()).toEqual([['first', action], ['second', action]]);
          if (outcome === 'done') expect(executionUpdates.find(u => u.executionId === 'second' && u.body.action === 'complete')?.body.content)
            .toContainEqual({ type: 'text', text: 'Final answer' });
        } else expect(results()).toEqual([['first', action]]);
        return;
      }
      if (mode === 'merged') {
        core.acceptClaim(request('second', MESSAGE_B, '2'));
        await vi.advanceTimersByTimeAsync(1);
        const second = core.runLocation('second')!;
        expect(second.sessionId).toBe(sessionId);
        expectedId = second.clientId;
        expect(await core.settleLaneTurn({
          sessionId, activeInputClientId: second.clientId, activeInputClientIds: [],
          outcome: 'done', resultText: 'Unaccepted turn',
        })).toBe(false);
        expect(await coordinator.steer(sessionId, item(second.clientId, 'more'))).toBe(true);
      } else if (mode === 'consecutive') {
        send.mockRejectedValueOnce(new Error('failed'));
        expect(await coordinator.steer(sessionId, item('earlier', 'first'))).toBe(false);
        expect(await coordinator.steer(sessionId, steer)).toBe(true);
      } else if (mode === 'unauthorized') {
        await expect(coordinator.steer(sessionId, steer, { beforeMutation: async () => { throw new Error('denied'); } }))
          .rejects.toThrow('denied');
      } else if (mode !== 'none') {
        if (mode === 'failed') send.mockRejectedValueOnce(new Error('failed'));
        if (mode === 'new turn') send.mockImplementationOnce(async () => { generation++; });
        const accepted = await coordinator.steer(sessionId, steer, mode === 'expired'
          ? { expectedTurnGeneration: 1, beforeMutation: async () => { generation++; } } : {});
        if (mode === 'expired') generation = 1;
        expect(accepted).toBe(!['failed', 'expired'].includes(mode));
      }
      const activeInputClientId = coordinator.getActiveInputClientId(sessionId, generation);
      const activeInputClientIds = coordinator.getActiveInputClientIds(sessionId, generation);
      const ended = { sessionId, activeInputClientId, activeInputClientIds,
        outcome: mode === 'error' ? 'error' as const : 'done' as const, resultText: 'Final answer' };
      expect(await core.settleLaneTurn({ ...ended, sessionId: 'other' })).toBe(false);
      if (mode === 'new turn') {
        expect(activeInputClientIds).not.toContain(original);
        expect(await core.settleLaneTurn(ended)).toBe(false);
        expect(executionUpdates.filter(u => u.body.action !== 'heartbeat')).toEqual([]);
        return;
      }
      expect.soft(activeInputClientId).toBe(['success', 'consecutive', 'error'].includes(mode) ? 'human' : expectedId);
      running = false;
      coordinator.onTurnEvent(sessionId, ended.outcome);
      const settled = await core.settleLaneTurn(ended);
      if (mode === 'merged') expect(executionUpdates.filter(u => u.body.action === 'complete')).toHaveLength(2);
      expect(await core.settleLaneTurn(ended)).toBe(false);
      for (let beat = 0; beat < 4; beat++) {
        await vi.advanceTimersByTimeAsync(15_000);
        core.heartbeat();
      }
      await vi.advanceTimersByTimeAsync(1);
      const failures = executionUpdates.filter(u => u.body.action === 'fail');
      expect(failures).toHaveLength(mode === 'error' ? 1 : 0);
      if (mode === 'error') expect(failures[0]!.body.detail).toBe('cindy-runtime-error:RUNTIME_ERROR');
      expect(settled).toBe(true);
      const replies = executionUpdates.filter(u => u.body.action === 'complete');
      expect(replies.map(u => u.executionId).sort()).toEqual(mode === 'error' ? [] : mode === 'merged' ? ['first', 'second'] : ['first']);
      for (const reply of replies) expect(reply.body.content).toEqual(expect.arrayContaining([{ type: 'text', text: 'Final answer' }]));
    });

  it('keeps same-group topic tasks reused and isolated while correlating redacted dispatch diagnostics', async () => {
    const harness = createHarness({ chatMode: 'topic' });
    const { history, dispatchAndWait, reply, diagnostics, warnings, executionUpdates } = harness;

    history.push(
      message(MESSAGE_A, 1, 'Topic A private question', { title: 'Secret Topic Title A' }),
      message(MESSAGE_B, 2, 'Topic B private question', { title: 'Secret Topic Title B' }),
      message(MESSAGE_CORRECT_B, 3, 'Correction in topic B only', { threadRootId: MESSAGE_B, title: 'Secret Correction Title' }),
      message(MESSAGE_FOLLOW_A, 4, 'Follow up in topic A only', { threadRootId: MESSAGE_A, title: 'Secret Followup Title' }),
    );

    const firstA = await dispatchAndWait(request('execution-a1', MESSAGE_A, '1'));
    await reply(firstA, 'Reply from task A first');
    const firstB = await dispatchAndWait(request('execution-b1', MESSAGE_B, '2'));
    await reply(firstB, 'Reply from task B first');
    const correctB = await dispatchAndWait(request('execution-b2', MESSAGE_CORRECT_B, '3'));
    await reply(correctB, 'Reply from task B correction');
    const followA = await dispatchAndWait(request('execution-a2', MESSAGE_FOLLOW_A, '4'));
    await reply(followA, 'Reply from task A followup');

    expect([firstA.targetSessionId, firstB.targetSessionId, correctB.targetSessionId, followA.targetSessionId])
      .toEqual(['assistant-task-1', 'assistant-task-2', 'assistant-task-2', 'assistant-task-1']);
    expect(firstA.message).toContain('Topic A private question');
    expect(firstA.message).not.toContain('Topic B private question');
    expect(firstB.message).toContain('Topic B private question');
    expect(firstB.message).not.toContain('Topic A private question');
    expect(correctB.message).toContain('Correction in topic B only');
    for (const foreign of ['Topic A private question', 'Follow up in topic A only']) expect(correctB.message).not.toContain(foreign);
    expect(followA.message).toContain('Follow up in topic A only');
    for (const foreign of ['Topic B private question', 'Correction in topic B only']) expect(followA.message).not.toContain(foreign);

    const completions = executionUpdates.filter(update => update.body.action === 'complete');
    expect(completions.map(update => [update.executionId, update.body.content])).toEqual([
      ['execution-a1', [expect.objectContaining({ type: 'text', text: 'Reply from task A first' }), expect.anything()]],
      ['execution-b1', [expect.objectContaining({ type: 'text', text: 'Reply from task B first' }), expect.anything()]],
      ['execution-b2', [expect.objectContaining({ type: 'text', text: 'Reply from task B correction' }), expect.anything()]],
      ['execution-a2', [expect.objectContaining({ type: 'text', text: 'Reply from task A followup' }), expect.anything()]],
    ]);
    for (const completion of completions) {
      const text = (completion.body.content as Array<{ type: string; text?: string }>).find(block => block.type === 'text')?.text;
      const others = completions.filter(other => other !== completion).flatMap(other =>
        (other.body.content as Array<{ type: string; text?: string }>).filter(block => block.type === 'text').map(block => block.text));
      expect(others).not.toContain(text);
    }
    expect(warnings).toEqual([]);

    expect(diagnostics).toEqual([
      { branch: 'assistant', sourceMessage: ref(MESSAGE_A), sourceThread: null, serverTarget: 'missing', resolvedThread: ref(MESSAGE_A), dispatchedTask: ref('assistant-task-1') },
      { branch: 'assistant', sourceMessage: ref(MESSAGE_B), sourceThread: null, serverTarget: 'missing', resolvedThread: ref(MESSAGE_B), dispatchedTask: ref('assistant-task-2') },
      { branch: 'assistant', sourceMessage: ref(MESSAGE_CORRECT_B), sourceThread: ref(MESSAGE_B), serverTarget: 'missing', resolvedThread: ref(MESSAGE_B), dispatchedTask: ref('assistant-task-2') },
      { branch: 'assistant', sourceMessage: ref(MESSAGE_FOLLOW_A), sourceThread: ref(MESSAGE_A), serverTarget: 'missing', resolvedThread: ref(MESSAGE_A), dispatchedTask: ref('assistant-task-1') },
    ]);
    const logged = JSON.stringify(diagnostics);
    for (const secret of [ROOM_ID, SELF_ID, CINDY_ID, MESSAGE_A, MESSAGE_B, MESSAGE_CORRECT_B, MESSAGE_FOLLOW_A,
      'assistant-task-1', 'assistant-task-2', 'Secret Group Name', 'Secret Topic Title A', 'Secret Topic Title B',
      'Secret Correction Title', 'Secret Followup Title', 'Topic A private question', 'Topic B private question',
      'Correction in topic B only', 'Follow up in topic A only']) {
      expect(logged).not.toContain(secret);
    }
  });

  it('distinguishes a missing server target from an explicit null target', async () => {
    const harness = createHarness({ chatMode: 'topic' });
    const { history, dispatchAndWait, diagnostics } = harness;

    history.push(message(MESSAGE_A, 1, 'First topic root'), message(MESSAGE_B, 2, 'Second top-level post'));
    const missing = await dispatchAndWait(request('execution-missing', MESSAGE_A, '1'));
    const explicitNull = await dispatchAndWait(request('execution-null', MESSAGE_B, '2', { target_thread_root_id: null }));

    expect(missing.targetSessionId).not.toBe(explicitNull.targetSessionId);
    expect(diagnostics).toEqual([
      { branch: 'assistant', sourceMessage: ref(MESSAGE_A), sourceThread: null, serverTarget: 'missing', resolvedThread: ref(MESSAGE_A), dispatchedTask: ref(missing.targetSessionId) },
      { branch: 'assistant', sourceMessage: ref(MESSAGE_B), sourceThread: null, serverTarget: null, resolvedThread: null, dispatchedTask: ref(explicitNull.targetSessionId) },
    ]);
  });

  it('marks task-card continuation and traces the actually dispatched card task', async () => {
    const card: ChatLiveTaskCardRecord = {
      messageId: MESSAGE_CARD_ROOT, roomId: ROOM_ID, botId: CINDY_ID, threadRootId: null, taskId: CARD_TASK_ID,
      deviceId: null, title: 'Secret Card Title', requesterName: 'Owner', botName: 'Cindy', state: 'running',
      revision: 1, createdAt: Date.now(), requesterId: SELF_ID, openerTaskId: 'assistant-task-0',
    };
    const harness = createHarness({ cards: { [MESSAGE_CARD_ROOT]: card } });
    const { history, dispatchAndWait, diagnostics, assistantSessionsCalls } = harness;

    history.push(
      message(MESSAGE_CARD_ROOT, 1, 'Card root question', { authorId: CINDY_ID, author: { kind: 'bot', name: 'Cindy' }, origin: 'bot' }),
      message(MESSAGE_CARD_ONE, 2, 'Continue the card task one', { threadRootId: MESSAGE_CARD_ROOT }),
      message(MESSAGE_CARD_TWO, 3, 'Continue the card task two', { threadRootId: MESSAGE_CARD_ROOT }),
    );

    const first = await dispatchAndWait(request('execution-card-1', MESSAGE_CARD_ONE, '2'));
    const second = await dispatchAndWait(request('execution-card-2', MESSAGE_CARD_TWO, '3'));

    expect([first.targetSessionId, second.targetSessionId]).toEqual([CARD_TASK_ID, CARD_TASK_ID]);
    expect(first.origin).toMatchObject({ groupThread: { messageId: MESSAGE_CARD_ONE, threadRootId: MESSAGE_CARD_ROOT } });
    expect(second.origin).toMatchObject({ groupThread: { messageId: MESSAGE_CARD_TWO, threadRootId: MESSAGE_CARD_ROOT } });
    expect(assistantSessionsCalls).toHaveLength(0);
    expect(diagnostics).toEqual([
      { branch: 'task-card', sourceMessage: ref(MESSAGE_CARD_ONE), sourceThread: ref(MESSAGE_CARD_ROOT), serverTarget: 'missing', resolvedThread: ref(MESSAGE_CARD_ROOT), dispatchedTask: ref(CARD_TASK_ID) },
      { branch: 'task-card', sourceMessage: ref(MESSAGE_CARD_TWO), sourceThread: ref(MESSAGE_CARD_ROOT), serverTarget: 'missing', resolvedThread: ref(MESSAGE_CARD_ROOT), dispatchedTask: ref(CARD_TASK_ID) },
    ]);
    const logged = JSON.stringify(diagnostics);
    for (const secret of [ROOM_ID, CINDY_ID, MESSAGE_CARD_ROOT, MESSAGE_CARD_ONE, MESSAGE_CARD_TWO, CARD_TASK_ID,
      'Secret Card Title', 'Card root question', 'Continue the card task one', 'Continue the card task two']) {
      expect(logged).not.toContain(secret);
    }
  });
});
