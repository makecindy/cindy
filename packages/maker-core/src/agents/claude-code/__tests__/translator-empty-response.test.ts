import { describe, expect, it, vi } from 'vitest';

import { createAsyncQueue } from '../../shared/async-queue.js';
import { UsageTracker } from '../../shared/usage-tracker.js';
import {
  newRuntimeState,
  translateSdkMessage,
  type TurnState,
} from '../translator.js';
import type { AgentEvent } from '../../../types/events.js';

function createTurnState(): TurnState {
  return {
    text: '',
    toolUses: 0,
    apiCalls: 0,
    sawCompactBoundary: false,
    hasEmittedText: false,
    uiEmittedText: '',
    pendingApiError: null,
    interruptRequested: false,
    generation: 0,
    interruptGeneration: 0,
    lastAssistantMsgHadSubstance: true,
  };
}

function createCtx(tracker: UsageTracker) {
  return {
    rt: newRuntimeState(),
    turn: createTurnState(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    getModel: () => 'codex/gpt-5.5',
    getEffort: () => 'high' as const,
    getPermissionMode: () => 'auto' as const,
    onSessionId: vi.fn(),
    getSdkSessionId: () => undefined,
    getLogTitle: () => undefined,
    tracker,
    getModelContextWindow: () => 272_000,
  };
}

async function drain(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>): Promise<AgentEvent[]> {
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

describe('Claude Code translator empty-response guard', () => {
  it('surfaces an empty-response error when an API call returns no content and zero usage', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { model: 'codex/gpt-5.5', usage: { input_tokens: 0 } },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {
          'codex/gpt-5.5': { inputTokens: 0, outputTokens: 0, costUSD: 0, contextWindow: 272_000 },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const err = events.find((e) => e.type === 'error');
    expect(err, 'should emit an error event for the empty turn').toBeDefined();
    expect(err?.data).toMatchObject({ reason: 'empty-response', isTerminal: true });
    expect(events.some((e) => e.type === 'done'), 'must NOT emit done after terminal error').toBe(false);
    expect(
      events.some((e) => e.type === 'status' && (e.data as { status?: string }).status === 'Done'),
      'must NOT emit Done status after terminal error',
    ).toBe(false);
  });

  it('flags an empty turn in a LONG session where msg.usage aggregate is still non-zero', async () => {
    const tracker = new UsageTracker();
    const ctx = createCtx(tracker);

    const q1 = createAsyncQueue<AgentEvent>();
    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 1000 } } } },
      q1,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        result: 'ok',
        usage: { input_tokens: 1000, output_tokens: 50 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 1000, outputTokens: 50, costUSD: 0, contextWindow: 272_000 } },
      },
      q1,
      ctx,
    );
    await drain(q1);

    const q2 = createAsyncQueue<AgentEvent>();
    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 0 } } } },
      q2,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 1000, output_tokens: 50 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 1000, outputTokens: 50, costUSD: 0, contextWindow: 272_000 } },
      },
      q2,
      ctx,
    );
    const events = await drain(q2);

    const err = events.find(
      (e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response',
    );
    expect(err, 'long-session empty turn (aggregate non-zero, delta zero) must still be flagged').toBeDefined();
  });

  it('preserves prior context tokens on an empty turn (does not zero out lastApi)', async () => {
    const tracker = new UsageTracker();
    const ctx = createCtx(tracker);

    const q1 = createAsyncQueue<AgentEvent>();
    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 5000 } } } },
      q1,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        result: 'ok',
        usage: { input_tokens: 5000, output_tokens: 50 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 5000, outputTokens: 50, costUSD: 0, contextWindow: 272_000 } },
      },
      q1,
      ctx,
    );
    await drain(q1);
    expect(tracker.snapshot().contextTokens).toBe(5000);

    const q2 = createAsyncQueue<AgentEvent>();
    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 0 } } } },
      q2,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 5000, output_tokens: 50 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 5000, outputTokens: 50, costUSD: 0, contextWindow: 272_000 } },
      },
      q2,
      ctx,
    );
    const events = await drain(q2);

    expect(events.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response')).toBe(true);
    expect(tracker.snapshot().contextTokens).toBe(5000);
  });

  it('does NOT flag a turn that streamed usage but omitted result.usage', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 500 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 500, outputTokens: 0, costUSD: 0, contextWindow: 272_000 } },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const err = events.find(
      (e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response',
    );
    expect(err, 'streamed-usage turn must NOT be flagged empty').toBeUndefined();
  });

  it('preserves the aggregate usage baseline across an empty turn (does not advance it to zero)', async () => {
    const tracker = new UsageTracker();
    const ctx = createCtx(tracker);

    const q1 = createAsyncQueue<AgentEvent>();
    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 1000 } } } },
      q1,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        result: 'ok',
        usage: { input_tokens: 1000, output_tokens: 50 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 1000, outputTokens: 50, costUSD: 0, contextWindow: 272_000 } },
      },
      q1,
      ctx,
    );
    await drain(q1);
    expect(ctx.rt.lastResultUsageAggregate?.inputTokens).toBe(1000);

    const q2 = createAsyncQueue<AgentEvent>();
    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'codex/gpt-5.5', usage: { input_tokens: 0 } } } },
      q2,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: { 'codex/gpt-5.5': { inputTokens: 0, outputTokens: 0, costUSD: 0, contextWindow: 272_000 } },
      },
      q2,
      ctx,
    );
    const events = await drain(q2);

    expect(events.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response')).toBe(true);
    expect(ctx.rt.lastResultUsageAggregate?.inputTokens).toBe(1000);
    expect(ctx.rt.lastResultUsageAggregate?.outputTokens).toBe(50);
  });

  it('does NOT flag a compact-only turn (sawCompactBoundary) as an empty response', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { model: 'codex/gpt-5.5', usage: { input_tokens: 0 } },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'auto', pre_tokens: 200_000, post_tokens: 20_000, duration_ms: 100 },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {
          'codex/gpt-5.5': { inputTokens: 0, outputTokens: 0, costUSD: 0, contextWindow: 272_000 },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const err = events.find(
      (e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response',
    );
    expect(err).toBeUndefined();
  });

  it('does NOT flag an empty turn when usage is non-zero (model ran, just produced no text)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { model: 'codex/gpt-5.5', usage: { input_tokens: 100 } },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 100, output_tokens: 2 },
        modelUsage: {
          'codex/gpt-5.5': { inputTokens: 100, outputTokens: 2, costUSD: 0, contextWindow: 272_000 },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const err = events.find(
      (e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response',
    );
    expect(err).toBeUndefined();
  });

  it('does NOT flag a result that arrives without any API call (apiCalls === 0)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {
          'codex/gpt-5.5': { inputTokens: 0, outputTokens: 0, costUSD: 0, contextWindow: 272_000 },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const err = events.find(
      (e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response',
    );
    expect(err).toBeUndefined();
  });
});
