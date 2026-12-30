import { describe, expect, it, vi } from 'vitest';
import { AUTO_REVIEW_SOURCE_CONTENT, TurnDispatchRejectedError, SUPERSEDE_ASYNC_QUESTIONS } from './agents/base-agent.js';
import { withAsyncQuestionChannelReply } from './agents/shared/async-user-questions.js';
import { Session } from './session.js';
import type { AgentSessionHandle } from './agents/base-agent.js';
import { createAsyncQueue } from './agents/shared/async-queue.js';
import type { AgentEvent, InteractionDecision, InteractionRequest, AskUserQuestionItem, SendOrigin } from './types/events.js';
import type { Logger } from './interfaces/logger.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
const questions = [{ question: 'Which scope?', options: [{ label: 'Personal' }, { label: 'Both' }] }];
const answer: InteractionDecision = { kind: 'ask_user_question', answers: { 'Which scope?': 'Both' } };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function setup(agentKind: 'claude-code' | 'pi' | 'codex' | 'acp', origin?: SendOrigin) {
  const queue = createAsyncQueue<AgentEvent>();
  const source = agentKind === 'acp' ? undefined : agentKind;
  let running = false;
  let nativeId = 0;
  const requests: InteractionRequest[] = [];
  const resolvers: Array<(decision: InteractionDecision) => void> = [];
  let resolveNative!: (request: InteractionRequest) => Promise<InteractionDecision>;
  const handle = {
    id: 'thread', agentKind, model: 'test-model', events: () => queue,
    send: vi.fn(async () => { running = true; }), steer: vi.fn(async () => {}),
    abort: vi.fn(async () => { running = false; }),
    close: vi.fn(async () => { running = false; queue.end(); }),
    isTurnRunning: () => running, setInteractionResolver(resolve: typeof resolveNative) { resolveNative = resolve; },
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
  } as unknown as AgentSessionHandle;
  const session = new Session({ id: 'task', agentKind, workDir: '/repo', handle, logger,
    capabilities: { sameTurnSteer: { supported: agentKind !== 'acp' } } as never, turnStallMs: 0 });
  session.setInteractionListener((request) => {
    requests.push(request);
    return new Promise((resolve) => { resolvers.push(resolve); });
  });
  const events: AgentEvent[] = [];
  session.onEvent((event) => events.push(event));
  await session.send('Start independent work', { origin });
  return { session, handle, requests, resolvers, events,
    ask(items: AskUserQuestionItem[] = questions) {
      if (agentKind !== 'codex') return session.askUserQuestionAsync(items).request_id;
      const id = `native-${++nativeId}`;
      void resolveNative({ kind: 'ask_user_question', requestId: id, questions: items, delivery: 'async' });
      return id;
    },
    askSync() { return resolveNative({ kind: 'ask_user_question', requestId: 'sync', questions }); },
    end(type: 'done' | 'error' = 'done') {
      running = false;
      queue.push({ type, source, data: type === 'error' ? { isTerminal: true, message: 'failed' } : {} });
      if (type === 'error') queue.push({ type: 'done', source, data: {} });
    },
    backgroundDone() { queue.push({ type: 'done', turnScope: 'background', data: {}, source }); },
  };
}

const dismissedIds = (s: Awaited<ReturnType<typeof setup>>) => s.events.filter((e) => e.type === 'interaction_dismissed')
  .map((e) => (e.data as { requestId: string }).requestId);

it('steers a late channel answer into a running standalone session', async () => {
  const s = await setup('codex', { kind: 'user' });
  const onDispatching = vi.fn();
  try {
    s.ask();
    s.end();
    await flush();
    await s.session.send('another turn');
    s.resolvers[0](withAsyncQuestionChannelReply(answer, { origin: { kind: 'user' }, onDispatching }));
    await vi.waitFor(() => expect(s.handle.steer).toHaveBeenCalledOnce());
    expect(onDispatching).not.toHaveBeenCalled();
  } finally { await s.session.close(); }
});

describe.each(['claude-code', 'pi', 'codex'] as const)('%s terminal-aligned async questions', (agentKind) => {
  it('lists each question and withdraws only obsolete questions after work ends', async () => {
    const s = await setup(agentKind);
    try {
      s.ask([{ question: 'Already found?' }, { question: 'Still useful?' }]);
      s.end();
      await flush();
      const pending = s.session.manageAsyncUserQuestions({ action: 'list' }).questions!;
      expect(pending.map((q) => q.question)).toEqual(['Already found?', 'Still useful?']);
      const id = pending[0].request_id;
      expect(s.session.manageAsyncUserQuestions({ action: 'withdraw', request_ids: [id], reason: '已从日志确认' }).results)
        .toEqual([{ request_id: id, status: 'withdrawn' }]);
      expect(s.events).toContainEqual(expect.objectContaining({ type: 'interaction_dismissed',
        data: expect.objectContaining({ requestId: id, reason: 'question_withdrawn', withdrawalReason: '已从日志确认' }) }));
      expect(s.session.manageAsyncUserQuestions({ action: 'withdraw', request_ids: [id, 'another-task'], reason: '不再需要' }).results)
        .toEqual([{ request_id: id, status: 'not_pending' }, { request_id: 'another-task', status: 'not_pending' }]);
      s.resolvers[0]({ kind: 'ask_user_question', answers: { 'Already found?': 'late' } });
      await flush();
      expect(s.handle.send).toHaveBeenCalledTimes(1);
      expect(s.session.manageAsyncUserQuestions({ action: 'list' }).questions).toHaveLength(1);
      s.resolvers[1]({ kind: 'ask_user_question', answers: { 'Still useful?': 'yes' } });
      await vi.waitFor(() => expect(s.handle.send).toHaveBeenCalledTimes(2));
    } finally { await s.session.close(); }
  });

  it('tracks pending async questions across answers, withdrawal and close', async () => {
    const s = await setup(agentKind);
    try {
      expect(s.session.hasPendingAsyncQuestions()).toBe(false);
      s.ask([{ question: 'One?' }, { question: 'Two?' }]);
      expect(s.session.hasPendingAsyncQuestions()).toBe(true);
      s.end();
      await flush();
      s.resolvers[0]({ kind: 'ask_user_question', answers: { 'One?': 'yes' } });
      await vi.waitFor(() => expect(s.session.manageAsyncUserQuestions({ action: 'list' }).questions).toHaveLength(1));
      expect(s.session.hasPendingAsyncQuestions()).toBe(true);
      const [remaining] = s.session.manageAsyncUserQuestions({ action: 'list' }).questions!;
      s.session.manageAsyncUserQuestions({ action: 'withdraw', request_ids: [remaining.request_id], reason: 'Resolved here' });
      expect(s.session.hasPendingAsyncQuestions()).toBe(false);
    } finally { await s.session.close(); }

    const closed = await setup(agentKind);
    try {
      closed.ask();
      expect(closed.session.hasPendingAsyncQuestions()).toBe(true);
      await closed.session.close();
      expect(closed.session.hasPendingAsyncQuestions()).toBe(false);
    } finally { await closed.session.close(); }
  });

  it('delivers a late answer with the originating turn identity', async () => {
    const origin = { kind: 'user', surface: 'im' } as const;
    const s = await setup(agentKind, origin);
    const dispatch = vi.fn(async () => {});
    s.session.setAsyncQuestionAnswerDispatcher(dispatch);
    try {
      const id = s.ask();
      s.end();
      await flush();
      await s.session.send('another turn');
      await s.session.submitAsyncQuestionAnswer(id, answer);
      expect(dispatch).toHaveBeenCalledWith(expect.any(String), expect.any(AbortSignal), id, expect.any(String), origin);
    } finally { await s.session.close(); }
  });

  it('invalidates submitted answers behind a stopped dispatch, but allows a fresh submission', async () => {
    const origin = { kind: 'user', surface: 'im' } as const;
    const s = await setup(agentKind, origin);
    let generation = 0;
    let stop!: () => void;
    const blocked = new Promise<void>(resolve => { stop = resolve; });
    const dispatch = vi.fn().mockImplementationOnce(async () => { await blocked; throw new Error('stopped'); });
    s.session.setOwnedAsyncQuestionAnswerDispatcher(dispatch, source => source === origin ? generation : undefined);
    const fallback = vi.fn();
    s.session.setAsyncQuestionAnswerDispatcher(fallback);
    try {
      const first = s.session.submitAsyncQuestionAnswer(s.ask(), answer);
      const id = s.ask();
      const second = s.session.submitAsyncQuestionAnswer(id, answer);
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
      generation++;
      stop();
      await expect(first).rejects.toThrow('stopped');
      await expect(second).rejects.toThrow('Question session changed');
      expect(dispatch).toHaveBeenCalledOnce();
      await expect(s.session.submitAsyncQuestionAnswer(id, answer)).resolves.toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(fallback).not.toHaveBeenCalled();
    } finally { stop(); await s.session.close(); }
  });

  it('gives an answer already being submitted priority over withdrawal', async () => {
    const s = await setup(agentKind);
    let release!: () => void;
    const admitted = new Promise<void>((resolve) => { release = resolve; });
    s.session.setAsyncQuestionAnswerDispatcher(async () => admitted);
    try {
      const id = s.ask();
      const submit = s.session.submitAsyncQuestionAnswer(id, answer);
      expect(s.session.manageAsyncUserQuestions({ action: 'withdraw', request_ids: [id], reason: '不再需要' }).results)
        .toEqual([{ request_id: id, status: 'answer_in_flight' }]);
      expect(dismissedIds(s)).toEqual([]);
      release();
      await expect(submit).resolves.toBe(true);
    } finally { release(); await s.session.close(); }
  });

  it.each(['sync-first', 'async-first'] as const)('keeps both kinds answerable with %s arrival', async (order) => {
    const s = await setup(agentKind);
    try {
      if (order === 'async-first') s.ask();
      const sync = s.askSync();
      if (order === 'sync-first') s.ask();
      expect(s.requests).toHaveLength(2);
      expect(dismissedIds(s)).toEqual([]);
      s.resolvers[s.requests.findIndex((q) => q.requestId === 'sync')](answer);
      await expect(sync).resolves.toEqual(answer);
      expect(s.handle.steer).not.toHaveBeenCalled();
      s.resolvers[s.requests.findIndex((q) => q.requestId !== 'sync')](answer);
      await vi.waitFor(() => expect(s.handle.steer).toHaveBeenCalledOnce());
    } finally { await s.session.close(); }
  });

  it('returns immediately and delivers a same-turn answer once', async () => {
    const s = await setup(agentKind);
    try {
      const id = s.ask();
      expect(s.requests).toEqual([expect.objectContaining({ kind: 'ask_user_question', requestId: id, delivery: 'async' })]);
      expect(s.session.getTurnControlSnapshot().pendingInteractionCount).toBe(0);
      s.resolvers[0](answer);
      await vi.waitFor(() => expect(s.handle.steer).toHaveBeenCalledOnce());
      expect(s.handle.steer).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('Both') }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }));
      s.resolvers[0](answer);
      await flush();
      expect(s.handle.steer).toHaveBeenCalledOnce();
      expect(s.handle.send).toHaveBeenCalledOnce();
    } finally { await s.session.close(); }
  });

  it('adds applicability context only when the original question turn has ended', async () => {
    const s = await setup(agentKind);
    try {
      s.ask();
      s.resolvers[0](answer);
      await vi.waitFor(() => expect(s.handle.steer).toHaveBeenCalledOnce());
      expect(JSON.stringify(vi.mocked(s.handle.steer).mock.calls[0])).not.toContain('<cindy_question_context>');
      s.ask();
      s.end();
      await flush();
      s.resolvers[1](answer);
      await vi.waitFor(() => expect(s.handle.send).toHaveBeenCalledTimes(2));
      expect(JSON.stringify(vi.mocked(s.handle.send).mock.calls[1])).toContain('<cindy_question_context>');
      expect(JSON.stringify(vi.mocked(s.handle.send).mock.calls[1])).toContain('Both');
    } finally { await s.session.close(); }
  });

  it.each(['done', 'error', 'abort'] as const)('retains unanswered questions on %s; a late answer starts a new turn', async (action) => {
    const s = await setup(agentKind);
    try {
      s.ask();
      if (action === 'abort') await s.session.abort(); else s.end(action);
      await flush();
      expect(dismissedIds(s)).toEqual([]);
      s.resolvers[0](answer);
      await vi.waitFor(() => expect(s.handle.send).toHaveBeenCalledTimes(2));
      expect(s.handle.steer).not.toHaveBeenCalled();
    } finally { await s.session.close(); }
  });

  it.each(['close', 'detach'] as const)('retires questions at session %s', async (action) => {
    const s = await setup(agentKind);
    try {
      const id = s.ask();
      await s.session[action]();
      expect(dismissedIds(s)).toContain(id);
      s.resolvers[0](answer);
      await flush();
      expect(s.handle.steer).not.toHaveBeenCalled();
      expect(s.handle.send).toHaveBeenCalledOnce();
    } finally { await s.session.close(); }
  });

  it('accumulates same-title questions, answers/skips independently, and preserves the remainder', async () => {
    const s = await setup(agentKind);
    try {
      s.ask([...questions, ...questions]);
      s.ask([{ question: 'Style?' }]);
      expect(new Set(s.requests.map((r) => r.requestId)).size).toBe(3);
      expect(s.requests.every((r) => r.kind === 'ask_user_question' && r.questions.length === 1)).toBe(true);
      s.end(); await flush();
      s.resolvers[0](answer);
      await vi.waitFor(() => expect(s.handle.send).toHaveBeenCalledTimes(2));
      s.resolvers[1]({ kind: 'ask_user_question', answers: {}, dismissed: true });
      s.backgroundDone(); await flush();
      expect(dismissedIds(s)).toEqual([]);
      s.resolvers[2]({ kind: 'ask_user_question', answers: { 'Style?': 'Simple' } });
      await vi.waitFor(() => expect(s.handle.steer).toHaveBeenCalledOnce());
    } finally { await s.session.close(); }
  });

  it.each(['steer', 'send'] as const)('retains questions across unclassified or automatic %s', async (action) => {
    const s = await setup(agentKind);
    try {
      const id = s.ask();
      if (action === 'send') { s.end(); await flush(); }
      await s.session[action]('Automatic follow-up');
      expect(dismissedIds(s)).toEqual([]);
      expect(s.session.manageAsyncUserQuestions({ action: 'list' }).questions)
        .toEqual([expect.objectContaining({ request_id: id, status: 'pending' })]);
      s.resolvers[0](answer);
      await vi.waitFor(() => expect(s.handle.steer).toHaveBeenCalledTimes(action === 'steer' ? 2 : 1));
    } finally { await s.session.close(); }
  });

  it.each(['steer', 'send'] as const)('only accepted host-classified user %s clears old questions', async (action) => {
    const s = await setup(agentKind);
    try {
      const oldId = s.ask();
      if (action === 'send') { s.end(); await flush(); }
      vi.mocked(s.handle[action]).mockRejectedValueOnce(new TurnDispatchRejectedError('not accepted'));
      if (action === 'send') await expect(s.session.send('New task', { [SUPERSEDE_ASYNC_QUESTIONS]: true })).resolves.toMatchObject({ accepted: false });
      else await expect(s.session.steer('New task', { [SUPERSEDE_ASYNC_QUESTIONS]: true })).rejects.toThrow();
      expect(dismissedIds(s)).toEqual([]);
      await s.session[action]('New task', { [SUPERSEDE_ASYNC_QUESTIONS]: true });
      expect(dismissedIds(s)).toEqual([oldId]);
      s.resolvers[0](answer);
      await flush();
      expect(s.handle.steer).toHaveBeenCalledTimes(action === 'steer' ? 2 : 0);
    } finally { await s.session.close(); }
  });

  it.each([{}, { 'Which scope?': ' ' }, { unrelated: 'Not an answer' }] as Record<string, string>[])('does not send empty or unrelated answers %j', async (answers) => {
    const s = await setup(agentKind);
    try {
      s.ask();
      s.resolvers[0]({ kind: 'ask_user_question', answers });
      await flush();
      expect(s.handle.steer).not.toHaveBeenCalled();
      expect(s.handle.send).toHaveBeenCalledOnce();
    } finally { await s.session.close(); }
  });

  it('keeps a rejected host admission answerable and admits retries once', async () => {
    const s = await setup(agentKind);
    try {
      const dispatch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
      s.session.setAsyncQuestionAnswerDispatcher(dispatch);
      const id = s.ask();
      await expect(s.session.submitAsyncQuestionAnswer(id, answer)).rejects.toThrow('offline');
      expect(dismissedIds(s)).toEqual([]);
      s.end(); await flush();
      await expect(s.session.submitAsyncQuestionAnswer(id, answer)).resolves.toBe(true);
      expect(dispatch.mock.calls[1][0]).toBe(dispatch.mock.calls[0][0]);
      expect(dispatch.mock.calls[0][3]).toBe('> Which scope?\n\nBoth');
      s.resolvers[0](answer);
      await flush();
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(s.handle.steer).not.toHaveBeenCalled();
    } finally { await s.session.close(); }
  });

  it('never retries unknown delivery as a fresh task', async () => {
    const s = await setup(agentKind);
    try {
      vi.mocked(s.handle.steer).mockRejectedValueOnce(new Error('transport closed after write'));
      s.ask(); s.resolvers[0](answer);
      await vi.waitFor(() => expect(s.events.some((e) => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal === false)).toBe(true));
      expect(s.handle.send).toHaveBeenCalledOnce();
      expect(s.handle.steer).toHaveBeenCalledOnce();
    } finally { await s.session.close(); }
  });

  it('delivers pure-image async answers with image attachments and no path text', async () => {
    const s = await setup(agentKind);
    try {
      const attachment = {
        id: 'img-1',
        name: 'shot.png',
        path: 'clipboard://paste-1',
        ext: '.png',
        size: 128,
        category: 'image' as const,
        mimeType: 'image/png',
        pathOrigin: 'desktop-host' as const,
        url: `cindy-media://blobs/${'a'.repeat(64)}.png`,
        originalName: 'shot.png',
      };
      const dispatch = vi.fn().mockResolvedValue(undefined);
      s.session.setAsyncQuestionAnswerDispatcher(dispatch);
      const id = s.ask();
      await expect(s.session.submitAsyncQuestionAnswer(id, {
        kind: 'ask_user_question',
        answers: {},
        attachments: [attachment],
      })).resolves.toBe(true);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch.mock.calls[0][0]).toBe('> Which scope?');
      expect(dispatch.mock.calls[0][3]).toBe('> Which scope?');
      expect(dispatch.mock.calls[0][5]).toEqual([attachment]);
    } finally { await s.session.close(); }
  });
});

it('keeps Codex on its native question entry', async () => {
  const s = await setup('codex');
  try {
    s.ask();
    expect(() => s.session.askUserQuestionAsync(questions)).toThrow('native');
    expect(s.requests).toHaveLength(1);
  } finally { await s.session.close(); }
});

it.each(['claude-code', 'pi'] as const)('%s returns each request ID and current pending count', async (agentKind) => {
  const s = await setup(agentKind);
  try {
    s.ask();
    const receipt = s.session.askUserQuestionAsync([{ question: 'Same?' }, { question: 'Same?' }]);
    expect(receipt.questions).toEqual(s.requests.slice(1).map((request) => ({ request_id: request.requestId, question: 'Same?' })));
    expect(new Set(receipt.questions.map((q) => q.request_id)).size).toBe(2);
    expect(receipt.pending_count).toBe(3);
    expect(s.session.manageAsyncUserQuestions({ action: 'withdraw', request_ids: [receipt.questions[0].request_id], reason: '已查明' }).results)
      .toEqual([{ request_id: receipt.questions[0].request_id, status: 'withdrawn' }]);
    expect(s.session.manageAsyncUserQuestions({ action: 'list' }).questions).toHaveLength(2);
  } finally { await s.session.close(); }
});

it('admits a running ACP answer once to the host queue and discards a withdrawn answer', async () => {
  const s = await setup('acp');
  try {
    expect(() => s.ask()).toThrow('sameTurnSteer');
    const dispatch = vi.fn(async () => {});
    s.session.setAsyncQuestionAnswerDispatcher(dispatch);
    const receipt = s.session.askUserQuestionAsync([...questions, { question: 'Still needed?' }]);
    const [first, obsolete] = receipt.questions;
    expect(receipt.pending_count).toBe(2);
    expect(s.session.manageAsyncUserQuestions({ action: 'list' }).questions?.map(q => q.request_id))
      .toEqual([first.request_id, obsolete.request_id]);
    expect(s.requests.map((r) => r.requestId)).toEqual([first.request_id, obsolete.request_id]);
    expect(s.session.getTurnControlSnapshot().pendingInteractionCount).toBe(0);
    expect(s.session.manageAsyncUserQuestions({ action: 'withdraw', request_ids: [obsolete.request_id],
      reason: '已由日志确认' }).results).toEqual([{ request_id: obsolete.request_id, status: 'withdrawn' }]);
    expect(await s.session.submitAsyncQuestionAnswer(obsolete.request_id, answer)).toBe(false);
    await expect(Promise.all([
      s.session.submitAsyncQuestionAnswer(first.request_id, answer),
      s.session.submitAsyncQuestionAnswer(first.request_id, answer),
    ])).resolves.toEqual([true, true]);
    s.resolvers[0](answer);
    await flush();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(expect.stringContaining('<cindy_question_context>'), expect.any(AbortSignal),
      first.request_id, expect.stringContaining('Both'), null);
    expect(s.handle.steer).not.toHaveBeenCalled();
    expect(s.handle.send).toHaveBeenCalledOnce();
  } finally { await s.session.close(); }
});

it('passes clean display text as AUTO_REVIEW_SOURCE_CONTENT on Session fallback delivery', async () => {
  const s = await setup('codex');
  try {
    const nativeQuestion = { id: '["request_user_input_async","item",0]', question: 'Which table?' };
    const id = s.ask([nativeQuestion]);
    s.end();
    await flush();
    await s.session.submitAsyncQuestionAnswer(id, {
      kind: 'ask_user_question',
      answers: { [nativeQuestion.id]: 'users (read-only)' },
    });
    expect(s.handle.send).toHaveBeenCalledTimes(2);
    const [payload, sendOpts] = vi.mocked(s.handle.send).mock.calls[1]!;
    const wireText = typeof payload === 'string' ? payload : String(payload.content);
    expect(wireText).toContain('<send_user_message_question_reply>');
    expect(wireText).toContain('<cindy_question_context>');
    expect((sendOpts as Record<symbol, unknown> | undefined)?.[AUTO_REVIEW_SOURCE_CONTENT]).toBe(
      '> Which table?\n\nusers (read-only)',
    );
  } finally { await s.session.close(); }
});

it.each(['> Read-only access', ''])('uses the authored text for a late image reply on Session fallback: %j', async (answerText) => {
  const testSession = await setup('claude-code');
  try {
    const requestId = testSession.ask();
    testSession.end();
    await flush();
    const imagePath = 'clipboard://paste-1';
    await expect(testSession.session.submitAsyncQuestionAnswer(requestId, {
      kind: 'ask_user_question',
      answers: { 'Which scope?': answerText },
      attachments: [{
        id: 'img-1', name: 'shot.png', originalName: 'shot.png', path: imagePath,
        category: 'image', ext: '.png', size: 128, mimeType: 'image/png',
      }],
    })).resolves.toBe(true);
    expect(testSession.handle.send).toHaveBeenCalledTimes(2);
    const [payload, sendOpts] = vi.mocked(testSession.handle.send).mock.calls[1]!;
    expect(payload).toMatchObject({ content: [
      { type: 'text', text: expect.stringContaining('<cindy_question_context>') },
      { type: 'image', path: imagePath, mimeType: 'image/png' },
    ] });
    expect((sendOpts as Record<symbol, unknown> | undefined)?.[AUTO_REVIEW_SOURCE_CONTENT]).toEqual([
      ...(answerText ? [{ type: 'text', text: '> Which scope?\n\n' + answerText }] : []),
      { type: 'image', path: imagePath, mimeType: 'image/png' },
    ]);
  } finally { await testSession.session.close(); }
});
