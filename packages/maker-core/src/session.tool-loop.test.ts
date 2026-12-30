import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { Session, MANUAL_ABORT_RECOVERY_GRACE_MS } from './session.js';
import { createAsyncQueue } from './agents/shared/async-queue.js';
import { createPiTranslateContext, translatePiEvent } from './agents/pi/translator.js';
import { newCodexRuntimeState, translateItemNotification, translateOmittedItem } from './agents/codex/translator.js';
import { AUTO_REVIEW_USER_INTENT, type AgentSessionHandle } from './agents/base-agent.js';
import type { AgentEvent, InteractionDecision, InteractionResolver } from './types/events.js';
import type { Logger } from './interfaces/logger.js';
import type { ToolLoopReviewer } from './agents/shared/tool-loop-review.js';

const sessions: Session[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  vi.useRealTimers();
});

function setup(agentKind: 'pi' | 'codex', hangAbort = false, toolLoopReviewer: ToolLoopReviewer = async () => 'stop') {
  vi.useFakeTimers();
  const queue = createAsyncQueue<AgentEvent>();
  let running = false;
  let resolveInteraction!: InteractionResolver;
  const handle = {
    id: 'native-session', agentKind, model: 'test-model',
    events: () => queue,
    send: vi.fn(async () => { running = true; }),
    steer: vi.fn(async () => {}),
    abort: vi.fn(async () => {
      if (hangAbort) return new Promise<void>(() => {});
      running = false;
      queue.push({ type: 'done', data: {}, source: agentKind });
    }),
    close: vi.fn(async () => { running = false; queue.end(); }),
    isTurnRunning: () => running,
    setInteractionResolver(resolve: InteractionResolver) { resolveInteraction = resolve; },
  } as unknown as AgentSessionHandle;
  const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const session = new Session({
    id: 'test-session', agentKind, handle, workDir: '/test',
    capabilities: { sameTurnSteer: { supported: true } } as never, logger, toolLoopReviewer,
  });
  sessions.push(session);
  const seen: AgentEvent[] = [];
  session.onEvent((event) => seen.push(event));
  const tool = async (id: string, extra: Partial<AgentEvent> = {}, name = 'read', input: unknown = { path: 'same.ts' }) => {
    await vi.advanceTimersByTimeAsync(3_000);
    queue.push({ type: 'tool_use', data: { toolUseId: id, toolName: name, input }, source: agentKind, ...extra });
    queue.push({ type: 'tool_result_full', data: { toolUseId: id, fullText: 'same result' }, source: agentKind, ...extra });
    queue.push({ type: 'tool_result', data: { toolUseIds: [id], summary: 'done' }, source: agentKind, ...extra });
    await vi.advanceTimersByTimeAsync(0);
  };
  const errors = () => seen.filter((event) => event.type === 'error');
  const repeatIdenticalEdits = async () => {
    for (let i = 0; i < 12; i++) {
      const edit = IDENTICAL_EDIT_FILES[i % 2]!;
      await vi.advanceTimersByTimeAsync(3_000);
      queue.push({ type: 'tool_use', data: { toolUseId: String(i), toolName: 'edit',
        input: { path: edit.path, edits: [{ oldText: edit.oldText, newText: edit.oldText }] } }, source: agentKind });
      queue.push({ type: 'tool_result_full', data: { toolUseId: String(i), isError: true,
        fullText: `No changes made to ${edit.path}. The replacement produced identical content.` }, source: agentKind });
      queue.push({ type: 'tool_result', data: { toolUseIds: [String(i)], summary: 'done' }, source: agentKind });
      await vi.advanceTimersByTimeAsync(0);
    }
  };
  return { queue, session, seen, handle, tool, errors, logger, repeatIdenticalEdits,
    ask: (delivery?: 'async') => resolveInteraction({ kind: 'ask_user_question', requestId: 'question',
      questions: [{ question: 'Scope?' }], ...(delivery ? { delivery } : {}) }),
    end: async () => {
      running = false;
      queue.push({ type: 'done', data: {}, source: agentKind });
      await vi.advanceTimersByTimeAsync(0);
    } };
}

function catalogLoop() {
  const reviewer = vi.fn<ToolLoopReviewer>(async () => 'stop');
  const t = setup('codex', false, reviewer);
  const redirect = vi.fn(async () => {});
  t.handle.redirectToolLoop = redirect;
  const codex = { rt: newCodexRuntimeState(), log: t.logger };
  let id = 0;
  const query = async (ok = true, status: 'completed' | 'failed' = 'completed') => {
    await vi.advanceTimersByTimeAsync(2_100);
    const item = { type: 'mcpToolCall', id: String(++id), server: 'cindy_helper', tool: 'list_tools',
      arguments: { category: 'history' } };
    const params = { threadId: 'parent', turnId: 'turn' };
    translateItemNotification('started', { ...params, item: { ...item, status: 'inProgress' } }, t.queue, codex);
    const text = JSON.stringify(ok ? { ok, tools: [{ name: 'list_sessions' }] } : { ok, errorCode: 'INVALID_ARGS' });
    translateItemNotification('completed', { ...params, item: { ...item, status,
      result: { content: [{ type: 'text', text }] }, error: null } }, t.queue, codex);
    await vi.advanceTimersByTimeAsync(0);
  };
  const repeat = async (ok = true) => {
    for (let i = 0; i < 4; i++) await query(ok);
  };
  return { ...t, reviewer, redirect, query, repeat };
}

it('redirects a reviewed Codex catalog loop once per turn and lets a different tool proceed', async () => {
  const t = catalogLoop();
  await t.session.send('List sessions');
  await t.repeat();
  expect(t.handle.abort).not.toHaveBeenCalled();
  expect(t.redirect).toHaveBeenCalledOnce();
  await t.tool('sessions', {}, 'mcp:cindy_helper:list_sessions', {});
  expect(t.handle.steer).not.toHaveBeenCalled();
  expect(t.handle.send).toHaveBeenCalledOnce();
  expect(t.errors()).toHaveLength(0);
  await t.repeat();
  expect(t.redirect).toHaveBeenCalledOnce();
  expect(t.handle.abort).toHaveBeenCalledOnce();
});

it('allows one already sampled catalog call and stops the next identical repeat without another review', async () => {
  const t = catalogLoop();
  await t.session.send('List sessions');
  await t.repeat();
  await t.query();
  expect(t.handle.abort).not.toHaveBeenCalled();
  await t.query();
  expect(t.redirect).toHaveBeenCalledOnce();
  expect(t.reviewer).toHaveBeenCalledOnce();
  expect(t.handle.abort).toHaveBeenCalledOnce();
  expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'consecutive', count: 6 } } });
});

it.each(['completed', 'failed'] as const)('checks the whole catalog streak after review grace with first status %s', async (status) => {
  const t = catalogLoop();
  t.reviewer.mockResolvedValueOnce('continue');
  await t.session.send('List sessions');
  await t.query(true, status);
  for (let i = 1; i < 25; i++) await t.query();
  expect(t.reviewer.mock.calls.map(([request]) => request.verdict.count)).toEqual([4, 25]);
  expect(t.redirect).toHaveBeenCalledTimes(status === 'completed' ? 1 : 0);
  expect(t.handle.abort).toHaveBeenCalledTimes(status === 'completed' ? 0 : 1);
});

it('starts the catalog repeat allowance only after Codex acknowledges the redirect', async () => {
  const t = catalogLoop();
  let acknowledge!: () => void;
  t.redirect.mockImplementationOnce(() => new Promise<void>(resolve => { acknowledge = resolve; }));
  await t.session.send('List sessions');
  await t.repeat();
  await t.query();
  await t.query();
  expect(t.handle.abort).not.toHaveBeenCalled();
  acknowledge();
  await t.query();
  expect(t.handle.abort).not.toHaveBeenCalled();
  await t.query();
  expect(t.reviewer).toHaveBeenCalledOnce();
  expect(t.redirect).toHaveBeenCalledOnce();
  expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'consecutive', count: 8 } } });
});

it('keeps the final catalog limit while the redirect is pending', async () => {
  const t = catalogLoop();
  t.reviewer.mockResolvedValueOnce('continue');
  t.redirect.mockImplementationOnce(() => new Promise<void>(() => {}));
  await t.session.send('List sessions');
  for (let i = 0; i < 30; i++) await t.query();
  expect(t.redirect).toHaveBeenCalledOnce();
  expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'consecutive', count: 30 } } });
});

it('never redirects other tools even when the Codex handle supports injection', async () => {
  const t = catalogLoop();
  await t.session.send('Update a task');
  for (let i = 0; i < 4; i++) await t.tool(String(i), {}, 'mcp:cindy_helper:call_tool', { name: 'send_to_session' });
  expect(t.redirect).not.toHaveBeenCalled();
  expect(t.handle.abort).toHaveBeenCalledOnce();
});

it('keeps the original stop on failed catalog receipts and failed injection', async () => {
  for (const ok of [false, true]) {
    const t = catalogLoop();
    t.redirect.mockRejectedValue(new Error('unsupported'));
    await t.session.send('List sessions');
    await t.repeat(ok);
    expect(t.redirect).toHaveBeenCalledTimes(ok ? 1 : 0);
    expect(t.handle.abort).toHaveBeenCalledOnce();
  }
});

it('discards a late redirect failure after progress and resets the allowance for a new turn', async () => {
  const t = catalogLoop();
  let reject!: (reason: Error) => void;
  t.redirect.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
  await t.session.send('List sessions');
  await t.repeat();
  await t.tool('sessions', {}, 'mcp:cindy_helper:list_sessions', {});
  reject(new Error('late failure'));
  await vi.advanceTimersByTimeAsync(0);
  expect(t.handle.abort).not.toHaveBeenCalled();
  await t.end();
  await t.session.send('List sessions again');
  await t.repeat();
  expect(t.redirect).toHaveBeenCalledTimes(2);
  expect(t.handle.abort).not.toHaveBeenCalled();
});

const IDENTICAL_EDIT_FILES = [
  { path: 'C:/work/s3_verify_v4.py', oldText: 'print("\\nALL CHECKS PASSED!")' },
  { path: 'C:/work/s2_tile_pipeline_v4.py', oldText: 'print("tile pipeline ok")' },
];

function lastSentText(handle: unknown): string {
  const calls = (handle as { send: { mock: { calls: Array<[unknown]> } } }).send.mock.calls;
  const content = (calls.at(-1)?.[0] as { content?: string | Array<{ type: string; text?: string }> } | undefined)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (block.type === 'text' ? block.text ?? '' : '')).join('\n');
}

describe.each(['pi', 'codex'] as const)('%s Session tool loop coverage', (agentKind) => {
  it.each(['sync', 'async'] as const)('only suspends loop detection for a blocking question: %s', async (delivery) => {
    const t = setup(agentKind);
    let answer!: (decision: InteractionDecision) => void;
    t.session.setInteractionListener(() => new Promise((resolve) => { answer = resolve; }));
    await t.session.send('investigate');
    const pending = t.ask(delivery === 'async' ? delivery : undefined);
    for (let i = 0; i < 4; i++) await t.tool(`pending-${i}`);
    expect(t.handle.abort).toHaveBeenCalledTimes(delivery === 'async' ? 1 : 0);
    answer({ kind: 'ask_user_question', answers: {} });
    await pending;
    if (delivery === 'sync') {
      for (let i = 0; i < 4; i++) await t.tool(`resumed-${i}`);
      expect(t.handle.abort).toHaveBeenCalledOnce();
    }
    expect(t.errors()).toHaveLength(1);
    expect(t.errors()[0]).toMatchObject({ data: { reason: 'tool_use_loop_detected' } });
  });

  it.each([
    { server: 'cindy_scheduler', rejected: true, stop: true },
    { server: 'cindy_scheduler_test', rejected: true, stop: true },
    { server: 'cindy_scheduler', rejected: false, stop: false },
  ])('handles repeated $server receipts (rejected=$rejected)', async ({ server, rejected, stop }) => {
    const reviewer = vi.fn<ToolLoopReviewer>(async () => 'no_candidate');
    const t = setup(agentKind, false, reviewer);
    const pi = createPiTranslateContext(t.logger);
    const codex = { rt: newCodexRuntimeState(), log: t.logger };
    const input = rejected ? { name: 'schedule_get' } : { name: 'schedule_get', args: { id: 'job' } };
    const text = JSON.stringify(rejected
      ? { ok: false, errorCode: 'INVALID_ARGS', data: { tool: 'schedule_get', validation_errors: [{ path: ['id'] }] } }
      : { ok: true, data: { state: 'running' } });
    const result = { content: [{ type: 'text', text }] };
    await t.session.send('Check the scheduled task.');
    const count = stop ? 4 : 24;
    for (let i = 1; i <= count; i++) {
      const id = String(i);
      await vi.advanceTimersByTimeAsync(3_000);
      if (agentKind === 'pi') {
        const call = { toolCallId: id, toolName: 'cindy_mcp_call_tool' };
        translatePiEvent({ type: 'tool_execution_start', ...call,
          args: { server, tool: 'call_tool', args: input } }, t.queue, pi);
        translatePiEvent({ type: 'tool_execution_end', ...call, result, isError: rejected }, t.queue, pi);
      } else {
        const call = { type: 'mcpToolCall', id, server, tool: 'call_tool', arguments: input };
        translateItemNotification('started', { threadId: 'parent', turnId: 'turn', item: { ...call, status: 'inProgress' } }, t.queue, codex);
        translateItemNotification('completed', { threadId: 'parent', turnId: 'turn',
          item: { ...call, status: rejected ? 'failed' : 'completed', result, error: null } }, t.queue, codex);
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(reviewer).toHaveBeenCalledOnce();
    expect(reviewer.mock.calls[0]![0]).toMatchObject({
      verdict: { reason: 'consecutive', count: 4, toolName: `mcp:${server}:call_tool` },
      evidence: Array(4).fill({ input, output: text, isError: rejected }),
    });
    expect(t.seen.filter(e => e.type === 'tool_result')).toHaveLength(count);
    expect(t.handle.abort).toHaveBeenCalledTimes(stop ? 1 : 0);
    if (stop) expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'consecutive', count: 4 } } });
  });

  it('includes a sanitized INVALID_ARGS summary in cindy_helper.call_tool loop interrupts', async () => {
    const reviewer = vi.fn<ToolLoopReviewer>(async () => 'no_candidate');
    const t = setup(agentKind, false, reviewer);
    const pi = createPiTranslateContext(t.logger);
    const codex = { rt: newCodexRuntimeState(), log: t.logger };
    const input = { name: 'send_to_session' };
    const text = JSON.stringify({
      ok: false,
      errorCode: 'INVALID_ARGS',
      data: {
        tool: 'send_to_session',
        received: ['args_level'],
        validation_errors: [{ code: 'invalid_type', path: ['args'], message: 'Required' }],
        missing: ['args', 'bad\nkey', 'x'.repeat(50), '<script>'],
        hint: 'PRIVATE_HINT_BODY',
        schema: { type: 'object', secret: 'PRIVATE_SCHEMA' },
        sessionId: 'PRIVATE_SESSION_ID',
      },
    });
    const result = { content: [{ type: 'text', text }] };
    await t.session.send('Send the update.');
    for (let i = 1; i <= 4; i++) {
      const id = String(i);
      await vi.advanceTimersByTimeAsync(3_000);
      if (agentKind === 'pi') {
        const call = { toolCallId: id, toolName: 'cindy_mcp_call_tool' };
        translatePiEvent({ type: 'tool_execution_start', ...call,
          args: { server: 'cindy_helper', tool: 'call_tool', args: input } }, t.queue, pi);
        translatePiEvent({ type: 'tool_execution_end', ...call, result, isError: true }, t.queue, pi);
      } else {
        const call = { type: 'mcpToolCall', id, server: 'cindy_helper', tool: 'call_tool', arguments: input };
        translateItemNotification('started', { threadId: 'parent', turnId: 'turn', item: { ...call, status: 'inProgress' } }, t.queue, codex);
        translateItemNotification('completed', { threadId: 'parent', turnId: 'turn',
          item: { ...call, status: 'failed', result, error: null } }, t.queue, codex);
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(t.handle.abort).toHaveBeenCalledOnce();
    expect(t.errors()).toHaveLength(1);
    expect(t.errors()[0]).toMatchObject({ data: {
      reason: 'tool_use_loop_detected',
      isTerminal: true,
      toolLoop: {
        kind: 'consecutive',
        count: 4,
        invalidArgs: {
          toolName: 'mcp:cindy_helper:call_tool',
          errorCode: 'INVALID_ARGS',
          missing: ['args'],
        },
      },
    } });
    expect(JSON.stringify(t.errors()[0])).not.toContain('PRIVATE_');
    expect(JSON.stringify(t.errors()[0])).not.toContain('args_level');
  });

  it('does not interpret one parallel batch of distinct contract failures as retries', async () => {
    const t = setup(agentKind);
    await t.session.send('investigate');
    for (let i = 0; i < 5; i++) t.queue.push({ type: 'tool_use', source: agentKind, data: {
      toolUseId: `invalid-${i}`, toolName: 'Edit', input: { old_string: `old-${i}`, new_string: `new-${i}` },
    } });
    for (const i of [2, 0, 4, 1, 3]) t.queue.push({ type: 'tool_result_full', source: agentKind, data: {
      toolUseId: `invalid-${i}`, fullText: 'InputValidationError: Missing required parameter file_path', isError: true,
    } });
    t.queue.push({ type: 'tool_result', source: agentKind, data: {
      toolUseIds: [0, 1, 2, 3, 4].map((i) => `invalid-${i}`), summary: 'invalid parameters',
    } });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(0);
    expect(t.handle.abort).not.toHaveBeenCalled();
    for (let i = 0; i < 4; i++) await t.tool(`read-${i}`);
    expect(t.errors()).toHaveLength(1);
  });

  it('detects exec/MCP calls using translated names', async () => {
    const t = setup(agentKind);
    await t.session.send('investigate');
    for (let i = 0; i < 12; i++) {
      await t.tool(String(i), {}, i % 2 ? 'mcp:search:lookup' : 'exec', { query: 'unchanged' });
    }
    expect(t.errors()).toHaveLength(1);
    expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'pingpong', count: 12 } } });
  });

  it('carries the loop recovery context into the continue button turn', async () => {
    const t = setup(agentKind);
    await t.session.send('update the python script');
    await t.repeatIdenticalEdits();
    expect(t.errors()).toHaveLength(1);
    expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'pingpong', count: 12 } } });

    await t.session.send(CONTINUE_AFTER_ERROR_PROMPT);
    const recovery = lastSentText(t.handle);
    expect(recovery).toContain('[CINDY_TOOL_LOOP_RECOVERY v1]');
    expect(recovery).toContain('tool `edit`');
    expect(recovery).toContain('12 repeated calls');
    expect(recovery).toContain('pattern pingpong');
    expect(recovery).not.toContain('s3_verify_v4.py');
    expect(recovery).not.toContain('ALL CHECKS PASSED');

    await t.end();
    await t.session.send('a different approach');
    expect(lastSentText(t.handle)).not.toContain('[CINDY_TOOL_LOOP_RECOVERY v1]');
  });

  it('carries the loop recovery context into a manual follow-up message', async () => {
    const t = setup(agentKind);
    await t.session.send('update the python script');
    await t.repeatIdenticalEdits();
    expect(t.errors()).toHaveLength(1);

    await t.session.send('/compact');
    expect(lastSentText(t.handle)).not.toContain('[CINDY_TOOL_LOOP_RECOVERY v1]');

    await t.end();
    await t.session.send('继续');
    expect(lastSentText(t.handle)).toContain('[CINDY_TOOL_LOOP_RECOVERY v1]');
  });

  it('keeps a recovery summary recorded while a continuation send is still in flight', async () => {
    const t = setup(agentKind);
    await t.session.send('update the python script');
    await t.repeatIdenticalEdits();
    expect(t.errors()).toHaveLength(1);

    let releaseSend!: () => void;
    const sendMock = t.handle.send as unknown as { mockImplementationOnce: (fn: () => Promise<void>) => void };
    sendMock.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSend = resolve; }));
    const pending = t.session.send(CONTINUE_AFTER_ERROR_PROMPT);
    await t.repeatIdenticalEdits();
    expect(t.errors()).toHaveLength(2);
    releaseSend();
    await pending;

    await t.end();
    await t.session.send('继续');
    expect(lastSentText(t.handle)).toContain('[CINDY_TOOL_LOOP_RECOVERY v1]');
  });

  it('preserves full results, emits one terminal error with origin, and permits a fresh turn', async () => {
    const t = setup(agentKind);
    await t.session.send('investigate', { origin: { kind: 'scheduler', scheduleId: 'schedule-1' } });
    for (let i = 0; i < 3; i++) await t.tool(String(i));
    expect(t.errors()).toHaveLength(0);
    await t.tool('3');
    expect(t.errors()).toHaveLength(1);
    expect(t.errors()[0]).toMatchObject({ source: agentKind, turnOrigin: { kind: 'scheduler', scheduleId: 'schedule-1' }, data: {
      reason: 'tool_use_loop_detected', isTerminal: true, toolLoop: { kind: 'consecutive', count: 4 },
    } });
    const errorIndex = t.seen.indexOf(t.errors()[0]);
    expect(t.seen.slice(0, errorIndex).filter(e => e.type === 'tool_result_full')).toHaveLength(4);
    expect(t.seen.slice(0, errorIndex).filter(e => e.type === 'tool_result')).toHaveLength(4);
    expect(t.seen.slice(errorIndex).filter(e => e.type === 'tool_result')).toHaveLength(0);
    expect(t.handle.abort).toHaveBeenCalledOnce();
    expect(t.session.getObservedCurrentTurnTerminal().kind).toBe('error');
    await t.session.send('try a different approach');
    for (let i = 0; i < 3; i++) await t.tool(`new-${i}`);
    expect(t.errors()).toHaveLength(1);
  });

  it.each([false, true])('waits for the matching summary and discards pending verdict on takeover=%s', async (takeover) => {
    const t = setup(agentKind);
    await t.session.send('first');
    const generation = t.session.getTurnGeneration();
    for (let i = 0; i < 3; i++) await t.tool(String(i));
    await vi.advanceTimersByTimeAsync(3_000);
    t.queue.push({ type: 'tool_use', source: agentKind, data: { toolUseId: 'last', toolName: 'read', input: { path: 'same.ts' } } });
    t.queue.push({ type: 'tool_result_full', source: agentKind, data: { toolUseId: 'last', fullText: 'same result' } });
    t.queue.push({ type: 'tool_result', source: agentKind, data: { toolUseIds: ['unrelated'], summary: 'done' } });
    t.queue.push({ type: 'tool_result', source: agentKind, turnScope: 'background', data: { toolUseIds: ['last'], summary: 'done' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(0);
    expect(t.handle.abort).not.toHaveBeenCalled();
    if (takeover) {
      await t.end();
      await t.session.send('second');
    }
    t.queue.push({ type: 'tool_result', source: agentKind, sessionTurnGeneration: generation, data: { toolUseIds: ['last'], summary: 'done' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(takeover ? 0 : 1);
    expect(t.handle.abort).toHaveBeenCalledTimes(takeover ? 0 : 1);
    if (takeover) {
      for (let i = 0; i < 4; i++) await t.tool(`new-${i}`);
      expect(t.errors()).toHaveLength(1);
    }
  });

  it('does not count background, old-generation, foreign-instance or duplicate results', async () => {
    const t = setup(agentKind);
    await t.session.send('first');
    const oldGeneration = t.session.getTurnGeneration();
    await t.end();
    await t.session.send('second');
    for (let i = 0; i < 10; i++) {
      await t.tool(`bg-${i}`, { turnScope: 'background' });
      await t.tool(`old-${i}`, { sessionTurnGeneration: oldGeneration });
      await t.tool(`foreign-${i}`, { sessionInstanceId: 'other-instance' });
    }
    await t.tool('current');
    for (let i = 0; i < 10; i++) t.queue.push({ type: 'tool_result_full', data: { toolUseId: 'current', fullText: 'same result' }, source: agentKind });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(0);
    expect(t.handle.abort).not.toHaveBeenCalled();
  });

  it('keeps polling and changing arguments alive', async () => {
    const t = setup(agentKind);
    await t.session.send('wait and investigate');
    for (let i = 0; i < 140; i++) {
      await t.tool(`poll-${i}`, {}, agentKind === 'codex' ? 'dynamic:functions:write_stdin' : 'write_stdin', { session_id: 12 });
      await t.tool(`read-${i}`, {}, 'read', { path: `file-${i}.ts` });
    }
    expect(t.errors()).toHaveLength(0);
  });

  it('ignores snapshots and pauses detection while waiting for a person', async () => {
    const t = setup(agentKind);
    await t.session.send('investigate');
    for (let i = 0; i < 8; i++) {
      t.queue.push({ type: 'tool_use', source: agentKind, data: {
        toolUseId: `snapshot-${i}`, toolName: 'read', input: {}, runtimeActivity: 'snapshot',
      } });
      t.queue.push({ type: 'tool_result_full', source: agentKind, data: {
        toolUseId: `snapshot-${i}`, fullText: 'same result', runtimeActivity: 'snapshot',
      } });
    }
    let answer!: (decision: InteractionDecision) => void;
    const pending = t.session.runHostInteraction({
      kind: 'permission', requestId: 'approval', toolName: 'read', input: {},
    }, () => new Promise((resolve) => { answer = resolve; }));
    for (let i = 0; i < 8; i++) await t.tool(`waiting-${i}`);
    expect(t.errors()).toHaveLength(0);
    answer({ kind: 'permission', behavior: 'allow' });
    await pending;
    for (let i = 0; i < 4; i++) await t.tool(`resumed-${i}`);
    expect(t.errors()).toHaveLength(1);
  });

  it('keeps paced CI polling alive (2026-10 PR #18 false positive)', async () => {
    const t = setup(agentKind);
    await t.session.send('wait for CI');
    const poll = { cmd: 'gh api repos/o/r/actions/jobs/1 --jq .status' };
    for (let i = 0; i < 30; i++) {
      await t.tool(`sleep-${i}`, {}, 'mcp:clock:sleep', { duration_ms: 55_000 });
      await vi.advanceTimersByTimeAsync(66_000);
      await t.tool(`poll-${i}`, {}, 'exec', poll);
    }
    expect(t.errors()).toHaveLength(0);
    expect(t.handle.abort).not.toHaveBeenCalled();
  });

  it('reviews phone operation with user goals and explanations, then keeps running within the review budget', async () => {
    const reviewer = vi.fn<ToolLoopReviewer>(async () => 'continue');
    const t = setup(agentKind, false, reviewer);
    const userIntent = { earlierUserMessages: ['Play the phone game using screenshots.'], currentUserMessage: 'Continue until the level ends.' };
    await t.session.send('Continue until the level ends.', { [AUTO_REVIEW_USER_INTENT]: userIntent });
    const prefix = 'Observing the animation. '.repeat(50);
    const explanation = `${prefix}The target moves; I will observe its new position before tapping.`;
    if (agentKind === 'pi') {
      const context = createPiTranslateContext(t.logger);
      translatePiEvent({ type: 'message_update', assistantMessageEvent: {
        type: 'text_delta', contentIndex: 0, delta: prefix,
      } }, t.queue, context);
      translatePiEvent({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: explanation }], stopReason: 'toolUse',
      } }, t.queue, context);
    } else {
      const context = { rt: newCodexRuntimeState(), log: { info() {}, warn() {}, error() {}, debug() {} } };
      const item = { type: 'agentMessage', id: 'explanation', text: prefix };
      translateItemNotification('started', { threadId: 'thread', turnId: 'turn', item }, t.queue, context);
      translateItemNotification('completed', {
        threadId: 'thread', turnId: 'turn', item: { ...item, text: explanation },
      }, t.queue, context);
    }
    t.queue.push({ type: 'thinking', data: { text: 'private reasoning must not be sent' }, source: agentKind });
    t.queue.push({ type: 'text', data: { text: 'unrelated background task' }, source: agentKind, turnScope: 'background' });
    const operations = ['screenshot', 'tap', 'swipe', 'Read'];
    for (let i = 0; i < 16; i++) await t.tool(String(i), {}, operations[i % 4]);
    expect(reviewer).toHaveBeenCalledOnce();
    expect(reviewer.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'test-session', agentKind, model: 'test-model',
      userIntent,
      assistantExplanation: explanation,
      verdict: { reason: 'rotation', count: 16, toolName: 'Read' },
    });
    for (let i = 16; i < 100; i++) await t.tool(String(i), {}, operations[i % 4]);
    expect(reviewer).toHaveBeenCalledTimes(3);
    expect(t.errors()).toHaveLength(0);
    expect(t.handle.abort).not.toHaveBeenCalled();
  });

  it('includes accepted steering and discards a stop based on the previous user goal', async () => {
    let decide!: (decision: 'continue' | 'stop') => void;
    const reviewer = vi.fn<ToolLoopReviewer>(() => new Promise((resolve) => { decide = resolve; }));
    const t = setup(agentKind, false, reviewer);
    await t.session.send('Read the current screen.');
    for (let i = 0; i < 4; i++) await t.tool(String(i));
    await t.session.steer('Keep observing until the animation ends.');
    decide('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.handle.abort).not.toHaveBeenCalled();
    await t.tool('after-steer');
    expect(reviewer.mock.calls[1]?.[0].userIntent).toEqual({
      earlierUserMessages: ['Read the current screen.'],
      currentUserMessage: 'Keep observing until the animation ends.',
    });
  });

  it('interrupts after the reviewer confirms a loop, once and only for the reviewed turn', async () => {
    let decide!: (decision: 'continue' | 'stop') => void;
    const reviewer = vi.fn<ToolLoopReviewer>(() => new Promise((resolve) => { decide = resolve; }));
    const t = setup(agentKind, false, reviewer);
    await t.session.send('investigate');
    for (let i = 0; i < 4; i++) await t.tool(String(i));
    expect(t.errors()).toHaveLength(0);
    decide('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(1);
    expect(t.errors()[0]).toMatchObject({ data: {
      reason: 'tool_use_loop_detected', isTerminal: true, toolLoop: { kind: 'consecutive', count: 4 },
    } });
    expect(t.handle.abort).toHaveBeenCalledOnce();

    await t.session.send('try again');
    for (let i = 0; i < 4; i++) await t.tool(`next-${i}`);
    await t.end();
    decide('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(1);
    expect(t.handle.abort).toHaveBeenCalledOnce();
  });

  it('emits a reviewed stop only after the pending result summary', async () => {
    let decide!: (decision: 'continue' | 'stop') => void;
    const reviewer = vi.fn<ToolLoopReviewer>(() => new Promise((resolve) => { decide = resolve; }));
    const t = setup(agentKind, false, reviewer);
    await t.session.send('investigate');
    for (let i = 0; i < 3; i++) await t.tool(String(i));
    await vi.advanceTimersByTimeAsync(3_000);
    t.queue.push({ type: 'tool_use', source: agentKind, data: { toolUseId: 'last', toolName: 'read', input: { path: 'same.ts' } } });
    t.queue.push({ type: 'tool_result_full', source: agentKind, data: { toolUseId: 'last', fullText: 'same result' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(reviewer).toHaveBeenCalledOnce();
    decide('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(0);
    t.queue.push({ type: 'tool_result', source: agentKind, data: { toolUseIds: ['last'], summary: 'done' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(1);
    const summaryIndex = t.seen.findIndex((e) => e.type === 'tool_result'
      && (e.data as { toolUseIds?: string[] }).toolUseIds?.includes('last'));
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(summaryIndex).toBeLessThan(t.seen.indexOf(t.errors()[0]!));
    expect(t.handle.abort).toHaveBeenCalledOnce();
  });

  it('discards a reviewed stop that arrives after detachment starts', async () => {
    let decide!: (decision: 'continue' | 'stop') => void;
    const reviewer = vi.fn<ToolLoopReviewer>(() => new Promise((resolve) => { decide = resolve; }));
    const t = setup(agentKind, false, reviewer);
    (t.handle as unknown as { detach: () => Promise<void> }).detach = vi.fn(() => new Promise<void>(() => {}));
    await t.session.send('investigate');
    for (let i = 0; i < 4; i++) await t.tool(String(i));
    void t.session.detach({ reason: 'account-boundary' });
    await vi.advanceTimersByTimeAsync(0);
    decide('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.errors()).toHaveLength(0);
    expect(t.handle.abort).not.toHaveBeenCalled();
  });

  it('uses existing abort recovery when interrupt never settles', async () => {
    const t = setup(agentKind, true);
    await t.session.send('investigate');
    for (let i = 0; i < 4; i++) await t.tool(String(i));
    expect(t.errors()).toHaveLength(1);
    t.queue.push({ type: 'done', data: {}, source: agentKind });
    await vi.advanceTimersByTimeAsync(MANUAL_ABORT_RECOVERY_GRACE_MS + 1);
    expect(t.handle.close).toHaveBeenCalledOnce();
    expect(t.session.getStatus()).toBe('closed');
  });
});

it('does not count a Codex call repeated in a script burst, but still stops a model repeating itself', async () => {
  const t = setup('codex');
  const context = { rt: newCodexRuntimeState(), log: { info() {}, warn() {}, error() {}, debug() {} } };
  let n = 0;
  const call = async (action: string, text: string, ref?: string) => {
    const item = {
      type: 'mcpToolCall', id: `exec-${n++}`, server: 'cindy_browser', tool: 'call_tool',
      arguments: { name: 'browser', args: { action, ...(ref ? { ref } : {}) } }, status: 'completed',
      result: { content: [{ type: 'text', text }] },
    };
    translateItemNotification('started', { threadId: 'thread', turnId: 'turn', item }, t.queue, context);
    translateItemNotification('completed', { threadId: 'thread', turnId: 'turn', item }, t.queue, context);
    await vi.advanceTimersByTimeAsync(0);
  };
  await t.session.send('upload the icons');
  await vi.advanceTimersByTimeAsync(3_000);
  for (let i = 0; i < 30; i++) {
    await call(i % 7 === 0 ? 'click' : 'snapshot', i % 7 === 0 ? `clicked e${i}` : 'saving', i % 7 === 0 ? `e${i}` : undefined);
    await vi.advanceTimersByTimeAsync(800);
  }
  expect(t.errors()).toHaveLength(0);
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(3_000);
    await call('snapshot', 'saving');
  }
  expect(t.errors()).toHaveLength(1);
  expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'consecutive', count: 4 } } });
});

it.each([
  { scenario: 'successive script polls', codeMode: true, failed: false, gapMs: 150, count: 30, stops: false },
  { scenario: 'model calls', codeMode: false, failed: false, gapMs: 150, count: 30, stops: true },
  { scenario: 'script calls with gaps', codeMode: true, failed: false, gapMs: 3_000, count: 30, stops: true },
  { scenario: 'failed script calls', codeMode: true, failed: true, gapMs: 150, count: 4, stops: true },
  { scenario: 'script polls with an hour of unchanged results', codeMode: true, failed: false, gapMs: 150, count: 151, stops: true },
])('detects loops during long Codex commands: $scenario', async ({ codeMode, failed, gapMs, count, stops }) => {
  const t = setup('codex', false, async () => 'no_candidate');
  const context = { rt: newCodexRuntimeState(), log: t.logger };
  const turn = { threadId: 'thread', turnId: 'turn' };
  await t.session.send('Monitor the status of the background job.');
  for (let i = 0; i < count; i++) {
    const id = codeMode ? `exec-00000000-0000-4000-8000-${String(i).padStart(12, '0')}` : `call_${i}`;
    const item = { type: 'commandExecution', id, command: 'check-status --wait', cwd: '/test', commandActions: [] };
    translateItemNotification('started', { ...turn, item: { ...item, status: 'inProgress' } }, t.queue, context);
    await vi.advanceTimersByTimeAsync(24_000);
    translateItemNotification('completed', { ...turn, item: {
      ...item, status: failed ? 'failed' : 'completed', exitCode: failed ? 1 : 0,
      aggregatedOutput: failed ? 'status check failed' : 'running',
    } }, t.queue, context);
    await vi.advanceTimersByTimeAsync(gapMs);
  }
  expect(t.seen.filter(event => event.type === 'tool_result')).toHaveLength(count);
  expect(t.handle.abort).toHaveBeenCalledTimes(stops ? 1 : 0);
  expect(t.errors()).toHaveLength(stops ? 1 : 0);
  if (stops) expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'consecutive', count } } });
});

it('stops identical failing Codex calls on the fourth repeat while a script burst runs between them', async () => {
  const reviewer = vi.fn<ToolLoopReviewer>(async () => 'no_candidate');
  const t = setup('codex', false, reviewer);
  const context = { rt: newCodexRuntimeState(), log: { info() {}, warn() {}, error() {}, debug() {} } };
  let n = 0;
  const call = async (server: string, tool: string, args: unknown, text: string, failed = false) => {
    const item = {
      type: 'mcpToolCall', id: `exec-${n++}`, server, tool, arguments: args,
      status: failed ? 'failed' : 'completed',
      result: { content: [{ type: 'text', text }] }, error: null,
    };
    translateItemNotification('started', { threadId: 'thread', turnId: 'turn', item: { ...item, status: 'inProgress' } }, t.queue, context);
    translateItemNotification('completed', { threadId: 'thread', turnId: 'turn', item }, t.queue, context);
    await vi.advanceTimersByTimeAsync(0);
  };
  await t.session.send('fix the upload');
  await call('cindy_browser', 'call_tool', { name: 'browser', args: { action: 'snapshot' } }, 'saving');
  let failures = 0;
  for (let step = 1; failures < 4; step++) {
    await vi.advanceTimersByTimeAsync(800);
    if (step % 3 === 0) {
      await call('other', 'call_tool', { name: 'upload', args: { id: 'x' } },
        '{"ok":false,"error":"permission denied"}', true);
      failures += 1;
    } else {
      await call('cindy_browser', 'call_tool', { name: 'browser', args: { action: 'snapshot' } }, 'saving');
    }
  }
  expect(reviewer).toHaveBeenCalledOnce();
  expect(t.errors()).toHaveLength(1);
  expect(t.handle.abort).toHaveBeenCalledOnce();
});

it('stops identical failing scheduler calls on the fourth repeat while a script burst runs between them', async () => {
  const reviewer = vi.fn<ToolLoopReviewer>(async () => 'no_candidate');
  const t = setup('codex', false, reviewer);
  const context = { rt: newCodexRuntimeState(), log: { info() {}, warn() {}, error() {}, debug() {} } };
  const receipt = JSON.stringify({ ok: false, errorCode: 'INVALID_ARGS', data: { validation_errors: [{ path: ['id'] }] } });
  let n = 0;
  const call = async (server: string, tool: string, args: unknown, text: string, failed = false) => {
    const item = {
      type: 'mcpToolCall', id: `exec-${n++}`, server, tool, arguments: args,
      status: failed ? 'failed' : 'completed',
      result: { content: [{ type: 'text', text }] }, error: null,
    };
    translateItemNotification('started', { threadId: 'thread', turnId: 'turn', item: { ...item, status: 'inProgress' } }, t.queue, context);
    translateItemNotification('completed', { threadId: 'thread', turnId: 'turn', item }, t.queue, context);
    await vi.advanceTimersByTimeAsync(0);
  };
  await t.session.send('check the scheduled task');
  await call('cindy_browser', 'call_tool', { name: 'browser', args: { action: 'snapshot' } }, 'saving');
  let failures = 0;
  for (let step = 1; failures < 4; step++) {
    await vi.advanceTimersByTimeAsync(800);
    if (step % 3 === 0) {
      await call('cindy_scheduler', 'call_tool', { name: 'schedule_get' }, receipt, true);
      failures += 1;
    } else {
      await call('cindy_browser', 'call_tool', { name: 'browser', args: { action: 'snapshot' } }, 'saving');
    }
  }
  expect(reviewer).toHaveBeenCalledOnce();
  expect(t.errors()).toHaveLength(1);
  expect(t.errors()[0]).toMatchObject({ data: { toolLoop: { kind: 'consecutive', count: 4 } } });
  expect(t.handle.abort).toHaveBeenCalledOnce();
});

it('keeps omitted Codex results out of equal-output loop detection', async () => {
  const reviewer = vi.fn<ToolLoopReviewer>(async () => 'continue');
  const t = setup('codex', false, reviewer);
  const context = { rt: newCodexRuntimeState(), log: { info() {}, warn() {}, error() {}, debug() {} } };
  await t.session.send('Process the changing results.');
  for (let i = 0; i < 35; i++) {
    await vi.advanceTimersByTimeAsync(3_000);
    translateItemNotification('started', { threadId: 'parent', turnId: 'turn', item: {
      type: 'commandExecution', id: `omitted-${i}`, command: 'read-next-result', cwd: '/repo',
      status: 'inProgress', aggregatedOutput: '', exitCode: null,
    } }, t.queue, context);
    translateOmittedItem('completed', { threadId: 'parent', turnId: 'turn',
      item: { id: `omitted-${i}`, type: 'commandExecution' } }, t.queue, context);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(t.seen.filter(event => event.type === 'tool_result')).toHaveLength(35);
  expect(t.errors()).toEqual([]);
  expect(t.handle.abort).not.toHaveBeenCalled();
  expect(reviewer).toHaveBeenCalled();
  expect(reviewer.mock.calls[0]![0].verdict.reason).toBe('pingpong');
  t.handle.requestGracefulStop = vi.fn(async () => {});
  await expect(t.session.requestGracefulStop()).resolves.toMatchObject({ status: 'requested' });
  expect(t.handle.requestGracefulStop).toHaveBeenCalledOnce();
});

it.each([false, true])('keeps translated Codex waits alive with agent states=%s', async (hasAgentStates) => {
  const t = setup('codex');
  const context = { rt: newCodexRuntimeState(), log: { info() {}, warn() {}, error() {}, debug() {} } };
  await t.session.send('wait for the child');
  for (let i = 0; i < 20; i++) {
    const item = {
      type: 'collabAgentToolCall', id: `wait-${i}`, tool: 'wait', status: 'completed',
      senderThreadId: 'parent', receiverThreadIds: hasAgentStates ? ['child'] : [],
      agentsStates: hasAgentStates ? { child: { status: 'running' } } : {},
    };
    translateItemNotification('started', {
      threadId: 'parent', turnId: 'turn', item: { ...item, status: 'inProgress' },
    }, t.queue, context);
    translateItemNotification('completed', { threadId: 'parent', turnId: 'turn', item }, t.queue, context);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(t.errors()).toHaveLength(0);
  expect(t.handle.abort).not.toHaveBeenCalled();
  expect(t.session.getStatus()).toBe('active');
  expect(t.seen.filter(e => e.type === 'tool_use')).toHaveLength(20);
  expect(t.seen.filter(e => e.type === 'tool_result')).toHaveLength(20);
  expect(t.seen.filter(e => e.type === 'tool_result_full').map(e => e.data)).toEqual(
    Array.from({ length: 20 }, (_, i) => ({
      toolUseId: `wait-${i}`, fullText: hasAgentStates ? 'child: running' : '', isError: false,
    })),
  );
  await t.end();
  expect(t.handle.abort).not.toHaveBeenCalled();
});

it('pairs real Pi translator tool events without changing their results', async () => {
  const t = setup('pi');
  const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const context = createPiTranslateContext(logger);
  await t.session.send('investigate');
  translatePiEvent({ type: 'agent_start' }, t.queue, context);
  for (let i = 0; i < 4; i++) {
    translatePiEvent({ type: 'tool_execution_start', toolCallId: String(i), toolName: 'grep', args: { pattern: 'same' } }, t.queue, context);
    translatePiEvent({ type: 'tool_execution_end', toolCallId: String(i), toolName: 'grep', result: { content: [{ type: 'text', text: 'file.ts: unchanged' }] }, isError: false }, t.queue, context);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(t.errors()).toHaveLength(1);
  expect(t.handle.abort).toHaveBeenCalledOnce();
  expect(t.seen.slice(0, t.seen.indexOf(t.errors()[0])).filter(e => e.type === 'tool_result')).toHaveLength(4);
  expect(t.seen.filter(e => e.type === 'tool_result_full').map(e => e.data)).toEqual(
    Array.from({ length: 4 }, (_, i) => ({ toolUseId: String(i), fullText: 'file.ts: unchanged', isError: false })),
  );
});
