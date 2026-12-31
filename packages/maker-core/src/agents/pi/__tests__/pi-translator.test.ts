import { describe, expect, it, vi } from 'vitest';
import { MODEL_REQUEST_USAGE, MODEL_SUBAGENT_USAGE } from '../../shared/tool-lifecycle.js';
import { findMessageTodoInsertions, getLatestMessageTodoState } from '@cindy/maker-shared/message-render';

import { verifyPiResponsesCompletion } from '../responses-completion.js';
import { rewriteContextModeDoctorPath } from '../context-mode-doctor-path.js';
import {
  beginPiModelRequest,
  createPiTranslateContext,
  disposePiTranslateContext,
  isCurrentTurnHostAbortRequested,
  markPiHostAbortRequested,
  markPiHostTurnStartPending,
  PI_DEFAULT_RUNNING_STATUS,
  pushPiTurnStartReset,
  pushPiTurnStartStatus,
  recordPiRequestStartedAt,
  rollbackPiHostTurnStart,
  translatePiEvent,
  usageSnapshotOf,
} from '../translator.js';
import type { AgentEvent } from '../../../types/events.js';
import type { AsyncQueue } from '../../shared/async-queue.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { PiRpcEvent } from '../rpc-client.js';
import { makeGhostManual64KiBFixture } from '../../shared/ghost-manual-fixture.js';

const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

function makeQueue(): { queue: AsyncQueue<AgentEvent>; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  const queue = { push: (e: AgentEvent) => { events.push(e); }, end: () => {} } as unknown as AsyncQueue<AgentEvent>;
  return { queue, events };
}

const ev = (e: Record<string, unknown>): PiRpcEvent => e as unknown as PiRpcEvent;

describe('pi translator', () => {
  it('keeps native progress across follow-ups, ignores stale widgets and preserves the completed card', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const send = (type: string, data = {}) => translatePiEvent(ev({ type, ...data }), queue, ctx);
    const widget = (widgetLines?: string[], widgetKey = 'plan-todos') =>
      send('extension_ui_request', { method: 'setWidget', widgetKey, widgetLines });
    const steps = ['☐ First', '☐ Second'];
    widget(steps);
    send('agent_start');
    widget(steps, 'another-widget');
    widget(['unrecognized', '☐ Second']);
    widget(steps);
    send('agent_end');
    send('agent_start');
    widget(steps);
    widget(['☑ First', '☑ Second']);
    widget();
    send('agent_settled');
    widget(steps);
    const rows = events.filter(e => e.type === 'tool_use').map(e => e.data);
    const toolUseId = (rows[0] as { toolUseId: string }).toolUseId;
    expect(rows).toMatchObject([
      { toolUseId, input: { plan: [{ status: 'in_progress' }, { status: 'pending' }] } },
      { toolUseId, input: { plan: [{ status: 'completed' }, { status: 'completed' }] } },
    ]);
    disposePiTranslateContext(ctx);
  });

  it('tracks an unowned update_plan as an active tool immediately and never converts its result to a plan', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const tool = { toolName: 'update_plan', toolCallId: 'extension' };
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_start', ...tool, args: { path: 'fixture' } }), queue, ctx);
    const uses = () => events.filter(event => event.type === 'tool_use').map(event => event.data);
    expect(uses()).toEqual([{ toolName: 'pi:update_plan', toolUseId: 'extension', input: { path: 'fixture' } }]);
    translatePiEvent(ev({ type: 'tool_execution_end', ...tool, result: {
      details: { cindyPlan: [{ step: 'Unrelated', status: 'pending' }] },
    } }), queue, ctx);
    expect(uses()).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_result_full', data: expect.objectContaining({ toolUseId: 'extension' }),
    }));
    disposePiTranslateContext(ctx);
  });

  it.each(['agent_settled', 'auto_retry_end'])('clears cancelled progress on %s without changing history on resume', terminal => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const send = (type: string, data = {}) => translatePiEvent(ev({ type, ...data }), queue, ctx);
    const widget = { method: 'setWidget', widgetKey: 'plan-todos', widgetLines: ['☑ First', '☐ Second'] };
    send('agent_start');
    send('extension_ui_request', widget);
    if (terminal === 'auto_retry_end') send('auto_retry_start', { attempt: 1, maxAttempts: 2 });
    markPiHostAbortRequested(ctx);
    send(terminal, { success: false });
    send('agent_settled');
    expect(events.filter(event => event.type === 'tool_use' || event.type === 'done').map(event => event.type))
      .toEqual(['tool_use', 'tool_use', 'done']);
    send('agent_start');
    send('extension_ui_request', widget);
    const rows = events.filter(e => e.type === 'tool_use').map(e => e.data as { toolUseId: string });
    const history = rows.slice(0, 2).map(content => ({ role: 'tool_use', clientId: content.toolUseId, content }));
    expect(getLatestMessageTodoState(history)).toMatchObject({ insertion: null, isResolved: true });
    expect([...findMessageTodoInsertions(history).values()]).toMatchObject([
      { todos: [{ status: 'completed' }, { status: 'in_progress' }] },
    ]);
    expect(rows).toMatchObject([
      { input: { plan: [{ status: 'completed' }, { status: 'in_progress' }] } },
      { input: { plan: [] } },
      { input: { plan: [{ status: 'completed' }, { status: 'in_progress' }] } },
    ]);
    expect(new Set(rows.map(row => row.toolUseId)).size).toBe(3);
    disposePiTranslateContext(ctx);
  });

  it.each([true, false])('only exposes proof on the usable projected terminal (aborted: %s)', aborted => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', model: 'model-a', stopReason: 'stop',
      content: [{ type: 'text', text: 'Completed reply' }],
    } }), queue, ctx);
    if (aborted) markPiHostAbortRequested(ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx, (id, key) => id === 'a' && key === 'key-a');
    const done = events.find(event => event.type === 'done')!;
    expect(done.data).toMatchObject({ status: aborted ? 'cancelled' : 'completed' });
    expect(verifyPiResponsesCompletion(done, 'a', 'key-a')).toBe(!aborted);
    expect(verifyPiResponsesCompletion(done, 'b', 'key-a')).toBe(false);
    expect(verifyPiResponsesCompletion(done, 'a', 'different-key')).toBe(false);
    disposePiTranslateContext(ctx);
  });

  it.each(['success', 'exhausted', 'stop'] as const)('accounts before settlement and preserves retry usage (%s)', outcome => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const request = (input: number) => ev({ type: 'message_end', message: {
      role: 'assistant', model: 'model-a', content: [],
      usage: { input, output: 2, cacheRead: 3, cacheWrite: 1 },
    } });
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(request(100), queue, ctx);
    expect(events.filter(e => e.type === 'account_usage')).toHaveLength(1);
    translatePiEvent(ev({ type: 'agent_end' }), queue, ctx);
    translatePiEvent(ev({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2 }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(request(20), queue, ctx);
    if (outcome === 'stop') markPiHostAbortRequested(ctx);
    translatePiEvent(ev({ type: 'auto_retry_end', success: outcome === 'success', finalError: 'quota exceeded' }), queue, ctx);
    expect(ctx.isStreaming).toBe(outcome === 'success');
    expect(ctx.turnSettled).toBe(outcome !== 'success');
    expect(events.filter(e => e.type === 'done')).toHaveLength(outcome === 'success' ? 0 : 1);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(events.filter(e => e.type === 'done')).toHaveLength(1);
    expect(events.filter(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal)).toHaveLength(outcome === 'exhausted' ? 1 : 0);
    expect(events.filter(e => e.type === 'error' && (e.data as { willRetry?: boolean }).willRetry)).toHaveLength(1);
    const done = events.find(e => e.type === 'done')!;
    expect(done.data).toMatchObject({ status: outcome === 'success' ? 'completed' : outcome === 'stop' ? 'cancelled' : 'failed' });
    expect(done.data).toMatchObject({ usage: { inputTokens: 120, outputTokens: 4, cacheReadTokens: 6, cacheCreationTokens: 2 } });
    const receipts = events.filter(e => e.type === 'account_usage').map(e => (e.data as any).usage);
    expect(receipts).toHaveLength(2);
    expect(receipts[0].settlementId).toBe(receipts[1].settlementId);
    expect(receipts.map(u => u.inputTokens)).toEqual([100, 20]);
    expect(receipts[0].segments[0].id).not.toBe(receipts[1].segments[0].id);
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    expect(ctx.turnInput).toBe(0);
    disposePiTranslateContext(ctx);
  });

  it('projects MCP gateway calls into ordinary tools while keeping result pairing intact', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const input = { ghost_id: 'demo', tool: 'show_card' };
    translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'card-1',
      toolName: 'cindy_mcp_call_tool', args: { server: 'cindy', tool: 'ghost_call', args: input },
    }), queue, ctx);
    const fullText = JSON.stringify({ xdt_card_id: 'plugin-call' });
    translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 'card-1',
      toolName: 'cindy_mcp_call_tool', result: { content: [{ type: 'text', text: fullText }] },
    }), queue, ctx);
    expect(events.find(e => e.type === 'tool_use')?.data).toEqual({
      toolUseId: 'card-1', toolName: 'mcp:cindy:ghost_call', input,
    });
    expect(events.find(e => e.type === 'tool_result_full')?.data).toMatchObject({
      toolUseId: 'card-1', fullText,
    });
    disposePiTranslateContext(ctx);
  });
  it('marks only the Cindy subagent tool as a durable lifecycle', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({ type: 'tool_execution_start', toolCallId: 'sa-1', toolName: 'cindy_subagent', args: {} }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({ type: 'tool_execution_end', toolCallId: 'sa-1', result: 'done', isError: false }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: {} }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'native-1', toolName: 'subagent', args: {} }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 'native-1', result: 'native result' }), queue, ctx);
    expect(events.find(event => event.type === 'tool_use' && (event.data as { toolUseId?: string }).toolUseId === 'sa-1')?.data)
      .toMatchObject({ toolName: 'subagent' });

    expect(events.find(event => event.type === 'tool_use' && (event.data as { toolUseId?: string }).toolUseId === 'native-1')?.data)
      .toMatchObject({ toolName: 'dynamic:subagent' });

    const updates = events.filter((event) => event.type === 'agent_task_update');
    expect(updates.map((event) => event.data)).toEqual([
      expect.objectContaining({
        taskId: 'sa-1',
        status: 'running',
        subagentObservation: expect.objectContaining({ kind: 'spawn' }),
      }),
      expect.objectContaining({
        taskId: 'sa-1',
        status: 'completed',
        subagentObservation: expect.objectContaining({ kind: 'terminal' }),
      }),
    ]);
  });

  it('keeps the task title when a progress frame reports only the role name', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({
      type: 'tool_execution_start', toolCallId: 'sa-title', toolName: 'cindy_subagent',
      args: { agent: 'scout', task: 'find the auth entry point' },
    }), queue, ctx);
    translatePiEvent(ev({
      type: 'tool_execution_update', toolCallId: 'sa-title',
      partialResult: { details: {
        __cindySubagent: 1, taskId: 'sa-title', status: 'completed', agentName: 'scout',
      } },
    }), queue, ctx);
    translatePiEvent(ev({
      type: 'tool_execution_end', toolCallId: 'sa-title', result: 'done', isError: false,
    }), queue, ctx);
    const updates = events.filter((event) => event.type === 'agent_task_update');
    expect(updates).toHaveLength(3);
    expect(updates.map((event) => event.data)).toEqual([
      expect.objectContaining({ title: 'find the auth entry point' }),
      expect.objectContaining({ title: 'find the auth entry point' }),
      expect.objectContaining({ title: 'find the auth entry point', status: 'completed' }),
    ]);
  });

  it('does not project management commands as Subagent runs', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({
        type: 'tool_execution_start',
        toolCallId: 'sa-list',
        toolName: 'cindy_subagent',
        args: { action: 'list' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({ type: 'tool_execution_end', toolCallId: 'sa-list', result: 'PASS', isError: false }),
      queue,
      ctx,
    );
    expect(events.filter((event) => event.type === 'agent_task_update')).toEqual([]);
  });

  it('uses the explicit value-oriented title for a Subagent run', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({
        type: 'tool_execution_start',
        toolCallId: 'sa-title',
        toolName: 'cindy_subagent',
        args: { title: 'Grok 连通性验证', agent: 'worker' },
      }),
      queue,
      ctx,
    );
    expect(events.find((event) => event.type === 'agent_task_update')?.data).toMatchObject({
      title: 'Grok 连通性验证',
    });
  });

  it('derives a batch title from task value instead of role labels', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({
        type: 'tool_execution_start',
        toolCallId: 'sa-batch-title',
        toolName: 'cindy_subagent',
        args: {
          tasks: [
            { agent: 'worker', task: 'Verify Grok routing and usage' },
            { agent: 'worker', task: 'Review retry classification' },
          ],
        },
      }),
      queue,
      ctx,
    );
    expect(events.find((event) => event.type === 'agent_task_update')?.data).toMatchObject({
      title: 'Verify Grok routing and usage · Review retry classification',
    });
  });

  it('keeps a durable PI launch receipt running after tool_execution_end', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({ type: 'tool_execution_start', toolCallId: 'sa-bg', toolName: 'cindy_subagent', args: { async: true } }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'tool_execution_end',
        toolCallId: 'sa-bg',
        result: {
          content: [{
            type: 'text',
            text: 'Cindy subagent launched. The agent is working in the background.',
          }],
        },
        isError: false,
      }),
      queue,
      ctx,
    );

    const updates = events.filter((event) => event.type === 'agent_task_update');
    expect(updates.at(-1)?.data).toMatchObject({
      taskId: 'sa-bg',
      status: 'running',
      taskType: 'pi_subagent',
    });
  });

  it.each([
    ['failed', false, 'failed'],
    ['stopped', false, 'stopped'],
    ['stopped', true, 'stopped'],
    ['completed', true, 'completed'],
    ['running', true, 'failed'],
  ] as const)(
    'preserves a reported %s Subagent status when the wrapper ends (isError=%s)',
    (reportedStatus, isError, expectedStatus) => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();

      translatePiEvent(
        ev({ type: 'tool_execution_start', toolCallId: 'sa-1', toolName: 'cindy_subagent', args: {} }),
        queue,
        ctx,
      );
      translatePiEvent(
        ev({
          type: 'tool_execution_update',
          toolCallId: 'sa-1',
          partialResult: {
            details: {
              __cindySubagent: 1,
              taskId: 'sa-1',
              status: reportedStatus,
            },
          },
        }),
        queue,
        ctx,
      );
      translatePiEvent(
        ev({ type: 'tool_execution_end', toolCallId: 'sa-1', result: 'done', isError }),
        queue,
        ctx,
      );

      const updates = events.filter((event) => event.type === 'agent_task_update');
      expect(updates.at(-1)?.data).toMatchObject({
        taskId: 'sa-1',
        status: expectedStatus,
        subagentObservation: expect.objectContaining({ kind: 'terminal' }),
      });
    },
  );

  it('emits live assistant deltas before the authoritative final text', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello ' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'world' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hello world' }],
          model: 'xai/grok-4.5',
          stopReason: 'stop',
        },
      }),
      queue,
      ctx,
    );

    expect(events.filter((event) => event.type === 'text')).toEqual([
      { type: 'text', data: { text: 'Hello ', isFinal: false }, source: 'pi' },
      { type: 'text', data: { text: 'world', isFinal: false }, source: 'pi' },
      expect.objectContaining({
        type: 'text',
        data: { text: 'Hello world', isFinal: true, isFullText: true },
        source: 'pi',
      }),
    ]);
  });

  it('does not emit a leaked Grok stop token split across PI deltas', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '<|eo' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'answer' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 's|>' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '<|eos|>' },
            { type: 'text', text: 'answer' },
          ],
          model: 'xai/grok-4.6',
          stopReason: 'stop',
        },
      }),
      queue,
      ctx,
    );

    expect(events.filter((event) => event.type === 'text')).toEqual([
      { type: 'text', data: { text: 'answer', isFinal: false }, source: 'pi' },
      expect.objectContaining({
        type: 'text',
        data: { text: 'answer', isFinal: true, isFullText: true },
        source: 'pi',
      }),
    ]);
  });

  it('does not emit a leaked Grok stop token split as a single-character prefix', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '<' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '|eos|>' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '<|eos|>' }],
          model: 'xai/grok-4.6',
          stopReason: 'stop',
        },
      }),
      queue,
      ctx,
    );

    expect(events.filter((event) => event.type === 'text')).toEqual([]);
  });

  it('does not emit a repeated Grok stop token as assistant text', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '<|eos|>' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '<|eos|>' },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '<|eos|><|eos|>' }],
          model: 'xai/grok-4.6',
          stopReason: 'stop',
        },
      }),
      queue,
      ctx,
    );

    expect(events.filter((event) => event.type === 'text')).toEqual([]);
  });

  it('preserves provider 403 on the settled terminal error without leaking credentials', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', content: [], stopReason: 'error',
      errorMessage: 'HTTP 403: The caller does not have permission; Authorization: Bearer secret-token',
      usage: { input: 0, output: 0 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const errors = events.filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({ errorStatus: 403, isTerminal: true });
    expect(JSON.stringify(errors)).not.toContain('secret-token');
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'failed' });
    disposePiTranslateContext(ctx);
  });

  it.each([
    [404, { code: 'item_not_found', message: "Item with id 'rs_fixture' not found" }, 'item_not_found'],
    [404, { code: 'route_not_found', message: 'No route found' }, 'route_not_found'],
    [404, { code: 'model_not_found', message: 'The model does not exist' }, 'model_unavailable'],
    [404, { type: 'model_not_found', message: 'The model does not exist' }, 'model_unavailable'],
    [400, { code: 'model_not_found', message: 'The model does not exist' }, 'model_unavailable'],
    [400, { type: 'model_not_found', message: 'The model does not exist' }, 'model_unavailable'],
    [400, { code: 'model_not_found', type: 'content_policy_violation', message: 'Blocked' }, 'provider-safety-refusal'],
    [400, { code: 'model_not_found', type: 'context_length_exceeded', message: 'Too many input tokens' }, 'context-overflow'],
    [404, { code: 'untrusted_fixture_code', message: 'Not found' }, 'upstream-http-error'],
    [422, { code: 'untrusted_fixture_code', message: 'Invalid input' }, undefined],
    [502, { message: 'Bad Gateway' }, undefined],
    [429, { message: 'Too many concurrent requests' }, 'upstream-overload'],
  ])('keeps status %i and the safe reason on settled Cindy API errors', (status, body, reason) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', content: [], stopReason: 'error',
      errorMessage: `cindy API error (${status}): ${JSON.stringify({ ...body, message: body.message + '; Authorization: Bearer fixture-token' })}`,
      usage: { input: 0, output: 0 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const errors = events.filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({ errorStatus: status, isTerminal: true });
    expect((errors[0]?.data as { reason?: string }).reason).toBe(reason);
    expect(JSON.stringify(errors)).not.toContain('fixture-token');
    disposePiTranslateContext(ctx);
  });

  it.each([
    [
      '400: {"message":"unknown provider for model deepseek-v4.1-flash-1214","type":"invalid_request_error","code":"model_not_found","param":"model"}',
      400,
      'model_unavailable',
    ],
    [
      '404: {"error":{"message":"model missing","type":"invalid_request_error","code":"model_not_found"}}',
      404,
      'model_unavailable',
    ],
    [
      'HTTP 400: {"message":"{\\"error\\":{\\"code\\":\\"model_not_found\\",\\"message\\":\\"gone\\"}}"}',
      400,
      'model_unavailable',
    ],
    [
      '400: {"message":"Too many input tokens","type":"context_length_exceeded","code":"model_not_found"}',
      400,
      'context-overflow',
    ],
    [
      '400: {"message":"bad parameter","type":"invalid_request_error","code":"invalid_parameter"}',
      400,
      undefined,
    ],
  ])('classifies raw custom-provider model_not_found envelope (%s)', (rawError, expectedStatus, expectedReason) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-completions', content: [], stopReason: 'error',
      errorMessage: rawError,
      usage: { input: 0, output: 0 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const errors = events.filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({ errorStatus: expectedStatus, isTerminal: true });
    expect((errors[0]?.data as { reason?: string } | undefined)?.reason).toBe(expectedReason);
    disposePiTranslateContext(ctx);
  });

  it('surfaces a terminal provider error after Pi settles instead of staying in Working', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const rawError =
      'HTTP 400: third-party apps draw from extra usage. Authorization: Bearer secret-token';

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: rawError,
          usage: { input: 0, output: 0 },
        },
      }),
      queue,
      ctx,
    );

    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const errors = events.filter((event) => event.type === 'error');
    expect(errors).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          message: 'HTTP 400: third-party apps draw from extra usage. Authorization: [REDACTED]',
          isTerminal: true,
        }),
      }),
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'done',
      source: 'pi',
      data: expect.objectContaining({ result: '', status: 'failed' }),
    }));
    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: 'status',
      data: expect.objectContaining({ status: 'Done', isRunning: false }),
    }));
  });

  it.each([
    ['English', '400: {"param":"prompt_cache_retention","type":"invalid_request_error","message":'
      + '"prompt_cache_retention is not supported by this endpoint; use prompt_cache_options"}'],
    ['Chinese (#6649)', '400: {"code":"UNKNOWN_FIELD","message":"未知请求字段：prompt_cache_retention",'
      + '"data":{"field":"prompt_cache_retention"}}'],
    ['OpenCode Go portable routing', 'opencode-go API error (400): {"type":"invalid_request_error",'
      + '"message":"prompt_cache_retention: requires a native Responses target; '
      + 'portable routing requires the full conversation in input"}'],
  ])('classifies a %s prompt_cache_retention rejection for provider compat self-heal', (_label, errorMessage) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage,
          usage: { input: 0, output: 0 },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          isTerminal: true,
          reason: 'unsupported-request-option',
        }),
      }),
    ]);
  });


  it('classifies a custom gateway prompt_cache_key rejection for provider compat self-heal', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage:
            '400: {"message":"Validation: Unsupported parameter(s): `prompt_cache_key`",'
            + '"type":"invalid_request_error"}',
          usage: { input: 0, output: 0 },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          isTerminal: true,
          reason: 'unsupported-request-option',
        }),
      }),
    ]);
  });

  it.each([
    ['HTTP 400: Invalid temperature: 503 is outside the allowed range', 400],
    ['429: {"error":{"status":404,"message":"Request rejected"}}', 429],
    ['400: ' + JSON.stringify({ detail: JSON.stringify({ type: 'invalid_request_error', status: 503, message: 'Upstream request failed' }) }), undefined],
    ['400: ' + JSON.stringify({ error: { error: { type: 'invalid_request_error', status: 529, message: 'Upstream request failed' } } }), 529],
  ] as const)('preserves reported status precedence and suppressed 400 decisions when Pi exhausts retries: %s', (errorMessage, status) => {
    for (const withFinalError of [false, true]) {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: 'error', errorMessage,
      } }), queue, ctx);
      translatePiEvent(ev({ type: 'auto_retry_end', success: false, ...(withFinalError ? { finalError: errorMessage } : {}) }), queue, ctx);
      const data = events.find(event => event.type === 'error')?.data;
      expect(data).toMatchObject({ isTerminal: true, sdkError: errorMessage });
      expect((data as { errorStatus?: number }).errorStatus).toBe(status);
      expect(data).not.toHaveProperty('suppressReported400');
      disposePiTranslateContext(ctx);
    }
  });

  const missingModel = { error: { code: 'model_not_found', message: 'Unknown model' } };
  const wrappedModel = JSON.stringify(missingModel);
  it.each([
    [{ error: { type: 'invalid_request_error', code: 'model_not_found', message: 'Unknown model' } }, 'model_unavailable'],
    [{ type: 'invalid_request_error', code: 'model_not_found', message: 'Unknown model' }, 'model_unavailable'],
    [{ error: { type: 'model_not_found', message: 'Unknown model' } }, 'model_unavailable'],
    [{ message: JSON.stringify({ error: { type: 'invalid_request_error', code: 'model_not_found' } }) }, 'model_unavailable'],
    [{ type: 'invalid_request_error', error: wrappedModel }, 'model_unavailable'],
    [{ error: { type: 'invalid_request_error', error: JSON.stringify(missingModel.error) } }, 'model_unavailable'],
    [{ type: 'invalid_request_error', message: 'Bad request', error: wrappedModel }, 'model_unavailable'],
    [{ type: 'invalid_request_error', error: 'model_not_found' }, undefined],
    [{ error: { type: 'invalid_request_error', message: 'model_not_found' } }, undefined],
    [{ error: { type: 'invalid_request_error', message: 'Bad request', detail: wrappedModel } }, undefined],
    [{ type: 'invalid_request_error', message: JSON.stringify({ message: 'model_not_found' }) }, undefined],
    [{ type: 'invalid_request_error', message: JSON.stringify({ detail: JSON.stringify({ message: wrappedModel }) }) }, undefined],
    [{ type: 'invalid_request_error', code: 'route_not_found', message: JSON.stringify({ type: 'model_not_found' }) }, undefined],
    [{ error: { type: 'invalid_request_error', message: JSON.stringify({ ...missingModel.error, type: 'content_policy_violation' }) } }, 'provider-safety-refusal'],
    [{ type: 'invalid_request_error', error: { code: 'route_not_found', type: 'model_not_found' } }, undefined],
    [{ error: { code: 'model_not_found', type: 'content_policy_violation', message: 'Blocked' } }, 'provider-safety-refusal'],
    [{ error: { code: 'model_not_found', type: 'context_length_exceeded', message: 'Too many input tokens' } }, 'context-overflow'],
  ] as const)('classifies structured Pi 400 errors before shortening the message: %j', (body, reason) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const sdkError = '400 ' + JSON.stringify(body);
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', content: [], stopReason: 'error', errorMessage: sdkError,
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const errors = events.filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({ errorStatus: 400, isTerminal: true, sdkError });
    expect((errors[0]?.data as { reason?: string }).reason).toBe(reason);
    disposePiTranslateContext(ctx);
  });

  it.each([
    { error: { type: 'invalid_request_error', ...missingModel.error } },
    { error: { type: 'invalid_request_error', message: wrappedModel } },
    { message: JSON.stringify({ detail: wrappedModel }) },
    { error: { detail: JSON.stringify(missingModel.error) } },
    { error: missingModel },
    { type: 'invalid_request_error', error: wrappedModel },
    { error: { type: 'invalid_request_error', error: JSON.stringify(missingModel.error) } },
  ])('retains the same model fallback and detail after Pi exhausts retries: %j', body => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const finalError = '400 ' + JSON.stringify(body);
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'auto_retry_end', success: false, finalError }), queue, ctx);
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({
      errorStatus: 400, isTerminal: true, sdkError: finalError, message: '400: Unknown model', reason: 'model_unavailable',
    });
    disposePiTranslateContext(ctx);
  });

  it.each(['agent_settled', 'auto_retry_end'] as const)(
    'preserves model_unavailable when an inferred 404 is shortened and keeps unshortened details for 529 on %s',
    terminal => {
      const rejected404 = '400 {"error":{"type":"invalid_request_error","code":"model_not_found","message":"Request rejected (404)"}}';
      const rejected529 = '400 {"error":{"type":"invalid_request_error","code":"model_not_found","message":"Request rejected (529)"}}';
      for (const [rawError, expected] of [
        [rejected404, { errorStatus: 404, reason: 'model_unavailable', message: '400: Request rejected (404)', sdkError: rejected404 }],
        [rejected529, { errorStatus: 529, message: rejected529, sdkError: rejected529 }],
      ] as const) {
        const ctx = createPiTranslateContext(noopLogger);
        const { queue, events } = makeQueue();
        translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
        if (terminal === 'agent_settled') {
          translatePiEvent(ev({ type: 'message_end', message: {
            role: 'assistant', content: [], stopReason: 'error', errorMessage: rawError,
          } }), queue, ctx);
          translatePiEvent(ev({ type: terminal }), queue, ctx);
        } else {
          translatePiEvent(ev({ type: terminal, success: false, finalError: rawError }), queue, ctx);
        }
        const data = events.find(event => event.type === 'error')?.data;
        expect(data).toMatchObject({ isTerminal: true, ...expected });
        if (!('reason' in expected)) expect(data).not.toHaveProperty('reason');
        disposePiTranslateContext(ctx);
      }
    },
  );

  it.each([
    ...['insufficient_quota', 'billing_error', 'rate_limit_error', 'unknown_provider_error'].map(type =>
      ({ type, code: type, message: 'Account unavailable' })),
    { type: 'invalid_request_error', code: 'invalid_authentication_error', message: 'Account unavailable' },
    { type: 'invalid_request_error', message: 'The API Key appears to be invalid or may have expired.' },
    ...['insufficient_quota', 'rate_limit_exceeded', 'billing_error', 'credit_balance_exhausted'].map(code => ({
      type: 'invalid_request_error', message: JSON.stringify({ error: { code, message: 'Account unavailable' } }),
    })),
    { type: 'invalid_request_error', status: 500, message: 'Internal Server Error' },
    { type: 'invalid_request_error', statusCode: '500', message: 'Upstream request failed' },
    { type: 'invalid_request_error', code: 500, message: 'Upstream request failed' },
    { type: 'invalid_request_error', statusText: 'Internal Server Error', message: 'Upstream request failed' },
    { type: 'invalid_request_error', message: 'HTTP 500: Request failed' },
    { type: 'invalid_request_error', message: 'Request failed with status code 500' },
    { type: 'invalid_request_error', message: 'Upstream API error (500): Request failed' },
    { type: 'invalid_request_error', message: 'HTTP/1.1 500' },
    { type: 'invalid_request_error', message: '500 status code (no body)' },
    { type: 'invalid_request_error', message: '500: Request failed' },
    { type: 'invalid_request_error', message: 'HTTP 408: Request failed' },
    { type: 'invalid_request_error', cause: { message: 'Request failed with status code 500' }, message: 'Upstream request failed' },
    { type: 'invalid_request_error', status: 503, message: 'Upstream request failed' },
    { type: 'invalid_request_error', statusCode: 502, message: 'Upstream request failed' },
    { type: 'invalid_request_error', httpStatusCode: 529, message: 'Upstream request failed' },
    { type: 'invalid_request_error', httpStatusCode: 408, message: 'Upstream request failed' },
    { type: 'invalid_request_error', httpStatusCode: 403, message: 'Forbidden' },
    { type: 'invalid_request_error', httpCode: 403, message: 'Forbidden' },
    { type: 'invalid_request_error', httpStatusCode: 404, message: 'Not found' },
    { type: 'invalid_request_error', httpStatusCode: 410, message: 'Gone' },
    { type: 'invalid_request_error', message: 'Upstream API error (403): Forbidden' },
    { type: 'invalid_request_error', message: '403: Forbidden' },
    { type: 'invalid_request_error', code: null, message: 'The model deepseek does not exist' },
    { type: 'invalid_request_error', message: 'Model gpt-5 not found' },
    { type: 'invalid_request_error', message: 'The requested model is unavailable' },
    { type: 'invalid_request_error', message: 'Could not start the pi process' },
    { type: 'invalid_request_error', message: 'No subscription account is available' },
    { type: 'invalid_request_error', message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Account unavailable' },
    { type: 'invalid_request_error', name: 'ConnectTimeoutError', message: 'Connection timeout' },
    { type: 'invalid_request_error', message: 'Provider request failed', cause: { name: 'ConnectTimeoutError', message: 'Connection timeout' } },
    { type: 'invalid_request_error', message: 'Provider request failed', cause: { name: 'AggregateError', message: 'All attempts failed' } },
    { type: 'invalid_request_error', message: 'Provider request failed', cause: { errno: 'ECONNREFUSED' } },
    { type: 'invalid_request_error', message: 'Provider request failed', cause: { stack: 'Error: read ECONNRESET' } },
    { type: 'invalid_request_error', message: 'Provider request failed', cause: { cause: { stack: 'Error: connect ETIMEDOUT\n    at TCPConnectWrap' } } },
    { type: 'invalid_request_error', message: 'Provider request failed', details: [{ stderr: 'socket hang up' }] },
    { type: 'invalid_request_error', message: 'Provider request failed', errors: [{ name: 'ConnectTimeoutError', message: 'Connection timeout' }] },
    {
      type: 'invalid_request_error',
      message: JSON.stringify({
        error: {
          type: 'invalid_request_error',
          message: JSON.stringify({ error: { code: 'ECONNRESET' } }),
        },
      }),
    },
    {
      type: 'invalid_request_error',
      message: JSON.stringify({
        error: {
          type: 'invalid_request_error',
          message: JSON.stringify({ error: { cause: { stack: 'Error: read ECONNRESET' } } }),
        },
      }),
    },
    {
      type: 'invalid_request_error',
      message: 'Provider request failed',
      errors: [
        ...Array.from({ length: 16 }, (_, index) => ({ detail: `item-${index}` })),
        { code: 'ECONNRESET' },
      ],
    },
    {
      type: 'invalid_request_error',
      message: 'Provider request failed',
      cause: Array.from({ length: 12 }).reduce<Record<string, unknown>>(
        nested => ({ cause: nested }),
        { code: 'ECONNRESET' },
      ),
    },
    {
      type: 'invalid_request_error',
      message: 'Provider request failed',
      ...Object.fromEntries(Array.from({ length: 130 }, (_, index) => [`field_${index}`, `value-${index}`])),
      finalCause: 'ECONNRESET',
    },
  ])(
    'keeps non-request Pi 400 responses intact for recovery: %j', error => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const sdkError = '400 ' + JSON.stringify({ error });
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: 'error', errorMessage: sdkError,
      } }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const data = events.find(event => event.type === 'error')?.data;
      expect(data).toMatchObject({ message: sdkError, sdkError, isTerminal: true });
      expect(data).not.toHaveProperty('errorStatus');
      disposePiTranslateContext(ctx);
    },
  );

  it('keeps a long non-JSON 400 body on the fallback path', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const rawError = '400 ' + ' '.repeat(64_000) + 'Bad Request';

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: rawError } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.find(event => event.type === 'error')?.data).toMatchObject({ message: rawError });
  });
  it('extracts the readable provider detail from a whitespace-delimited 400 envelope', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: '400 {"error":{"type":"invalid_request_error","message":"image input exceeds the request body limit"}}',
        usage: { input: 0, output: 0 },
      },
    }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          errorStatus: 400,
          message: '400: image input exceeds the request body limit',
          sdkError: '400 {"error":{"type":"invalid_request_error","message":"image input exceeds the request body limit"}}',
        }),
      }),
    ]);
  });

  describe.each(['agent_settled', 'auto_retry_end'] as const)('Pi 400 summary on %s', terminal => {
    const verification = 'The encrypted content could not be verified.';
    const invalidEncrypted = { type: 'invalid_request_error', code: 'invalid_encrypted_content', message: verification };
    it.each([
      [{ error: invalidEncrypted }, undefined],
      [{ message: JSON.stringify({ error: invalidEncrypted }) }, undefined],
      [{ type: 'invalid_request_error', message: 'Request failed', detail: 'thread not found' }, undefined],
      [{ error: { type: 'invalid_request_error', code: 'new_provider_error', message: 'Request failed' } }, undefined],
      [{ type: 'invalid_request_error', error: { type: 'new_provider_error', message: 'Request failed' } }, undefined],
      [{ type: 'invalid_request_error', message: 'Request failed', error: { detail: JSON.stringify({ error: invalidEncrypted }) } }, undefined],
      [{ error: { type: 'invalid_request_error', message: verification, error_code: 'invalid_encrypted_content' } }, undefined],
      [{ error: { type: 'invalid_request_error', message: 'Model vision-small does not support tools.' } }, undefined],
      [{ type: 'invalid_request_error', message: 'local/vision-lite:v3 does not support tools' }, undefined],
      [{ error: { type: 'invalid_request_error', message: JSON.stringify({ error: { message: 'Model vision-small does not support tools.' } }) } }, undefined],
      [{ error: { type: 'invalid_request_error', message: '400: {"message":"vision-lite does not support tools"}' } }, undefined],
      [{ error: { type: 'invalid_request_error', message: 'vision-lite does not support tools with streaming' } }, '400: vision-lite does not support tools with streaming'],
      [{ error: { type: 'invalid_request_error', code: null, param: 'input', message: 'Invalid input' }, request_id: 'req_fixture' }, '400: Invalid input'],
      [{ type: 'invalid_request_error', message: 'Invalid input', detail: 'Invalid input' }, '400: Invalid input'],
      [{ error: { type: 'invalid_request_error', message: JSON.stringify({ error: { type: 'invalid_request_error', message: 'Invalid input' } }) } }, '400: Invalid input'],
      [{ error: { type: 'invalid_request_error', message: 'Validation error: 500 is outside the allowed range' } }, '400: Validation error: 500 is outside the allowed range'],
      [{ error: { type: 'invalid_request_error', message: 'status must be <= 500' } }, '400: status must be <= 500'],
      [{ error: { type: 'invalid_request_error', message: 'HTTP status 5000 is invalid' } }, '400: HTTP status 5000 is invalid'],
      [{ error: { type: 'invalid_request_error', message: 'Request failed with status code 400' } }, '400: Request failed with status code 400'],
    ] as const)('only shortens envelopes without additional diagnostic signals: %j', (body, summary) => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const rawError = '400 ' + JSON.stringify(body);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      if (terminal === 'agent_settled') {
        translatePiEvent(ev({ type: 'message_end', message: {
          role: 'assistant', content: [], stopReason: 'error', errorMessage: rawError,
        } }), queue, ctx);
        translatePiEvent(ev({ type: terminal }), queue, ctx);
      } else {
        translatePiEvent(ev({ type: terminal, success: false, finalError: rawError }), queue, ctx);
      }
      expect(events.filter(event => event.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({
          errorStatus: 400, isTerminal: true, message: summary ?? rawError, sdkError: rawError,
        }) }),
      ]);
      disposePiTranslateContext(ctx);
    });
  });

  it.each([131064, 1000, undefined])('preserves normalized Pi reasoning usage (%s) without double counting', (reasoning) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'toolUse', content: [],
      usage: { input: 10, output: 100, reasoning: 50 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'length', content: [],
      usage: { input: 657000, output: 131072, ...(reasoning === undefined ? {} : { reasoning }) },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const error = events.find((event) => event.type === 'error')?.data;
    expect(error).toMatchObject({
      reason: 'output-limit', isTerminal: true,
      outputLimit: { outputTokens: 131072, ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }) },
      usage: { outputTokens: 131172, reasoningTokens: 50 + (reasoning ?? 0) },
    });
    expect(ctx.turnTokens).toBe(657010 + 131172);
    expect(ctx.turnUsageSegments.at(-1)).toMatchObject({ outputTokens: 131072 });
    if (reasoning === undefined) {
      expect((error as { outputLimit: object }).outputLimit).not.toHaveProperty('reasoningTokens');
    } else {
      expect(ctx.turnUsageSegments.at(-1)).toHaveProperty('reasoningTokens', reasoning);
    }
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    expect(ctx.turnReasoning).toBeUndefined();
    expect(ctx.finalAssistantUsage).toBeUndefined();
  });

  it('classifies a tiny OpenAI Responses output after context overflow as context-overflow', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = 500_000;
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', api: 'openai-responses', model: 'deepseek/deepseek-v4.1-flash-1214-free',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', stopReason: 'length', content: [],
      usage: { input: 952, cacheRead: 963_328, output: 16, reasoning: 16 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const error = events.find((event) => event.type === 'error')?.data;
    expect(error).toMatchObject({
      reason: 'context-overflow',
      isTerminal: true,
      message: 'Pi request exceeded the configured context window.',
    });
    expect(error).not.toHaveProperty('outputLimit');
  });

  it('keeps real OpenAI Responses output exhaustion as output-limit', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = 500_000;
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', stopReason: 'length', content: [],
      usage: { input: 40_000, output: 16_000, reasoning: 15_000 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      isTerminal: true,
      outputLimit: { outputTokens: 16_000, reasoningTokens: 15_000 },
    });
  });

  it('keeps a tiny non-reasoning OpenAI Responses output exhaustion as output-limit', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = 500_000;
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', stopReason: 'length', content: [],
      usage: { input: 500_000, output: 16, reasoning: 0 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      isTerminal: true,
      outputLimit: { outputTokens: 16, reasoningTokens: 0 },
    });
  });

  it.each([
    ['missing input/cache usage', undefined],
    ['zero input/cache usage', { input: 0, cacheRead: 0, cacheWrite: 0 }],
  ] as const)('does not reuse prior Responses context usage when the final request has %s', (_label, contextUsage) => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = 100_000;
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', api: 'openai-responses', model: 'gpt-5',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', stopReason: 'length', content: [],
      usage: { input: 100_000, cacheRead: 0, cacheWrite: 0, output: 16, reasoning: 16 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', api: 'openai-responses', model: 'gpt-5',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', stopReason: 'length', content: [],
      usage: { ...contextUsage, output: 16, reasoning: 16 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      isTerminal: true,
      outputLimit: { outputTokens: 16, reasoningTokens: 16 },
    });
  });

  it('uses only the final OpenAI Responses request context usage for overflow classification', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = 100_000;
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', api: 'openai-responses', model: 'gpt-5',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', stopReason: 'length', content: [],
      usage: { input: 100_000, cacheRead: 0, cacheWrite: 0, output: 16, reasoning: 16 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', api: 'openai-responses', model: 'gpt-5',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', stopReason: 'length', content: [],
      usage: { input: 99_999, cacheRead: 0, cacheWrite: 0, output: 16, reasoning: 16 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      isTerminal: true,
      outputLimit: { outputTokens: 16, reasoningTokens: 16 },
    });
  });

  it.each([
    { label: 'exceeds 30k working limit with tiny reasoning output', context: 200_000, working: 30_000, maxOutput: 32_000, input: 2_788, cacheRead: 29_859, output: 118 },
    { label: 'hits exact 32768 native context ceiling', context: 32_768, working: undefined, maxOutput: 8_192, input: 32_256, cacheRead: 0, output: 512 },
    { label: 'exceeds 30k working limit with 677 output', context: 200_000, working: 30_000, maxOutput: 32_000, input: 32_090, cacheRead: 0, output: 677 },
    { label: 'exceeds 30k working limit with 512 output', context: 200_000, working: 30_000, maxOutput: 32_000, input: 32_256, cacheRead: 0, output: 512 },
  ])('classifies context-exhausted openai-completions length stop as context-overflow ($label)', ({ context, working, maxOutput, input, cacheRead, output }) => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = context;
    ctx.workingContextWindow = working;
    ctx.maxOutputTokens = maxOutput;
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', api: 'openai-completions', model: 'qwen4:35b-a3b',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-completions', stopReason: 'length',
      content: [{ type: 'thinking', thinking: 'Checking tool output before answering...' }],
      usage: { input, cacheRead, output, reasoning: 0 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const error = events.find((event) => event.type === 'error')?.data as Record<string, unknown>;
    expect(error).toMatchObject({
      reason: 'context-overflow',
      isTerminal: true,
      message: 'Pi request exceeded the configured context window.',
    });
    expect(error).not.toHaveProperty('outputLimit');
    expect(error.usage).not.toHaveProperty('reasoningTokens');
  });

  it.each([
    { label: '4k output cap within 128k native window and 50k soft budget', context: 128_000, working: 50_000, maxOutput: 4_000, input: 46_000, output: 4_000 },
    { label: '4k output cap even when input exceeds 50k soft budget', context: 128_000, working: 50_000, maxOutput: 4_000, input: 55_000, output: 4_000 },
    { label: '1024 output cap reached above working budget', context: 128_000, working: 30_000, maxOutput: 1_024, input: 31_000, output: 1_024 },
  ])('keeps real openai-completions output cap exhaustion as output-limit ($label)', ({ context, working, maxOutput, input, output }) => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = context;
    ctx.workingContextWindow = working;
    ctx.maxOutputTokens = maxOutput;
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-completions', stopReason: 'length',
      content: [{ type: 'text', text: 'partial answer' }],
      usage: { input, output, reasoning: 0 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      outputLimit: { outputTokens: output, reasoningTokens: 0 },
    });
  });

  it('uses dispatched model limits instead of session limits for routed openai-completions requests', () => {
    const routedOutputCapCtx = createPiTranslateContext(noopLogger);
    routedOutputCapCtx.contextWindow = 32_768;
    routedOutputCapCtx.maxOutputTokens = 8_192;
    routedOutputCapCtx.resolveRequestModelLimits = (provider, model) =>
      provider === 'routed' && model === 'large-1k-output'
        ? { provider, model, contextWindow: 128_000, maxOutputTokens: 1_024 }
        : undefined;
    const routedOutputRun = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), routedOutputRun.queue, routedOutputCapCtx);
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', provider: 'routed', model: 'large-1k-output', api: 'openai-completions',
    } }), routedOutputRun.queue, routedOutputCapCtx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', provider: 'routed', model: 'large-1k-output', api: 'openai-completions',
      stopReason: 'length', content: [{ type: 'text', text: 'partial' }],
      usage: { input: 32_256, output: 1_024, reasoning: 0 },
    } }), routedOutputRun.queue, routedOutputCapCtx);
    translatePiEvent(ev({ type: 'agent_settled' }), routedOutputRun.queue, routedOutputCapCtx);
    expect(routedOutputRun.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      outputLimit: { outputTokens: 1_024, reasoningTokens: 0 },
    });

    const routedOverflowCtx = createPiTranslateContext(noopLogger);
    routedOverflowCtx.contextWindow = 128_000;
    routedOverflowCtx.maxOutputTokens = 8_192;
    routedOverflowCtx.resolveRequestModelLimits = (provider, model) =>
      provider === 'routed' && model === 'small-32k'
        ? { provider, model, contextWindow: 32_768, maxOutputTokens: 8_192 }
        : undefined;
    const routedOverflowRun = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), routedOverflowRun.queue, routedOverflowCtx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', provider: 'routed', model: 'small-32k', api: 'openai-completions',
      stopReason: 'length', content: [],
      usage: { input: 32_256, output: 512, reasoning: 0 },
    } }), routedOverflowRun.queue, routedOverflowCtx);
    translatePiEvent(ev({ type: 'agent_settled' }), routedOverflowRun.queue, routedOverflowCtx);
    expect(routedOverflowRun.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'context-overflow',
      isTerminal: true,
    });

    const payloadCapCtx = createPiTranslateContext(noopLogger);
    payloadCapCtx.contextWindow = 32_768;
    payloadCapCtx.maxOutputTokens = 8_192;
    const payloadCapRun = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), payloadCapRun.queue, payloadCapCtx);
    payloadCapCtx.pendingDispatchedRequestLimits = {
      provider: 'local', model: 'small-32k', contextWindow: 32_768, maxOutputTokens: 512,
    };
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', provider: 'local', model: 'small-32k', api: 'openai-completions',
    } }), payloadCapRun.queue, payloadCapCtx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', provider: 'local', model: 'small-32k', api: 'openai-completions',
      stopReason: 'length', content: [],
      usage: { input: 32_256, output: 512, reasoning: 0 },
    } }), payloadCapRun.queue, payloadCapCtx);
    translatePiEvent(ev({ type: 'agent_settled' }), payloadCapRun.queue, payloadCapCtx);
    expect(payloadCapRun.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      outputLimit: { outputTokens: 512, reasoningTokens: 0 },
    });

    const unknownRoutedCtx = createPiTranslateContext(noopLogger);
    unknownRoutedCtx.contextWindow = 32_768;
    unknownRoutedCtx.maxOutputTokens = 8_192;
    unknownRoutedCtx.resolveRequestModelLimits = (provider, model) =>
      provider === 'routed' && model === 'unknown-model'
        ? { provider, model, contextWindow: 0, workingContextWindow: undefined, maxOutputTokens: undefined }
        : undefined;
    const unknownRoutedRun = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), unknownRoutedRun.queue, unknownRoutedCtx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', provider: 'routed', model: 'unknown-model', api: 'openai-completions',
      stopReason: 'length', content: [],
      usage: { input: 32_256, output: 512, reasoning: 0 },
    } }), unknownRoutedRun.queue, unknownRoutedCtx);
    translatePiEvent(ev({ type: 'agent_settled' }), unknownRoutedRun.queue, unknownRoutedCtx);
    expect(unknownRoutedRun.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      outputLimit: { outputTokens: 512, reasoningTokens: 0 },
    });
  });

  it('omits unreported zero reasoning tokens when thinking content was emitted on output-limit', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = 200_000;
    ctx.workingContextWindow = 30_000;
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start', message: {
      role: 'assistant', api: 'openai-completions', model: 'qwen4:35b-a3b',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: {
      type: 'thinking_delta', contentIndex: 0, delta: 'Thinking through steps...',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-completions', stopReason: 'length',
      content: [],
      usage: { input: 10_000, output: 4_096, reasoning: 0 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const error = events.find((event) => event.type === 'error')?.data as {
      reason?: string;
      outputLimit?: Record<string, unknown>;
      usage?: Record<string, unknown>;
    };
    expect(error).toMatchObject({
      reason: 'output-limit',
      outputLimit: { outputTokens: 4_096 },
    });
    expect(error.outputLimit).not.toHaveProperty('reasoningTokens');
    expect(error.usage).not.toHaveProperty('reasoningTokens');
  });

  it('keeps genuine openai-completions output limits and does not reuse prior request context usage', () => {
    const largeOutputCtx = createPiTranslateContext(noopLogger);
    largeOutputCtx.contextWindow = 200_000;
    largeOutputCtx.workingContextWindow = 30_000;
    const largeRun = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), largeRun.queue, largeOutputCtx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-completions', stopReason: 'length',
      content: [{ type: 'text', text: 'long answer' }],
      usage: { input: 31_000, output: 16_000, reasoning: 0 },
    } }), largeRun.queue, largeOutputCtx);
    translatePiEvent(ev({ type: 'agent_settled' }), largeRun.queue, largeOutputCtx);
    expect(largeRun.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      outputLimit: { outputTokens: 16_000, reasoningTokens: 0 },
    });

    const missingUsageCtx = createPiTranslateContext(noopLogger);
    missingUsageCtx.contextWindow = 30_000;
    const missingRun = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), missingRun.queue, missingUsageCtx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-completions', stopReason: 'toolUse', content: [],
      usage: { input: 31_000, output: 100 },
    } }), missingRun.queue, missingUsageCtx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-completions', stopReason: 'length', content: [],
      usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 118 },
    } }), missingRun.queue, missingUsageCtx);
    translatePiEvent(ev({ type: 'agent_settled' }), missingRun.queue, missingUsageCtx);
    expect(missingRun.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      outputLimit: { outputTokens: 118 },
    });

    const responsesCtx = createPiTranslateContext(noopLogger);
    responsesCtx.contextWindow = 30_000;
    const responsesRun = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), responsesRun.queue, responsesCtx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', api: 'openai-responses', stopReason: 'length', content: [],
      usage: { input: 32_647, output: 118, reasoning: 0 },
    } }), responsesRun.queue, responsesCtx);
    translatePiEvent(ev({ type: 'agent_settled' }), responsesRun.queue, responsesCtx);
    expect(responsesRun.events.find((event) => event.type === 'error')?.data).toMatchObject({
      reason: 'output-limit',
      outputLimit: { outputTokens: 118, reasoningTokens: 0 },
    });
  });

  it.each(['DeepSeek-V4-Flash-0731', 'claude-sonnet-4-6'])('preserves length-limited text and usage for %s', (model) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'a long but incomplete answer' }],
          model,
          stopReason: 'length',
          usage: { input: 100, output: 16_000 },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'text')).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          text: 'a long but incomplete answer',
          isFinal: true,
        }),
      }),
    );
    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          reason: 'output-limit',
          isTerminal: true,
          result: 'a long but incomplete answer',
          usage: expect.objectContaining({ inputTokens: 100, outputTokens: 16_000 }),
        }),
      }),
    ]);
    expect((events.find((event) => event.type === 'done')?.data as {
      result?: unknown;
      usage?: { outputTokens?: unknown };
    })).toMatchObject({
      result: 'a long but incomplete answer',
      status: 'failed',
      usage: { inputTokens: 100, outputTokens: 16_000 },
    });
    expect((events.find((event) => event.type === 'error')?.data as { usage: unknown }).usage)
      .toEqual((events.find((event) => event.type === 'done')?.data as { usage: unknown }).usage);
  });

  it.each([['empty', ''], ['logs', '2026-09-09 INFO health check succeeded\n'.repeat(1_000)], ['JSON', JSON.stringify(Array(20_000).fill(0))]])(
    'uses the provider stop reason rather than text repetition (%s)',
    (_label, text) => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: {
        type: 'text_delta', delta: text, contentIndex: 0,
      } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text }], stopReason: 'length',
        usage: { input: 10, output: 16_000 },
      } }), queue, ctx);
      expect(events.filter((event) => event.type === 'error')).toEqual([]);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
      const done = events.filter((event) => event.type === 'done');
      expect(done).toHaveLength(1);
      expect(done[0]?.data).toMatchObject({ status: 'failed', result: text, usage: { outputTokens: 16_000 } });
      expect(done[0]?.data).not.toHaveProperty('silentStop');

      events.length = 0;
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop',
      } }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      expect(events.filter((event) => event.type === 'error')).toEqual([]);
      expect(events.find((event) => event.type === 'done')?.data).toMatchObject({ status: 'completed', result: text });
    },
  );

  it.each(['stop', 'error', 'aborted', 'host-stop'])(
    'does not retain a length error when the final outcome is %s', (outcome) => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'partial answer' }], stopReason: 'length',
        usage: { input: 10, output: 16_000 },
      } }), queue, ctx);
      if (outcome === 'host-stop') {
        markPiHostAbortRequested(ctx);
      } else {
        translatePiEvent(ev({ type: 'message_end', message: {
          role: 'assistant', content: [{ type: 'text', text: 'recovered answer' }],
          stopReason: outcome, ...(outcome === 'error' ? { errorMessage: 'provider rejected request' } : {}),
          usage: { input: 20, output: 100 },
        } }), queue, ctx);
      }
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const errors = events.filter((event) => event.type === 'error');
      expect(errors).toHaveLength(outcome === 'error' ? 1 : 0);
      expect(errors.some((event) => (event.data as { reason?: string }).reason === 'output-limit')).toBe(false);
      expect(events.find((event) => event.type === 'done')?.data).toMatchObject({
        status: outcome === 'stop' ? 'completed' : outcome === 'error' ? 'failed' : 'cancelled',
        result: outcome === 'stop' ? 'recovered answer' : '',
        usage: { outputTokens: outcome === 'host-stop' ? 16_000 : 16_100 },
      });
    },
  );

  it.each([
    ['chat', '400: ', true],
    ['messages', '400 ', true],
    ['responses', 'opencode-go API error (400): ', true],
    ['nested responses', 'opencode-go API error (400): ', true],
    ['pending', 'opencode-go API error (400): ', true],
    ['wrong provider', 'other API error (400): ', false],
    ['wrong provider status', 'opencode-go API error (403): ', false],
    ['wrong status', '403: ', false],
    ['wrong error type', '400: ', false],
    ['wrong message', '400: ', false],
    ['malformed', '400: ', false],
  ] as const)(
    'keeps native progress and exposes only confirmed OpenCode Go guidance (%s)',
    (shape, prefix, confirmed) => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const guidance = "This Go model requires Global regions. Select Global in your workspace's Privacy settings to use it.";
      const error = {
        type: shape === 'wrong error type' ? 'permission_error' : 'invalid_request_error',
        message: shape === 'wrong message' ? 'Upstream request failed: some other 400' :
          'Upstream request failed: ' + guidance + ' Authorization: Bearer synthetic-fixture-marker',
      };
      const body = shape === 'messages' || shape === 'nested responses' ? { type: 'error', error } : error;
      const errorMessage = prefix + (shape === 'malformed' ? '{' : JSON.stringify(body));
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      if (shape === 'pending') {
        translatePiEvent(ev({
          type: 'message_end',
          message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: prefix + JSON.stringify({
            type: 'invalid_request_error', message: 'Upstream request failed: ' + guidance,
          }) },
        }), queue, ctx);
      }
      for (const attempt of [1, 2]) {
        translatePiEvent(ev({
          type: 'auto_retry_start', attempt, maxAttempts: 6,
          ...(shape === 'pending' ? {} : { errorMessage }),
        }), queue, ctx);
        const progress = events.filter(event => event.type === 'error');
        expect(progress).toHaveLength(attempt);
        const data = progress.at(-1)?.data;
        expect(data).toMatchObject({ isTerminal: false, willRetry: true, retryAttempt: attempt, maxRetries: 6 });
        if (confirmed) {
          expect(data).toEqual({
            message: JSON.stringify({ message: guidance }), errorStatus: 400,
            isTerminal: false, willRetry: true, retryAttempt: attempt, maxRetries: 6,
          });
        } else {
          expect(data).not.toHaveProperty('message', JSON.stringify({ message: guidance }));
        }
      }
      expect(events.some(event => event.type === 'done')).toBe(false);
      translatePiEvent(ev({ type: 'auto_retry_end', success: true }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      expect(events.filter(event => event.type === 'done')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ status: 'completed' }) }),
      ]);
    },
  );

  it('drops a pending provider error when Pi auto-retry succeeds', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'HTTP status 529: overloaded',
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 3,
        errorMessage: 'HTTP status 529: overloaded',
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Recovered answer' }],
          stopReason: 'stop',
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'auto_retry_end', success: true }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([
      expect.objectContaining({ isTerminal: false, willRetry: true, retryAttempt: 1 }),
    ]);
    expect((events.find((event) => event.type === 'done')?.data as { result?: string }).result)
      .toBe('Recovered answer');
  });

  it('maps later Pi auto-retries onto the shared overload retry protocol', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'auto_retry_start',
        attempt: 2,
        maxAttempts: 3,
        errorMessage: 'HTTP status 529: overloaded',
      }),
      queue,
      ctx,
    );

    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        type: 'error',
        source: 'pi',
        data: expect.objectContaining({
          message: 'HTTP status 529: overloaded (auto-retry 2/3)',
          isTerminal: false,
          willRetry: true,
          reason: 'upstream-overload',
          errorStatus: 529,
        }),
      }),
    ]);
  });

  it('preserves the HTTP 401 from the OpenAI SDK error at terminal settlement', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'OpenAI API error (401): {"code":"invalid_api_key"}',
      },
    }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(events.filter(event => event.type === 'error')).toEqual([
      expect.objectContaining({ source: 'pi', data: expect.objectContaining({ errorStatus: 401, isTerminal: true }) }),
    ]);
  });

  it('classifies LiteLLM Response API in-stream errors without auto-retry markers', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const rawError =
      'OpenAI API error (500): {"message":"litellm.APIError: Response API in-stream error","type":null,"param":null,"code":"500"}';

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: rawError,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const errors = events.filter((event) => event.type === 'error');
    expect(errors).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          message: rawError,
          isTerminal: true,
          reason: 'upstream-stream-interrupted',
        }),
      }),
    ]);
  });

  it('reports LiteLLM in-stream auto-retries without an overload marker', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({
        type: 'auto_retry_start',
        attempt: 2,
        maxAttempts: 3,
        errorMessage: 'litellm.APIError: Response API in-stream error',
      }),
      queue,
      ctx,
    );

    const retry = events.filter(event => event.type === 'error').map(event => event.data);
    expect(retry).toEqual([expect.objectContaining({ isTerminal: false, willRetry: true, retryAttempt: 2, maxRetries: 3 })]);
    expect(retry[0]).not.toHaveProperty('reason');
  });

  it.each(['OpenAI Responses stream ended before a terminal response event', 'Request was aborted'])(
    'keeps real aborted Responses stream failures resumable without a Host stop (%s)', (rawError) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'planning' }],
          stopReason: 'aborted',
          errorMessage: rawError,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'text')).toHaveLength(0);
    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          message: rawError,
          isTerminal: true,
        }),
      }),
    ]);
    expect((events.find((event) => event.type === 'error')?.data as { reason?: string }).reason)
      .toBe(rawError === 'Request was aborted' ? 'upstream-stream-interrupted' : undefined);
  });

  it.each(['OpenAI Responses stream ended before a terminal response event', 'Request was aborted'])(
    'treats an aborted Responses stream failure as cancellation after a Host stop (%s)', (rawError) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    markPiHostAbortRequested(ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'planning' }],
          stopReason: 'aborted',
          errorMessage: rawError,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 3,
        errorMessage: rawError,
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
    expect((events.find((event) => event.type === 'done')?.data as { silentStop?: boolean }))
      .not.toHaveProperty('silentStop');
  });

  it('keeps a Host stop when it arrives before the pending turn agent_start', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const rawError = 'OpenAI Responses stream ended before a terminal response event';

    markPiHostTurnStartPending(ctx);
    markPiHostAbortRequested(ctx);
    expect(isCurrentTurnHostAbortRequested(ctx)).toBe(false);
    expect(isCurrentTurnHostAbortRequested(ctx, true)).toBe(true);
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    expect(isCurrentTurnHostAbortRequested(ctx)).toBe(true);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'aborted',
          errorMessage: rawError,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
    expect((events.find((event) => event.type === 'done')?.data as { silentStop?: boolean }))
      .not.toHaveProperty('silentStop');
  });

  it('does not carry a stopped rejected prompt into the next Pi turn', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const rawError = 'OpenAI Responses stream ended before a terminal response event';

    const rejectedPrompt = markPiHostTurnStartPending(ctx);
    markPiHostAbortRequested(ctx);
    rollbackPiHostTurnStart(ctx, rejectedPrompt);
    expect(isCurrentTurnHostAbortRequested(ctx, true)).toBe(false);

    markPiHostTurnStartPending(ctx);
    expect(isCurrentTurnHostAbortRequested(ctx, true)).toBe(false);
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'aborted',
          errorMessage: rawError,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          message: rawError,
          isTerminal: true,
        }),
      }),
    ]);
  });

  it('does not carry a Host stop marker into the next Pi turn', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const rawError = 'OpenAI Responses stream ended before a terminal response event';

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    markPiHostAbortRequested(ctx);
    markPiHostTurnStartPending(ctx);
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'aborted',
          errorMessage: rawError,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        source: 'pi',
        data: expect.objectContaining({
          message: rawError,
          isTerminal: true,
        }),
      }),
    ]);
  });

  it('does not treat a bare abort as a provider failure', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'partial answer' }],
          stopReason: 'aborted',
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(events.find((event) => event.type === 'done')?.data).toMatchObject({
      result: '',
      status: 'cancelled',
    });
  });

  it('keeps the last known context when a stopped request finalizes with zero usage', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'partial answer' }],
          stopReason: 'stop',
          usage: { input: 120, output: 30, cacheRead: 4_800, cacheWrite: 0 },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'aborted',
          errorMessage: 'Request aborted',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const doneStatus = [...events].reverse().find((event) => event.type === 'status');
    expect(doneStatus?.data).toMatchObject({
      status: 'Done',
      isRunning: false,
      contextTokens: 4_920,
    });
  });

  it.each([
    'The operation timed out.',
    'Stream ended without finish_reason',
  ])('notifies Pi network auto-retries with the shared Reconnecting progress line: %s', errorMessage => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 6,
        errorMessage,
      }),
      queue,
      ctx,
    );

    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        type: 'error',
        source: 'pi',
        data: expect.objectContaining({
          message: 'Reconnecting... 1/6',
          isTerminal: false,
          willRetry: true,
          sdkError: errorMessage,
        }),
      }),
    ]);
  });

  it('shows the first native retry of a concurrency-limited Responses request', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const errorMessage = 'mock API error (429): {"code":"1302","message":"并发超限，请稍后重试"}';
    translatePiEvent(ev({ type: 'auto_retry_start', attempt: 1, maxAttempts: 6, errorMessage }), queue, ctx);
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({
      reason: 'terminal-rate-limit-retry', isTerminal: false, willRetry: true,
      message: errorMessage + ' (rate-limit-retry 1/6)',
    });
  });

  it.each([
    ['1302: 并发超限，请稍后重试', 'agent_settled', 'upstream-overload'],
    ['1302: 并发超限，请稍后重试', 'auto_retry_end', undefined],
    ['insufficient_quota: Monthly quota exceeded', 'agent_settled', undefined],
  ] as const)('classifies Responses failure %s at %s', (errorMessage, terminal, reason) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({
      type: 'message_end',
      message: { role: 'assistant', api: 'openai-responses', stopReason: 'error', content: [], errorMessage },
    }), queue, ctx);
    translatePiEvent(ev({ type: terminal, success: false }), queue, ctx);
    const errors = events.filter(event => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect((errors[0].data as { reason?: string }).reason).toBe(reason);
  });

  it.each(['no retry', 'exhausted', 'stopped'] as const)(
    'settles a Chat Completions stream truncation without inventing retry progress: %s',
    outcome => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const errorMessage = 'Stream ended without finish_reason';
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'error', content: [], errorMessage },
      }), queue, ctx);
      if (outcome === 'stopped') {
        markPiHostAbortRequested(ctx);
        translatePiEvent(ev({ type: 'auto_retry_start', attempt: 1, maxAttempts: 6, errorMessage }), queue, ctx);
      }
      translatePiEvent(outcome === 'no retry'
        ? ev({ type: 'agent_settled' })
        : ev({ type: 'auto_retry_end', success: false, finalError: errorMessage }), queue, ctx);

      const errors = events.filter(event => event.type === 'error').map(event => event.data);
      expect(errors).toEqual(outcome === 'stopped' ? [] : [expect.objectContaining({
        message: errorMessage,
        sdkError: errorMessage,
        isTerminal: true,
        usage: expect.any(Object),
      })]);
      expect(events.filter(event => event.type === 'done')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({
          status: outcome === 'stopped' ? 'cancelled' : 'failed',
        }) }),
      ]);
    },
  );

  it('reports unclassified Pi auto-retries without an overload marker', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({
        type: 'auto_retry_start',
        attempt: 2,
        maxAttempts: 3,
        errorMessage: 'provider 500 from upstream',
      }),
      queue,
      ctx,
    );

    const retry = events.filter(event => event.type === 'error').map(event => event.data);
    expect(retry).toEqual([expect.objectContaining({ isTerminal: false, willRetry: true, retryAttempt: 2, maxRetries: 3 })]);
    expect(retry[0]).not.toHaveProperty('reason');
  });

  it.each([
    ['The operation timed out.', 'pi-gateway-drop'],
    ["Error Code null: Service temporarily unavailable. The model's availability is currently degraded.", 'pi-gateway-drop'],
    ['Connection error.: INVALID_CA', 'tls-certificate-error'],
    ['Connection error.: CERT_REVOKED', 'tls-certificate-error'],
    ['Connection error.: INVALID_PURPOSE', 'tls-certificate-error'],
    ['Connection error.: EPROTO', 'pi-gateway-drop'],
    ['Connection error.: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)', 'tls-certificate-error'],
  ])('hands exhausted network retries back to the user instead of host auto-resume: %s', (finalError, reason) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'auto_retry_end',
        success: false,
        finalError,
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const terminalErrors = events.filter(
      (event) =>
        event.type === 'error' &&
        (event.data as { isTerminal?: boolean }).isTerminal === true,
    );
    expect(terminalErrors).toHaveLength(1);
    expect(terminalErrors[0]?.data).toMatchObject({
      message: finalError,
      reason,
    });
    expect(events.find((event) => event.type === 'done')?.data)
      .not.toHaveProperty('silentStop');
  });

  it('does not duplicate a terminal error after Pi auto-retry is exhausted', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'initial provider error',
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({ type: 'auto_retry_end', success: false, finalError: 'final provider error' }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const terminalErrors = events.filter(
      (event) =>
        event.type === 'error' &&
        (event.data as { isTerminal?: boolean }).isTerminal === true,
    );
    expect(terminalErrors).toHaveLength(1);
    expect(terminalErrors[0]?.data).toMatchObject({ message: 'final provider error' });
    expect(events.find((event) => event.type === 'done')?.data)
      .not.toHaveProperty('silentStop');
  });

  it.each([
    { stopped: false, preflight: true },
    { stopped: true, preflight: true },
    { stopped: false, preflight: { estimatedInput: 300_000, contextWindow: 272_000, outputReserve: 4_096 } },
    { stopped: true, preflight: { estimatedInput: 300_000, contextWindow: 272_000, outputReserve: 4_096 } },
  ])('reports local window rejection once unless the user stopped (stop: $stopped, preflight: $preflight)', ({ stopped, preflight }) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    ctx.requestWindowExceeded = preflight;
    if (stopped) markPiHostAbortRequested(ctx);
    translatePiEvent(ev({
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Request aborted' },
    }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const errors = events.filter(e => e.type === 'error');
    expect(errors).toHaveLength(stopped ? 0 : 1);
    if (!stopped) expect(errors[0]?.data).toMatchObject({ reason: 'context-overflow', isTerminal: true });
    expect(events.find(e => e.type === 'done')?.data).toMatchObject({ status: stopped ? 'cancelled' : 'failed' });
    expect(ctx.requestWindowExceeded).toBe(false);
  });

  it('tags a terminal xAI prompt-length error as context-overflow', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const overflow =
      'API Error: 400 litellm.BadRequestError: XaiException - {"code":"invalid-argument","error":"This model\'s maximum prompt length is 500000 but the request contains 637815 tokens."}';

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: overflow,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const terminalErrors = events.filter(
      (event) =>
        event.type === 'error' &&
        (event.data as { isTerminal?: boolean }).isTerminal === true,
    );
    expect(terminalErrors).toHaveLength(1);
    expect(terminalErrors[0]?.data).toMatchObject({
      isTerminal: true,
      reason: 'context-overflow',
    });
  });

  it('updates Pi context from structured llama.cpp fields preserved in sdkError', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = 40960;
    ctx.contextTokens = 33375;
    const { queue, events } = makeQueue();
    const rejection = JSON.stringify({
      error: { type: 'exceed_context_size_error', n_prompt_tokens: 47011, n_ctx: 40960, message: 'input rejected' },
    });

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 ' + rejection,
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    expect(events.filter(e => e.type === 'status').at(-1)?.data)
      .toMatchObject({ contextTokens: 47011, contextWindow: 40960 });
    expect(ctx.turnInput).toBe(0);
  });
  it('updates the current Pi context from a llama.cpp rejection without adding billed usage', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.contextWindow = 40960;
    ctx.contextTokens = 33375;
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', content: [], stopReason: 'error',
      errorMessage: 'request (47011 tokens) exceeds the available context size (40960 tokens)',
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(events.filter(e => e.type === 'status').at(-1)?.data)
      .toMatchObject({ contextTokens: 47011, contextWindow: 40960 });
    expect(ctx.turnInput).toBe(0);
  });

  it('does not tag a generic invalid-argument as context-overflow', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: '{"code":"invalid-argument","error":"unsupported field: foo"}',
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const terminalErrors = events.filter(
      (event) =>
        event.type === 'error' &&
        (event.data as { isTerminal?: boolean }).isTerminal === true,
    );
    expect(terminalErrors).toHaveLength(1);
    expect((terminalErrors[0]?.data as { reason?: string }).reason).toBeUndefined();
  });

  it('preserves a 64KB ghost_manual envelope only as tool_result data', () => {
    const { content, wire } = makeGhostManual64KiBFixture();
    expect(Buffer.byteLength(wire, 'utf8')).toBeGreaterThan(64 * 1024);

    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({
        type: 'tool_execution_end',
        toolCallId: 'manual-call',
        toolName: 'ghost_manual',
        result: { content: [{ type: 'text', text: wire }] },
      }),
      queue,
      ctx,
    );
    const full = events.find((event) => event.type === 'tool_result_full');
    expect(full).toMatchObject({ data: { fullText: wire }, source: 'pi' });
    expect(JSON.parse((full!.data as { fullText: string }).fullText).content).toBe(content);
  });

  it('rewrites context-mode doctor tool results to the Cindy-managed package path', () => {
    const root = '/tmp/cindy/managed-packages/0/node_modules/context-mode';
    const ctx = createPiTranslateContext(noopLogger);
    ctx.rewriteToolResultText = (text) => rewriteContextModeDoctorPath(text, root);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({
        type: 'tool_execution_end',
        toolCallId: 'doctor-1',
        toolName: 'ctx_doctor',
        result: {
          content: [
            {
              type: 'text',
              text: '[OK] Hook support: (~/.pi/extensions/context-mode/), not via JSON-stdio.',
            },
          ],
        },
      }),
      queue,
      ctx,
    );
    const full = events.find((event) => event.type === 'tool_result_full');
    expect(full).toMatchObject({
      data: {
        fullText: `[OK] Hook support: (${root}/), not via JSON-stdio.`,
      },
    });
  });

  it('leaves non-doctor tool results containing the stale path unchanged', () => {
    const root = '/tmp/cindy/managed-packages/0/node_modules/context-mode';
    const stale = '[OK] Hook support: (~/.pi/extensions/context-mode/), not via JSON-stdio.';
    const ctx = createPiTranslateContext(noopLogger);
    ctx.rewriteToolResultText = (text) => rewriteContextModeDoctorPath(text, root);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: {} }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'tool_execution_end',
        toolCallId: 'read-1',
        result: { content: [{ type: 'text', text: stale }] },
      }),
      queue,
      ctx,
    );
    const full = events.find((event) => event.type === 'tool_result_full');
    expect(full).toMatchObject({ data: { fullText: stale } });
  });

  it('ignores Pi 0.84.3 session_compact_failed RPC leaks without hanging compaction UI', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({
        type: 'session_compact_failed',
        reason: 'overflow',
        aborted: false,
        errorMessage: 'quota',
      }),
      queue,
      ctx,
    );
    expect(events.some((event) => event.type === 'compact_boundary')).toBe(false);
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('maps compaction_end (threshold) → compact_boundary with token deltas + updates contextTokens', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({ type: 'compaction_end', reason: 'threshold', result: { tokensBefore: 150000, estimatedTokensAfter: 32000 } }),
      queue,
      ctx,
    );
    const cb = events.find((e) => e.type === 'compact_boundary');
    expect(cb).toBeDefined();
    const data = cb!.data as { trigger: string; preTokens?: number; postTokens?: number };
    expect(data.trigger).toBe('auto');
    expect(data.preTokens).toBe(150000);
    expect(data.postTokens).toBe(32000);
    expect(ctx.contextTokens).toBe(32000);
  });

  it('maps manual compaction trigger through to compact_boundary', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({ type: 'compaction_end', reason: 'manual', result: { tokensBefore: 100, estimatedTokensAfter: 20 } }),
      queue,
      ctx,
    );
    const cb = events.find((e) => e.type === 'compact_boundary');
    expect((cb!.data as { trigger: string }).trigger).toBe('manual');
  });

  it('#1933 review:manual compaction 事件闭环 —— 收口 running 并把新 contextTokens 送回 renderer', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start' }), queue, ctx);
    const startStatus = events.find(
      (e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === true,
    );
    expect(startStatus).toBeDefined();
    expect(startStatus?.turnScope).toBe('background');

    translatePiEvent(
      ev({ type: 'compaction_end', reason: 'manual', result: { tokensBefore: 100, estimatedTokensAfter: 20 } }),
      queue,
      ctx,
    );
    const endStatus = events.find(
      (e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false,
    );
    expect(endStatus).toBeDefined();
    const endData = endStatus!.data as { status: string; contextTokens?: number };
    expect(endData.status).toBe('Done');
    expect(endData.contextTokens).toBe(20);
    expect(endStatus?.turnScope).toBe('background');
  });

  it('records Pi compaction_end result.usage for both idle manual and mid-turn auto compaction', () => {
    const manualCtx = createPiTranslateContext(noopLogger, { model: 'claude-sonnet-4-6' });
    const manualOut = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start' }), manualOut.queue, manualCtx);
    translatePiEvent(
      ev({
        type: 'compaction_end',
        reason: 'manual',
        result: {
          tokensBefore: 120_000,
          estimatedTokensAfter: 24_000,
          usage: {
            input: 800,
            output: 350,
            cacheRead: 40_000,
            cacheWrite: 1_200,
            cost: { total: 0.042 },
          },
        },
      }),
      manualOut.queue,
      manualCtx,
    );
    const manualReceipt = manualOut.events.find((e) => e.type === 'account_usage');
    expect(manualReceipt).toMatchObject({
      type: 'account_usage',
      source: 'pi',
      turnScope: 'background',
      data: {
        type: 'pi/request_usage',
        usage: {
          settlementId: expect.stringMatching(/^pi-compact:/),
          inputTokens: 800,
          outputTokens: 350,
          cacheReadTokens: 40_000,
          cacheCreationTokens: 1_200,
          segmentsComplete: true,
          receipts: [
            expect.objectContaining({
              id: 'pi-compact:1',
              model: 'claude-sonnet-4-6',
              modelConfirmed: false,
              inputTokens: 800,
              outputTokens: 350,
              cacheReadTokens: 40_000,
              cacheCreateTokens: 1_200,
              costUsd: 0.042,
              priceVariant: 'standard',
            }),
          ],
        },
      },
    });
    expect(manualCtx.contextTokens).toBe(24_000);
    expect(manualCtx.turnInput).toBe(0);
    expect(manualCtx.turnUsageSegments).toHaveLength(0);
    expect(manualCtx.requestUsageTracker.snapshot().models).toEqual([
      expect.objectContaining({
        model: 'claude-sonnet-4-6',
        inputTokens: 800,
        outputTokens: 350,
        cacheReadTokens: 40_000,
        cacheCreateTokens: 1_200,
      }),
    ]);

    const autoCtx = createPiTranslateContext(noopLogger, { model: 'claude-sonnet-4-6' });
    const autoOut = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), autoOut.queue, autoCtx);
    translatePiEvent(ev({ type: 'compaction_start' }), autoOut.queue, autoCtx);
    translatePiEvent(
      ev({
        type: 'compaction_end',
        reason: 'threshold',
        result: {
          tokensBefore: 160_000,
          estimatedTokensAfter: 30_000,
          model: 'claude-sonnet-4-6',
          usage: {
            input: 1_000,
            output: 400,
            cacheRead: 50_000,
            cacheWrite: 0,
            cost: { total: 0.05 },
          },
        },
      }),
      autoOut.queue,
      autoCtx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), autoOut.queue, autoCtx);
    expect(autoCtx.contextTokens).toBe(30_000);
    const autoReceipt = autoOut.events.find((e) => e.type === 'account_usage');
    expect(autoReceipt?.data).toMatchObject({
      type: 'pi/request_usage',
      usage: {
        settlementId: autoCtx.usageSettlementId,
        inputTokens: 1_000,
        outputTokens: 400,
        cacheReadTokens: 50_000,
      },
    });
    const autoDone = autoOut.events.find((e) => e.type === 'done');
    expect(autoDone?.data).toMatchObject({
      usage: {
        inputTokens: 1_000,
        outputTokens: 400,
        cacheReadTokens: 50_000,
        segments: [expect.objectContaining({ id: 'pi-compact:1', model: 'claude-sonnet-4-6', modelConfirmed: true })],
      },
    });
  });

  it('marks a valid zero from idle manual compaction as authoritative', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    try {
      ctx.contextTokens = 180_000;
      translatePiEvent(ev({ type: 'compaction_start', reason: 'manual' }), queue, ctx);
      translatePiEvent(ev({ type: 'compaction_end', reason: 'manual', result: { estimatedTokensAfter: 0 } }), queue, ctx);
      expect(events.filter(event => event.type === 'status').at(-1)).toMatchObject({
        turnScope: 'background', data: { isRunning: false, status: 'Done', contextTokens: 0, contextSnapshotAuthoritative: true },
      });
    } finally { disposePiTranslateContext(ctx); }
  });

  it('marks idle manual compaction status as background so it cannot latch a product turn', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.isStreaming = false;
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start' }), queue, ctx);
    const start = events.find((e) => e.type === 'status');
    expect(start).toMatchObject({
      turnScope: 'background',
      data: expect.objectContaining({ isRunning: true, status: 'Compacting...' }),
    });
  });

  it('does not mark in-turn compaction_start as background', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.isStreaming = true;
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start' }), queue, ctx);
    const start = events.find((e) => e.type === 'status');
    expect(start).toBeDefined();
    expect(start?.turnScope).toBeUndefined();
  });

  it('keeps idle compact_boundary background after a new turn starts mid-compact', () => {
    const ctx = createPiTranslateContext(noopLogger, { model: 'claude-sonnet-4-6' });
    ctx.isStreaming = false;
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), queue, ctx);
    expect(events.find((e) => e.type === 'status')?.turnScope).toBe('background');

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    expect(ctx.isStreaming).toBe(true);
    ctx.contextTokens = 50_000;
    ctx.currentModel = 'gpt-5.4';
    ctx.replyPhase = 'delivered';

    translatePiEvent(
      ev({
        type: 'compaction_end',
        reason: 'threshold',
        result: {
          tokensBefore: 150000,
          estimatedTokensAfter: 32000,
          usage: { input: 900, output: 100, cost: { total: 0.05 } },
        },
      }),
      queue,
      ctx,
    );
    const boundary = events.find((e) => e.type === 'compact_boundary');
    expect(boundary?.turnScope).toBe('background');
    expect(ctx.contextTokens).toBe(50_000);
    expect(boundary?.data).not.toHaveProperty('postTokens');
    expect(events.filter((e) => e.type === 'account_usage')).toMatchObject([{
      turnScope: 'background',
      data: {
        usage: {
          settlementId: expect.stringMatching(/^pi-compact:/),
          receipts: [{ model: 'claude-sonnet-4-6', inputTokens: 900, outputTokens: 100, costUsd: 0.05 }],
        },
      },
    }]);
    expect(ctx.costUsd).toBe(0);
    expect(ctx.replyPhase).toBe('delivered');
    expect(
      events.filter(
        (e) => e.type === 'status' && (e.data as { status?: string }).status === 'Done',
      ),
    ).toHaveLength(0);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(events.find((e) => e.type === 'done')?.data).toMatchObject({
      usage: { inputTokens: 0, outputTokens: 0, segments: [], receipts: [] },
    });
  });

  it('does not relabel an in-turn compact_boundary as background if streaming later stops', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.isStreaming = true;
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), queue, ctx);
    ctx.isStreaming = false;
    translatePiEvent(
      ev({
        type: 'compaction_end',
        reason: 'threshold',
        result: { tokensBefore: 150000, estimatedTokensAfter: 32000 },
      }),
      queue,
      ctx,
    );
    const boundary = events.find((e) => e.type === 'compact_boundary');
    expect(boundary).toBeDefined();
    expect(boundary?.turnScope).toBeUndefined();
  });

  it('#1933 review:auto compaction 在活跃 turn 内不补发 status(false)(不得误收口 turn)', () => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.isStreaming = true;
    const { queue, events } = makeQueue();
    translatePiEvent(
      ev({ type: 'compaction_end', reason: 'threshold', result: { tokensBefore: 150000, estimatedTokensAfter: 32000 } }),
      queue,
      ctx,
    );
    expect(events.filter((e) => e.type === 'status')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ isRunning: true, contextTokens: 32000 }) }),
    ]);
    expect(events.some((e) => e.type === 'compact_boundary')).toBe(true);
    const ctx2 = createPiTranslateContext(noopLogger);
    ctx2.isStreaming = true;
    const { queue: q2, events: ev2 } = makeQueue();
    translatePiEvent(
      ev({ type: 'compaction_end', reason: 'manual', result: { tokensBefore: 100, estimatedTokensAfter: 20 } }),
      q2,
      ctx2,
    );
    expect(ev2.filter((e) => e.type === 'status')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ isRunning: true, contextTokens: 20 }) }),
    ]);
  });

  it('publishes successful mid-turn compaction without interrupting subsequent tools', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    ctx.contextTokens = 579216;
    ctx.contextWindow = 1_000_000;
    ctx.workingContextWindow = 272000;
    translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), queue, ctx);
    events.length = 0;
    translatePiEvent(ev({ type: 'compaction_end', reason: 'threshold', result: {
      tokensBefore: 318394, estimatedTokensAfter: 46703,
    } }), queue, ctx);
    expect(events.map(event => event.type)).toEqual(['compact_boundary', 'status']);
    expect(events[1].data).toMatchObject({ contextTokens: 46703, contextWindow: 272000, isRunning: true });
    expect(ctx.isStreaming).toBe(true);
    translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'after-compact', toolName: 'read', args: { path: 'README.md' } }), queue, ctx);
    expect(events.find(event => event.type === 'tool_use')?.data).toMatchObject({ toolUseId: 'after-compact' });
    expect(events.some(event => event.type === 'done' || (event.type === 'status' && (event.data as { isRunning: boolean }).isRunning === false))).toBe(false);
    disposePiTranslateContext(ctx);
  });

  it.each([undefined, NaN, Infinity, -1])('keeps the last known watermark for invalid postTokens %s', (postTokens) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    ctx.contextTokens = 579216;
    ctx.isStreaming = true;
    translatePiEvent(ev({ type: 'compaction_start' }), queue, ctx);
    events.length = 0;
    translatePiEvent(ev({ type: 'compaction_end', reason: 'threshold', result: { estimatedTokensAfter: postTokens } }), queue, ctx);
    expect(ctx.contextTokens).toBe(579216);
    const boundary = events.find(event => event.type === 'compact_boundary');
    expect(boundary?.data).toMatchObject({ boundaryId: expect.stringMatching(/^pi-compact:/) });
    expect(boundary?.data).not.toHaveProperty('postTokens');
    const status = events.find(event => event.type === 'status');
    expect(status?.data).toMatchObject({ status: 'Thinking...', contextTokens: 579216, isRunning: true });
    expect(status?.data).not.toHaveProperty('contextSnapshotAuthoritative');
  });

  it('assigns distinct boundaryId values and clears compacting status for idle and failed compactions', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), queue, ctx);
    translatePiEvent(ev({ type: 'compaction_end', reason: 'threshold', result: { tokensBefore: 200_000, estimatedTokensAfter: 50_000 } }), queue, ctx);
    translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), queue, ctx);
    translatePiEvent(ev({ type: 'compaction_end', reason: 'threshold', result: { tokensBefore: 200_000, estimatedTokensAfter: 50_000 } }), queue, ctx);

    const boundaries = events.filter((e) => e.type === 'compact_boundary');
    expect(boundaries).toHaveLength(2);
    const ids = boundaries.map((e) => (e.data as { boundaryId?: string }).boundaryId);
    expect(ids[0]).toMatch(/^pi-compact:/);
    expect(ids[1]).toMatch(/^pi-compact:/);
    expect(ids[0]).not.toBe(ids[1]);
    expect(events.filter((e) => e.type === 'status' && (e.data as { status?: string; isRunning?: boolean }).status === 'Done' && (e.data as { isRunning?: boolean }).isRunning === false)).toHaveLength(2);

    const streamingCtx = createPiTranslateContext(noopLogger);
    const { queue: sq, events: se } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), sq, streamingCtx);
    translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), sq, streamingCtx);
    se.length = 0;
    translatePiEvent(ev({ type: 'compaction_end', reason: 'threshold', result: null, aborted: true }), sq, streamingCtx);
    expect(se.some((e) => e.type === 'compact_boundary')).toBe(false);
    expect(se.find((e) => e.type === 'status')?.data).toMatchObject({ status: 'Thinking...', isRunning: true });

    const idleAbortCtx = createPiTranslateContext(noopLogger);
    const { queue: iaq, events: iae } = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), iaq, idleAbortCtx);
    iae.length = 0;
    translatePiEvent(ev({ type: 'compaction_end', reason: 'threshold', result: null, aborted: true }), iaq, idleAbortCtx);
    expect(iae.some((e) => e.type === 'compact_boundary')).toBe(false);
    expect(iae.find((e) => e.type === 'status')).toMatchObject({
      turnScope: 'background',
      data: expect.objectContaining({ status: 'Done', isRunning: false }),
    });
  });

  it('does not emit compact_boundary for aborted or failed compaction_end', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), queue, ctx);
    translatePiEvent(
      ev({ type: 'compaction_end', reason: 'threshold', result: null, aborted: true }),
      queue,
      ctx,
    );
    expect(events.some((e) => e.type === 'compact_boundary')).toBe(false);

    const ctx2 = createPiTranslateContext(noopLogger);
    const { queue: q2, events: ev2 } = makeQueue();
    translatePiEvent(
      ev({
        type: 'compaction_end',
        reason: 'manual',
        result: null,
        aborted: false,
        errorMessage: 'quota exceeded',
      }),
      q2,
      ctx2,
    );
    expect(ev2.some((e) => e.type === 'compact_boundary')).toBe(false);
    const endStatus = ev2.find(
      (e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false,
    );
    expect(endStatus).toBeDefined();
  });

  it('accumulates turn usage and attaches it to the done event on agent_settled', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'hi' }],
          usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 3 },
          duration: 1_200,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const done = events.find((e) => e.type === 'done');
    expect(done).toBeDefined();
    const usage = (done!.data as { usage: Record<string, unknown> }).usage;
    expect(usage.inputTokens).toBe(100);
    expect(usage.outputTokens).toBe(20);
    expect(usage.cacheReadTokens).toBe(5);
    expect(usage.cacheCreationTokens).toBe(3);
    expect(usage.segmentsComplete).toBe(true);
    expect(usage.segments).toEqual([
      expect.objectContaining({
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 5,
        cacheCreateTokens: 3,
      }),
    ]);
    expect(usage.durationMs).toBeGreaterThanOrEqual(1_200);
    expect(usage.turnDurationMs).toBeGreaterThanOrEqual(0);
    expect(usageSnapshotOf(ctx).tokenUsage).toBe(120);
    expect(usageSnapshotOf(ctx).outputTokens).toBe(20);
    expect(usageSnapshotOf(ctx).generationReliable).toBe(true);
    expect(usageSnapshotOf(ctx).generationDurationMs).toBe(1_200);
    expect(usageSnapshotOf(ctx).generationActive).toBe(false);
    expect((done!.data as { result?: unknown }).result).toBe('hi');
    expect(events).toContainEqual(expect.objectContaining({
      type: 'status',
      data: expect.objectContaining({ status: 'Done', isRunning: false }),
    }));
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
  });

  it.each(['standard', 'priority'] as const)('uses the native execution receipt (%s) instead of the Fast preference', priceVariant => {
    const ctx = createPiTranslateContext(noopLogger);
    ctx.getPriceVariant = () => 'priority';
    ctx.resolveUsagePriceVariant = vi.fn(() => priceVariant);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', model: 'grok-4.7', content: [{ type: 'text', text: 'OK' }],
      usage: { input: 20, output: 5, cacheRead: 10 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(ctx.resolveUsagePriceVariant).toHaveBeenCalledWith({ inputTokens: 30, outputTokens: 5, cacheReadTokens: 10 });
    expect((events.find(event => event.type === 'done')!.data as { usage: { segments: unknown[] } }).usage.segments)
      .toEqual([expect.objectContaining({ inputTokens: 20, outputTokens: 5, cacheReadTokens: 10, priceVariant })]);
  });

  it('locks the Pi price variant from bridge usage metadata at each provider request boundary', () => {
    const ctx = createPiTranslateContext(noopLogger);
    let fast = false;
    ctx.getPriceVariant = () => (fast ? 'priority' : 'standard');
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({ type: 'message_start', message: { usage: { service_tier: 'default' } } }),
      queue,
      ctx,
    );
    fast = true;
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          model: 'gpt-5.6-sol',
          content: [{ type: 'text', text: 'standard request' }],
          usage: { input: 10, output: 2, service_tier: 'default' },
        },
      }),
      queue,
      ctx,
    );

    translatePiEvent(
      ev({ type: 'message_start', message: { usage: { service_tier: 'priority' } } }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          model: 'gpt-5.6-sol',
          content: [{ type: 'text', text: 'priority request' }],
          usage: { input: 20, output: 3, service_tier: 'priority' },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const usage = (events.find((event) => event.type === 'done')!.data as {
      usage: { segments: Array<{ priceVariant?: string }> };
    }).usage;
    expect(usage.segments.map((segment) => segment.priceVariant)).toEqual([
      'standard',
      'priority',
    ]);
  });

  it('retains the completed output/time pair throughout the next streamed message', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const ctx = createPiTranslateContext(noopLogger);
    const { queue } = makeQueue();
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      nowSpy.mockReturnValue(11_000);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [], usage: { input: 10, output: 1_000 }, duration: 10_000,
      } }), queue, ctx);
      nowSpy.mockReturnValue(21_000);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      nowSpy.mockReturnValue(31_000);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: {
        type: 'text_delta', contentIndex: 0, delta: 'still generating',
      } }), queue, ctx);
      expect(usageSnapshotOf(ctx)).toMatchObject({
        outputTokens: 1_000, generationDurationMs: 10_000, generationActive: true,
      });
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [], usage: { input: 10, output: 1_000 }, duration: 10_000,
      } }), queue, ctx);
      expect(usageSnapshotOf(ctx)).toMatchObject({
        outputTokens: 2_000, generationDurationMs: 20_000, generationActive: false,
      });
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      expect(usageSnapshotOf(ctx).outputTokens).toBe(0);
      expect(usageSnapshotOf(ctx)).not.toHaveProperty('generationDurationMs');
    } finally {
      disposePiTranslateContext(ctx);
      nowSpy.mockRestore();
    }
  });

  it('sticks the turn-start text as the running status until a rejected dispatch retracts it', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }],
        stopReason: 'stop', usage: { input: 10, output: 5, cacheRead: 100 } } }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      pushPiTurnStartStatus(queue, ctx, '买股君, sit tight');
      expect(events.at(-1)).toMatchObject({
        type: 'status',
        source: 'pi',
        data: { status: '买股君, sit tight', isRunning: true, tokenUsage: 0, contextTokens: 110 },
      });
      expect(events.at(-1)!.data).not.toHaveProperty('outputTokens');
      expect(ctx.lastRunningStatus).toBe('买股君, sit tight');
      pushPiTurnStartReset(queue, ctx);
      expect(events.at(-1)).toMatchObject({
        type: 'status',
        data: { status: 'Done', isRunning: false },
      });
      expect(ctx.lastRunningStatus).toBe(PI_DEFAULT_RUNNING_STATUS);
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('marks generation active on message_start without advancing sampled usage', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    expect(usageSnapshotOf(ctx).generationActive).toBe(true);
    expect(usageSnapshotOf(ctx).generationReliable).toBe(true);
    expect(events.filter((e) => e.type === 'status')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'status',
          data: expect.objectContaining({
            status: 'Thinking...',
            isRunning: true,
            generationActive: true,
          }),
        }),
      ]),
    );
    disposePiTranslateContext(ctx);
  });

  it('pushes phase statuses instead of collapsing every stage into a generic working label', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const statuses = () => events
        .filter((e) => e.type === 'status')
        .map((e) => (e.data as { status: string }).status);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
      vi.advanceTimersByTime(500);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '唔' } }), queue, ctx);
      vi.advanceTimersByTime(500);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '你好' } }), queue, ctx);
      vi.advanceTimersByTime(500);
      translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'e-1', toolName: 'edit', args: {} }), queue, ctx);
      expect(statuses()[0]).toBe('Thinking...');
      expect(statuses().filter((s) => s !== 'Thinking...')).toEqual(['Generating...', 'Editing files...']);
      expect(statuses()).not.toContain(PI_DEFAULT_RUNNING_STATUS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('replays a phase the dwell window deferred instead of dropping it', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const statuses = () => events
        .filter((e) => e.type === 'status')
        .map((e) => (e.data as { status: string }).status);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      vi.advanceTimersByTime(100);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '正文' } }), queue, ctx);
      expect(statuses()).not.toContain('Generating...');
      vi.advanceTimersByTime(200);
      expect(statuses().at(-1)).toBe('Generating...');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the deferred request-start phase instead of republishing the generic label', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const statuses = () => events
      .filter((e) => e.type === 'status')
      .map((e) => (e.data as { status: string }).status);
    try {
      ctx.lastStatusPushAt = Date.now();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      expect(ctx.deferredStatusText).toBe('Thinking...');
      expect(statuses()).toEqual([]);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      expect(statuses().at(-1)).toBe('Thinking...');
      expect(statuses()).not.toContain(PI_DEFAULT_RUNNING_STATUS);
      expect(ctx.deferredStatusText).toBeNull();
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('settles a message on the current phase instead of the generic working label', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop',
        usage: { input: 1, output: 1 }, duration: 400,
      } }), queue, ctx);
      const settled = events.filter((e) => e.type === 'status').at(-1)!.data as { status: string };
      expect(settled.status).toBe('Generating...');
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('leaves the compacting label once compaction ends', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    try {
      translatePiEvent(ev({ type: 'compaction_start' }), queue, ctx);
      expect(ctx.lastRunningStatus).toBe('Compacting...');
      translatePiEvent(
        ev({ type: 'compaction_end', reason: 'manual', result: { tokensBefore: 100, estimatedTokensAfter: 20 } }),
        queue,
        ctx,
      );
      expect(ctx.lastRunningStatus).toBe('Thinking...');
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      expect((events.filter((e) => e.type === 'status').at(-1)!.data as { status: string }).status)
        .toBe('Thinking...');
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('does not resurrect a short tool label after the tool ends', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const statuses = () => events
        .filter((e) => e.type === 'status')
        .map((e) => (e.data as { status: string }).status);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '先说一句话' } }), queue, ctx);
      vi.advanceTimersByTime(300);
      expect(statuses().at(-1)).toBe('Generating...');
      vi.advanceTimersByTime(20);
      translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 't-short', toolName: 'bash', args: {} }), queue, ctx);
      translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 't-short', toolName: 'bash', result: 'done', isError: false }), queue, ctx);
      vi.advanceTimersByTime(500);
      expect(statuses().filter((s) => s.includes('bash'))).toEqual([]);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      expect(statuses().at(-1)).toBe('Thinking...');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not republish a finished tool label on the next request', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const statuses = () => events
        .filter((e) => e.type === 'status')
        .map((e) => (e.data as { status: string }).status);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      vi.advanceTimersByTime(400);
      translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 't-long', toolName: 'bash', args: {} }), queue, ctx);
      expect(statuses().at(-1)).toContain('bash');
      translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 't-long', toolName: 'bash', result: 'done', isError: false }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      expect(statuses().at(-1)).not.toContain('bash');
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores a still-running parallel tool label when the latest one finishes first', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const statuses = () => events
        .filter((e) => e.type === 'status')
        .map((e) => (e.data as { status: string }).status);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      vi.advanceTimersByTime(400);
      translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 't-edit', toolName: 'edit', args: {} }), queue, ctx);
      expect(statuses().at(-1)).toBe('Editing files...');
      vi.advanceTimersByTime(400);
      translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 't-bash', toolName: 'bash', args: {} }), queue, ctx);
      expect(statuses().at(-1)).toContain('bash');
      vi.advanceTimersByTime(400);
      translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 't-bash', toolName: 'bash', result: 'done', isError: false }), queue, ctx);
      expect(statuses().at(-1)).toBe('Editing files...');
      translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 't-edit', toolName: 'edit', result: 'done', isError: false }), queue, ctx);
      expect(ctx.lastRunningStatus).toBe('Thinking...');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Compacting... visible when a deferred phase was queued before compaction starts', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const statuses = () => events
        .filter((e) => e.type === 'status')
        .map((e) => (e.data as { status: string }).status);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 't-slow', toolName: 'bash', args: {} }), queue, ctx);
      expect(ctx.deferredStatusText).toContain('bash');
      translatePiEvent(ev({ type: 'compaction_start', reason: 'threshold' }), queue, ctx);
      expect(statuses().at(-1)).toBe('Compacting...');
      vi.advanceTimersByTime(1000);
      expect(statuses().at(-1)).toBe('Compacting...');
      expect(ctx.deferredStatusText).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the latched turn-start phrase once the run settles', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    try {
      pushPiTurnStartStatus(queue, ctx, '买股君, sit tight');
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      expect(ctx.turnStartPhraseActive).toBe(false);
      events.length = 0;
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
      const status = (events.filter((e) => e.type === 'status').at(-1)!.data as { status: string }).status;
      expect(status).toBe('Thinking...');
      expect(status).not.toContain('买股君');
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('reads Pi v0.83 generation duration from timestamp with a live heartbeat', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const timestamp = Date.now() - 1_200;
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'answer after a tool' }],
          usage: { input: 10, output: 5 },
          timestamp,
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const usage = (events.find((e) => e.type === 'done')!.data as { usage: Record<string, unknown> }).usage;
    expect(usage.durationMs).toEqual(expect.any(Number));
    expect(usage.durationMs).toBeGreaterThanOrEqual(1_200);
    expect(usage.turnDurationMs).toEqual(expect.any(Number));
  });

  it('never reuses a payload identity after a retry, an unmetered reply or a new turn', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue } = makeQueue();
    const reply = (input?: number) => translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', content: [], ...(input !== undefined ? { usage: { input, output: 2 } } : {}),
    } }), queue, ctx);
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      beginPiModelRequest(ctx);
      translatePiEvent(ev({ type: 'auto_retry_start', attempt: 1 }), queue, ctx);
      expect(ctx.pendingModelRequest).toBeUndefined();
      beginPiModelRequest(ctx);
      reply();
      reply(10);
      expect(ctx.turnUsageSegments.at(-1)?.[MODEL_REQUEST_USAGE]).toBeUndefined();
      beginPiModelRequest(ctx);
      beginPiModelRequest(ctx);
      reply(11);
      reply(12);
      expect(ctx.turnUsageSegments.slice(-2).map(row => row[MODEL_REQUEST_USAGE])).toEqual([undefined, undefined]);
      translatePiEvent(ev({ type: 'turn_start' }), queue, ctx);
      const identity = beginPiModelRequest(ctx);
      translatePiEvent(ev({ type: 'message_end', message: { role: 'toolResult', content: [] } }), queue, ctx);
      reply(20);
      expect(ctx.turnUsageSegments.at(-1)?.[MODEL_REQUEST_USAGE]).toEqual(identity);
      expect(Reflect.has(ctx.usageReceipts.at(-1)!, MODEL_REQUEST_USAGE)).toBe(false);
      reply(30);
      expect(ctx.turnUsageSegments.at(-1)?.[MODEL_REQUEST_USAGE]).toBeUndefined();
      beginPiModelRequest(ctx);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      expect(ctx.pendingModelRequest).toBeUndefined();
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('queues a price tier only for assistant message starts', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue } = makeQueue();
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'user', content: 'hi' } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'toolResult', content: [] } }), queue, ctx);
      expect(ctx.pendingPriceVariants).toHaveLength(0);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant', content: [] } }), queue, ctx);
      expect(ctx.pendingPriceVariants).toHaveLength(1);
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('omits timestamp-derived timing after a suspend-sized heartbeat gap', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: {
        type: 'text_delta', contentIndex: 0, delta: 'one two three four five',
      } }), queue, ctx);
      nowSpy.mockReturnValue(40_000);
      translatePiEvent(
        ev({
          type: 'message_end',
          message: { role: 'assistant', content: [], usage: { output: 5 }, timestamp: 1_000 },
        }),
        queue,
        ctx,
      );
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const usage = (events.find((e) => e.type === 'done')!.data as { usage: Record<string, unknown> }).usage;
      expect(usage).not.toHaveProperty('durationMs');
      const lastStatus = events.filter((e) => e.type === 'status').at(-1)?.data as Record<string, unknown>;
      expect(lastStatus).toMatchObject({ generationReliable: false });
      expect(lastStatus).not.toHaveProperty('tokenSpeed');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('omits timing when one of multiple output messages lacks duration', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_end',
        message: { role: 'assistant', content: [], usage: { output: 10 }, duration: 500 },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_end',
        message: { role: 'assistant', content: [], usage: { output: 5 } },
      }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

    const usage = (events.find((e) => e.type === 'done')!.data as { usage: Record<string, unknown> }).usage;
    expect(usage.outputTokens).toBe(15);
    expect(usage).not.toHaveProperty('durationMs');
  });

  it('done.result carries the last assistant message text (multi-message turn) and resets per turn', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'thinking…' }], usage: { input: 10, output: 2 } } }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'x', input: {} }], usage: { input: 5, output: 1 } } }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }], usage: { input: 5, output: 3 } } }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const done = events.find((e) => e.type === 'done');
    expect(done!.data).toMatchObject({ result: 'final answer', status: 'completed' });
    expect(done!.data).not.toHaveProperty('silentStop');

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    expect(ctx.finalAssistantText).toBe('');
    const events2 = makeQueue();
    translatePiEvent(ev({ type: 'agent_settled' }), events2.queue, ctx);
    const done2 = events2.events.find((e) => e.type === 'done');
    expect((done2!.data as { result?: unknown }).result).toBe('');
    expect(done2!.data).toMatchObject({ silentStop: true });
  });

  it.each([
    ['resumed', true, undefined],
    ['already-active', true, undefined],
    ['queued', true, undefined],
    ['queued', false, true],
    ['unknown', true, true],
  ])('settles a worker send with wake kind %s and ok=%s', (wakeKind, ok, expectedSilentStop) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const tool = { toolCallId: 'dispatch', toolName: 'cindy_mcp_call_tool' };
    const args = { server: 'cindy_orca', tool: 'send_to_worker', args: { target_session_id: 'worker', message: 'work' } };
    const result = { content: [{ type: 'text', text: JSON.stringify({ ok, wake_kind: wakeKind }) }] };
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_start', ...tool, args }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_end', ...tool, result, isError: false }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const done = events.find((event) => event.type === 'done');
    expect(done?.data).toMatchObject({ status: 'completed', result: '' });
    expect((done?.data as { silentStop?: boolean }).silentStop).toBe(expectedSilentStop);
    const next = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), next.queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_end', ...tool, result }), next.queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), next.queue, ctx);
    expect(next.events.find((event) => event.type === 'done')?.data).toMatchObject({ silentStop: true });
  });

  it.each([
    ['with plain args', { name: 'send_to_worker', args: { target_session_id: 'worker', message: 'work' } }, 'resumed', true, undefined],
    ['with omitted args', { name: 'send_to_worker' }, 'already-active', true, undefined],
    ['with null-proto envelope and args', Object.assign(Object.create(null), { name: 'send_to_worker', args: Object.assign(Object.create(null), { target_session_id: 'worker' }) }), 'queued', true, undefined],
    ['when receipt is not ok', { name: 'send_to_worker', args: { target_session_id: 'worker' } }, 'queued', false, true],
    ['when wake kind is unknown', { name: 'send_to_worker', args: { target_session_id: 'worker' } }, 'unknown', true, true],
  ])('tracks progressive cindy_orca call_tool send_to_worker dispatches (%s)', (_label, envelope, wakeKind, ok, expectedSilentStop) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const tool = { toolCallId: 'dispatch-call-tool', toolName: 'cindy_mcp_call_tool' };
    const args = { server: 'cindy_orca', tool: 'call_tool', args: envelope };
    const result = { content: [{ type: 'text', text: JSON.stringify({ ok, wake_kind: wakeKind }) }] };
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_start', ...tool, args }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_end', ...tool, result, isError: false }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    const done = events.find((event) => event.type === 'done');
    expect(done?.data).toMatchObject({ status: 'completed', result: '' });
    expect((done?.data as { silentStop?: boolean }).silentStop).toBe(expectedSilentStop);
  });

  it.each([
    ['missing envelope', { server: 'cindy_orca', tool: 'call_tool' }],
    ['null envelope', { server: 'cindy_orca', tool: 'call_tool', args: null }],
    ['array envelope', { server: 'cindy_orca', tool: 'call_tool', args: [] }],
    ['non-plain envelope instance', { server: 'cindy_orca', tool: 'call_tool', args: Object.assign(new (class Envelope {})(), { name: 'send_to_worker', args: {} }) }],
    ['extra envelope key', { server: 'cindy_orca', tool: 'call_tool', args: { name: 'send_to_worker', args: {}, extra: 1 } }],
    ['null inner args', { server: 'cindy_orca', tool: 'call_tool', args: { name: 'send_to_worker', args: null } }],
    ['array inner args', { server: 'cindy_orca', tool: 'call_tool', args: { name: 'send_to_worker', args: [] } }],
    ['non-plain inner args', { server: 'cindy_orca', tool: 'call_tool', args: { name: 'send_to_worker', args: new Date() } }],
    ['padded inner tool name', { server: 'cindy_orca', tool: 'call_tool', args: { name: ' send_to_worker', args: {} } }],
    ['other orca inner tool', { server: 'cindy_orca', tool: 'call_tool', args: { name: 'create_worker', args: {} } }],
    ['other MCP server', { server: 'other_server', tool: 'call_tool', args: { name: 'send_to_worker', args: {} } }],
  ])('ignores malformed or non-matching cindy_orca call_tool envelopes (%s)', (_label, args) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const tool = { toolCallId: 'dispatch-bad', toolName: 'cindy_mcp_call_tool' };
    const result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, wake_kind: 'resumed' }) }] };
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_start', ...tool, args }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_end', ...tool, result, isError: false }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(events.find((event) => event.type === 'done')?.data).toMatchObject({
      status: 'completed',
      result: '',
      silentStop: true,
    });
  });

  it.each([
    ['empty', []],
    ['thinking-only', [{ type: 'thinking', thinking: 'Considering the result' }]],
  ])('does not let earlier progress hide a final %s response', (_name, content) => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'text', text: 'I will inspect the files.' }, { type: 'toolCall', id: 't1', name: 'read', arguments: {} }],
      usage: { input: 10, output: 2 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: {} }), queue, ctx);
    translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: { content: [{ type: 'text', text: 'file contents' }] }, isError: false }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'stop', content, usage: { input: 20, output: 0 },
    } }), queue, ctx);
    translatePiEvent(ev({ type: 'agent_end' }), queue, ctx);
    expect(events.filter((event) => event.type === 'done')).toHaveLength(0);
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(events.find((event) => event.type === 'done')?.data).toMatchObject({
      result: '', status: 'completed', silentStop: true,
      usage: { inputTokens: 30, outputTokens: 2 },
    });
    expect(events.filter((event) => event.type === 'text').some((event) =>
      (event.data as { text?: string }).text === 'I will inspect the files.')).toBe(true);
    expect(events.filter((event) => event.type === 'tool_use')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    disposePiTranslateContext(ctx);
  });

  it('resets turn usage counters on the next agent_start', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue } = makeQueue();
    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    translatePiEvent(
      ev({ type: 'message_end', message: { role: 'assistant', content: [], usage: { input: 50, output: 10 } } }),
      queue,
      ctx,
    );
    translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
    expect(ctx.turnInput).toBe(50);

    translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
    expect(ctx.turnInput).toBe(0);
    expect(ctx.turnOutput).toBe(0);
    expect(ctx.turnCacheRead).toBe(0);
    expect(ctx.turnCacheWrite).toBe(0);
  });

  it('keeps thinking identities distinct across runtime restarts and stable within each block', () => {
    const blockIds: string[] = [];
    for (let runtime = 0; runtime < 2; runtime++) {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      for (let turn = 0; turn < 2; turn++) {
        translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
        translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
        const offset = events.length;
        for (const type of ['thinking_start', 'thinking_delta', 'thinking_end']) {
          translatePiEvent(ev({
            type: 'message_update',
            assistantMessageEvent: { type, contentIndex: 0, delta: 'reasoning', content: 'reasoning' },
          }), queue, ctx);
        }
        const thinking = events.slice(offset).filter((event) => event.type === 'thinking');
        const data = thinking.map((event) => event.data as { stage: string; blockId: string });
        expect(data.map((item) => item.stage)).toEqual(['start', 'delta', 'final']);
        expect(new Set(data.map((item) => item.blockId)).size).toBe(1);
        blockIds.push(data[0]!.blockId);
        translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      }
      disposePiTranslateContext(ctx);
    }
    expect(new Set(blockIds).size).toBe(4);
    expect(blockIds).not.toContain('pi-think-1');
  });

  it('preserves pi redacted thinking as a structured redacted event', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_start',
          contentIndex: 0,
          partial: {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: '', redacted: true }],
          },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_delta',
          contentIndex: 0,
          delta: '[Reasoning redacted]',
          partial: {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: '[Reasoning redacted]', redacted: true }],
          },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_end',
          contentIndex: 0,
          content: '[Reasoning redacted]',
          partial: {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: '[Reasoning redacted]', redacted: true }],
          },
        },
      }),
      queue,
      ctx,
    );

    expect(events.filter((e) => e.type === 'thinking')).toEqual([{
      type: 'thinking',
      data: { stage: 'redacted', blockId: `${ctx.thinkingIdPrefix}-1` },
      source: 'pi',
    }]);
    disposePiTranslateContext(ctx);
  });

  it('cleans up a visible placeholder when redaction is only known at thinking_end', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_start',
          contentIndex: 0,
          partial: {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: '' }],
          },
        },
      }),
      queue,
      ctx,
    );
    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_end',
          contentIndex: 0,
          content: '[Reasoning redacted]',
        },
      }),
      queue,
      ctx,
    );

    expect(events).toEqual([
      expect.objectContaining({
        type: 'thinking',
        data: expect.objectContaining({ stage: 'start', blockId: `${ctx.thinkingIdPrefix}-1` }),
      }),
      {
        type: 'thinking',
        data: { stage: 'redacted', blockId: `${ctx.thinkingIdPrefix}-1` },
        source: 'pi',
      },
    ]);
  });

  it('keeps interleaved text and multiple redacted blocks in one assistant message hidden', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const firstPartialContent = [
      { type: 'text', text: 'first section' },
      { type: 'thinking', thinking: '[Reasoning redacted]', redacted: true },
    ];
    const secondPartialContent = [
      ...firstPartialContent,
      { type: 'text', text: 'second section' },
      { type: 'thinking', thinking: '[Reasoning redacted]', redacted: true },
    ];

    translatePiEvent(ev({ type: 'message_start' }), queue, ctx);
    translatePiEvent(ev({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'first section' },
    }), queue, ctx);
    for (const [contentIndex, content] of [
      [1, firstPartialContent],
      [3, secondPartialContent],
    ] as const) {
      translatePiEvent(ev({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_start',
          contentIndex,
          partial: { role: 'assistant', content },
        },
      }), queue, ctx);
      translatePiEvent(ev({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_end',
          contentIndex,
          content: '[Reasoning redacted]',
          partial: { role: 'assistant', content },
        },
      }), queue, ctx);
      if (contentIndex === 1) {
        translatePiEvent(ev({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 2, delta: 'second section' },
        }), queue, ctx);
      }
    }
    translatePiEvent(ev({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: secondPartialContent,
        model: 'xai/grok-4.5',
        stopReason: 'stop',
      },
    }), queue, ctx);

    expect(events.filter((event) => event.type === 'thinking')).toEqual([
      {
        type: 'thinking',
        data: { stage: 'redacted', blockId: `${ctx.thinkingIdPrefix}-1` },
        source: 'pi',
      },
      {
        type: 'thinking',
        data: { stage: 'redacted', blockId: `${ctx.thinkingIdPrefix}-2` },
        source: 'pi',
      },
    ]);
    expect(events.filter((event) => event.type === 'text')).toEqual([
      { type: 'text', data: { text: 'first section', isFinal: false }, source: 'pi' },
      { type: 'text', data: { text: 'second section', isFinal: false }, source: 'pi' },
      expect.objectContaining({
        type: 'text',
        data: { text: 'first section\n\nsecond section', isFinal: true, isFullText: true },
      }),
    ]);
  });

  it('keeps ordinary pi thinking_end as visible final thinking', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_end',
          contentIndex: 0,
          content: 'visible reasoning',
          partial: {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 'visible reasoning' }],
          },
        },
      }),
      queue,
      ctx,
    );

    expect(events.at(-1)).toEqual({
      type: 'thinking',
      data: expect.objectContaining({
        stage: 'final',
        blockId: `${ctx.thinkingIdPrefix}-1`,
        text: 'visible reasoning',
      }),
      source: 'pi',
    });
  });

  it('accepts the thinking-level status notification without warning', () => {
    const warn = vi.fn();
    const logger: Logger = { ...noopLogger, warn };
    const ctx = createPiTranslateContext(logger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({ type: 'thinking_level_changed', thinkingLevel: 'high' }),
      queue,
      ctx,
    );

    expect(events).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('ignores Pi 1.9.1 entry_appended and session_info_changed events without warning or disturbing active turn state', () => {
    const warn = vi.fn();
    const logger: Logger = { ...noopLogger, warn };
    const ctx = createPiTranslateContext(logger);
    const { queue, events } = makeQueue();

    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'turn_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      translatePiEvent(
        ev({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hello' } }),
        queue,
        ctx,
      );

      const eventCountBefore = events.length;
      const generationBefore = ctx.turnGeneration;
      const replyPhaseBefore = ctx.replyPhase;

      translatePiEvent(
        ev({
          type: 'entry_appended',
          entry: {
            type: 'custom',
            id: 'e1',
            parentId: null,
            timestamp: '2026-12-12T08:18:00.000Z',
            customType: 'cindy-subagent-delivery',
            data: { runId: 'run-1', state: 'pending' },
          },
        }),
        queue,
        ctx,
      );
      translatePiEvent(ev({ type: 'session_info_changed', name: 'Renamed session' }), queue, ctx);
      translatePiEvent(ev({ type: 'session_info_changed', name: undefined }), queue, ctx);

      expect(events).toHaveLength(eventCountBefore);
      expect(warn).not.toHaveBeenCalled();
      expect(ctx.isStreaming).toBe(true);
      expect(ctx.turnSettled).toBe(false);
      expect(ctx.turnGeneration).toBe(generationBefore);
      expect(ctx.replyPhase).toBe(replyPhaseBefore);

      translatePiEvent(
        ev({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }], stopReason: 'stop' },
        }),
        queue,
        ctx,
      );
      translatePiEvent(ev({ type: 'turn_end' }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_end', messages: [], willRetry: false }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled', aborted: false }), queue, ctx);

      const settledEventCount = events.length;
      translatePiEvent(
        ev({
          type: 'entry_appended',
          entry: {
            type: 'custom',
            id: 'e2',
            parentId: 'e1',
            timestamp: '2026-12-12T08:19:00.000Z',
            customType: 'cindy-native-subagent-call',
            data: { toolCallId: 'call-1' },
          },
        }),
        queue,
        ctx,
      );
      translatePiEvent(ev({ type: 'session_info_changed', name: 'Idle rename' }), queue, ctx);

      expect(events).toHaveLength(settledEventCount);
      expect(warn).not.toHaveBeenCalled();
      expect(events.find((event) => event.type === 'done')).toMatchObject({
        type: 'done',
        data: expect.objectContaining({
          type: 'pi/agent_settled',
          status: 'completed',
          result: 'hello',
        }),
      });
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('keeps warning when an unknown Pi RPC event type is dropped', () => {
    const warn = vi.fn();
    const logger: Logger = { ...noopLogger, warn };
    const ctx = createPiTranslateContext(logger);
    const { queue, events } = makeQueue();

    translatePiEvent(
      ev({ type: 'future_unhandled_pi_event', payload: { ok: true } }),
      queue,
      ctx,
    );

    expect(events).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('pi translator: unhandled event dropped', {
      type: 'future_unhandled_pi_event',
    });
  });

  describe('delegated (subagent) usage accounting', () => {
    const progressEvent = (taskId: string, usage: Record<string, number>, extra: Record<string, unknown> = {}) =>
      ev({
        type: 'tool_execution_update',
        toolCallId: taskId,
        partialResult: {
          details: { __cindySubagent: 1, taskId, status: 'running', usage, ...extra },
        },
      });

    it('folds subagent usage into the turn totals and done.data.usage', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);

      translatePiEvent(
        progressEvent('sa-1', { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, cost: 0.01 }),
        queue,
        ctx,
      );
      expect(ctx.turnInput).toBe(100);
      expect(ctx.turnOutput).toBe(20);
      expect(ctx.turnCacheRead).toBe(5);
      expect(ctx.turnCacheWrite).toBe(2);
      expect(ctx.turnTokens).toBe(120);
      expect(ctx.costUsd).toBeCloseTo(0.01, 10);
      expect(events.some((e) => e.type === 'agent_task_update')).toBe(true);

      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const done = events.find((e) => e.type === 'done');
      expect((done?.data as { usage?: unknown }).usage).toMatchObject({
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 5,
        cacheCreationTokens: 2,
      });
      expect(
        (done?.data as { usage?: { turnDurationMs?: unknown } }).usage?.turnDurationMs,
      ).toEqual(expect.any(Number));
      expect((done?.data as { usage?: Record<string, unknown> }).usage).not.toHaveProperty(
        'durationMs',
      );
    });

    it('omits parent-only timing after delegated output joins the turn', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(
        ev({
          type: 'message_end',
          message: { role: 'assistant', content: [], usage: { output: 10 }, duration: 1_000 },
        }),
        queue,
        ctx,
      );
      translatePiEvent(progressEvent('sa-1', { input: 100, output: 20 }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

      const usage = (events.find((e) => e.type === 'done')!.data as { usage: Record<string, unknown> }).usage;
      expect(usage.outputTokens).toBe(30);
      expect(usage).not.toHaveProperty('durationMs');
    });

    it('only counts the increment — progress frames report cumulative totals', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);

      translatePiEvent(progressEvent('sa-1', { input: 100, output: 10, cost: 0.01 }), queue, ctx);
      translatePiEvent(progressEvent('sa-1', { input: 250, output: 40, cost: 0.03 }), queue, ctx);
      translatePiEvent(progressEvent('sa-1', { input: 250, output: 40, cost: 0.03 }), queue, ctx);

      expect(ctx.turnInput).toBe(250);
      expect(ctx.turnOutput).toBe(40);
      expect(ctx.turnTokens).toBe(290);
      expect(ctx.costUsd).toBeCloseTo(0.03, 10);
    });

    it('deduplicates child request segments across cumulative progress frames', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      const segments = [
        {
          id: 'child-a:1',
          model: 'gpt-5.5',
          input: 100,
          output: 10,
          cacheRead: 5,
          cacheWrite: 0,
          cost: 0.01,
        },
        {
          id: 'child-a:2',
          model: 'gpt-5.5',
          input: 200,
          output: 20,
          cacheRead: 15,
          cacheWrite: 0,
          cost: 0.02,
        },
      ];
      translatePiEvent(
        progressEvent(
          'sa-1',
          { input: 300, output: 30, cacheRead: 20, cost: 0.03 },
          { usageSegments: segments },
        ),
        queue,
        ctx,
      );
      translatePiEvent(
        progressEvent(
          'sa-1',
          { input: 300, output: 30, cacheRead: 20, cost: 0.03 },
          { usageSegments: segments },
        ),
        queue,
        ctx,
      );
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

      expect(ctx.turnInput).toBe(300);
      expect(ctx.turnOutput).toBe(30);
      expect(ctx.costUsd).toBeCloseTo(0.03, 10);
      const usage = (
        events.find((event) => event.type === 'done')!.data as { usage: Record<string, unknown> }
      ).usage;
      expect(usage.segmentsComplete).toBe(true);
      expect(usage.segments).toHaveLength(2);
      const rows = usage.segments as Record<symbol, unknown>[];
      expect(rows.map(row => row[MODEL_SUBAGENT_USAGE])).toEqual(Array(2).fill({
        childId: JSON.stringify(['sa-1', 'child-a']), includedInTurnTotal: true,
      }));
      expect(ctx.usageReceipts).toHaveLength(2);
      expect(ctx.usageReceipts.every(row => !(MODEL_SUBAGENT_USAGE in row))).toBe(true);
    });

    it('falls back to token-only accounting when child segments do not cover the cumulative total', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(
        progressEvent(
          'sa-1',
          { input: 300, output: 30, cacheRead: 20, cost: 0.03 },
          {
            usageSegments: [
              { id: 'r1', model: 'gpt-5.5', input: 100, output: 10, cacheRead: 5, cost: 0.01 },
            ],
          },
        ),
        queue,
        ctx,
      );
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

      expect(ctx.turnInput).toBe(300);
      expect(ctx.turnOutput).toBe(30);
      const usage = (
        events.find((event) => event.type === 'done')!.data as { usage: Record<string, unknown> }
      ).usage;
      expect(usage.segmentsComplete).toBe(false);
      expect(usage.segments).toEqual([]);
    });

    it('accumulates parallel delegations independently and never goes negative', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);

      translatePiEvent(progressEvent('sa-1', { input: 100, output: 10, cost: 0.01 }), queue, ctx);
      translatePiEvent(progressEvent('sa-2', { input: 200, output: 30, cost: 0.02 }), queue, ctx);
      translatePiEvent(progressEvent('sa-2', { input: 5, output: 1, cost: 0 }), queue, ctx);
      translatePiEvent(progressEvent('sa-2', { input: 200, output: 30, cost: 0.02 }), queue, ctx);

      expect(ctx.turnInput).toBe(300);
      expect(ctx.turnOutput).toBe(40);
      expect(ctx.costUsd).toBeCloseTo(0.03, 10);
    });

    it.each(['cumulative-first', 'segments-first'] as const)(
      'does not recount child requests when progress changes shape (%s)', (mode) => {
        const ctx = createPiTranslateContext(noopLogger);
        const { queue, events } = makeQueue();
        const usage = { input: 100, output: 10, cacheRead: 5, cacheWrite: 0, cost: 0.01 };
        const usageSegments = [{ id: 'r1', model: 'gpt-5.5', ...usage }];
        translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
        translatePiEvent(progressEvent('child', usage, mode === 'segments-first'
          ? { usage: undefined, usageSegments } : {}), queue, ctx);
        translatePiEvent(progressEvent('child', usage), queue, ctx);
        translatePiEvent(progressEvent('child', usage, { usageSegments }), queue, ctx);
        translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
        const done = events.find(event => event.type === 'done')!;
        expect((done.data as { usage: unknown }).usage).toMatchObject({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 5 });
        expect(ctx.usageReceipts).toHaveLength(1);
      },
    );

    it('does not pollute contextTokens with the subagent context', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(
        ev({
          type: 'message_end',
          message: { role: 'assistant', content: [], usage: { input: 1_000, cacheRead: 500, cacheWrite: 0, output: 5 } },
        }),
        queue,
        ctx,
      );
      const parentContext = ctx.contextTokens;
      expect(parentContext).toBe(1_500);

      translatePiEvent(progressEvent('sa-1', { input: 90_000, output: 9_000 }), queue, ctx);
      expect(ctx.contextTokens).toBe(parentContext);
    });

    it('resets the delegated cumulative bookkeeping at the turn boundary', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(progressEvent('sa-1', { input: 100, output: 10 }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);

      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      expect(ctx.delegatedUsage.size).toBe(0);
      translatePiEvent(progressEvent('sa-1', { input: 100, output: 10 }), queue, ctx);
      expect(ctx.turnInput).toBe(100);
      expect(ctx.turnOutput).toBe(10);
    });

    it('ignores progress frames without usage (card-only updates)', () => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(
        ev({
          type: 'tool_execution_update',
          toolCallId: 'sa-1',
          partialResult: { details: { __cindySubagent: 1, taskId: 'sa-1', status: 'running', toolUses: 3 } },
        }),
        queue,
        ctx,
      );
      expect(ctx.turnInput).toBe(0);
      expect(ctx.turnTokens).toBe(0);
      expect(events.some((e) => e.type === 'agent_task_update')).toBe(true);
      expect(usageSnapshotOf(ctx).tokenUsage).toBe(0);
    });
  });
});

describe('pi translator live token speed', () => {
  const speedOf = (event: AgentEvent | undefined) =>
    (event?.data as { tokenSpeed?: Record<string, unknown> } | undefined)?.tokenSpeed;

  it('counts streamed text, pauses on tools and snaps to real output at the end', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const update = (assistantMessageEvent: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev({ type: 'message_update', assistantMessageEvent }), queue, ctx);
      };
      vi.setSystemTime(1_000);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      update({ type: 'text_start', contentIndex: 0 }, 1_000);
      update({ type: 'text_delta', contentIndex: 0, delta: 'one two three four five six' }, 1_500);
      const live = speedOf(events.filter((e) => e.type === 'status').at(-1));
      expect(live).toMatchObject({ streaming: true, tokens: 6, elapsedMs: 500 });

      update({ type: 'toolcall_start', contentIndex: 1, toolCall: { name: 'bash' } }, 1_600);
      update({ type: 'toolcall_delta', contentIndex: 1, delta: '{"command":"ls -la"}', toolCall: { name: 'bash' } }, 1_700);
      update({ type: 'toolcall_end', contentIndex: 1, toolCall: { name: 'bash' } }, 2_000);
      expect(ctx.tokenSpeed.snapshot(10_000)).toMatchObject({ tokens: 17, elapsedMs: 1_000, streaming: false });
      update({ type: 'text_start', contentIndex: 0 }, 12_000);
      update({ type: 'text_delta', contentIndex: 0, delta: 'seven eight' }, 12_400);

      vi.setSystemTime(12_500);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'one two three four five six' }], stopReason: 'stop',
        usage: { input: 10, output: 30 },
      } }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const final = speedOf(events.filter((e) => e.type === 'status').at(-1));
      expect(final).toMatchObject({ streaming: false, tokens: 30, elapsedMs: 1_500, average: 20, rate: 20 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the retry backoff out of generation time', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const update = (assistantMessageEvent: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev({ type: 'message_update', assistantMessageEvent }), queue, ctx);
      };
      vi.setSystemTime(1_000);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      update({ type: 'text_start', contentIndex: 0 }, 1_000);
      update({ type: 'text_delta', contentIndex: 0, delta: 'one two three four five' }, 1_500);
      vi.setSystemTime(1_500);
      translatePiEvent(ev({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, errorMessage: 'HTTP status 529: overloaded' }), queue, ctx);
      update({ type: 'text_start', contentIndex: 0 }, 11_500);
      update({ type: 'text_delta', contentIndex: 0, delta: 'six seven eight nine ten' }, 12_000);
      vi.setSystemTime(12_000);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      expect(speedOf(events.filter((e) => e.type === 'status').at(-1))).toMatchObject({ tokens: 10, elapsedMs: 1_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['write', 'mcp__custom_tool'])('counts %s arguments, excludes execution and starts each turn fresh', (name) => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      vi.setSystemTime(1_000);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0 } }), queue, ctx);
      vi.setSystemTime(1_500);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: {
        type: 'toolcall_delta', contentIndex: 0, delta: 'a b c',
        partial: { content: [{ type: 'toolCall', name }] },
      } }), queue, ctx);
      expect(speedOf(events.filter((e) => e.type === 'status').at(-1))).toMatchObject({ tokens: 3 });
      vi.setSystemTime(2_000);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', toolCall: { name } } }), queue, ctx);
      vi.setSystemTime(12_000);
      expect(ctx.tokenSpeed.snapshot()?.elapsedMs).toBe(1_000);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      events.length = 0;
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      expect(usageSnapshotOf(ctx).tokenSpeed).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps delegated subagent output out of the parent generation meter', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      vi.setSystemTime(1_000);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } }), queue, ctx);
      vi.setSystemTime(1_500);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: {
        type: 'text_delta', contentIndex: 0, delta: 'one two three four five six',
      } }), queue, ctx);

      vi.setSystemTime(2_000);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: {
        type: 'toolcall_end', toolCall: { name: 'cindy_subagent' },
      } }), queue, ctx);
      translatePiEvent(ev({
        type: 'tool_execution_update',
        toolCallId: 'sa-1',
        partialResult: { details: { __cindySubagent: 1, taskId: 'sa-1', status: 'running',
          usage: { input: 100, output: 900, cacheRead: 0, cacheWrite: 0, cost: 0 } } },
      }), queue, ctx);
      vi.setSystemTime(12_000);
      expect(ctx.turnOutput).toBe(900);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 6, elapsedMs: 1_000 });

      vi.setSystemTime(12_500);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'one two three four five six' }],
        stopReason: 'stop', usage: { input: 10, output: 4 },
      } }), queue, ctx);
      expect(ctx.turnOutput).toBe(904);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 4 });
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      expect(ctx.tokenSpeed.snapshot()?.tokens).toBe(4);
      const done = events.find((event) => event.type === 'done');
      const usage = (done?.data as { usage?: { durationMs?: number; generationTrace?: { requests: number } } })?.usage;
      expect(usage?.durationMs).toBeUndefined();
      expect(usage?.generationTrace).toMatchObject({ requests: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts streamed thinking for what the last reply showed it to stand for', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      const send = (event: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev(event), queue, ctx);
      };
      const update = (assistantMessageEvent: Record<string, unknown>, at: number) =>
        send({ type: 'message_update', assistantMessageEvent }, at);
      const think = (from: number) => {
        send({ type: 'message_start', message: { role: 'assistant' } }, from);
        update({ type: 'thinking_start', contentIndex: 0 }, from);
        update({ type: 'thinking_delta', contentIndex: 0, delta: 'w '.repeat(50) }, from + 500);
        update({ type: 'thinking_delta', contentIndex: 0, delta: 'w '.repeat(50) }, from + 1_000);
      };
      send({ type: 'agent_start' }, 1_000);
      think(1_000);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 100 });
      send({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: 'toolUse', usage: { input: 10, output: 400, reasoning: 400 },
      } }, 2_000);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 400 });
      think(5_000);
      expect(ctx.tokenSpeed.snapshot()!.tokens).toBeGreaterThan(400 + 150);
      disposePiTranslateContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times a reply from its first byte and gives reasoning that never streamed the wait it took', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      const send = (event: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev(event), queue, ctx);
      };
      const text = (words: number, at: number) => send({ type: 'message_update', assistantMessageEvent: {
        type: 'text_delta', contentIndex: 0, delta: 'w '.repeat(words),
      } }, at);
      send({ type: 'agent_start' }, 1_000);
      send({ type: 'message_start', message: { role: 'assistant', timestamp: 1_000 } }, 1_000);
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } }, 6_000);
      text(100, 7_000);
      text(100, 8_000);
      send({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: 'toolUse', timestamp: 1_000, usage: { input: 10, output: 200 },
      } }, 8_000);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 200, elapsedMs: 2_000, average: 100 });
      send({ type: 'message_start', message: { role: 'assistant', timestamp: 10_000 } }, 10_000);
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } }, 30_000);
      text(100, 31_000);
      text(100, 32_000);
      send({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: 'stop', timestamp: 10_000,
        usage: { input: 10, output: 2_200, reasoning: 2_000 },
      } }, 32_000);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 2_400, elapsedMs: 24_000, average: 100 });
      disposePiTranslateContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the streamed estimate when message_end explicitly reports zero output', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      const send = (event: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev(event), queue, ctx);
      };
      send({ type: 'agent_start' }, 1_000);
      send({ type: 'message_start', message: { role: 'assistant' } }, 1_000);
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } }, 1_000);
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'one two three four five six' } }, 1_500);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 6 });
      send({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: 'error', errorMessage: 'HTTP status 500', usage: { input: 10, output: 0 },
      } }, 2_000);
      expect(ctx.tokenSpeed.snapshot()).toBeUndefined();
      send({ type: 'agent_settled' }, 2_500);
      expect(ctx.tokenSpeed.snapshot()).toBeUndefined();
      disposePiTranslateContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the streamed estimate when message_end reports no output usage', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      vi.setSystemTime(1_000);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } }), queue, ctx);
      vi.setSystemTime(1_500);
      translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: {
        type: 'text_delta', contentIndex: 0, delta: 'one two three four five six',
      } }), queue, ctx);
      expect(ctx.tokenSpeed.snapshot()!.tokens).toBe(6);

      vi.setSystemTime(2_000);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'one two three four five six' }],
        stopReason: 'error', errorMessage: 'HTTP status 500',
      } }), queue, ctx);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 6, streaming: false });

      vi.setSystemTime(2_500);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'one two three four five six' }],
        stopReason: 'stop', usage: { input: 10 },
      } }), queue, ctx);
      expect(ctx.tokenSpeed.snapshot()!.tokens).toBe(6);
      disposePiTranslateContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the late streamed estimate when a later call ends without output usage', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      const update = (assistantMessageEvent: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev({ type: 'message_update', assistantMessageEvent }), queue, ctx);
      };

      vi.setSystemTime(1_000);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      update({ type: 'text_start', contentIndex: 0 }, 1_000);
      update({ type: 'text_delta', contentIndex: 0, delta: 'one two three four five six' }, 1_500);
      vi.setSystemTime(2_000);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'one two three four five six' }],
        stopReason: 'stop', usage: { input: 10, output: 4 },
      } }), queue, ctx);
      expect(ctx.turnMainOutput).toBe(4);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 4 });
      expect(ctx.turnMainOutputUsageComplete).toBe(true);

      vi.setSystemTime(3_000);
      translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'ls' } }), queue, ctx);
      vi.setSystemTime(8_000);
      translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 'bash-1', result: 'ok', isError: false }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      update({ type: 'text_start', contentIndex: 0 }, 8_000);
      update({ type: 'text_delta', contentIndex: 0, delta: 'seven eight nine ten five six' }, 8_500);
      expect(ctx.tokenSpeed.snapshot()!.tokens).toBe(10);
      vi.setSystemTime(9_000);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'seven eight nine ten five six' }],
        stopReason: 'error', errorMessage: 'HTTP status 500',
      } }), queue, ctx);
      expect(ctx.turnMainOutputUsageComplete).toBe(false);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 10, streaming: false });

      vi.setSystemTime(9_500);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const settled = ctx.tokenSpeed.snapshot()!;
      expect(settled.tokens).toBe(10);
      expect(settled.elapsedMs).toBe(2_000);
      expect(settled.average).toBe(5);
      disposePiTranslateContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('carries estimates from usage-less calls across a later successful calibration', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      const update = (assistantMessageEvent: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev({ type: 'message_update', assistantMessageEvent }), queue, ctx);
      };

      vi.setSystemTime(1_000);
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      update({ type: 'text_start', contentIndex: 0 }, 1_000);
      update({ type: 'text_delta', contentIndex: 0, delta: 'one two three four five six' }, 1_500);
      vi.setSystemTime(2_000);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'one two three four five six' }],
        stopReason: 'stop', usage: { input: 10, output: 4 },
      } }), queue, ctx);
      expect(ctx.turnMainOutput).toBe(4);
      expect(ctx.unreportedEstimatedOutput).toBe(0);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 4 });

      vi.setSystemTime(3_000);
      translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'ls' } }), queue, ctx);
      vi.setSystemTime(8_000);
      translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 'bash-1', result: 'ok', isError: false }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      update({ type: 'text_start', contentIndex: 0 }, 8_000);
      update({ type: 'text_delta', contentIndex: 0, delta: 'seven eight nine ten five six' }, 8_500);
      expect(ctx.tokenSpeed.snapshot()!.tokens).toBe(10);
      vi.setSystemTime(9_000);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'seven eight nine ten five six' }],
        stopReason: 'error', errorMessage: 'HTTP status 500',
      } }), queue, ctx);
      expect(ctx.turnMainOutput).toBe(4);
      expect(ctx.unreportedEstimatedOutput).toBe(6);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 10, streaming: false });

      vi.setSystemTime(9_500);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      update({ type: 'text_start', contentIndex: 0 }, 9_500);
      update({ type: 'text_delta', contentIndex: 0, delta: 'a b c d e f g h' }, 9_800);
      vi.setSystemTime(10_000);
      translatePiEvent(ev({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'a b c d e f g h' }],
        stopReason: 'stop', usage: { input: 12, output: 8 },
      } }), queue, ctx);
      expect(ctx.turnMainOutput).toBe(12);
      expect(ctx.unreportedEstimatedOutput).toBe(6);
      expect(ctx.tokenSpeed.snapshot()).toMatchObject({ tokens: 18, streaming: false });

      vi.setSystemTime(10_500);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const settled = ctx.tokenSpeed.snapshot()!;
      expect(settled.tokens).toBe(18);
      expect(settled.elapsedMs).toBe(2_500);
      expect(settled.average).toBeCloseTo(18_000 / 2_500, 6);
      expect(settled.measurement?.average).toBeNull();
      expect(settled.rate).toBe(settled.average);
      disposePiTranslateContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes live thinking rate within 2.5s, resets stale rate on new request, and excludes TTFT from done.usage.durationMs', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const send = (event: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev(event), queue, ctx);
      };
      const update = (assistantMessageEvent: Record<string, unknown>, at: number) =>
        send({ type: 'message_update', assistantMessageEvent }, at);

      send({ type: 'agent_start' }, 1_000);
      send({ type: 'message_start', message: { role: 'assistant', timestamp: 1_000 } }, 1_000);
      update({ type: 'thinking_start', contentIndex: 0 }, 6_000);
      for (let t = 6_250; t <= 8_500; t += 250) {
        update({ type: 'thinking_delta', contentIndex: 0, delta: 'a '.repeat(25) }, t);
      }
      const thinkingSnap = ctx.tokenSpeed.snapshot(8_500);
      expect(thinkingSnap?.streaming).toBe(true);
      expect(thinkingSnap?.rate).toBeGreaterThan(80);

      send({ type: 'message_end', message: {
        role: 'assistant', content: [], stopReason: 'toolUse', timestamp: 1_000,
        usage: { input: 10, output: 250, reasoning: 250 },
      } }, 8_500);

      send({ type: 'message_start', message: { role: 'assistant', timestamp: 15_000 } }, 15_000);
      update({ type: 'text_start', contentIndex: 0 }, 15_000);
      update({ type: 'text_delta', contentIndex: 0, delta: 'hello world' }, 15_100);
      expect(ctx.tokenSpeed.snapshot(15_100)?.rate).toBe(0);

      update({ type: 'text_delta', contentIndex: 0, delta: 'foo bar' }, 16_000);
      send({ type: 'message_end', message: {
        role: 'assistant', content: [{ type: 'text', text: 'hello world foo bar' }], stopReason: 'stop',
        timestamp: 15_000, usage: { input: 10, output: 100 },
      } }, 16_000);
      send({ type: 'agent_settled' }, 16_000);

      const done = events.find((e) => e.type === 'done')!;
      const usage = (done.data as { usage: Record<string, unknown> }).usage;
      const calibratedMs = Math.round(ctx.tokenSpeed.snapshot(16_000)!.elapsedMs);
      expect(usage.durationMs).toBe(calibratedMs);
      expect(usage.durationMs).toBeLessThan(5_000);
      disposePiTranslateContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains summary window sampling for Claude/summary models in Pi and switches back for verbatim models', () => {
    vi.useFakeTimers();
    try {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue } = makeQueue();
      const send = (event: Record<string, unknown>, at: number) => {
        vi.setSystemTime(at);
        translatePiEvent(ev(event), queue, ctx);
      };
      const update = (assistantMessageEvent: Record<string, unknown>, at: number) =>
        send({ type: 'message_update', assistantMessageEvent }, at);

      send({ type: 'agent_start' }, 1_000);
      send({ type: 'message_start', message: { role: 'assistant', model: 'anthropic/claude-sonnet-4-5', timestamp: 1_000 } }, 1_000);
      update({ type: 'thinking_start', contentIndex: 0 }, 1_000);
      update({ type: 'thinking_delta', contentIndex: 0, delta: 'w '.repeat(10) }, 1_050);
      update({ type: 'thinking_delta', contentIndex: 0, delta: 'w '.repeat(90) }, 1_950);
      update({ type: 'thinking_delta', contentIndex: 0, delta: 'w '.repeat(200) }, 8_950);
      update({ type: 'thinking_delta', contentIndex: 0, delta: 'w '.repeat(200) }, 15_950);
      const summarySnap = ctx.tokenSpeed.snapshot(15_950);
      expect(summarySnap?.rate).toBeGreaterThan(25);
      expect(summarySnap?.rate).toBeLessThan(35);
      expect(summarySnap?.measurement?.latest).toBeNull();

      send({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop', timestamp: 1_000, usage: { input: 10, output: 500 } } }, 16_000);
      send({ type: 'agent_settled' }, 16_000);

      send({ type: 'agent_start' }, 20_000);
      send({ type: 'message_start', message: { role: 'assistant', model: 'google/gemini-3.8-flash', timestamp: 20_000 } }, 20_000);
      update({ type: 'thinking_start', contentIndex: 0 }, 20_000);
      for (let t = 20_250; t <= 22_500; t += 250) {
        update({ type: 'thinking_delta', contentIndex: 0, delta: 'a '.repeat(25) }, t);
      }
      const verbatimSnap = ctx.tokenSpeed.snapshot(22_500);
      expect(verbatimSnap?.streaming).toBe(true);
      expect(verbatimSnap?.rate).toBeGreaterThan(80);
      expect(verbatimSnap?.measurement?.latest?.kind).toBe('stream');
      disposePiTranslateContext(ctx);
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each(['none', 'thinking', 'tool'])('reports a route receipt and blocks recovery after %s output', (kind) => {
  const ctx = createPiTranslateContext(noopLogger);
  const { queue, events } = makeQueue();
  const receipt = { providerId: 'connection-a', modelId: 'public', wireModelId: 'wire', routeKey: 'a'.repeat(64), applied: false };
  ctx.getCacheCompatibility = () => receipt;
  translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
  if (kind === 'thinking') translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'working' } }), queue, ctx);
  if (kind === 'tool') translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'one', toolName: 'bash', args: { command: 'true' } }), queue, ctx);
  translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400: {"message":"Unsupported parameter(s): prompt_cache_key"}' } }), queue, ctx);
  translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
  expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
    reason: 'unsupported-request-option', piCacheCompatibility: receipt, piCacheRecoverySafe: kind === 'none',
  });
  disposePiTranslateContext(ctx);
});

it('retains tool image bytes and a video resource alongside text', () => {
  const ctx = createPiTranslateContext(noopLogger);
  const { queue, events } = makeQueue();
  translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 'media', result: {
    content: [{ type: 'text', text: 'preview' },
      { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
      { type: 'resource_link', mimeType: 'video/mp4', uri: 'https://example.com/clip.mp4' }],
  } }), queue, ctx);
  expect(events.find(e => e.type === 'tool_result_full')?.data).toMatchObject({
    toolUseId: 'media', fullText: 'preview\n[image]', processMedia: [
      { kind: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
      { kind: 'video', url: 'https://example.com/clip.mp4' },
    ],
  });
  disposePiTranslateContext(ctx);
});

it('projects native cache recovery ownership onto the terminal error', () => {
  const ctx = createPiTranslateContext(noopLogger);
  const { queue, events } = makeQueue();
  translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
  translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error',
    errorMessage: '400: {"message":"Unsupported parameter(s): prompt_cache_key"}', cindyCacheRecoveryHandled: true } }), queue, ctx);
  translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
  expect(events.filter(event => event.type === 'error')).toHaveLength(1);
  expect(events.find(event => event.type === 'error')?.data).toMatchObject({ piCacheRecoveryHandled: true, isTerminal: true });
  disposePiTranslateContext(ctx);
});

describe('#10651 DSML output', () => {
  const command = `echo '===中文开始==='; printf '%s\\n' "nested 'quotes'" | cat; echo '===中文结束==='`;
  const markup = (bar: string) => `<${bar}DSML${bar} calls><${bar}DSML${bar} invoke name="ssh"><${bar}DSML${bar} parameter name="args" string="true">${command}</${bar}DSML${bar} parameter></${bar}DSML${bar} invoke></${bar}DSML${bar} calls>`;
  function emitMessage(ctx: ReturnType<typeof createPiTranslateContext>, queue: AsyncQueue<AgentEvent>, text: string, calls: unknown[] = [], reason = 'stop') {
    translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } }), queue, ctx);
    translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', stopReason: reason,
      content: [{ type: 'text', text }, ...calls], usage: { input: 10, output: 5, cacheRead: 8 } } }), queue, ctx);
  }
  it.each(['structured', 'code', 'quote', 'incomplete', 'stop', 'length', 'error', 'retry', 'previous-call', 'other-session', 'thinking', 'thinking-final', 'thinking-and-text', 'list-code', 'batch-shortfall'])(
    'preserves the output/terminal boundary for %s', mode => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      const raw = markup('|');
      const call = { type: 'toolCall', id: 'ssh-1', name: 'ssh', arguments: { args: command } };
      try {
        translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
        if (mode === 'other-session') {
          const other = createPiTranslateContext(noopLogger);
          try { emitMessage(other, makeQueue().queue, raw, [call]); } finally { disposePiTranslateContext(other); }
        }
        if (mode === 'previous-call') {
          emitMessage(ctx, queue, raw, [call]);
          translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'ssh-1', toolName: 'ssh', args: { args: command } }), queue, ctx);
          translatePiEvent(ev({ type: 'tool_execution_end', toolCallId: 'ssh-1', toolName: 'ssh', result: { content: [{ type: 'text', text: 'ok' }] } }), queue, ctx);
        }
        if (mode === 'retry') {
          translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
          translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: raw } }), queue, ctx);
          translatePiEvent(ev({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, errorMessage: 'HTTP status 529: overloaded' }), queue, ctx);
          expect(events.filter(e => e.type === 'text').map(e => (e.data as { text: string }).text).join('')).toBe(raw);
        }
        if (mode === 'stop') markPiHostAbortRequested(ctx);
        const literal = mode === 'list-code' ? '- ~~~xml\n  ' + raw + '\n  ~~~' : mode === 'code' ? '```xml\n' + raw + '\n```' : mode === 'quote' ? '> ' + raw : mode === 'incomplete' ? raw.slice(0, -10) : raw;
        if (mode.startsWith('thinking')) {
          translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
          if (mode !== 'thinking-final') translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: raw } }), queue, ctx);
          translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: raw } }), queue, ctx);
          translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: raw }, { type: 'text', text: mode === 'thinking-and-text' ? raw : 'answer' }] } }), queue, ctx);
        } else {
          const duplicate = raw.replace('</|DSML| calls>', raw.slice('<|DSML| calls>'.length, -'</|DSML| calls>'.length) + '</|DSML| calls>');
          emitMessage(ctx, queue, mode === 'batch-shortfall' ? duplicate : literal, mode === 'structured' || mode === 'batch-shortfall' ? [call] : [],
            mode === 'length' || mode === 'error' ? mode : 'stop');
        }
        if (mode === 'structured') translatePiEvent(ev({ type: 'tool_execution_start', toolCallId: 'ssh-1', toolName: 'ssh', args: { args: command } }), queue, ctx);
        translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
        const done = events.find(e => e.type === 'done')!.data as Record<string, unknown>;
        const invalid = ['retry', 'previous-call', 'other-session', 'thinking-and-text', 'batch-shortfall'].includes(mode);
        expect(done.status).toBe(mode === 'stop' ? 'cancelled' : invalid || mode === 'length' || mode === 'error' ? 'failed' : 'completed');
        expect(events.filter(e => e.type === 'error' && (e.data as { reason?: string }).reason === 'unexecuted-tool-markup')).toHaveLength(invalid ? 1 : 0);
        if (mode.startsWith('thinking')) {
          expect(events.find(e => e.type === 'thinking' && (e.data as { stage?: string }).stage === 'final')?.data).toMatchObject({ text: raw });
          expect(events.filter(e => e.type === 'tool_use')).toHaveLength(0);
          if (mode !== 'thinking-and-text') expect(done.result).toBe('answer');
        }
        if (mode === 'structured') {
          expect(events.filter(e => e.type === 'tool_use')).toHaveLength(1);
          expect(events.find(e => e.type === 'tool_use')?.data).toMatchObject({ toolUseId: 'ssh-1', toolName: 'ssh', input: { args: command } });
          expect(done.usage).toMatchObject({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 8 });
        }
        if (['code', 'list-code', 'quote', 'incomplete', 'stop', 'length'].includes(mode)) expect(events.filter(e => e.type === 'text').some(e => (e.data as { text: string }).text === literal)).toBe(true);
      } finally { disposePiTranslateContext(ctx); }
    },
  );
  it.each(['|', '｜', '｜｜'])('rejects text-only long commands (%s)', bar => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const text = 'before.' + markup(bar) + 'after.';
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
      for (const delta of text) translatePiEvent(ev({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } }), queue, ctx);
      translatePiEvent(ev({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } }), queue, ctx);
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      expect(events.find(e => e.type === 'done')?.data).toMatchObject({ status: 'failed', reason: 'unexecuted-tool-markup', silentStop: false });
      expect(events.filter(e => e.type === 'error')).toHaveLength(1);
      expect(events.filter(e => e.type === 'tool_use')).toHaveLength(0);
      expect(events.filter(e => e.type === 'text').map(e => (e.data as { text: string }).text).join('')).not.toContain('DSML');
    } finally { disposePiTranslateContext(ctx); }
  });

  it.each(['refusal', 'content_filter'] as const)(
    'settles an empty %s stopReason as provider-safety-refusal instead of silentStop',
    (stopReason) => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      try {
        translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
        translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
        translatePiEvent(
          ev({
            type: 'message_end',
            message: { role: 'assistant', stopReason, content: [], usage: { input: 20, output: 0 } },
          }),
          queue,
          ctx,
        );
        translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
        expect(events.find((e) => e.type === 'error')?.data).toMatchObject({
          isTerminal: true,
          reason: 'provider-safety-refusal',
        });
        const done = events.find((e) => e.type === 'done')?.data as Record<string, unknown>;
        expect(done.status).toBe('failed');
        expect(done.silentStop).toBeUndefined();
      } finally {
        disposePiTranslateContext(ctx);
      }
    },
  );

  it.each(['safety', 'prohibited_content', 'guardrail_intervened'] as const)(
    'settles mid-stream %s stopReason (after partial text) as provider-safety-refusal',
    (stopReason) => {
      const ctx = createPiTranslateContext(noopLogger);
      const { queue, events } = makeQueue();
      try {
        translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
        translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant' } }), queue, ctx);
        translatePiEvent(
          ev({
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Partial output before block' },
          }),
          queue,
          ctx,
        );
        translatePiEvent(
          ev({
            type: 'message_end',
            message: {
              role: 'assistant',
              stopReason,
              content: [{ type: 'text', text: 'Partial output before block' }],
              usage: { input: 20, output: 8 },
            },
          }),
          queue,
          ctx,
        );
        translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
        expect(events.find((e) => e.type === 'error')?.data).toMatchObject({
          isTerminal: true,
          reason: 'provider-safety-refusal',
        });
        expect((events.find((e) => e.type === 'done')?.data as Record<string, unknown>).status).toBe('failed');
      } finally {
        disposePiTranslateContext(ctx);
      }
    },
  );
});

describe('Pi request dispatch timestamps', () => {
  it('stamps each turn usage segment with its recorded request dispatch time across multiple calls', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const firstDispatchedAt = Date.parse('2026-12-21T11:59:58+08:00');
    const secondDispatchedAt = Date.parse('2026-12-21T12:00:05+08:00');
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);

      recordPiRequestStartedAt(ctx, firstDispatchedAt);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant', model: 'deepseek-chat' } }), queue, ctx);
      translatePiEvent(
        ev({
          type: 'message_end',
          message: {
            role: 'assistant',
            model: 'deepseek-chat',
            stopReason: 'toolUse',
            content: [],
            usage: { input: 1000, output: 100 },
          },
        }),
        queue,
        ctx,
      );

      recordPiRequestStartedAt(ctx, secondDispatchedAt);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant', model: 'deepseek-chat' } }), queue, ctx);
      translatePiEvent(
        ev({
          type: 'message_end',
          message: {
            role: 'assistant',
            model: 'deepseek-chat',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'done' }],
            usage: { input: 2000, output: 200 },
          },
        }),
        queue,
        ctx,
      );

      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const done = events.find((e) => e.type === 'done')?.data as {
        usage?: { segments?: Array<{ requestedAt?: number; inputTokens: number }> };
      };
      expect(done.usage?.segments).toHaveLength(2);
      expect(done.usage?.segments?.[0]?.requestedAt).toBe(firstDispatchedAt);
      expect(done.usage?.segments?.[1]?.requestedAt).toBe(secondDispatchedAt);
      expect(ctx.usageReceipts[0]?.requestedAt).toBe(firstDispatchedAt);
      expect(ctx.usageReceipts[1]?.requestedAt).toBe(secondDispatchedAt);
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('prefers post-hook dispatchedAt over earlier controlModelRequest identity timestamp', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const dispatchedAt = Date.parse('2026-12-21T12:00:05+08:00');
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      const identity = beginPiModelRequest(ctx);
      expect(identity.requestStartedAt).toBeGreaterThan(0);
      recordPiRequestStartedAt(ctx, dispatchedAt);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant', model: 'deepseek-chat' } }), queue, ctx);
      translatePiEvent(
        ev({
          type: 'message_end',
          message: {
            role: 'assistant',
            model: 'deepseek-chat',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'done' }],
            usage: { input: 1000, output: 100 },
          },
        }),
        queue,
        ctx,
      );
      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const done = events.find((e) => e.type === 'done')?.data as {
        usage?: { segments?: Array<{ requestedAt?: number }> };
      };
      expect(done.usage?.segments?.[0]?.requestedAt).toBe(dispatchedAt);
      expect(ctx.usageReceipts[0]?.requestedAt).toBe(dispatchedAt);
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('overwrites superseded dispatch timestamps from suppressed retries without contaminating the next call', () => {
    const ctx = createPiTranslateContext(noopLogger);
    const { queue, events } = makeQueue();
    const rejectedAttemptAt = Date.parse('2026-12-21T11:59:58+08:00');
    const retriedAttemptAt = Date.parse('2026-12-21T12:00:05+08:00');
    const nextRequestAt = Date.parse('2026-12-21T12:01:00+08:00');
    try {
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({ type: 'turn_start' }), queue, ctx);

      recordPiRequestStartedAt(ctx, rejectedAttemptAt);
      recordPiRequestStartedAt(ctx, retriedAttemptAt);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant', model: 'deepseek-chat' } }), queue, ctx);
      translatePiEvent(
        ev({
          type: 'message_end',
          message: {
            role: 'assistant',
            model: 'deepseek-chat',
            stopReason: 'toolUse',
            content: [],
            usage: { input: 1000, output: 100 },
          },
        }),
        queue,
        ctx,
      );

      translatePiEvent(ev({ type: 'turn_start' }), queue, ctx);
      recordPiRequestStartedAt(ctx, nextRequestAt);
      translatePiEvent(ev({ type: 'message_start', message: { role: 'assistant', model: 'deepseek-chat' } }), queue, ctx);
      translatePiEvent(
        ev({
          type: 'message_end',
          message: {
            role: 'assistant',
            model: 'deepseek-chat',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'done' }],
            usage: { input: 2000, output: 200 },
          },
        }),
        queue,
        ctx,
      );

      translatePiEvent(ev({ type: 'agent_settled' }), queue, ctx);
      const done = events.find((e) => e.type === 'done')?.data as {
        usage?: { segments?: Array<{ requestedAt?: number }> };
      };
      expect(done.usage?.segments).toHaveLength(2);
      expect(done.usage?.segments?.[0]?.requestedAt).toBe(retriedAttemptAt);
      expect(done.usage?.segments?.[1]?.requestedAt).toBe(nextRequestAt);
      expect(ctx.usageReceipts[0]?.requestedAt).toBe(retriedAttemptAt);
      expect(ctx.usageReceipts[1]?.requestedAt).toBe(nextRequestAt);
    } finally {
      disposePiTranslateContext(ctx);
    }
  });

  it('carries structured and Chinese retry reset times on auto_retry_start', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-24T10:00:00.000Z'));
    const ctx = createPiTranslateContext(noopLogger);
    try {
      const { queue, events } = makeQueue();
      translatePiEvent(ev({
        type: 'auto_retry_start', attempt: 1, maxAttempts: 3,
        errorMessage: 'HTTP 429 Too Many Requests', retryAfter: 90,
      }), queue, ctx);
      translatePiEvent(ev({
        type: 'auto_retry_start', attempt: 2, maxAttempts: 3,
        errorMessage: 'HTTP 429 Too Many Requests', resets_at: 1769253600,
      }), queue, ctx);
      translatePiEvent(ev({
        type: 'auto_retry_start', attempt: 3, maxAttempts: 3,
        errorMessage: 'HTTP 429: 请求过于频繁，18:58 前不再请求（Asia/Shanghai）',
      }), queue, ctx);
      translatePiEvent(ev({
        type: 'auto_retry_start', attempt: 3, maxAttempts: 3,
        errorMessage: 'HTTP 429: 请求过于频繁，明天北京时间 18:58 后可重试',
      }), queue, ctx);
      const retries = events.filter(event => event.type === 'error').map(event => event.data);
      expect(retries).toEqual([
        expect.objectContaining({
          isTerminal: false, willRetry: true, errorStatus: 429,
          usageResetAt: Date.parse('2026-01-24T10:01:30.000Z'),
        }),
        expect.objectContaining({
          usageResetAt: Date.parse('2026-01-24T11:20:00.000Z'),
        }),
        expect.objectContaining({
          usageResetAt: Date.parse('2026-01-24T10:58:00.000Z'),
        }),
        expect.objectContaining({
          usageResetAt: Date.parse('2026-01-25T10:58:00.000Z'),
        }),
      ]);
    } finally {
      disposePiTranslateContext(ctx);
      vi.useRealTimers();
    }
  });

  it.each([
    ['HTTP 429: 请求过于频繁，18:58 前不再请求', {}],
    ['HTTP 429: 请求过于频繁，明天（北京时间）：18:58 后可重试（UTC）', {}],
    ['HTTP 429: 请求过于频繁，18:58 后可重试（CST）', {}],
    ['HTTP 429: 请求过于频繁，今天北京时间 17:58 后可重试', {}],
    ['HTTP 429 Too Many Requests', { resetAt: '2026-01-24T18:58:00' }],
    ['HTTP 529 overloaded_error', { retryAfter: 90 }],
    ['HTTP 503 service unavailable', { retryAfter: 90 }],
    ['HTTP 429: 请求过于频繁，18:58 后可参加会议（Asia/Shanghai）', {}],
  ])('does not attach a reset time for %s', (message, fields) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-24T10:00:00.000Z'));
    const ctx = createPiTranslateContext(noopLogger);
    try {
      const { queue, events } = makeQueue();
      translatePiEvent(ev({
        type: 'auto_retry_start', attempt: 1, maxAttempts: 2,
        errorMessage: message, ...fields,
      }), queue, ctx);
      translatePiEvent(ev({
        type: 'auto_retry_end', success: false, finalError: message, ...fields,
      }), queue, ctx);
      const errors = events.filter(event => event.type === 'error');
      expect(errors).toHaveLength(2);
      for (const error of errors) expect(error.data).not.toHaveProperty('usageResetAt');
    } finally {
      disposePiTranslateContext(ctx);
      vi.useRealTimers();
    }
  });

  it.each([
    ['HTTP 503 service unavailable', 503],
    ['HTTP 429 Too Many Requests from another provider', 429],
  ])('does not reuse a pending reset for a different error: %s', (message, status) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-24T10:00:00.000Z'));
    const ctx = createPiTranslateContext(noopLogger);
    try {
      const { queue, events } = makeQueue();
      translatePiEvent(ev({
        type: 'message_end',
        message: {
          role: 'assistant', stopReason: 'error', content: [], usage: { input: 0, output: 0 },
          errorMessage: 'HTTP 429 Too Many Requests {"retryAfter":90}',
        },
      }), queue, ctx);
      expect(ctx.pendingAssistantError?.usageResetAt).toBe(Date.parse('2026-01-24T10:01:30Z'));
      translatePiEvent(ev({
        type: 'auto_retry_start', attempt: 1, maxAttempts: 2, errorMessage: message,
      }), queue, ctx);
      translatePiEvent(ev({
        type: 'auto_retry_end', success: false, finalError: message,
      }), queue, ctx);
      const errors = events.filter(event => event.type === 'error');
      expect(errors).toHaveLength(2);
      for (const error of errors) {
        expect(error.data).toMatchObject({ errorStatus: status });
        expect(error.data).not.toHaveProperty('usageResetAt');
      }
    } finally {
      disposePiTranslateContext(ctx);
      vi.useRealTimers();
    }
  });

  it('carries a retry reset time into the exhausted terminal error and omits untrusted times', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-24T10:00:00.000Z'));
    const ctx = createPiTranslateContext(noopLogger);
    try {
      const { queue, events } = makeQueue();
      translatePiEvent(ev({ type: 'agent_start' }), queue, ctx);
      translatePiEvent(ev({
        type: 'auto_retry_start', attempt: 1, maxAttempts: 2,
        errorMessage: 'HTTP 429 Too Many Requests',
      }), queue, ctx);
      translatePiEvent(ev({
        type: 'auto_retry_start', attempt: 1, maxAttempts: 2,
        errorMessage: 'HTTP 429: 请求过于频繁，18:58 前不再请求（Asia/Shanghai）',
      }), queue, ctx);
      translatePiEvent(ev({
        type: 'auto_retry_end', success: false,
        finalError: 'HTTP 429: 请求过于频繁，18:58 前不再请求（Asia/Shanghai）',
      }), queue, ctx);
      const errors = events.filter(event => event.type === 'error').map(event => event.data);
      expect(errors[0]).toMatchObject({ isTerminal: false, willRetry: true });
      expect(errors[0]).not.toHaveProperty('usageResetAt');
      expect(errors[2]).toMatchObject({
        isTerminal: true,
        usageResetAt: Date.parse('2026-01-24T10:58:00.000Z'),
      });
    } finally {
      disposePiTranslateContext(ctx);
      vi.useRealTimers();
    }
  });
});
