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
    getModel: () => 'claude-fable-5',
    getEffort: () => 'high' as const,
    getPermissionMode: () => 'auto' as const,
    onSessionId: vi.fn(),
    getSdkSessionId: () => undefined,
    getLogTitle: () => undefined,
    tracker,
    getModelContextWindow: () => 1_000_000,
  };
}

async function drain(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>): Promise<AgentEvent[]> {
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

function doneSilentStopFlag(events: AgentEvent[]): boolean | undefined {
  const done = events.find((e) => e.type === 'done');
  return (done?.data as { silentStop?: boolean } | undefined)?.silentStop;
}

function silentStopWarned(ctx: ReturnType<typeof createCtx>): boolean {
  return ctx.log.warn.mock.calls.some(
    ([message]) => typeof message === 'string' && message.includes('silent stop'),
  );
}

function pushToolUseMessage(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>, ctx: ReturnType<typeof createCtx>): void {
  translateSdkMessage(
    { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 1000 } } } },
    queue,
    ctx,
  );
  translateSdkMessage(
    {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } }] },
    },
    queue,
    ctx,
  );
}

function pushEmptyThinkingMessage(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>, ctx: ReturnType<typeof createCtx>): void {
  translateSdkMessage(
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '', signature: 'sig' }] } },
    queue,
    ctx,
  );
}

const NON_EMPTY_USAGE = { input_tokens: 1000, output_tokens: 2 };

describe('Claude Code translator silent-stop observation (log only)', () => {
  it('logs a silent-stop WARN when a mid-task turn ends with an empty assistant message (stop_reason missing)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '继续分析中', signature: 'sig-2' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx), 'must log silent-stop WARN').toBe(true);
    expect(doneSilentStopFlag(events), 'done.data.silentStop must be true').toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(events.some((e) => e.type === 'status' && (e.data as { status?: string }).status === 'Done')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('logs a silent-stop WARN for the end_turn variant too (#50597 fingerprint)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(true);
    expect(doneSilentStopFlag(events)).toBe(true);
  });

  it('hides a leaked Grok stop token without treating the wrap-up as silent-stop', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '<|eos|>' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', result: '<|eos|>', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.filter((event) => event.type === 'text')).toEqual([]);
    expect(ctx.turn.lastAssistantMsgHadSubstance).toBe(true);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  it('does NOT log when the final assistant message carries text (normal completion)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '任务完成。' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', result: '任务完成。', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events), 'normal turn done.data must NOT carry silentStop').toBeUndefined();
  });

  it('does NOT log when the final assistant message is a tool_use (AskUserQuestion-like waits)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
  });

  it('does NOT log on an is_error result (error path owns that turn)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', is_error: true, result: 'boom', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
  });

  it('does NOT log when the turn was interrupted by maker (user stop / watchdog)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    ctx.turn.interruptRequested = true;
    translateSdkMessage(
      { type: 'result', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
  });

  it('marks a zero-tool thinking-only turn as a silent stop', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 1000 } } } },
      queue,
      ctx,
    );
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(true);
    expect(doneSilentStopFlag(events)).toBe(true);
  });

  it('marks the thinking-only auto-resume turn after a tool turn also silently stops', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 2000 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '续跑后仍在分析', signature: 'sig-2' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        stop_reason: 'end_turn',
        total_cost_usd: 0.2,
        usage: { input_tokens: 2000, output_tokens: 4 },
      },
      queue,
      ctx,
    );

    const events = await drain(queue);
    const flags = events
      .filter((event) => event.type === 'done')
      .map((event) => (event.data as { silentStop?: boolean }).silentStop);
    expect(flags).toEqual([true, true]);
  });

  it('does NOT mark a zero-tool turn that already emitted visible text before trailing thinking', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 1000 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '先给你结论。' }] } },
      queue,
      ctx,
    );
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  it('does NOT mark a tool turn silent after visible text and trailing redacted thinking', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'text', text: '已经完成并给出结果。' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'assistant', message: { content: [{ type: 'redacted_thinking', data: 'opaque' }] } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
    expect(events.some((event) => event.type === 'text' && (event.data as { text?: string }).text === '已经完成并给出结果。')).toBe(true);
  });

  it('treats unknown assistant blocks as substance instead of auto-resuming them', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 1000 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        message: { content: [{ type: 'server_tool_use', id: 'server-tool-1', name: 'web_search' }] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
  });

  it('does NOT log when result.result repairs the missing tail (truncation fallback already recovers)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    pushToolUseMessage(queue, ctx);
    pushEmptyThinkingMessage(queue, ctx);
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', result: '最终回复', total_cost_usd: 0.1, usage: NON_EMPTY_USAGE },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(events.some((e) => e.type === 'text' && (e.data as { text?: string }).text === '最终回复')).toBe(true);
  });

  it('does NOT double-report an empty-response turn (that guard owns whole-turn-empty)', async () => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: 0 } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'end_turn', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(events.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'empty-response')).toBe(true);
    expect(silentStopWarned(ctx)).toBe(false);
  });

  it.each([
    ['non-zero usage refusal', NON_EMPTY_USAGE],
    ['zero-usage refusal', { input_tokens: 0, output_tokens: 0 }],
  ] as const)('surfaces %s as provider-safety-refusal without silentStop or empty-response retry', async (_case, usage) => {
    const tracker = new UsageTracker();
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx(tracker);

    translateSdkMessage(
      { type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-fable-5', usage: { input_tokens: usage.input_tokens } } } },
      queue,
      ctx,
    );
    translateSdkMessage(
      { type: 'result', stop_reason: 'refusal', total_cost_usd: 0.01, usage },
      queue,
      ctx,
    );

    const events = await drain(queue);
    expect(silentStopWarned(ctx)).toBe(false);
    expect(doneSilentStopFlag(events)).toBeUndefined();
    expect(events.filter((e) => e.type === 'error').map((e) => e.data)).toEqual([
      expect.objectContaining({
        isTerminal: true,
        reason: 'provider-safety-refusal',
      }),
    ]);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });
});
