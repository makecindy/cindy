import { describe, expect, it, vi } from 'vitest';

import { createAsyncQueue } from '../../shared/async-queue.js';
import { UsageTracker } from '../../shared/usage-tracker.js';
import { CONTEXT_OVERFLOW_REASON } from '../../shared/context-overflow-error.js';
import {
  newRuntimeState,
  translateSdkMessage,
  type TurnState,
} from '../translator.js';
import type { AgentEvent } from '../../../types/events.js';

const OVERFLOW_ERROR_TEXT =
  'API Error: 400 litellm.BadRequestError: AzureException BadRequestError - { "error": { "message": "Your input exceeds the context window of this model. Please adjust your input and try again.", "type": "invalid_request_error", "param": "input", "code": "context_length_exceeded" } }';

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
    getModel: () => 'gpt-5.6-sol',
    getEffort: () => 'high' as const,
    getPermissionMode: () => 'auto' as const,
    onSessionId: vi.fn(),
    getSdkSessionId: () => undefined,
    getLogTitle: () => undefined,
    tracker,
    getModelContextWindow: () => 272_000,
    onUsageUpdate: vi.fn(),
  };
}

async function drain(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>): Promise<AgentEvent[]> {
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

describe('Claude Code translator context-overflow terminal result', () => {
  it('tags the terminal error with the stable reason and locks the tracker to a full window', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);
    ctx.turn.apiCalls = 1;

    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: OVERFLOW_ERROR_TEXT,
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {
          'gpt-5.6-sol': { inputTokens: 0, outputTokens: 0, costUSD: 0, contextWindow: 272_000 },
        },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((e) => e.type === 'error');
    expect(error).toBeDefined();
    expect(error!.data).toMatchObject({ isTerminal: true, reason: CONTEXT_OVERFLOW_REASON });

    const done = events.find((e) => e.type === 'status');
    expect(done!.data).toMatchObject({ contextTokens: 272_000, contextWindow: 272_000 });
    expect(tracker.snapshot().contextTokens).toBe(272_000);

    expect(ctx.onUsageUpdate).toHaveBeenCalledWith(272_000, 272_000);
  });

  it.each([41007, 47011])('routes llama.cpp rejecting %i tokens past stale usage to recovery', async requested => {
    const tracker = new UsageTracker();
    tracker.setContextWindow(40960);
    tracker.ingestApiCallUsage({ inputTokens: 33375, outputTokens: 7 });
    const ctx = { ...createCtx(tracker), getModelContextWindow: () => 40960 };
    const queue = createAsyncQueue<AgentEvent>();
    translateSdkMessage({
      type: 'result', is_error: true,
      result: `request (${requested} tokens) exceeds the available context size (40960 tokens)`,
    }, queue, ctx);
    const events = await drain(queue);
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({ reason: CONTEXT_OVERFLOW_REASON });
    expect(ctx.onUsageUpdate).toHaveBeenCalledWith(requested, 40960);
  });

  it('recognizes the short context_length code from the SDK error envelope when the result has no detail', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);
    ctx.turn.apiCalls = 1;
    translateSdkMessage(
      {
        type: 'assistant',
        error: 'invalid_request',
        message: {
          content: [
            {
              type: 'text',
              text: 'API Error: 400 {"error":{"code":"context_length","message":"Invalid input"}}',
            },
          ],
        },
      },
      queue,
      ctx,
    );

    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: '',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((e) => e.type === 'error');
    expect(error!.data).toMatchObject({
      isTerminal: true,
      reason: CONTEXT_OVERFLOW_REASON,
      errorStatus: 400,
    });
    expect(tracker.snapshot().contextTokens).toBe(272_000);
  });

  it('preserves a terminal 400 despite timeout wording without treating a parameter name as overflow', async () => {
    const tracker = new UsageTracker();
    tracker.setContextWindow(272_000);
    tracker.ingestApiCallUsage({ inputTokens: 50_000, outputTokens: 10 });
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);
    ctx.turn.apiCalls = 1;

    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'API Error: 400 {"error":{"param":"context_length","message":"Request timed out"}}',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((e) => e.type === 'error');
    expect(error).toBeDefined();
    expect(error!.data).toMatchObject({ isTerminal: true, errorStatus: 400 });
    expect((error!.data as { reason?: string }).reason).toBeUndefined();
    expect(tracker.snapshot().contextTokens).toBe(50_000);
  });

  it('preserves a native bridge HTTP 400 rejection status without inventing overflow', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);
    ctx.turn.apiCalls = 1;

    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: 'stream disconnected before completion: Native provider request failed [phase=adapter-event; HTTP 400; category=request_rejected; request=00000000-0000-4000-8000-000000000000]',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const error = events.find((e) => e.type === 'error');
    expect(error!.data).toMatchObject({ isTerminal: true, errorStatus: 400 });
    expect((error!.data as { reason?: string }).reason).toBeUndefined();
  });

  it('does NOT mark an interrupted turn even when the drained result text matches', async () => {
    const tracker = new UsageTracker();
    tracker.setContextWindow(272_000);
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);
    ctx.turn.apiCalls = 1;
    ctx.turn.interruptRequested = true;

    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: OVERFLOW_ERROR_TEXT,
        stop_reason: 'end_turn',
        total_cost_usd: 0,
      },
      queue,
      ctx,
    );

    await drain(queue);
    expect(tracker.snapshot().contextTokens).toBe(0);
  });

  it('keeps the locked value when the failed turn carries a real (non-zero) usage delta', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);
    ctx.turn.apiCalls = 1;

    translateSdkMessage(
      {
        type: 'result',
        is_error: true,
        result: OVERFLOW_ERROR_TEXT,
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: { input_tokens: 1_234, output_tokens: 0 },
      },
      queue,
      ctx,
    );

    await drain(queue);
    expect(tracker.snapshot().contextTokens).toBe(272_000);
  });
});
