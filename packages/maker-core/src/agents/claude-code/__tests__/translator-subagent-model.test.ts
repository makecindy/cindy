import { describe, expect, it, vi } from 'vitest';
import { MODEL_REQUEST_SOURCE, MODEL_SUBAGENT_USAGE } from '../../shared/tool-lifecycle.js';

import type { AgentEvent, AgentTaskUpdateEventData } from '../../../types/events.js';
import { createAsyncQueue } from '../../shared/async-queue.js';
import { UsageTracker } from '../../shared/usage-tracker.js';
import {
  newRuntimeState,
  translateSdkMessage,
  type TurnState,
} from '../translator.js';

type AgentTaskUpdateEvent = AgentEvent & {
  type: 'agent_task_update';
  data: AgentTaskUpdateEventData;
};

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

function createCtx(overrides: {
  onSubagentTaskLaunched?: (task: {
    taskId: string;
    parentToolUseId: string;
    prompt: string;
    model?: string;
  }) => void;
  getSubagentTaskUsage?: (taskId: string) => { totalTokens?: number } | undefined;
} = {}) {
  return {
    rt: newRuntimeState(),
    turn: createTurnState(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    getModel: () => 'claude-opus-4-6',
    getEffort: () => 'medium',
    getPermissionMode: () => 'auto',
    onSessionId: vi.fn(),
    getSdkSessionId: () => undefined,
    getLogTitle: () => undefined,
    tracker: new UsageTracker(),
    ...overrides,
  };
}

async function collect(queue: ReturnType<typeof createAsyncQueue<AgentEvent>>): Promise<AgentEvent[]> {
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  return events;
}

describe('Claude Code request context at settlement', () => {
  it.each([
    { input: 398_696, read: 393_728 },
    { input: 175_000, read: 0 },
  ])('keeps the previous context until the streamed prompt settles ($read cached)', async ({ input, read }) => {
    const ctx = createCtx();
    const queue = createAsyncQueue<AgentEvent>();
    const stream = (event: object) => translateSdkMessage({ type: 'stream_event', event }, queue, ctx);
    ctx.tracker.setContextWindow(1_048_576);
    ctx.tracker.ingestApiCallUsage({ inputTokens: 377_476, cacheReadTokens: 376_320, outputTokens: 2 });
    ctx.tracker.endTurn();

    const message = { id: 'next', usage: { input_tokens: 189_510, cache_read_input_tokens: 0, output_tokens: 0 } };
    stream({ type: 'message_start', message });
    translateSdkMessage({ type: 'assistant', message: { ...message, content: [{ type: 'text', text: 'ok' }] } }, queue, ctx);
    stream({ type: 'message_delta', usage: { output_tokens: 1 } });
    stream({ type: 'message_delta', usage: { input_tokens: input, cache_read_input_tokens: read, output_tokens: 2 } });
    stream({ type: 'message_stop' });

    const events = await collect(queue);
    const statuses = events.filter(event => event.type === 'status').map(event => event.data);
    expect(statuses).toMatchObject([
      { contextTokens: 753_796 },
      { contextTokens: 753_796 },
      { contextTokens: input + read },
    ]);
    expect(ctx.tracker.getTurnUsage()).toEqual({ input, cacheRead: read, cacheCreate: 0, output: 2 });
    expect(ctx.tracker.getTurnUsageSegments()).toHaveLength(1);
  });

  it.each([
    { name: 'message_stop', boundary: { type: 'stream_event', event: { type: 'message_stop' } } },
    { name: 'api_retry', boundary: { type: 'system', subtype: 'api_retry' } },
    { name: 'next start', boundary: { type: 'stream_event', event: { type: 'message_start', message: { id: 'next' } } } },
    { name: 'next assistant', boundary: { type: 'assistant', message: { id: 'next', content: [{ type: 'text', text: 'ok' }] } } },
    { name: 'result', boundary: { type: 'result', result: 'ok' } },
  ].flatMap(entry => ['running', 'stopped', 'superseding'].map(phase => ({ ...entry, phase }))))('publishes the deferred context once at $name while $phase', async ({ name, boundary, phase }) => {
    const ctx = { ...createCtx(), onUsageUpdate: vi.fn() };
    const queue = createAsyncQueue<AgentEvent>();
    const send = (message: object) => translateSdkMessage(message, queue, ctx);
    ctx.tracker.setContextWindow(1_024);
    ctx.tracker.ingestApiCallUsage({ inputTokens: 500, cacheReadTokens: 200, outputTokens: 1 });
    ctx.tracker.endTurn();
    if (phase === 'superseding') {
      ctx.turn.interruptRequested = true;
      ctx.turn.generation += 1;
    }
    send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'main', usage: { input_tokens: 120 } } } });
    send({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 2 } } });
    send({ type: 'stream_event', parent_tool_use_id: 'child', event: { type: 'message_stop' } });
    if (name === 'api_retry') send({ ...boundary, parent_tool_use_id: 'child' });
    expect(ctx.tracker.snapshot().contextTokens).toBe(700);
    if (phase === 'stopped') ctx.turn.interruptRequested = true;
    send(boundary);
    if (name === 'message_stop' || name === 'api_retry') send(boundary);

    expect(ctx.tracker.snapshot().contextTokens).toBe(120);
    const events = await collect(queue);
    expect(events.filter(event => event.type === 'status').map(event => event.data)).toMatchObject([
      { contextTokens: 700, isRunning: true },
      { contextTokens: 700, isRunning: true },
      {
        contextTokens: 120,
        isRunning: phase !== 'stopped' && boundary.type !== 'result',
        tokenUsage: 122,
        ...(phase === 'stopped' && boundary.type !== 'result' ? { status: 'Idle', generationActive: false } : {}),
      },
    ]);
    expect(events.filter(event => event.type === 'done')).toHaveLength(boundary.type === 'result' ? 1 : 0);
    expect(ctx.onUsageUpdate.mock.calls).toEqual([[700, 1_024], [120, 1_024]]);
  });

  it.each(['message_stop', 'api_retry'])('uses the last main prompt at result after output-only deltas and %s', async (boundary) => {
    const ctx = createCtx();
    const queue = createAsyncQueue<AgentEvent>();
    const stream = (event: object) => translateSdkMessage({ type: 'stream_event', event }, queue, ctx);
    stream({ type: 'message_start', message: { id: 'first', usage: { input_tokens: 500 } } });
    stream({ type: 'message_delta', usage: { input_tokens: 500, cache_read_input_tokens: 200, output_tokens: 1 } });
    stream({ type: 'message_stop' });
    stream({ type: 'message_start', message: { id: 'next', usage: { input_tokens: 120 } } });
    stream({ type: 'message_delta', usage: { output_tokens: 2 } });
    if (boundary === 'api_retry') translateSdkMessage({ type: 'system', subtype: 'api_retry' }, queue, ctx);
    else stream({ type: 'message_stop' });
    translateSdkMessage({ type: 'result', result: 'ok', num_turns: 2, usage: {
      input_tokens: 620, cache_read_input_tokens: 200, output_tokens: 3,
    } }, queue, ctx);

    const events = await collect(queue);
    expect(events.findLast(event => event.type === 'status')?.data).toMatchObject({ contextTokens: 120 });
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({
      usageSegments: [{ inputTokens: 500, outputTokens: 1 }, { inputTokens: 120, outputTokens: 2 }],
    });
  });

  it.each([
    { name: 'missing read', fields: {}, expected: 498069 },
    { name: 'null read', fields: { cache_read_input_tokens: null }, expected: 498069 },
    { name: 'known zero', fields: { cache_read_input_tokens: 0 }, expected: 277 },
    { name: 'known read', fields: { cache_read_input_tokens: 100 }, expected: 377 },
    { name: 'missing creation', fields: { cache_read_input_tokens: 100 }, creation: 200, expected: 577 },
    { name: 'known creation zero', fields: { cache_creation_input_tokens: 0 }, creation: 200, expected: 498069 },
    { name: 'known creation', fields: { cache_creation_input_tokens: 100 }, expected: 498169 },
    { name: 'earlier explicit zero', fields: {}, earlierZero: true, expected: 277 },
    { name: 'missing identity', fields: {}, missingId: true, expected: 277 },
    { name: 'unknown request count', fields: {}, turns: undefined, expected: 277 },
    { name: 'multiple SDK turns', fields: {}, turns: 2, expected: 277 },
    { name: 'different input', fields: {}, input: 278, expected: 277 },
    { name: 'different output', fields: {}, output: 2, expected: 277 },
    { name: 'different main IDs', fields: {}, anotherId: true, expected: 277 },
    { name: 'child activity', fields: {}, child: true, expected: 277 },
    { name: 'compaction', fields: {}, compact: true, expected: 120000 },
  ])('completes only missing cache buckets for one identified assistant request: $name', async (test) => {
    const ctx = createCtx();
    ctx.tracker.setContextWindow(1000000);
    const queue = createAsyncQueue<AgentEvent>();
    const send = (msg: unknown) => translateSdkMessage(msg, queue, ctx);
    const assistant = (id: string | undefined, fields: object, parent: string | null = null) => send({
      type: 'assistant', parent_tool_use_id: parent,
      message: { id, model: 'claude-opus-4-6', usage: { input_tokens: 277, output_tokens: 1, ...fields },
        content: [{ type: 'text', text: 'ok' }] },
    });
    if (test.earlierZero) assistant('main', { cache_read_input_tokens: 0 });
    if (test.anotherId) assistant('other', {});
    assistant(test.missingId ? undefined : 'main', test.fields);
    if (test.child) assistant('child', {}, 'task-child');
    if (test.compact) send({ type: 'system', subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 277, post_tokens: 120000 } });
    const requests = test.child || test.anotherId ? 2 : 1;
    const metering = { epoch: ctx.tracker.getRequestMetering().epoch, models: [{
      model: 'claude-opus-4-6', inputTokens: 277 * requests, outputTokens: requests,
      cacheReadTokens: test.fields.cache_read_input_tokens ?? 0,
      cacheCreateTokens: test.fields.cache_creation_input_tokens ?? 0,
    }] };
    const usage = { input_tokens: test.input ?? 277, output_tokens: test.output ?? 1,
      cache_read_input_tokens: 497792, cache_creation_input_tokens: test.creation ?? 0 };
    send({ type: 'result', num_turns: 'turns' in test ? test.turns : 1, result: 'ok', usage });
    const events = await collect(queue);
    expect(events.findLast(event => event.type === 'status')?.data).toMatchObject({ contextTokens: test.expected });
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({ usage, requestUsage: metering });
  });

  it.each([
    { finalInput: 277, finalCacheRead: 497792, expected: 498069 },
    { finalInput: 0, finalCacheRead: 500, expected: 500 },
  ])('uses the single request result cache after an earlier result without mixing input ($finalInput)', async ({ finalInput, finalCacheRead, expected }) => {
    const ctx = createCtx();
    const queue = createAsyncQueue<AgentEvent>();
    const send = (msg: unknown) => translateSdkMessage(msg, queue, ctx);
    for (const [input, cacheRead] of [[100, 1], [finalInput, finalCacheRead]]) {
      send({ type: 'assistant', parent_tool_use_id: null, message: {
        id: 'main', model: 'claude-opus-4-6',
        usage: { input_tokens: input, output_tokens: 1,
          ...(input === 100 ? { cache_read_input_tokens: cacheRead } : {}) },
        content: [{ type: 'text', text: 'ok' }],
      } });
      send({ type: 'result', num_turns: 1, result: 'ok', usage: {
        input_tokens: input, output_tokens: 1, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0,
      } });
    }
    const events = await collect(queue);
    expect(events.findLast(event => event.type === 'status')?.data).toMatchObject({ contextTokens: expected });
    expect(events.findLast(event => event.type === 'done')?.data).toMatchObject({
      usage: { input_tokens: finalInput, output_tokens: 1, cache_read_input_tokens: finalCacheRead, cache_creation_input_tokens: 0 },
    });
  });

  it.each([
    { streamFirst: false, missingInputs: false, childLast: false, expected: 498069 },
    { streamFirst: true, missingInputs: true, childLast: false, expected: 0 },
    { streamFirst: true, missingInputs: false, childLast: true, expected: 429872 },
  ])('keeps the last parent prompt through result ($streamFirst/$missingInputs/$childLast)', async ({
    streamFirst, missingInputs, childLast, expected,
  }) => {
    const ctx = createCtx();
    const queue = createAsyncQueue<AgentEvent>();
    const send = (msg: unknown) => translateSdkMessage(msg, queue, ctx);
    for (const [index, input] of [425000, 429872, 277].entries()) {
      const last = index === 2;
      const parent = last && childLast ? 'tool-1' : null;
      const usage = missingInputs ? { output_tokens: 1 } : {
        input_tokens: input, output_tokens: 1, cache_read_input_tokens: last ? 497792 : 0,
      };
      const content = last ? [{ type: 'text', text: 'ok' }]
        : [{ type: 'tool_use', id: `tool-${index}`, name: 'lookup', input: {} }];
      const message = { id: `msg-${index}`, model: 'claude-opus-4-6', usage, content };
      if (streamFirst || last) {
        send({ type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_start', message } });
      }
      send({ type: 'assistant', parent_tool_use_id: parent, message });
      if (streamFirst || last) {
        send({ type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_delta', usage } });
        send({ type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_stop' } });
      }
      if (!last) send({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: `tool-${index}`, content: 'ok' },
      ] } });
    }
    expect(ctx.tracker.snapshot().contextTokens).toBe(expected);
    const usage = { input_tokens: 855149, output_tokens: 3, cache_read_input_tokens: 497792 };
    send({ type: 'result', result: 'ok', usage });
    const events = await collect(queue);
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({ usage });
    expect(events.findLast(event => event.type === 'status')?.data).toMatchObject({ contextTokens: expected });
  });
});

describe('Claude Code assistant text streaming contract', () => {
  it.each([
    ['envelope', ''], ['stream', ''],
    ['envelope', 'root prefix '], ['stream', 'root prefix '],
  ])('recovers the root result after interleaved child %s output (prefix=%s)', async (childKind, prefix) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();
    if (prefix) translateSdkMessage({
      type: 'assistant', message: { content: [{ type: 'text', text: prefix }] },
    }, queue, ctx);
    translateSdkMessage(childKind === 'envelope' ? {
      type: 'assistant', parent_tool_use_id: 'toolu_child',
      message: { content: [{ type: 'text', text: 'child report' }] },
    } : {
      type: 'stream_event', parent_tool_use_id: 'toolu_child',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'child report' } },
    }, queue, ctx);
    expect(ctx.turn.uiEmittedText).toBe(prefix);
    expect(ctx.turn.text).toBe(prefix);
    expect(ctx.turn.hasEmittedText).toBe(Boolean(prefix));
    translateSdkMessage({ type: 'result', result: prefix + 'root final' }, queue, ctx);
    const events = await collect(queue);
    const texts = events.filter((event) => event.type === 'text');
    expect(texts.filter((event) => event.agentMeta?.parentUuid)).toEqual([
      expect.objectContaining({ data: { text: 'child report', isFinal: childKind === 'envelope' } }),
    ]);
    expect(texts.filter((event) => !event.agentMeta?.parentUuid).map((event) => event.data)).toEqual([
      ...(prefix ? [{ text: prefix, isFinal: true }] : []),
      { text: 'root final', isFinal: false },
    ]);
    expect(events.find((event) => event.type === 'done')?.data).not.toHaveProperty('silentStop');
  });

  it.each([false, true])('keeps silent-stop tied to root substance despite a later child (root=%s)', async (rootHasText) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();
    ctx.turn.toolUses = 1;
    for (const [parent, hasText] of [[null, rootHasText], ['toolu_child', !rootHasText]] as const) {
      translateSdkMessage({
        type: 'assistant', parent_tool_use_id: parent,
        message: { content: hasText ? [{ type: 'text', text: 'answer' }] : [{ type: 'thinking', thinking: 'thinking' }] },
      }, queue, ctx);
    }
    expect(ctx.turn.lastAssistantMsgHadSubstance).toBe(rootHasText);
    translateSdkMessage({ type: 'result' }, queue, ctx);
    const events = await collect(queue);
    const done = events.find((event) => event.type === 'done');
    expect((done?.data as { silentStop?: boolean }).silentStop).toBe(rootHasText ? undefined : true);
  });

  it.each([null, undefined])('keeps root text and thinking live after a child envelope (parent=%s)', async (parent) => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();
    for (const [uuid, parentId] of [['root-envelope', null], ['child-envelope', 'toolu_child']]) {
      translateSdkMessage({
        type: 'assistant', uuid, parent_tool_use_id: parentId,
        message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: uuid }] },
      }, queue, ctx);
    }
    translateSdkMessage({
      type: 'stream_event', parent_tool_use_id: parent,
      event: { type: 'message_start', message: { id: 'root-request', model: 'claude-opus-4-6' } },
    }, queue, ctx);
    for (const delta of [
      { type: 'text_delta', text: 'root partial' },
      { type: 'thinking_delta', thinking: 'root thinking' },
    ]) {
      translateSdkMessage({
        type: 'stream_event', parent_tool_use_id: parent,
        event: { type: 'content_block_delta', delta },
      }, queue, ctx);
    }
    const events = (await collect(queue)).filter((event) => ['text', 'thinking'].includes(event.type));
    expect(events).toHaveLength(5);
    expect(events[1].agentMeta?.parentUuid).toBe('toolu_child');
    for (const event of events.slice(2)) {
      expect(event.agentMeta).toMatchObject({ uuid: 'root-envelope', requestId: 'root-request' });
      expect(event.agentMeta).not.toHaveProperty('parentUuid');
    }
  });

  it('attributes pre-envelope text deltas to the current message_start request', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();
    ctx.rt.lastAssistantMeta = {
      uuid: 'previous-assistant',
      requestId: 'msg_previous',
      sdkSessionId: 'sdk-session',
    };

    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-start',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        event: {
          type: 'message_start',
          message: {
            id: 'msg_current',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 1 },
          },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-delta',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'partial reply' },
        },
      },
      queue,
      ctx,
    );

    const textEvent = (await collect(queue)).find((event) => event.type === 'text');
    expect(textEvent?.agentMeta).toMatchObject({
      requestId: 'msg_current',
      sdkSessionId: 'sdk-session',
    });
  });

  it('emits live deltas before the final assistant text block', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    for (const [uuid, text] of [
      ['stream-1', 'Hello '],
      ['stream-2', 'world'],
    ] as const) {
      translateSdkMessage(
        {
          type: 'stream_event',
          uuid,
          session_id: 'sdk-session',
          parent_tool_use_id: null,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        },
        queue,
        ctx,
      );
    }
    translateSdkMessage(
      {
        type: 'assistant',
        uuid: 'assistant-final',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        message: {
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: 'Hello world' }],
        },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toEqual([
      expect.objectContaining({
        type: 'text',
        data: { text: 'Hello ', isFinal: false },
        source: 'claude-code',
      }),
      expect.objectContaining({
        type: 'text',
        data: { text: 'world', isFinal: false },
        source: 'claude-code',
      }),
      expect.objectContaining({
        type: 'text',
        data: { text: 'Hello world', isFinal: true },
        source: 'claude-code',
      }),
    ]);
    expect(textEvents[2]?.data).not.toHaveProperty('isFullText');
  });

  it('keeps multiple final text blocks marked as local blocks rather than full-message replacements', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'assistant',
        uuid: 'assistant-multi-block',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        message: {
          model: 'claude-opus-4-6',
          content: [
            { type: 'text', text: 'first' },
            { type: 'text', text: 'second' },
          ],
        },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents.map((event) => event.data)).toEqual([
      { text: 'first', isFinal: true },
      { text: 'second', isFinal: true },
    ]);
  });

  it('does not emit a leaked Grok stop token as assistant text', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'assistant',
        uuid: 'assistant-eos',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        message: {
          model: 'grok-4.6',
          content: [{ type: 'text', text: '<|eos|>' }],
        },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toEqual([]);
    expect(ctx.turn.hasEmittedText).toBe(false);
    expect(ctx.turn.uiEmittedText).toBe('');
    expect(ctx.turn.lastAssistantMsgHadSubstance).toBe(true);
  });

  it('does not emit a repeated Grok stop token as assistant text', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'assistant',
        uuid: 'assistant-eos-repeat',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        message: {
          model: 'grok-4.6',
          content: [{ type: 'text', text: '<|eos|><|eos|>' }],
        },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toEqual([]);
    expect(ctx.turn.hasEmittedText).toBe(false);
    expect(ctx.turn.uiEmittedText).toBe('');
    expect(ctx.turn.lastAssistantMsgHadSubstance).toBe(true);
  });

  it('does not emit a stop token split across streaming deltas', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    for (const [uuid, text] of [
      ['stream-eos-1', '<|eo'],
      ['stream-eos-2', 's|>'],
    ] as const) {
      translateSdkMessage(
        {
          type: 'stream_event',
          uuid,
          session_id: 'sdk-session',
          parent_tool_use_id: null,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        },
        queue,
        ctx,
      );
    }

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toEqual([]);
    expect(ctx.turn.hasEmittedText).toBe(false);
    expect(ctx.turn.uiEmittedText).toBe('');
  });

  it('does not emit a stop token split as a single-character prefix', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    for (const [uuid, text] of [
      ['stream-lt-1', '<'],
      ['stream-lt-2', '|eos|>'],
    ] as const) {
      translateSdkMessage(
        {
          type: 'stream_event',
          uuid,
          session_id: 'sdk-session',
          parent_tool_use_id: null,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        },
        queue,
        ctx,
      );
    }

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toEqual([]);
    expect(ctx.turn.hasEmittedText).toBe(false);
    expect(ctx.turn.uiEmittedText).toBe('');
  });

  it('does not emit leading whitespace from a split standalone stop token', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    for (const [uuid, text] of [
      ['stream-ws-1', '  <|eo'],
      ['stream-ws-2', 's|>'],
    ] as const) {
      translateSdkMessage(
        {
          type: 'stream_event',
          uuid,
          session_id: 'sdk-session',
          parent_tool_use_id: null,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        },
        queue,
        ctx,
      );
    }

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toEqual([]);
    expect(ctx.turn.hasEmittedText).toBe(false);
    expect(ctx.turn.uiEmittedText).toBe('');
  });

  it('keeps an embedded stop token in streamed assistant prose', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    for (const [uuid, text] of [
      ['stream-embed-1', 'The token is '],
      ['stream-embed-2', '<|eos|>'],
    ] as const) {
      translateSdkMessage(
        {
          type: 'stream_event',
          uuid,
          session_id: 'sdk-session',
          parent_tool_use_id: null,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        },
        queue,
        ctx,
      );
    }

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents.map((event) => event.data)).toEqual([
      { text: 'The token is ', isFinal: false },
      { text: '<|eos|>', isFinal: false },
    ]);
    expect(ctx.turn.uiEmittedText).toBe('The token is <|eos|>');
  });

  it('keeps later tool-loop prose after a final assistant envelope', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'assistant',
        uuid: 'assistant-first',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        message: {
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: '先看一眼。' }],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-second',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '再改一处。' } },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents.map((event) => event.data)).toEqual([
      { text: '先看一眼。', isFinal: true },
      { text: '再改一处。', isFinal: false },
    ]);
    expect(ctx.turn.uiEmittedText).toBe('先看一眼。再改一处。');
  });

  it('does not mix concurrent stream prefixes when sanitizing stop tokens', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-a',
        session_id: 'sdk-session',
        parent_tool_use_id: 'toolu-a',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '<|eo' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-b',
        session_id: 'sdk-session',
        parent_tool_use_id: 'toolu-b',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'answer' } },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toEqual([
      expect.objectContaining({
        data: { text: 'answer', isFinal: false },
        agentMeta: expect.objectContaining({ parentUuid: 'toolu-b' }),
      }),
    ]);
    expect(ctx.turn.uiEmittedText).toBe('');
    expect(ctx.rt.streamStopTokenByKey.get('toolu-a:0')).toEqual({
      pending: '<|eo',
      emitted: false,
    });
  });

  it('still drops a split stop token after another stream has emitted prose', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-a-1',
        session_id: 'sdk-session',
        parent_tool_use_id: 'toolu-a',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '<|eo' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-b',
        session_id: 'sdk-session',
        parent_tool_use_id: 'toolu-b',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'answer' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-a-2',
        session_id: 'sdk-session',
        parent_tool_use_id: 'toolu-a',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 's|>' } },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toEqual([
      expect.objectContaining({
        data: { text: 'answer', isFinal: false },
        agentMeta: expect.objectContaining({ parentUuid: 'toolu-b' }),
      }),
    ]);
    expect(ctx.turn.uiEmittedText).toBe('');
    expect(ctx.rt.streamStopTokenByKey.get('toolu-a:0')).toEqual({
      pending: '<|eos|>',
      emitted: false,
    });
  });

  it('still drops a later standalone stop token after earlier same-stream prose', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'assistant',
        uuid: 'assistant-first',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        message: {
          model: 'grok-4.6',
          content: [{ type: 'text', text: '先看一眼。' }],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-eos',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '<|eos|>' } },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents.map((event) => event.data)).toEqual([
      { text: '先看一眼。', isFinal: true },
    ]);
    expect(ctx.turn.uiEmittedText).toBe('先看一眼。');
    expect(ctx.rt.streamStopTokenByKey.get('__main__:0')).toEqual({
      pending: '<|eos|>',
      emitted: false,
    });
  });

  it('drops a later text-block leftover after earlier prose in the same envelope', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'block-0',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '先看一眼。' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'block-1-start',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'block-1',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '<|eos|>' } },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents.map((event) => event.data)).toEqual([
      { text: '先看一眼。', isFinal: false },
    ]);
    expect(ctx.rt.streamStopTokenByKey.get('__main__:1')).toEqual({
      pending: '<|eos|>',
      emitted: false,
    });
  });

  it('keeps a result fallback tail unmarked so it cannot replace accumulated streaming text', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'stream_event',
        uuid: 'stream-prefix',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'result',
        result: 'Hello world',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      queue,
      ctx,
    );

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents.map((event) => event.data)).toEqual([
      { text: 'Hello ', isFinal: false },
      { text: 'world', isFinal: false },
    ]);
  });
});

describe('Claude Code translator subagent model attribution', () => {
  it('keeps an early full child model without publishing a temporary task id', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'stream_event',
        parent_tool_use_id: 'toolu_agent_a',
        event: {
          type: 'message_start',
          message: { model: 'codex/gpt-5.6-sol', usage: { input_tokens: 0 } },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        uuid: 'child-assistant',
        session_id: 'sdk-session',
        parent_tool_use_id: 'toolu_agent_a',
        message: {
          model: 'codex/gpt-5.6-sol',
          content: [{ type: 'text', text: 'child answer' }],
        },
      },
      queue,
      ctx,
    );

    const events = await collect(queue);
    expect(events.find((event) => event.type === 'agent_task_update')).toBeUndefined();
    expect(events.find((event) => event.type === 'text')?.agentMeta).toEqual(
      expect.objectContaining({
        parentUuid: 'toolu_agent_a',
        model: 'codex/gpt-5.6-sol',
      }),
    );
  });

  it('publishes the saved child model when the stable task id arrives', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_agent_a',
        message: { model: 'codex/gpt-5.6-sol', content: [] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'agent-a',
        tool_use_id: 'toolu_agent_a',
        task_type: 'local_agent',
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event): event is AgentTaskUpdateEvent => event.type === 'agent_task_update',
    );
    expect(taskUpdates).toHaveLength(1);
    expect(taskUpdates[0]?.data).toMatchObject({
      taskId: 'agent-a',
      parentToolUseId: 'toolu_agent_a',
      status: 'running',
      model: 'codex/gpt-5.6-sol',
    });
  });

  it('keeps the child actual model on the later terminal task update', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_agent_a',
        message: { model: 'codex/gpt-5.6-sol', content: [] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent-a',
        tool_use_id: 'toolu_agent_a',
        status: 'completed',
        usage: { total_tokens: 42 },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event): event is AgentTaskUpdateEvent =>
        event.type === 'agent_task_update',
    );
    expect(taskUpdates).toHaveLength(1);
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      taskId: 'agent-a',
      parentToolUseId: 'toolu_agent_a',
      status: 'completed',
      model: 'codex/gpt-5.6-sol',
    });
  });

  it('does not reopen a terminal task when the full child assistant arrives late', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent-a',
        tool_use_id: 'toolu_agent_a',
        status: 'completed',
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_agent_a',
        message: { model: 'codex/gpt-5.6-sol', content: [] },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      taskId: 'agent-a',
      parentToolUseId: 'toolu_agent_a',
      status: 'completed',
      model: 'codex/gpt-5.6-sol',
      subagentObservation: {
        kind: 'terminal',
        logicalSubagentId: 'agent-a',
        parentToolUseId: 'toolu_agent_a',
      },
    });
  });

  it('preserves a terminal task_updated status when the full child assistant arrives late', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_agent_a', content: 'launched' }],
        },
        toolUseResult: {
          isAsync: true,
          agentId: 'agent-a',
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'agent-a',
        patch: { status: 'completed' },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_agent_a',
        message: { model: 'codex/gpt-5.6-sol', content: [] },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      taskId: 'agent-a',
      parentToolUseId: 'toolu_agent_a',
      status: 'completed',
      model: 'codex/gpt-5.6-sol',
      subagentObservation: {
        kind: 'terminal',
        logicalSubagentId: 'agent-a',
        parentToolUseId: 'toolu_agent_a',
      },
    });
  });

  it('keeps two concurrent subagent stream models isolated from the parent agent', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    for (const parentToolUseId of ['toolu_agent_a', 'toolu_agent_b']) {
      translateSdkMessage(
        {
          type: 'stream_event',
          uuid: `stream-${parentToolUseId}`,
          session_id: 'sdk-session',
          parent_tool_use_id: parentToolUseId,
          event: {
            type: 'message_start',
            message: { model: 'gpt-5.6-sol', usage: { input_tokens: 0 } },
          },
        },
        queue,
        ctx,
      );
    }

    translateSdkMessage(
      {
        type: 'assistant',
        uuid: 'parent-assistant',
        session_id: 'sdk-session',
        parent_tool_use_id: null,
        message: { model: 'claude-opus-4-6', content: [] },
      },
      queue,
      ctx,
    );

    for (const [parentToolUseId, text] of [
      ['toolu_agent_a', 'answer A'],
      ['toolu_agent_b', 'answer B'],
    ] as const) {
      translateSdkMessage(
        {
          type: 'stream_event',
          uuid: `stream-${parentToolUseId}`,
          session_id: 'sdk-session',
          parent_tool_use_id: parentToolUseId,
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        },
        queue,
        ctx,
      );
    }

    const textEvents = (await collect(queue)).filter((event) => event.type === 'text');
    expect(textEvents).toHaveLength(2);
    expect(textEvents.map((event) => event.agentMeta)).toEqual([
      expect.objectContaining({ parentUuid: 'toolu_agent_a', model: 'gpt-5.6-sol' }),
      expect.objectContaining({ parentUuid: 'toolu_agent_b', model: 'gpt-5.6-sol' }),
    ]);
  });

  it('projects async Agent resolvedModel into the task update as the authoritative label', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_agent_a',
              content: [{ type: 'text', text: 'Async agent launched successfully.' }],
            },
          ],
        },
        tool_use_result: {
          isAsync: true,
          status: 'async_launched',
          agentId: 'agent-a',
          resolvedModel: 'codex/gpt-5.6-sol',
        },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates).toHaveLength(1);
    expect(taskUpdates[0].data).toEqual({
      provider: 'claude-code',
      taskId: 'agent-a',
      parentToolUseId: 'toolu_agent_a',
      status: 'running',
      model: 'codex/gpt-5.6-sol',
      subagentObservation: {
        kind: 'spawn',
        logicalSubagentId: 'agent-a',
        parentToolUseId: 'toolu_agent_a',
      },
    });
  });

  it('does not downgrade a terminal task when the async launch receipt arrives late', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const onSubagentTaskLaunched = vi.fn();
    const ctx = createCtx({ onSubagentTaskLaunched });

    translateSdkMessage(
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent-a',
        tool_use_id: 'toolu_agent_a',
        status: 'completed',
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_agent_a',
              content: [{ type: 'text', text: 'Async agent launched successfully.' }],
            },
          ],
        },
        tool_use_result: {
          isAsync: true,
          status: 'async_launched',
          agentId: 'agent-a',
          prompt: 'Survey the codebase',
          resolvedModel: 'codex/gpt-5.6-sol',
        },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      taskId: 'agent-a',
      parentToolUseId: 'toolu_agent_a',
      status: 'completed',
      model: 'codex/gpt-5.6-sol',
    });
    expect(onSubagentTaskLaunched).not.toHaveBeenCalled();
  });

  it('keeps the internal terminal latch when task_started/task_progress arrive late (projection unchanged)', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent-a',
        tool_use_id: 'toolu_agent_a',
        status: 'failed',
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'task_progress',
        task_id: 'agent-a',
        tool_use_id: 'toolu_agent_a',
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_agent_a',
        message: { model: 'codex/gpt-5.6-sol', content: [] },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event): event is AgentTaskUpdateEvent =>
        event.type === 'agent_task_update',
    );
    const progressFrame = taskUpdates.find(
      (event) => event.data.subagentObservation?.kind === 'progress'
        && event.data.taskId === 'agent-a',
    );
    expect(progressFrame?.data.status).toBe('running');
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      status: 'failed',
      model: 'codex/gpt-5.6-sol',
    });
  });

  it('projects a synchronous completed Agent result with its actual model and usage', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const onSubagentTaskLaunched = vi.fn();
    const ctx = createCtx({ onSubagentTaskLaunched });

    translateSdkMessage(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_sync_agent',
              content: [{ type: 'text', text: 'The agent completed successfully.' }],
            },
          ],
        },
        toolUseResult: {
          status: 'completed',
          agentId: 'agent-sync',
          prompt: 'Review the current changes',
          resolvedModel: 'vendor-a/model-sol',
          totalTokens: 22_113,
          totalToolUseCount: 0,
          totalDurationMs: 4_949,
        },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates).toHaveLength(1);
    expect(taskUpdates[0].data).toEqual({
      provider: 'claude-code',
      taskId: 'agent-sync',
      parentToolUseId: 'toolu_sync_agent',
      status: 'completed',
      model: 'vendor-a/model-sol',
      usage: { totalTokens: 22_113, toolUses: 0, durationMs: 4_949 },
      subagentObservation: {
        kind: 'spawn',
        logicalSubagentId: 'agent-sync',
        parentToolUseId: 'toolu_sync_agent',
      },
    });
    expect(onSubagentTaskLaunched).not.toHaveBeenCalled();
  });

  it('accepts snake_case fields from a synchronous completed Agent result', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_sync_agent', content: 'done' }],
        },
        tool_use_result: {
          status: 'completed',
          agent_id: 'agent-sync',
          resolved_model: 'provider-b/model-terra',
          total_tokens: 84,
          total_tool_use_count: 2,
          total_duration_ms: 1_250,
        },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates[0]?.data).toMatchObject({
      taskId: 'agent-sync',
      parentToolUseId: 'toolu_sync_agent',
      status: 'completed',
      model: 'provider-b/model-terra',
      usage: { totalTokens: 84, toolUses: 2, durationMs: 1_250 },
      subagentObservation: { kind: 'spawn' },
    });
  });

  it('uses a child runtime model when a completed Agent result has no resolvedModel', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'assistant',
        message: {
          model: 'claude-opus-4-6',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_sync_agent',
              name: 'Agent',
              input: { prompt: 'Review changes', model: 'requested-model' },
            },
          ],
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_sync_agent',
        message: { model: 'vendor-runtime/model-actual', content: [] },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_sync_agent', content: 'done' }],
        },
        toolUseResult: {
          status: 'completed',
          agentId: 'agent-sync',
        },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      taskId: 'agent-sync',
      parentToolUseId: 'toolu_sync_agent',
      status: 'completed',
      model: 'vendor-runtime/model-actual',
      subagentObservation: { kind: 'spawn' },
    });
    expect(taskUpdates.at(-1)?.data).not.toMatchObject({ model: 'requested-model' });
  });

  it('lets a full child assistant replace an earlier stream model when no resolvedModel exists', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'stream_event',
        parent_tool_use_id: 'toolu_sync_agent',
        event: {
          type: 'message_start',
          message: { model: 'vendor-stream/model-early', usage: { input_tokens: 0 } },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_sync_agent', content: 'done' }],
        },
        toolUseResult: { status: 'completed', agentId: 'agent-sync' },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_sync_agent',
        message: { model: 'vendor-assistant/model-actual', content: [] },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates.at(-2)?.data).toMatchObject({
      taskId: 'agent-sync',
      status: 'completed',
      model: 'vendor-stream/model-early',
      subagentObservation: { kind: 'spawn' },
    });
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      taskId: 'agent-sync',
      status: 'completed',
      model: 'vendor-assistant/model-actual',
      subagentObservation: { kind: 'terminal' },
    });
  });

  it('keeps resolvedModel authoritative over a later full child assistant', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_sync_agent', content: 'done' }],
        },
        toolUseResult: {
          status: 'completed',
          agentId: 'agent-sync',
          resolvedModel: 'vendor-resolved/model-authoritative',
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_sync_agent',
        message: { model: 'vendor-assistant/model-late', content: [] },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      taskId: 'agent-sync',
      status: 'completed',
      model: 'vendor-resolved/model-authoritative',
    });
  });

  it('repairs zero task tokens from host usage and preserves zero tool uses', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const usageByTaskId = new Map([
      ['agent-a', 185],
      ['agent-b', 230],
    ]);
    const ctx = createCtx({
      getSubagentTaskUsage: (taskId) => {
        const totalTokens = usageByTaskId.get(taskId);
        return totalTokens === undefined ? undefined : { totalTokens };
      },
    });

    const stream = (
      parentToolUseId: string,
      event: Record<string, unknown>,
    ) => translateSdkMessage(
      {
        type: 'stream_event',
        session_id: 'sdk-session',
        parent_tool_use_id: parentToolUseId,
        event,
      },
      queue,
      ctx,
    );

    stream('toolu_agent_a', {
      type: 'message_start',
      message: {
        model: 'codex/gpt-5.6-terra',
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 5,
        },
      },
    });
    stream('toolu_agent_b', {
      type: 'message_start',
      message: { model: 'codex/gpt-5.6-sol', usage: { input_tokens: 200 } },
    });
    stream('toolu_agent_a', {
      type: 'message_delta',
      usage: { input_tokens: 0, output_tokens: 10 },
    });
    stream('toolu_agent_b', {
      type: 'message_delta',
      usage: { input_tokens: 0, output_tokens: 30 },
    });
    for (const [taskId, parentToolUseId] of [
      ['agent-a', 'toolu_agent_a'],
      ['agent-b', 'toolu_agent_b'],
    ] as const) {
      translateSdkMessage(
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          tool_use_id: parentToolUseId,
          status: 'completed',
          usage: { total_tokens: 0, tool_uses: 0, duration_ms: 1000 },
        },
        queue,
        ctx,
      );
    }

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates.map((event) => event.data)).toEqual([
      expect.objectContaining({
        taskId: 'agent-a',
        parentToolUseId: 'toolu_agent_a',
        model: 'codex/gpt-5.6-terra',
        usage: { totalTokens: 185, toolUses: 0, durationMs: 1000 },
      }),
      expect.objectContaining({
        taskId: 'agent-b',
        parentToolUseId: 'toolu_agent_b',
        model: 'codex/gpt-5.6-sol',
        usage: { totalTokens: 230, toolUses: 0, durationMs: 1000 },
      }),
    ]);
  });

  it('keeps resolvedModel authoritative over the child stream model', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_agent_a', content: 'launched' }],
        },
        toolUseResult: {
          isAsync: true,
          agentId: 'agent-a',
          resolvedModel: 'codex/gpt-5.6-terra',
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        parent_tool_use_id: 'toolu_agent_a',
        event: {
          type: 'message_start',
          message: { model: 'gpt-5.6-terra', usage: { input_tokens: 100 } },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent-a',
        status: 'completed',
        usage: { total_tokens: 42 },
      },
      queue,
      ctx,
    );

    const taskUpdates = (await collect(queue)).filter(
      (event) => event.type === 'agent_task_update',
    );
    expect(taskUpdates.at(-1)?.data).toMatchObject({
      taskId: 'agent-a',
      parentToolUseId: 'toolu_agent_a',
      model: 'codex/gpt-5.6-terra',
      usage: { totalTokens: 42 },
    });
  });

  it('captures non-streamed child assistant usage without overwriting parent context or double-counting streamed requests', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const ctx = createCtx();

    translateSdkMessage(
      {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_start',
          message: {
            id: 'msg_root_1',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 1_000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 200 },
          },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'message_delta',
          usage: { input_tokens: 1_000, output_tokens: 80, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 200 },
        },
      },
      queue,
      ctx,
    );
    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_root_1',
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: 'delegating' }],
          usage: { input_tokens: 1_000, output_tokens: 80, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 200 },
        },
      },
      queue,
      ctx,
    );

    translateSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_agent_sub',
        message: {
          id: 'msg_sub_1',
          model: 'claude-haiku-4-5',
          content: [{ type: 'text', text: 'subagent answer' }],
          usage: { input_tokens: 400, output_tokens: 120, cache_read_input_tokens: 600, cache_creation_input_tokens: 50 },
        },
      },
      queue,
      ctx,
    );

    expect(ctx.tracker.snapshot().contextTokens).toBe(51_200);

    translateSdkMessage(
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        usage: { input_tokens: 1_400, output_tokens: 200, cache_read_input_tokens: 50_600, cache_creation_input_tokens: 250 },
        modelUsage: {
          'claude-opus-4-6': { inputTokens: 1_000, outputTokens: 80, cacheReadInputTokens: 50_000, cacheCreationInputTokens: 200 },
          'claude-haiku-4-5': { inputTokens: 400, outputTokens: 120, cacheReadInputTokens: 600, cacheCreationInputTokens: 50 },
        },
      },
      queue,
      ctx,
    );

    const events = await collect(queue);
    const done = events.find((event) => event.type === 'done');
    const { usageSegments } = done?.data as {
      usageSegments: { [MODEL_REQUEST_SOURCE]?: unknown; [MODEL_SUBAGENT_USAGE]?: unknown }[];
    };
    expect(usageSegments.map(row => row[MODEL_REQUEST_SOURCE])).toEqual([
      { agent: 'claude-code', messageId: 'msg_root_1' }, { agent: 'claude-code', messageId: 'msg_sub_1' },
    ]);
    expect(usageSegments.map(row => row[MODEL_SUBAGENT_USAGE])).toEqual([
      undefined, { childId: 'toolu_agent_sub', includedInTurnTotal: true },
    ]);
    expect(JSON.stringify(usageSegments)).not.toContain('msg_root_1');
    expect(done?.data).toMatchObject({
      usageSegmentsComplete: true,
      usageSegments: [
        expect.objectContaining({
          model: 'claude-opus-4-6',
          inputTokens: 1_000,
          outputTokens: 80,
          cacheReadTokens: 50_000,
          cacheCreateTokens: 200,
          complete: true,
        }),
        expect.objectContaining({
          model: 'claude-haiku-4-5',
          inputTokens: 400,
          outputTokens: 120,
          cacheReadTokens: 600,
          cacheCreateTokens: 50,
          complete: true,
        }),
      ],
    });
  });
});
