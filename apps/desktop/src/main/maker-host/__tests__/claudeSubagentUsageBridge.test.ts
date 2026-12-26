import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { CLAUDE_SUBAGENT_PROMPT_ESTIMATE, MODEL_REQUEST_SOURCE, MODEL_SUBAGENT_USAGE } from '@cindy/maker-core/tool-lifecycle';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue.js';
import { UsageTracker } from '../../../../../../packages/maker-core/src/agents/shared/usage-tracker.js';
import { translateSdkMessage, newRuntimeState, type TurnState } from '../../../../../../packages/maker-core/src/agents/claude-code/translator.js';
import { type AgentEvent } from '../../../../../../packages/maker-core/src/types/events.js';
import { computeModelUsageDeltas, type ModelUsageCumulative } from '../../usage/modelUsageDelta.js';
import { buildClaudeTurnUsageDetails, normalizeTurnUsageSegments, resolveClaudeTurnCostSinks } from '../../usage/turnCostCalculator.js';


import {
  ClaudeSubagentUsageBridge,
  createClaudeSubagentUsageRequestTransform,
  createClaudeSubagentUsageResponseObserver,
} from '../claude-subagent-usage-bridge.js';

function requestPayload(model: string, prompt: string): Record<string, unknown> {
  return {
    model,
    messages: [
      { role: 'user', content: '<system-reminder>context</system-reminder>' },
      { role: 'user', content: prompt },
    ],
  };
}

function requestBody(model: string, prompt: string): Buffer {
  return Buffer.from(JSON.stringify(requestPayload(model, prompt)));
}

function reserveRequest(
  bridge: ClaudeSubagentUsageBridge,
  reqId: number,
  model: string,
  prompt: string,
): void {
  const transform = createClaudeSubagentUsageRequestTransform(bridge);
  expect(transform(requestPayload(model, prompt), {
    reqId,
    method: 'POST',
    url: '/v1/messages',
    headers: {},
  })).toBeNull();
}

function sse(inputTokens: number, outputTokens: number, cacheReadTokens = 0): Buffer {
  const frames = [
    {
      type: 'message_start',
      message: {
        usage: {
          input_tokens: inputTokens,
          cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: 0,
          output_tokens: 0,
        },
      },
    },
    { type: 'message_delta', usage: { input_tokens: 0, output_tokens: outputTokens } },
    { type: 'message_stop' },
  ];
  return Buffer.from(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
}

function openObservation(
  bridge: ClaudeSubagentUsageBridge,
  reqId: number,
  model: string,
  prompt: string,
) {
  const observer = createClaudeSubagentUsageResponseObserver(bridge);
  const sink = observer({
    reqId,
    method: 'POST',
    url: '/v1/messages',
    upstreamBase: 'https://example.com',
    status: 200,
    requestHeaders: {},
    responseHeaders: { 'content-type': 'text/event-stream' },
    requestBody: requestBody(model, prompt),
  });
  expect(sink).toBeTruthy();
  return sink;
}

function observe(
  bridge: ClaudeSubagentUsageBridge,
  reqId: number,
  model: string,
  prompt: string,
  response: Buffer,
): void {
  reserveRequest(bridge, reqId, model, prompt);
  const sink = openObservation(bridge, reqId, model, prompt);
  sink?.onData?.(response);
  sink?.onEnd?.();
}

describe('ClaudeSubagentUsageBridge', () => {
  it('attributes concurrent responses by prompt and uses latest input plus cumulative output', () => {
    const bridge = new ClaudeSubagentUsageBridge();
    bridge.registerTask({
      taskId: 'agent-a',
      parentToolUseId: 'toolu-a',
      prompt: 'Solve calculator problem A',
      model: 'codex/gpt-5.6-terra',
    });
    bridge.registerTask({
      taskId: 'agent-b',
      parentToolUseId: 'toolu-b',
      prompt: 'Solve calculator problem B',
      model: 'codex/gpt-5.6-terra',
    });

    observe(bridge, 1, 'codex/gpt-5.6-terra', 'Solve calculator problem A', sse(100, 10, 20));
    observe(bridge, 2, 'codex/gpt-5.6-terra', 'Solve calculator problem B', sse(200, 30));
    observe(bridge, 3, 'codex/gpt-5.6-terra', 'Solve calculator problem A', sse(150, 5, 20));

    expect(bridge.getTaskUsage('agent-a')).toEqual({ totalTokens: 185 });
    expect(bridge.getTaskUsage('agent-b')).toEqual({ totalTokens: 230 });
  });

  it('does not observe unrelated parent-agent requests', () => {
    const bridge = new ClaudeSubagentUsageBridge();
    bridge.registerTask({
      taskId: 'agent-a',
      parentToolUseId: 'toolu-a',
      prompt: 'Solve calculator problem A',
      model: 'codex/gpt-5.6-terra',
    });
    reserveRequest(bridge, 1, 'claude-opus-4-6', 'Parent prompt');
    const observer = createClaudeSubagentUsageResponseObserver(bridge);
    const sink = observer({
      reqId: 1,
      method: 'POST',
      url: '/v1/messages',
      upstreamBase: 'https://example.com',
      status: 200,
      requestHeaders: {},
      responseHeaders: { 'content-type': 'text/event-stream' },
      requestBody: requestBody('claude-opus-4-6', 'Parent prompt'),
    });

    expect(sink).toBeNull();
    expect(bridge.getTaskUsage('agent-a')).toBeUndefined();
  });

  it('keeps the request reservation through a recoverable non-2xx response', () => {
    const bridge = new ClaudeSubagentUsageBridge();
    bridge.registerTask({
      taskId: 'agent-a',
      parentToolUseId: 'toolu-a',
      prompt: 'Solve calculator problem A',
      model: 'codex/gpt-5.6-terra',
    });
    reserveRequest(bridge, 1, 'codex/gpt-5.6-terra', 'Solve calculator problem A');

    const observer = createClaudeSubagentUsageResponseObserver(bridge);
    const context = {
      reqId: 1,
      method: 'POST',
      url: '/v1/messages',
      upstreamBase: 'https://example.com',
      requestHeaders: {},
      requestBody: requestBody('codex/gpt-5.6-terra', 'Solve calculator problem A'),
    } as const;
    expect(observer({
      ...context,
      status: 400,
      responseHeaders: { 'content-type': 'application/json' },
    })).toBeNull();

    const sink = observer({
      ...context,
      status: 200,
      responseHeaders: { 'content-type': 'text/event-stream' },
    });
    expect(sink).toBeTruthy();
    sink?.onData?.(sse(100, 10));
    sink?.onEnd?.();

    expect(bridge.getTaskUsage('agent-a')).toEqual({ totalTokens: 110 });
  });

  it('does not evict a task reserved by an in-flight response at the tracking limit', () => {
    const bridge = new ClaudeSubagentUsageBridge();
    bridge.registerTask({
      taskId: 'agent-inflight',
      parentToolUseId: 'toolu-inflight',
      prompt: 'Solve the slow calculator problem',
      model: 'codex/gpt-5.6-terra',
    });
    reserveRequest(bridge, 1, 'codex/gpt-5.6-terra', 'Solve the slow calculator problem');
    const sink = openObservation(
      bridge,
      1,
      'codex/gpt-5.6-terra',
      'Solve the slow calculator problem',
    );

    for (let index = 0; index < 205; index += 1) {
      bridge.registerTask({
        taskId: `agent-${index}`,
        parentToolUseId: `toolu-${index}`,
        prompt: `Solve calculator problem ${index}`,
        model: 'codex/gpt-5.6-terra',
      });
    }

    sink?.onData?.(sse(100, 10));
    sink?.onEnd?.();
    expect(bridge.getTaskUsage('agent-inflight')).toEqual({ totalTokens: 110 });
  });

  it('rejects reservation overflow without dropping protection for older in-flight responses', () => {
    const bridge = new ClaudeSubagentUsageBridge();
    bridge.registerTask({
      taskId: 'agent-inflight',
      parentToolUseId: 'toolu-inflight',
      prompt: 'Solve the long-running calculator problem',
      model: 'codex/gpt-5.6-terra',
    });
    const payload = requestPayload(
      'codex/gpt-5.6-terra',
      'Solve the long-running calculator problem',
    );

    for (let reqId = 1; reqId <= 1_000; reqId += 1) {
      expect(bridge.reserveRequest(reqId, payload)).toBe('agent-inflight');
    }
    expect(bridge.reserveRequest(1_001, payload)).toBeNull();

    for (let index = 0; index < 205; index += 1) {
      bridge.registerTask({
        taskId: `agent-overflow-${index}`,
        parentToolUseId: `toolu-overflow-${index}`,
        prompt: `Solve overflow calculator problem ${index}`,
        model: 'codex/gpt-5.6-terra',
      });
    }

    const oldest = openObservation(
      bridge,
      1,
      'codex/gpt-5.6-terra',
      'Solve the long-running calculator problem',
    );
    oldest?.onData?.(sse(100, 10));
    oldest?.onEnd?.();

    expect(bridge.getTaskUsage('agent-inflight')).toEqual({ totalTokens: 110 });
    expect(bridge.reserveRequest(1_001, payload)).toBe('agent-inflight');
  });

  it('moves active streaming responses out of the pending cap while keeping their task protected', () => {
    const bridge = new ClaudeSubagentUsageBridge();
    bridge.registerTask({
      taskId: 'agent-streaming',
      parentToolUseId: 'toolu-streaming',
      prompt: 'Solve the streaming calculator problem',
      model: 'codex/gpt-5.6-terra',
    });
    const payload = requestPayload(
      'codex/gpt-5.6-terra',
      'Solve the streaming calculator problem',
    );
    const sinks: Array<ReturnType<typeof openObservation>> = [];

    for (let reqId = 1; reqId <= 1_001; reqId += 1) {
      expect(bridge.reserveRequest(reqId, payload)).toBe('agent-streaming');
      sinks.push(
        openObservation(
          bridge,
          reqId,
          'codex/gpt-5.6-terra',
          'Solve the streaming calculator problem',
        ),
      );
    }

    for (let index = 0; index < 205; index += 1) {
      bridge.registerTask({
        taskId: `agent-stream-pressure-${index}`,
        parentToolUseId: `toolu-stream-pressure-${index}`,
        prompt: `Solve stream pressure problem ${index}`,
        model: 'codex/gpt-5.6-terra',
      });
    }

    sinks[0]?.onData?.(sse(100, 10));
    sinks[0]?.onEnd?.();
    expect(bridge.getTaskUsage('agent-streaming')).toEqual({ totalTokens: 110 });
  });

  it('prefers the longest matching prompt when prompts overlap', () => {
    const bridge = new ClaudeSubagentUsageBridge();
    bridge.registerTask({
      taskId: 'agent-short',
      parentToolUseId: 'toolu-short',
      prompt: '修复认证问题',
      model: 'codex/gpt-5.6-terra',
    });
    bridge.registerTask({
      taskId: 'agent-long',
      parentToolUseId: 'toolu-long',
      prompt: '修复认证问题并补测试',
      model: 'codex/gpt-5.6-terra',
    });

    expect(bridge.reserveRequest(1, {
      model: 'codex/gpt-5.6-terra',
      messages: [{ role: 'user', content: '修复认证问题并补测试' }],
    })).toBe('agent-long');
  });

  it('keeps identical prompt tasks bound to request ids when responses arrive out of order', () => {
    const bridge = new ClaudeSubagentUsageBridge();
    for (const suffix of ['a', 'b']) {
      bridge.registerTask({
        taskId: `agent-${suffix}`,
        parentToolUseId: `toolu-${suffix}`,
        prompt: 'Solve the same calculator problem',
        model: 'codex/gpt-5.6-terra',
      });
    }

    reserveRequest(bridge, 1, 'codex/gpt-5.6-terra', 'Solve the same calculator problem');
    reserveRequest(bridge, 2, 'codex/gpt-5.6-terra', 'Solve the same calculator problem');

    const second = openObservation(
      bridge,
      2,
      'codex/gpt-5.6-terra',
      'Solve the same calculator problem',
    );
    second?.onData?.(sse(200, 20));
    second?.onEnd?.();
    const first = openObservation(
      bridge,
      1,
      'codex/gpt-5.6-terra',
      'Solve the same calculator problem',
    );
    first?.onData?.(sse(100, 10));
    first?.onEnd?.();

    expect(bridge.getTaskUsage('agent-a')).toEqual({ totalTokens: 110 });
    expect(bridge.getTaskUsage('agent-b')).toEqual({ totalTokens: 220 });
  });
});

function billingFixture() {
  const bridge = new ClaudeSubagentUsageBridge();
  const queue = createAsyncQueue<AgentEvent>();
  const sdkSessionId = 'sdk-session';
  const turn: TurnState = {
    text: '', toolUses: 0, apiCalls: 0, sawCompactBoundary: false, hasEmittedText: false,
    uiEmittedText: '', pendingApiError: null, interruptRequested: false, generation: 0,
    interruptGeneration: 0, lastAssistantMsgHadSubstance: true,
  };
  const ctx = {
    rt: newRuntimeState(), turn, tracker: new UsageTracker(),
    getModel: () => 'main-model', getSdkSessionId: () => sdkSessionId,
    getEffort: () => 'medium', getPermissionMode: () => 'auto', getLogTitle: () => undefined,
    log: { debug() {}, info() {}, warn() {} }, onSessionId() {},
    onSubagentTaskLaunched: (task: Parameters<typeof bridge.registerTask>[0]) =>
      bridge.registerTask(task),
    getSubagentTaskUsage: (id: string, sid?: string) => bridge.getTaskUsage(id, sid),
  };
  return { bridge, queue, sdkSessionId, ctx };
}

const cacheCases = [
  { name: 'missing read bucket, late 300k', start: { cache_creation_input_tokens: 0 }, aggregate: { cache_read_input_tokens: 300_000, cache_creation_input_tokens: 0 }, expected: null },
  { name: 'missing write bucket, late 300k', start: { cache_read_input_tokens: 0 }, aggregate: { cache_read_input_tokens: 0, cache_creation_input_tokens: 300_000 }, expected: null },
  { name: 'independent zero buckets', start: {}, aggregate: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, expected: 0.002 },
  { name: 'neither source reports cache', start: {}, aggregate: {}, expected: null },
  { name: 'SDK confirms 300k', start: {}, aggregate: {}, expected: 0.302 },
  { name: 'SDK observes 300k, aggregate agrees', start: {}, aggregate: { cache_read_input_tokens: 300_000, cache_creation_input_tokens: 0 }, expected: 0.302 },
  { name: 'unknown prior cache baseline', start: { cache_read_input_tokens: 300_000 }, aggregate: { cache_read_input_tokens: 300_000, cache_creation_input_tokens: 0 }, expected: null },
  { name: 'explicit zero buckets', start: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, aggregate: {}, expected: 0.002 },
] as const;

it.each([
  ...Object.entries({
    proxy: 0.0027, 'main-child-shared-id': 0.0027, 'sdk-only-total': 0.0027, 'sdk-only-total-partial-child': null, 'sdk-only-total-mismatch': 0.0027, 'sdk-and-proxy': 0.0027, legacy: null, truncated: null, 'foreign-session': null,
    untagged: null, 'late-launch': null, 'early-response': 0.0027, 'middle-delta': 0.304,
    'same-response-cycles': 0.3027, 'truncated-second-cycle': null, 'malformed-next-cycle': null, 'reused-request-id': 0.0074,
    'resumed-agent': 0.0054, 'ambiguous-resume': 0.0027, 'restarted-stream': 0.0027, 'restart-without-output': null,
  }).map(([mode, expected]) => ({ mode, name: mode, cache: undefined, expected })),
  ...cacheCases.map(cache => ({ mode: 'proxy', name: cache.name, cache, expected: cache.expected })),
])('prices the main model and only identifiable completed background requests ($name)',
  async ({ mode, cache, expected }) => {
    const { bridge, queue, sdkSessionId, ctx } = billingFixture();
    const model = 'child-model';
    const prompt = 'Count the blue flowers';
    bridge.registerTask({ taskId: 'finished-task', parentToolUseId: 'older-tool', prompt, model });
    const usage = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const childUsage = cache ? { input_tokens: 100, output_tokens: 10, ...cache.start } : {
      ...usage, cache_creation_input_tokens: 50,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 },
    };
    const sdkOnlyTotal = mode.startsWith('sdk-only-total');
    const splitResponse = mode === 'same-response-cycles' || mode === 'truncated-second-cycle';
    const repeatedId = mode === 'reused-request-id';
    const resumed = mode === 'resumed-agent' || mode === 'ambiguous-resume';
    const middleUsage = {
      input_tokens: 150, output_tokens: 12, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 80,
      cache_creation: { ephemeral_1h_input_tokens: 40 },
    };
    const emit = (msg: Parameters<typeof translateSdkMessage>[0]) => translateSdkMessage(msg, queue, ctx);
    function sdkRequest(id: string, model: string, parent?: string, sdkUsage = cache?.name.startsWith('SDK ')
      ? { ...usage, cache_read_input_tokens: 300_000 } : childUsage) {
      emit({ type: 'stream_event', parent_tool_use_id: parent, event: {
        type: 'message_start', message: { id, model, usage: parent ? sdkUsage : usage },
      } });
      if (parent && resumed) return;
      for (const event of [
        ...(parent && mode === 'middle-delta' ? [{ type: 'message_delta', usage: { cache_read_input_tokens: 300_000 } }] : []),
        { type: 'message_delta', usage: parent ? (cache?.name === 'SDK confirms 300k' ? sdkUsage : { output_tokens: sdkUsage.output_tokens }) : sdkOnlyTotal ? { output_tokens: 10 } : usage }, { type: 'message_stop' },
      ]) emit({ type: 'stream_event', parent_tool_use_id: parent, event });
    }
    if (cache?.name === 'unknown prior cache baseline') {
      emit({ type: 'result', result: 'previous turn', usage: { input_tokens: 20, output_tokens: 5 } });
    }
    sdkRequest(mode === 'main-child-shared-id' ? 'msg-child' : 'msg-main', 'main-model');
    if (mode !== 'late-launch') {
      emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-a', name: 'Agent', input: { prompt } }] } });
    }
    const launch = (parent = 'tool-a') => emit({
      type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: parent, content: 'launched' }] },
      tool_use_result: { isAsync: true, agentId: 'agent-a', resolvedModel: model, prompt },
    });
    if (mode !== 'early-response') launch();
    if (mode === 'sdk-and-proxy' || mode === 'middle-delta' || cache?.name.startsWith('SDK ')) sdkRequest('msg-child', model, 'tool-a');
    if (mode === 'sdk-and-proxy') {
      sdkRequest('msg-child', model, 'tool-a');
    }
    if (mode === 'same-response-cycles') {
      sdkRequest('msg-child', model, 'tool-a', { ...childUsage, cache_read_input_tokens: 300_000 });
    }
    if (repeatedId) {
      sdkRequest('msg-child', model, 'tool-a');
      emit({ type: 'user', parent_tool_use_id: 'tool-a', message: { content: [
        { type: 'tool_result', tool_use_id: 'inner-tool', content: 'ok' },
      ] } });
      sdkRequest('msg-child', model, 'tool-a', { ...childUsage, input_tokens: 200, output_tokens: 20 });
    }
    if (resumed) {
      emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-b', name: 'Agent', input: { prompt } }] } });
      launch('tool-b');
      sdkRequest('msg-child', model, 'tool-a');
      if (mode === 'resumed-agent') sdkRequest('msg-resumed', model, 'tool-b');
    }
    if (mode !== 'legacy') {
      const transform = createClaudeSubagentUsageRequestTransform(bridge);
      for (const reqId of resumed ? [3, 1, 4, 2] : [1, 2]) {
        transform(requestPayload(model, prompt), {
          reqId, method: 'POST', url: '/v1/messages',
          headers: {
            'x-claude-code-session-id': mode === 'foreign-session' ? 'foreign' : sdkSessionId,
            ...(mode === 'untagged' ? {} : { 'x-claude-code-agent-id': 'agent-a' }),
          },
        });
        const sink = createClaudeSubagentUsageResponseObserver(bridge)({
          reqId, method: 'POST', url: '/v1/messages', upstreamBase: 'https://example.test', status: 200,
          requestHeaders: {}, responseHeaders: { 'content-type': 'text/event-stream' },
          requestBody: requestBody(model, prompt),
        });
        const secondRequest = repeatedId && reqId === 2;
        const frames = [
          ...(splitResponse ? [
            { type: 'message_start', message: { id: 'msg-child', model, usage: { ...usage, output_tokens: 0 } } },
            { type: 'message_delta', usage: { output_tokens: 0 } }, { type: 'message_stop' },
          ] : []),
          ...(['restarted-stream', 'restart-without-output'].includes(mode) ? [
            { type: 'message_start', message: { id: 'abandoned', model, usage } },
            { type: 'message_delta', usage: middleUsage },
          ] : []),
          { type: 'message_start', message: { id: reqId > 2 ? 'msg-resumed' : 'msg-child', model, usage: {
            ...childUsage, ...(mode === 'sdk-only-total-partial-child' ? { cache_read_input_tokens: undefined } : {}), ...(splitResponse ? { cache_read_input_tokens: 300_000 } : {}),
            input_tokens: splitResponse ? undefined : secondRequest ? 200 : 100, output_tokens: 0,
          } } },
          ...(mode === 'middle-delta' ? [{ type: 'message_delta', usage: middleUsage }] : []),
          { type: 'message_delta', usage: {
            ...(mode === 'restart-without-output' ? {} : { output_tokens: secondRequest ? 20 : 10 }),
            ...(!cache ? { cache_creation: mode === 'sdk-and-proxy' ? { ephemeral_1h_input_tokens: 0 } : { ephemeral_5m_input_tokens: 20 } } : {}),
          } },
          ...(mode === 'truncated' || mode === 'truncated-second-cycle' ? [] : [{ type: 'message_stop' }]),
        ];
        sink?.onData?.(Buffer.from(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
        const tail = mode === 'malformed-next-cycle' ? 'data: {"type":"message_start"' : ': keepalive\n\ndata: [DONE]\n\n';
        sink?.onData?.(Buffer.from(tail));
        sink?.onEnd?.();
      }
    }
    if (mode === 'early-response') {
      emit({ type: 'system', subtype: 'task_notification', status: 'completed', task_id: 'agent-a', tool_use_id: 'tool-a' });
      launch();
    }
    const childInput = repeatedId ? 300 : mode === 'middle-delta' ? 150 : resumed ? 200 : 100;
    const childOutput = repeatedId ? 30 : mode === 'middle-delta' ? 12 : resumed ? 20 : 10;
    const reportedCache: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number } = cache?.aggregate ?? {
      cache_read_input_tokens: splitResponse || mode === 'middle-delta' ? 300_000 : 0,
      cache_creation_input_tokens: mode === 'middle-delta' ? 80 : resumed || repeatedId ? 100 : 50,
    };
    const priorTurn = cache?.name === 'unknown prior cache baseline';
    emit({ type: 'result', result: 'done', usage: sdkOnlyTotal ? { ...usage, input_tokens: mode === 'sdk-only-total-mismatch' ? 101 : 100 } : { input_tokens: childInput + (priorTurn ? 120 : 100), output_tokens: childOutput + (priorTurn ? 15 : 10), ...reportedCache } });
    queue.end();
    let segments = normalizeTurnUsageSegments([]);
    let complete = false;
    for await (const event of queue) {
      if (event.type !== 'done') continue;
      const done = event.data as { usageSegments?: unknown; usageSegmentsComplete?: boolean };
      if (!cache && ['proxy', 'sdk-and-proxy', 'sdk-only-total', 'sdk-only-total-mismatch'].includes(mode)) {
        const raw = done.usageSegments as Array<{ model: string; [MODEL_REQUEST_SOURCE]?: unknown; [MODEL_SUBAGENT_USAGE]?: unknown }>;
        const children = raw.filter(row => row.model === model);
        expect(children).toHaveLength(1);
        expect(children[0]![MODEL_REQUEST_SOURCE]).toEqual({ agent: 'claude-code', messageId: 'msg-child' });
        expect(children[0]![MODEL_SUBAGENT_USAGE]).toEqual({
          childId: 'tool-a', includedInTurnTotal: mode === 'sdk-only-total-mismatch' ? undefined : mode !== 'sdk-only-total',
        });
      }
      segments = normalizeTurnUsageSegments(done.usageSegments);
      complete = done.usageSegmentsComplete === true;
    }
    const childSegment = segments.find(segment => segment.model === model);
    if (mode === 'sdk-and-proxy') {
      const childSegments = segments.filter(segment => segment.model === model);
      expect(childSegments).toHaveLength(1);
      expect(childSegments[0]).toMatchObject({ complete: true, cacheCreate1hTokens: 30 });
    }
    if (mode === 'same-response-cycles') expect(childSegment).toMatchObject({ cacheReadTokens: 300_000, outputTokens: 10, complete: true });
    if (mode === 'truncated-second-cycle' || mode === 'malformed-next-cycle') expect(childSegment).toBeUndefined();
    if (repeatedId) {
      expect(segments.filter(s => s.model === model).map(s => [s.inputTokens, s.outputTokens])).toEqual([[100, 10], [200, 20]]);
      expect(complete).toBe(true);
    }
    if (mode === 'restarted-stream') expect(childSegment?.outputTokens).toBe(10);
    if (mode === 'restart-without-output') expect(childSegment).toBeUndefined();
    if (mode === 'middle-delta') {
      expect(childSegment).toMatchObject({
        inputTokens: 150, outputTokens: 12, cacheReadTokens: 300_000, cacheCreateTokens: 80, cacheCreate1hTokens: 40,
      });
    }
    if (resumed) {
      expect(segments.filter(segment => segment.model === model).map(segment => [segment.id?.split(':').at(-1), segment.complete])).toEqual(
        mode === 'resumed-agent' ? [['tool-a', true], ['tool-b', true]] : [['tool-a', true]],
      );
    }
    const models = ['main-model', model];
    const { perModel } = resolveClaudeTurnCostSinks(models.map(model => ({
      model, inputTokensDelta: model === 'child-model' ? childInput : 100, outputTokensDelta: model === 'child-model' ? childOutput : 10, cacheReadTokensDelta: model === 'child-model' ? reportedCache.cache_read_input_tokens ?? 0 : 0,
      cacheCreateTokensDelta: model === 'child-model' ? reportedCache.cache_creation_input_tokens ?? 0 : 0, costUsdDelta: 0,
    })), { supplier: Object.fromEntries(models.map((modelId, index) => [modelId, {
      modelId, providerId: 'supplier', source: 'user-override', currency: 'USD', approximate: true,
      inputPerMtok: 10 * (index + 1), outputPerMtok: 0, cacheReadPerMtok: 1, cacheCreatePerMtok: 5, cacheCreate1hPerMtok: 20,
    }])) }, { providerId: 'supplier', billingRoute: 'provider-api', region: 'global' }, segments, complete);
    expect(perModel.map(row => [row.model, row.money?.amount ?? null])).toEqual([
      ['main-model', mode === 'sdk-only-total-mismatch' ? null : 0.001], [model, expected], ...(mode === 'ambiguous-resume' ? [[model, null]] : []),
    ]);
  },
);

it.each(['late', 'new request', 'late after gap', 'new request after gap', 'active gap', 'missing delta', 'other session'])(
  'reconciles previously priced proxy requests with later SDK usage (%s)', async mode => {
    const { bridge, queue, ctx, sdkSessionId } = billingFixture();
    const model = 'child-model';
    const prompt = 'Count flowers';
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    let session = sdkSessionId;
    const emit = (msg: Parameters<typeof translateSdkMessage>[0]) =>
      translateSdkMessage(msg, queue, { ...ctx, getSdkSessionId: () => session });
    const result = (count: number, reportModel: boolean) => emit({
      type: 'result', result: 'done', usage: { ...usage, input_tokens: count * 100, output_tokens: count * 10 },
      ...(reportModel ? { modelUsage: { [model]: { inputTokens: count * 100, outputTokens: count * 10,
        cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 } } } : {}),
    });
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'tool', input: { prompt } }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'launched' }] },
      tool_use_result: { isAsync: true, agentId: 'agent', resolvedModel: model, prompt } });
    createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), { reqId: 1, method: 'POST',
      url: '/v1/messages', headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'agent' } });
    const sink = openObservation(bridge, 1, model, prompt);
    const message = { id: 'shared-id', model, usage, content: [] };
    const frames = [{ type: 'message_start', message }, { type: 'message_delta', usage }, { type: 'message_stop' }];
    sink?.onData?.(Buffer.from(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
    sink?.onEnd?.();
    result(1, true);
    ctx.turn.generation++;
    ctx.tracker.beginTurn();
    const gap = mode.endsWith('gap');
    if (gap) {
      if (mode === 'active gap') {
        emit({ type: 'assistant', parent_tool_use_id: 'tool', message: { ...message, id: 'intervening-request' } });
      }
      emit({ type: 'result', result: 'done', usage, modelUsage: {} });
      ctx.turn.generation++;
      ctx.tracker.beginTurn();
    }
    if (mode === 'other session') session = 'different-session';
    emit({ type: 'assistant', parent_tool_use_id: 'tool', message });
    result(mode.startsWith('new request') || mode === 'active gap' ? 2 : 1, mode !== 'missing delta');
    queue.end();

    let previous: Map<string, ModelUsageCumulative> | undefined;
    const charges: Array<Array<number | null>> = [];
    for await (const event of queue) {
      if (event.type !== 'done') continue;
      const done = event.data as { modelUsage?: Record<string, unknown>; usageSegments: unknown; usageSegmentsComplete: boolean };
      const { next, deltas } = computeModelUsageDeltas(previous, done.modelUsage ?? {}, undefined, { cumulativeStartsAtZero: true });
      previous = next;
      const { perModel } = resolveClaudeTurnCostSinks(deltas, { supplier: { [model]: {
        modelId: model, providerId: 'supplier', source: 'user-override', currency: 'USD',
        approximate: true, inputPerMtok: 20, outputPerMtok: 0,
      } } }, { providerId: 'supplier', billingRoute: 'provider-api', region: 'global' },
      normalizeTurnUsageSegments(done.usageSegments), done.usageSegmentsComplete);
      charges.push(perModel.map(row => row.money?.amount ?? null));
    }
    const middle = gap ? [mode === 'active gap' ? [0.002] : []] : [];
    const last = mode.startsWith('late') ? [] : ['missing delta', 'active gap'].includes(mode) ? [null] : [0.002];
    expect(charges).toEqual([[0.002], ...middle, last]);
  },
);

it.each(['fresh', 'stale-only', 'late-finish', 'previous-parent', 'reused-id', 'previous-parent-sdk-id', 'previous-parent-assistant', 'both-parents-same-id', 'same-parent-anonymous', 'anonymous-previous-parent', 'unregistered-id', 'same-turn-overlap'])(
  'charges a resumed background task only for requests belonging to its current invocation (%s)',
  async mode => {
    const { bridge, queue, sdkSessionId, ctx } = billingFixture();
    const model = 'child-model';
    const prompt = 'Count flowers';
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const emit = (msg: Parameters<typeof translateSdkMessage>[0]) => translateSdkMessage(msg, queue, ctx);
    const launch = (parent: string, beforeLaunchReceipt?: () => void) => {
      emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: parent, input: { prompt } }] } });
      beforeLaunchReceipt?.();
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: parent, content: 'launched' }] },
        tool_use_result: { isAsync: true, agentId: 'agent-a', resolvedModel: model, prompt: mode === 'unregistered-id' ? undefined : prompt } });
    };
    const reserve = (reqId: number, id: string, input = 100) => {
      createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
        reqId, method: 'POST', url: '/v1/messages',
        headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'agent-a' },
      });
      const sink = openObservation(bridge, reqId, model, prompt);
      return () => {
        const frames = [
          { type: 'message_start', message: { id, model, usage: { ...usage, input_tokens: input } } },
          { type: 'message_delta', usage: { output_tokens: input / 10 } }, { type: 'message_stop' },
        ];
        sink?.onData?.(Buffer.from(frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('')));
        sink?.onEnd?.();
      };
    };
    const settle = (requests: number) => {
      emit({ type: 'result', result: 'done', usage: { ...usage, input_tokens: 100 * requests, output_tokens: 10 * requests } });
      ctx.turn.generation++;
      ctx.tracker.beginTurn();
    };
    launch('first-parent');
    settle(0);

    const finishOld = reserve(1, 'old');
    if (mode !== 'late-finish') finishOld();
    for (const event of [
      { type: 'message_start', message: { id: 'old', model, usage } },
      { type: 'message_delta', usage }, { type: 'message_stop' },
    ]) emit({ type: 'stream_event', parent_tool_use_id: 'first-parent', event });
    settle(1);

    const overlappingSdkId = mode === 'previous-parent-sdk-id' || mode === 'same-turn-overlap';
    if (mode === 'same-turn-overlap') launch('earlier-current-parent');
    launch('new-parent', () => {
      if (mode === 'unregistered-id') reserve(2, 'old', 200)();
      if (mode === 'previous-parent' || overlappingSdkId) reserve(2, 'still-running')();
    });
    const bothParents = mode === 'both-parents-same-id';
    const anonymousOverlap = mode === 'same-parent-anonymous';
    if (anonymousOverlap) reserve(2, 'still-running')();
    if (bothParents || mode === 'previous-parent-assistant' || mode === 'anonymous-previous-parent') {
      reserve(2, 'still-running')();
      emit({ type: 'assistant', parent_tool_use_id: 'first-parent', message: { ...(mode === 'anonymous-previous-parent' ? {} : { id: 'still-running' }), model, usage, content: [] } });
    }
    if (bothParents || anonymousOverlap) {
      emit({ type: 'stream_event', parent_tool_use_id: 'new-parent', event: {
        type: 'message_start', message: { id: 'still-running', model, usage },
      } });
      emit({ type: 'stream_event', parent_tool_use_id: 'new-parent', event: {
        type: 'message_delta', usage: { output_tokens: 10 },
      } });
    }
    if (anonymousOverlap) {
      emit({ type: 'assistant', parent_tool_use_id: 'new-parent', message: { model, usage, content: [] } });
    }
    if (mode === 'late-finish') finishOld();
    if (mode === 'fresh' || mode === 'reused-id') reserve(2, mode === 'reused-id' ? 'old' : 'fresh', mode === 'reused-id' ? 200 : 100)();
    const currentInput = (overlappingSdkId || mode === 'reused-id' || mode === 'unregistered-id') ? 200 : 100;
    if (mode === 'unregistered-id') {
      emit({ type: 'stream_event', parent_tool_use_id: 'new-parent', event: {
        type: 'message_start', message: { id: 'old', model, usage: { input_tokens: 200 } },
      } });
    }
    if (overlappingSdkId) {
      for (const event of [
        { type: 'message_start', message: { id: 'still-running', model, usage: { ...usage, input_tokens: 200 } } },
        { type: 'message_delta', usage: { output_tokens: 20 } }, { type: 'message_stop' },
      ]) emit({ type: 'stream_event', parent_tool_use_id: 'new-parent', event });
    }
    settle(1 + currentInput / 100);
    queue.end();

    const charges: Array<{ ids: Array<string | undefined>; amount: number | null }> = [];
    for await (const event of queue) {
      if (event.type !== 'done') continue;
      const done = event.data as { usageSegments?: unknown; usageSegmentsComplete?: boolean };
      const segments = normalizeTurnUsageSegments(done.usageSegments);
      if (charges.length === 2 && bothParents) {
        expect(segments.map(s => s.complete)).toEqual([true, false]);
      }
      if (charges.length === 2 && overlappingSdkId) {
        expect(segments).toMatchObject([{ inputTokens: 200, outputTokens: 20, complete: false }]);
      }
      const delta = charges.length === 2 ? currentInput : charges.length ? 100 : 0;
      const { perModel } = resolveClaudeTurnCostSinks([{
        model, inputTokensDelta: delta, outputTokensDelta: delta / 10,
        cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0, costUsdDelta: 0,
      }], { supplier: { [model]: {
        modelId: model, providerId: 'supplier', source: 'user-override', currency: 'USD', approximate: true,
        inputPerMtok: 20, outputPerMtok: 0,
      } } }, { providerId: 'supplier', billingRoute: 'provider-api', region: 'global' }, segments, done.usageSegmentsComplete);
      charges.push({ ids: segments.map(s => s.id), amount: perModel[0]?.money?.amount ?? null });
    }
    expect(charges).toHaveLength(3);
    expect(charges[1]?.amount).toBe(0.002);
    if (anonymousOverlap) {
      expect(charges[2]?.amount).toBe(0.002);
      return;
    }
    if (bothParents) {
      expect(charges[2]?.amount).toBe(0.002);
      expect(charges[2]?.ids).toEqual([
        expect.stringMatching(/^claude:\d+:first-parent$/), expect.stringMatching(/^claude:\d+:new-parent$/),
      ]);
      return;
    }
    if (overlappingSdkId || mode === 'unregistered-id') {
      expect(charges[2]?.amount).toBe(0.004);
      expect(charges[2]?.ids).toEqual([expect.stringMatching(/^claude:\d+:new-parent$/)]);
      return;
    }
    if (mode === 'previous-parent-assistant' || mode === 'anonymous-previous-parent') {
      expect(charges[2]?.amount).toBe(0.002);
      expect(charges[2]?.ids).toEqual([expect.stringMatching(/^claude:\d+:first-parent$/)]);
      return;
    }
    const fresh = mode === 'fresh' || mode === 'reused-id';
    expect(charges[2]?.amount).toBe(mode === 'reused-id' ? 0.004 : fresh ? 0.002 : null);
    expect(charges[2]?.ids).toEqual(fresh ? [`claude:proxy/${mode === 'reused-id' ? 'old' : 'fresh'}:new-parent`] : []);
  },
);

it.each(['sdk-sees-later', 'confirmed-fast', 'same-count-tariffs', 'truncated-later', 'larger-old-receipt', 'old-model-partial', 'old-model-complete', 'ambiguous-tariff', 'conflicting-proxy-only', 'two-owners', 'one-owner-streamed', 'duplicate', 'earlier estimate', 'later estimate'])(
  'settles same-ID receipts using their owner and unambiguous usage (%s)', async mode => {
    const { bridge, queue, sdkSessionId, ctx } = billingFixture();
    const largerOldReceipt = mode === 'larger-old-receipt';
    const oldModel = mode === 'old-model-partial' || mode === 'old-model-complete';
    const confirmedFast = mode === 'confirmed-fast' || mode === 'same-count-tariffs';
    const sdkSeesLater = confirmedFast || oldModel || largerOldReceipt || mode === 'sdk-sees-later' || mode === 'truncated-later' || mode === 'ambiguous-tariff';
    const separate = mode === 'two-owners' || mode === 'one-owner-streamed';
    const models = separate ? ['model-a', 'model-b'] : [oldModel ? 'model-b' : 'model-a'];
    const emit = (msg: Parameters<typeof translateSdkMessage>[0]) => translateSdkMessage(msg, queue, ctx);
    for (const model of models) {
      emit({ type: 'assistant', message: { content: [
        { type: 'tool_use', name: 'Agent', id: model, input: { prompt: model } },
      ] } });
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: model, content: 'launched' }] },
        tool_use_result: { isAsync: true, agentId: `agent-${model}`, resolvedModel: model, prompt: model } });
    }

    for (const reqId of [1, 2]) {
      const model = models[reqId - 1] ?? models[0]!;
      const largerRequest = reqId === (largerOldReceipt ? 1 : 2);
      const replay = mode === 'earlier estimate' || mode === 'later estimate';
      const provisional = mode === 'earlier estimate' && reqId === 1 || mode === 'later estimate' && reqId === 2;
      const input = mode === 'same-count-tariffs' || largerRequest && !oldModel && !separate && !replay && mode !== 'duplicate' ? 200 : 100;
      const usage = { input_tokens: input, output_tokens: input / 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      const message = {
        id: 'reused',
        model: oldModel && reqId === 1 ? 'model-a' : model,
        usage: mode === 'old-model-partial' && reqId === 1
          ? { input_tokens: input, output_tokens: input / 10 }
          : provisional ? { ...usage, input_tokens: 200 } : usage,
      };
      createClaudeSubagentUsageRequestTransform(bridge)({ ...requestPayload(model, model), speed: mode === 'ambiguous-tariff' || (confirmedFast && reqId === 2) ? 'fast' : 'standard' }, {
        reqId, method: 'POST', url: '/v1/messages',
        headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': `agent-${model}` },
      });
      const sink = openObservation(bridge, reqId, model, model);
      const frames = [
        { type: 'message_start', message },
        { type: 'message_delta', usage: confirmedFast || replay ? usage : { output_tokens: usage.output_tokens } },
        ...((oldModel || largerOldReceipt || mode === 'truncated-later') && reqId === 2 ? [] : [{ type: 'message_stop' }]),
      ];
      sink?.onData?.(Buffer.from(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
      sink?.onEnd?.();
      if ((sdkSeesLater && reqId === 2) || (mode === 'one-owner-streamed' && reqId === 1)) {
        for (const event of frames) translateSdkMessage({ type: 'stream_event', parent_tool_use_id: model, event }, queue, { ...ctx, getFastMode: () => confirmedFast });
      }
    }
    const perModelInput = mode === 'conflicting-proxy-only' ? 300 : sdkSeesLater && !largerOldReceipt && !oldModel ? 200 : 100;
    emit({ type: 'result', result: 'done', usage: {
      input_tokens: perModelInput * models.length, output_tokens: perModelInput * models.length / 10,
      cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    } });
    queue.end();
    const amounts: Array<number | null> = [];
    for await (const event of queue) {
      if (event.type !== 'done') continue;
      const done = event.data as { usageSegments?: unknown; usageSegmentsComplete?: boolean };
      const segments = normalizeTurnUsageSegments(done.usageSegments);
      const { perModel } = resolveClaudeTurnCostSinks(models.map(model => ({
        model, inputTokensDelta: perModelInput, outputTokensDelta: perModelInput / 10,
        cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0, costUsdDelta: 0,
      })), { supplier: Object.fromEntries(models.map(modelId => [modelId, {
        modelId, providerId: 'supplier', source: 'user-override', currency: 'USD', approximate: true,
        inputPerMtok: oldModel ? 40 : 20, outputPerMtok: 0, priority: { inputPerMtok: 40, outputPerMtok: 0 },
      }])) }, { providerId: 'supplier', billingRoute: 'provider-api', region: 'global' }, segments, done.usageSegmentsComplete);
      if (mode === 'ambiguous-tariff') {
        const reported = resolveClaudeTurnCostSinks([{
          model: 'model-a', inputTokensDelta: 200, outputTokensDelta: 20,
          cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0, costUsdDelta: 0.007,
        }], undefined, { providerId: 'supplier', billingRoute: 'provider-api', region: 'global' }, segments, done.usageSegmentsComplete);
        expect(reported.perModel).toMatchObject([{ source: 'sdk', money: { amount: 0.007 } }]);
      }
      amounts.push(...perModel.map(row => row.money?.amount ?? null));
      expect(segments.map(segment => [segment.model, segment.inputTokens, segment.outputTokens])).toEqual(
        mode === 'conflicting-proxy-only' ? [] : models.map(model => [model, perModelInput, perModelInput / 10]),
      );
    }
    expect(amounts).toEqual(models.map(() => mode === 'conflicting-proxy-only' || mode === 'ambiguous-tariff' || mode === 'same-count-tariffs' ? null : perModelInput * (oldModel || confirmedFast ? 0.00004 : 0.00002)));
  },
);

it.each(['tariff', 'positive 1h split', 'zero 1h split'])(
  'prices the SDK request when an earlier same-ID receipt differs only in %s', async dimension => {
    const { bridge, queue, sdkSessionId, ctx } = billingFixture();
    const model = 'child-model';
    const emit = (msg: Parameters<typeof translateSdkMessage>[0]) => translateSdkMessage(msg, queue, ctx);
    emit({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'Agent', id: 'tool', input: { prompt: model } },
    ] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'launched' }] },
      tool_use_result: { isAsync: true, agentId: 'agent', resolvedModel: model, prompt: model } });
    const cache = dimension === 'tariff' ? 0 : 80;
    const sdk1h = dimension === 'positive 1h split' ? 10 : 0;
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: cache };
    for (const reqId of [1, 2]) {
      const first = reqId === 1;
      createClaudeSubagentUsageRequestTransform(bridge)({
        ...requestPayload(model, model), speed: first && !cache ? 'fast' : 'standard',
      }, { reqId, method: 'POST', url: '/v1/messages',
        headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'agent' } });
      const sink = openObservation(bridge, reqId, model, model);
      const frames = [
        { type: 'message_start', message: { id: 'same', model, usage: {
          ...usage, cache_creation: { ephemeral_1h_input_tokens: first && cache ? 30 : sdk1h },
        } } },
        { type: 'message_delta', usage: { output_tokens: 10 } },
        ...(first ? [{ type: 'message_stop' }] : []),
      ];
      sink?.onData?.(Buffer.from(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
      sink?.onEnd?.();
      if (!first) for (const event of frames) emit({ type: 'stream_event', parent_tool_use_id: 'tool', event });
    }
    emit({ type: 'result', result: 'done', usage });
    queue.end();
    const amounts = [];
    for await (const event of queue) {
      if (event.type !== 'done') continue;
      const done = event.data as { usageSegments?: unknown; usageSegmentsComplete?: boolean };
      const { perModel } = resolveClaudeTurnCostSinks([{
        model, inputTokensDelta: 100, outputTokensDelta: 10, cacheReadTokensDelta: 0, cacheCreateTokensDelta: cache, costUsdDelta: 0,
      }], { supplier: { [model]: {
        modelId: model, providerId: 'supplier', source: 'user-override', currency: 'USD', approximate: true,
        inputPerMtok: 20, outputPerMtok: 0, cacheCreatePerMtok: 5, cacheCreate1hPerMtok: 20,
        priority: { inputPerMtok: 40, outputPerMtok: 0 },
      } } }, { providerId: 'supplier', billingRoute: 'provider-api', region: 'global' },
      normalizeTurnUsageSegments(done.usageSegments), done.usageSegmentsComplete);
      amounts.push(...perModel.map(row => row.money?.amount));
    }
    expect(amounts).toEqual([(2000 + 5 * (cache - sdk1h) + 20 * sdk1h) / 1_000_000]);
  },
);

it('retains an accepted billing receipt when the card registry evicts its task', () => {
  const bridge = new ClaudeSubagentUsageBridge();
  const sdkSessionId = 'sdk';
  for (let reqId = 1; reqId <= 201; reqId++) {
    const taskId = `task-${reqId}`;
    bridge.registerTask({ taskId, parentToolUseId: `tool-${reqId}`, prompt: 'count' });
    bridge.reserveRequest(reqId, requestPayload('child', 'count'), sdkSessionId, taskId);
    const sink = createClaudeSubagentUsageResponseObserver(bridge)({
      reqId, method: 'POST', url: '/v1/messages', upstreamBase: 'https://example.test',
      status: 200, requestHeaders: {}, responseHeaders: { 'content-type': 'application/json' },
      requestBody: requestBody('child', 'count'),
    });
    sink?.onData?.(Buffer.from(JSON.stringify({
      id: `msg-${reqId}`, model: 'child', usage: { input_tokens: 3, output_tokens: 1 },
    })));
    sink?.onEnd?.();
  }
  expect(bridge.getTaskUsage('task-1', sdkSessionId)?.billing?.segments).toMatchObject([
    { id: 'msg-1', inputTokens: 3, outputTokens: 1 },
  ]);
  expect(bridge.getTaskUsage('task-1', sdkSessionId)?.billing).toBeUndefined();
});

it.each([
  {
    name: 'partial-cache with block replay',
    startUsage: { input_tokens: 183_375, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    deltas: [
      { output_tokens: 3 },
      { input_tokens: 11_744, output_tokens: 4_091, cache_read_input_tokens: 201_010, cache_creation_input_tokens: 0 },
    ],
    replayProvisional: true,
    alsoStreamToSdk: false,
    expectedSegment: { inputTokens: 11_744, outputTokens: 4_091, cacheReadTokens: 201_010, cacheCreateTokens: 0, complete: true },
    expectedAmount: (11_744 * 20 + 201_010 * 1) / 1_000_000,
  },
  {
    name: 'partial-cache sdk and proxy parity',
    startUsage: { input_tokens: 183_375, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    deltas: [
      { output_tokens: 3 },
      { input_tokens: 11_744, output_tokens: 4_091, cache_read_input_tokens: 201_010, cache_creation_input_tokens: 0 },
    ],
    replayProvisional: true,
    alsoStreamToSdk: true,
    expectedSegment: { inputTokens: 11_744, outputTokens: 4_091, cacheReadTokens: 201_010, cacheCreateTokens: 0, complete: true },
    expectedAmount: (11_744 * 20 + 201_010 * 1) / 1_000_000,
  },
  {
    name: 'fully-cached zero input',
    startUsage: { input_tokens: 42_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    deltas: [{ input_tokens: 0, output_tokens: 120, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000 }],
    replayProvisional: false,
    alsoStreamToSdk: false,
    expectedSegment: { inputTokens: 0, outputTokens: 120, cacheReadTokens: 40_000, cacheCreateTokens: 2_000, complete: true },
    expectedAmount: (40_000 * 1 + 2_000 * 5) / 1_000_000,
  },
  {
    name: 'delta-only prompt snapshot',
    startUsage: { output_tokens: 0 },
    deltas: [{ input_tokens: 37, output_tokens: 120, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000 }],
    replayProvisional: false,
    alsoStreamToSdk: false,
    expectedSegment: { inputTokens: 37, outputTokens: 120, cacheReadTokens: 40_000, cacheCreateTokens: 2_000, complete: true },
    expectedAmount: (37 * 20 + 40_000 * 1 + 2_000 * 5) / 1_000_000,
  },
  {
    name: 'partial delta without cache_read preserves message_start input',
    startUsage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 },
    deltas: [{ input_tokens: 0, output_tokens: 10 }],
    replayProvisional: false,
    alsoStreamToSdk: false,
    expectedSegment: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheCreateTokens: 0, complete: true },
    expectedAmount: (100 * 20 + 20 * 1) / 1_000_000,
  },
])('reconciles provisional message_start prompt estimates against final message_delta ($name)', async ({
  startUsage,
  deltas,
  replayProvisional,
  alsoStreamToSdk,
  expectedSegment,
  expectedAmount,
}) => {
  const { bridge, queue, sdkSessionId, ctx } = billingFixture();
  const model = 'child-model';
  const prompt = 'Summarize repository';
  const emit = (msg: Parameters<typeof translateSdkMessage>[0]) => translateSdkMessage(msg, queue, ctx);
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'tool-a', input: { prompt } }] } });
  emit({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-a', content: 'launched' }] },
    tool_use_result: { isAsync: true, agentId: 'agent-a', resolvedModel: model, prompt },
  });
  createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
    reqId: 1,
    method: 'POST',
    url: '/v1/messages',
    headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'agent-a' },
  });
  const sink = openObservation(bridge, 1, model, prompt);
  const frames: Array<Record<string, unknown>> = [
    { type: 'message_start', message: { id: 'msg-relay', model, usage: startUsage } },
    ...deltas.map((usage) => ({ type: 'message_delta', usage })),
    ...(replayProvisional
      ? [
          { type: 'message_start', message: { id: 'msg-relay', model, usage: startUsage } },
          { type: 'message_delta', usage: { input_tokens: startUsage.input_tokens } },
          { type: 'message_delta', usage: deltas.at(-1) },
        ]
      : []),
    { type: 'message_stop' },
  ];
  sink?.onData?.(Buffer.from(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  sink?.onEnd?.();
  if (alsoStreamToSdk) {
    for (const event of frames) {
      emit({ type: 'stream_event', parent_tool_use_id: 'tool-a', event });
    }
  }
  emit({
    type: 'result',
    result: 'done',
    usage: {
      input_tokens: expectedSegment.inputTokens,
      output_tokens: expectedSegment.outputTokens,
      cache_read_input_tokens: expectedSegment.cacheReadTokens,
      cache_creation_input_tokens: expectedSegment.cacheCreateTokens,
    },
  });
  queue.end();
  let segments = normalizeTurnUsageSegments([]);
  let complete = false;
  for await (const event of queue) {
    if (event.type !== 'done') continue;
    const done = event.data as { usageSegments?: unknown; usageSegmentsComplete?: boolean };
    segments = normalizeTurnUsageSegments(done.usageSegments);
    complete = done.usageSegmentsComplete === true;
  }
  expect(complete).toBe(true);
  expect(segments).toMatchObject([{ model, ...expectedSegment }]);
  const { perModel } = resolveClaudeTurnCostSinks(
    [{
      model,
      inputTokensDelta: expectedSegment.inputTokens,
      outputTokensDelta: expectedSegment.outputTokens,
      cacheReadTokensDelta: expectedSegment.cacheReadTokens,
      cacheCreateTokensDelta: expectedSegment.cacheCreateTokens,
      costUsdDelta: 0,
    }],
    {
      supplier: {
        [model]: {
          modelId: model,
          providerId: 'supplier',
          source: 'user-override',
          currency: 'USD',
          approximate: true,
          inputPerMtok: 20,
          outputPerMtok: 0,
          cacheReadPerMtok: 1,
          cacheCreatePerMtok: 5,
          cacheCreate1hPerMtok: 20,
        },
      },
    },
    { providerId: 'supplier', billingRoute: 'provider-api', region: 'global' },
    segments,
    complete,
  );
  expect(perModel).toHaveLength(1);
  expect(perModel[0]?.money?.amount).toBeCloseTo(expectedAmount, 10);
});

it.each([
  { delivery: 'completed', input: 42_000, write: 0, finalInput: 0, finalWrite: 2_000, read: 40_000, output: 120 },
  { delivery: 'background', input: 42_000, write: 0, finalInput: 0, finalWrite: 2_000, read: 40_000, output: 120 },
  { delivery: 'background no tool_use_id', input: 42_000, write: 0, finalInput: 0, finalWrite: 2_000, read: 40_000, output: 120 },
  { delivery: 'replay', input: 183_375, write: 0, finalInput: 11_744, finalWrite: 0, read: 201_010, output: 4_091 },
  { delivery: 'split omitted', input: 500, write: 60, finalInput: 0, finalWrite: 20, read: 0, output: 10 },
  { delivery: 'split oversized', input: 500, write: 60, finalInput: 0, finalWrite: 20, read: 0, output: 10 },
  { delivery: 'split zero', input: 500, write: 60, finalInput: 0, finalWrite: 50, read: 0, output: 10 },
  { delivery: 'missing', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'missing', input: 100, write: 0, finalInput: 100, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'unobserved request', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'no task total', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'child already settled', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'unseen parent request', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'different task', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'another pending task', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'missing second receipt', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'conflicting totals', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'child used tools', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'task failed', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'incomplete parent counts', input: 100, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'different snapshot', input: 500, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'stream agrees', input: 500, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
  { delivery: 'stream disagrees', input: 500, write: 0, finalInput: 0, finalWrite: 0, read: 0, output: 10 },
])('uses confirmed child usage in turn details ($delivery, $input to $finalInput)', async ({
  delivery, input, write, finalInput, finalWrite, read, output,
}) => {
  const { bridge, ctx, queue, sdkSessionId } = billingFixture();
  const emit = (msg: Parameters<typeof translateSdkMessage>[0]) => translateSdkMessage(msg, queue, ctx);
  const model = 'main-model';
  const prompt = 'Summarize repository';
  const main = { input_tokens: 30, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const start = {
    ...main, input_tokens: input, output_tokens: 0, cache_creation_input_tokens: write,
    ...(write ? { cache_creation: { ephemeral_1h_input_tokens: 40 } } : {}),
  };
  const final = {
    input_tokens: finalInput, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: finalWrite,
    ...(delivery === 'split zero' ? { cache_creation: { ephemeral_1h_input_tokens: 0 } }
      : delivery === 'split oversized' ? { cache_creation: { ephemeral_1h_input_tokens: 40 } }
        : {}),
  };
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'main', model, usage: main } } });
  emit({ type: 'stream_event', event: { type: 'message_delta', usage: main } });
  emit({ type: 'stream_event', event: { type: 'message_stop' } });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'tool', input: { prompt } }] } });
  const completed = delivery === 'completed' || delivery === 'missing' || delivery === 'unobserved request';
  const result = {
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'accepted' }] },
    tool_use_result: { status: completed ? 'completed' : 'async_launched', agentId: 'child', resolvedModel: model, prompt },
  };
  if (!completed) emit(result);
  if (delivery !== 'missing') {
    createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
      reqId: 1, method: 'POST', url: '/v1/messages',
      headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'child' },
    });
    const sink = openObservation(bridge, 1, model, prompt);
    const frames: Array<Record<string, unknown>> = [
      { type: 'message_start', message: { id: 'child-message', model, usage: start } },
      { type: 'message_delta', usage: final },
    ];
    if (delivery === 'replay') frames.push(...frames);
    frames.push({ type: 'message_stop' });
    sink?.onData?.(Buffer.from(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')));
    sink?.onEnd?.();
  }
  const stale = delivery === 'different snapshot';
  if (completed) emit(result);
  else if (delivery.startsWith('stream')) {
    for (const event of [
      { type: 'message_start', message: { id: 'child-message', model, usage: start } },
      { type: 'message_delta', usage: delivery === 'stream agrees' ? final : { ...final, input_tokens: input } },
      { type: 'message_stop' },
    ]) emit({ type: 'stream_event', parent_tool_use_id: 'tool', event });
  } else emit({ type: 'assistant', parent_tool_use_id: 'tool', message: {
    id: 'child-message', model, usage: stale ? { ...start, input_tokens: 700 } : start, content: [{ type: 'text', text: 'done' }],
  } });
  if (delivery === 'missing second receipt') {
    createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
      reqId: 2, method: 'POST', url: '/v1/messages',
      headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'child' },
    });
  }
  if (delivery === 'conflicting totals') {
    emit({
      type: 'system', subtype: 'task_notification', tool_use_id: 'tool', task_id: 'child',
      status: 'completed', usage: { total_tokens: 10, tool_uses: 0 },
    });
  }
  if (delivery !== 'no task total') {
    emit({
      type: 'system', subtype: 'task_notification',
      ...(delivery === 'background no tool_use_id' ? {} : { tool_use_id: 'tool' }),
      status: delivery === 'task failed' ? 'failed' : 'completed',
      task_id: delivery === 'different task' ? 'unrelated' : 'child',
      usage: {
        total_tokens: delivery === 'child already settled' ? output
          : Math.max(input, finalInput) + Math.max(write, finalWrite) + read + output,
        tool_uses: delivery === 'child used tools' ? 1 : 0,
      },
    });
  }
  if (delivery === 'another pending task') {
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'other', input: { prompt } }] } });
  }
  const extra = delivery === 'unobserved request';
  const counters = {
    inputTokens: main.input_tokens + (extra ? 300 : finalInput || input),
    outputTokens: main.output_tokens + output + (extra ? 30 : 0),
    cacheReadInputTokens: read, cacheCreationInputTokens: finalWrite, costUSD: 0,
  };
  const parentUsage = delivery === 'unseen parent request' ? { ...main, input_tokens: main.input_tokens + 100 }
    : delivery === 'incomplete parent counts' ? { ...main, cache_read_input_tokens: undefined } : main;
  emit({ type: 'result', result: 'done', usage: parentUsage, modelUsage: { [model]: counters } });
  queue.end();
  const messages: AgentEvent[] = [];
  for await (const event of queue) if (event.type === 'done') messages.push(event);
  expect(messages).toHaveLength(1);
  const done = messages[0]!.data as { modelUsage: Record<string, unknown>; usageSegments: unknown; usageSegmentsComplete: boolean };
  const { deltas, next } = computeModelUsageDeltas(undefined, done.modelUsage, undefined, { cumulativeStartsAtZero: true });
  const { perModel } = resolveClaudeTurnCostSinks(deltas, {}, {
    providerId: 'supplier', billingRoute: 'provider-api', region: 'global', selectedModel: model,
    opaqueModelId: delivery === 'completed',
  }, normalizeTurnUsageSegments(done.usageSegments), done.usageSegmentsComplete);
  const detail = buildClaudeTurnUsageDetails(main, perModel.map(({ deltas: tokens }) => ({
    model, inputTokensDelta: tokens.inputTokens, outputTokensDelta: tokens.outputTokens, costUsdDelta: 0,
    cacheReadTokensDelta: tokens.cacheReadTokens, cacheCreateTokensDelta: tokens.cacheCreateTokens,
  })), model, perModel);
  const keepReported = ['missing', 'stream disagrees', 'no task total', 'child already settled', 'unseen parent request',
    'different task', 'another pending task', 'missing second receipt', 'conflicting totals', 'child used tools',
    'task failed', 'incomplete parent counts'].includes(delivery);
  const expectedInput = stale ? 700 : extra ? 300 : keepReported ? input : finalInput;
  expect(detail).toMatchObject({
    inputTokens: main.input_tokens + expectedInput, outputTokens: counters.outputTokens, cacheReadTokens: read,
    cacheCreateTokens: finalWrite,
  });
  expect(next.get(model)).toMatchObject(counters);
});

it.each<{
  name: string;
  input: number;
  startWrite: number;
  finalWrite: number;
  omitStartRead?: boolean;
  omitStartWrite?: boolean;
  omitFinalWrite?: boolean;
  expectedCreate: number;
}>([
  {
    name: 'final delta omits zero cache_creation_input_tokens',
    input: 43_000, startWrite: 0, finalWrite: 0, omitFinalWrite: true, expectedCreate: 0,
  },
  {
    name: 'message_start omits zero cache_creation_input_tokens',
    input: 44_000, startWrite: 0, finalWrite: 2_000, omitStartWrite: true, expectedCreate: 2_000,
  },
  {
    name: 'message_start omits both zero cache buckets',
    input: 45_000, startWrite: 0, finalWrite: 2_000, omitStartRead: true, omitStartWrite: true, expectedCreate: 2_000,
  },
])('uses confirmed child usage when optional prompt cache fields are omitted ($name)', async ({
  input, startWrite, finalWrite, omitStartRead, omitStartWrite, omitFinalWrite, expectedCreate,
}) => {
  const { bridge, ctx, queue, sdkSessionId } = billingFixture();
  const emit = (msg: Parameters<typeof translateSdkMessage>[0]) => translateSdkMessage(msg, queue, ctx);
  const model = 'main-model';
  const prompt = 'Summarize repository';
  const main = { input_tokens: 30, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const start = {
    ...main, input_tokens: input, output_tokens: 0,
    ...(omitStartRead ? { cache_read_input_tokens: undefined } : {}),
    ...(omitStartWrite ? { cache_creation_input_tokens: undefined } : { cache_creation_input_tokens: startWrite }),
  };
  const final = {
    input_tokens: 0, output_tokens: 120, cache_read_input_tokens: 40_000,
    ...(omitFinalWrite ? { cache_creation_input_tokens: undefined } : { cache_creation_input_tokens: finalWrite }),
  };
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'main', model, usage: main } } });
  emit({ type: 'stream_event', event: { type: 'message_delta', usage: main } });
  emit({ type: 'stream_event', event: { type: 'message_stop' } });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'tool', input: { prompt } }] } });
  emit({
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'accepted' }] },
    tool_use_result: { status: 'async_launched', agentId: 'child', resolvedModel: model, prompt },
  });
  createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
    reqId: 1, method: 'POST', url: '/v1/messages',
    headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'child' },
  });
  const sink = openObservation(bridge, 1, model, prompt);
  const frames = [
    { type: 'message_start', message: { id: 'child-message', model, usage: start } },
    { type: 'message_delta', usage: final },
    { type: 'message_stop' },
  ];
  sink?.onData?.(Buffer.from(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')));
  sink?.onEnd?.();
  emit({
    type: 'assistant', parent_tool_use_id: 'tool', message: {
      id: 'child-message', model, usage: start, content: [{ type: 'text', text: 'done' }],
    },
  });
  emit({
    type: 'system', subtype: 'task_notification', tool_use_id: 'tool', status: 'completed', task_id: 'child',
    usage: {
      total_tokens: Math.max(input, 0) + Math.max(startWrite, finalWrite) + 40_000 + 120,
      tool_uses: 0,
    },
  });
  const counters = {
    inputTokens: main.input_tokens + input,
    outputTokens: main.output_tokens + 120,
    cacheReadInputTokens: 40_000,
    cacheCreationInputTokens: finalWrite,
    costUSD: 0,
  };
  emit({ type: 'result', result: 'done', usage: main, modelUsage: { [model]: counters } });
  queue.end();
  const messages: AgentEvent[] = [];
  for await (const event of queue) if (event.type === 'done') messages.push(event);
  expect(messages).toHaveLength(1);
  const done = messages[0]!.data as { modelUsage: Record<string, unknown>; usageSegments: unknown; usageSegmentsComplete: boolean };
  const { deltas } = computeModelUsageDeltas(undefined, done.modelUsage, undefined, { cumulativeStartsAtZero: true });
  const { perModel } = resolveClaudeTurnCostSinks(deltas, {}, {
    providerId: 'supplier', billingRoute: 'provider-api', region: 'global', selectedModel: model,
  }, normalizeTurnUsageSegments(done.usageSegments), done.usageSegmentsComplete);
  const detail = buildClaudeTurnUsageDetails(main, perModel.map(({ deltas: tokens }) => ({
    model, inputTokensDelta: tokens.inputTokens, outputTokensDelta: tokens.outputTokens, costUsdDelta: 0,
    cacheReadTokensDelta: tokens.cacheReadTokens, cacheCreateTokensDelta: tokens.cacheCreateTokens,
  })), model, perModel);
  expect(detail).toMatchObject({
    inputTokens: main.input_tokens, outputTokens: counters.outputTokens, cacheReadTokens: 40_000,
    cacheCreateTokens: expectedCreate,
  });
});

it('keeps observed child usage when proxy omits cache fields in every frame', async () => {
  const { bridge, ctx, queue, sdkSessionId } = billingFixture();
  const emit = (msg: Parameters<typeof translateSdkMessage>[0]) => translateSdkMessage(msg, queue, ctx);
  const model = 'main-model';
  const prompt = 'Summarize repository';
  const main = { input_tokens: 30, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'main', model, usage: main } } });
  emit({ type: 'stream_event', event: { type: 'message_delta', usage: main } });
  emit({ type: 'stream_event', event: { type: 'message_stop' } });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'tool', input: { prompt } }] } });
  emit({
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'accepted' }] },
    tool_use_result: { status: 'async_launched', agentId: 'child', resolvedModel: model, prompt },
  });
  createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
    reqId: 1, method: 'POST', url: '/v1/messages',
    headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'child' },
  });
  const sink = openObservation(bridge, 1, model, prompt);
  const frames = [
    { type: 'message_start', message: { id: 'child-message', model, usage: { input_tokens: 500, output_tokens: 0 } } },
    { type: 'message_delta', usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 400 } },
    { type: 'message_stop' },
  ];
  sink?.onData?.(Buffer.from(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')));
  sink?.onEnd?.();
  emit({
    type: 'assistant', parent_tool_use_id: 'tool', message: {
      id: 'child-message', model, usage: { input_tokens: 500, output_tokens: 0 }, content: [{ type: 'text', text: 'done' }],
    },
  });
  const counters = { inputTokens: 530, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 };
  emit({
    type: 'result', result: 'done',
    usage: { input_tokens: 530, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: { [model]: counters },
  });
  queue.end();
  const messages: AgentEvent[] = [];
  for await (const event of queue) if (event.type === 'done') messages.push(event);
  expect(messages).toHaveLength(1);
  const done = messages[0]!.data as { modelUsage: Record<string, unknown>; usageSegments: unknown; usageSegmentsComplete: boolean };
  expect(done.usageSegmentsComplete).toBe(true);
  const segments = normalizeTurnUsageSegments(done.usageSegments);
  expect(segments).toHaveLength(2);
  expect(segments[1]).toMatchObject({
    model, inputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, complete: false,
  });
  expect(segments[1]?.[CLAUDE_SUBAGENT_PROMPT_ESTIMATE]).toBeUndefined();
  const { deltas } = computeModelUsageDeltas(undefined, done.modelUsage, undefined, { cumulativeStartsAtZero: true });
  const { perModel } = resolveClaudeTurnCostSinks(deltas, {}, {
    providerId: 'supplier', billingRoute: 'provider-api', region: 'global', selectedModel: model,
  }, segments, done.usageSegmentsComplete);
  const detail = buildClaudeTurnUsageDetails(main, perModel.map(({ deltas: tokens }) => ({
    model, inputTokensDelta: tokens.inputTokens, outputTokensDelta: tokens.outputTokens, costUsdDelta: 0,
    cacheReadTokensDelta: tokens.cacheReadTokens, cacheCreateTokensDelta: tokens.cacheCreateTokens,
  })), model, perModel);
  expect(detail).toMatchObject({
    inputTokens: 530, outputTokens: 10, cacheReadTokens: 0, cacheCreateTokens: 0,
  });
});

it.each([
  { name: 'omitted cache write keeps provisional split', fields: {}, expected: { inputTokens: 0, cacheCreateTokens: 60, cacheCreate1hTokens: 40 } },
  { name: 'zero cache write bounds provisional 1h split', fields: { cache_creation_input_tokens: 0 }, expected: { inputTokens: 0, cacheCreateTokens: 0, cacheCreate1hTokens: 0 } },
  { name: 'lower cache write bounds provisional 1h split', fields: { cache_creation_input_tokens: 20 }, expected: { inputTokens: 0, cacheCreateTokens: 20, cacheCreate1hTokens: 20 } },
  { name: 'explicit zero 1h split overrides provisional 1h split', fields: { cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 0 } }, expected: { inputTokens: 0, cacheCreateTokens: 50, cacheCreate1hTokens: 0 } },
  { name: 'final 1h split exceeding total is clamped to total', fields: { cache_creation_input_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 40 } }, expected: { inputTokens: 0, cacheCreateTokens: 20, cacheCreate1hTokens: 20 } },
])('reconciles cache-write splits on final message_delta ($name)', ({ fields, expected }) => {
  const bridge = new ClaudeSubagentUsageBridge();
  const sdkSessionId = 'sdk-cache-split';
  const model = 'child-model';
  const prompt = 'Check cache write split';
  bridge.registerTask({ taskId: 'agent-a', parentToolUseId: 'tool-a', prompt, model });
  createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
    reqId: 1,
    method: 'POST',
    url: '/v1/messages',
    headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'agent-a' },
  });
  const sink = openObservation(bridge, 1, model, prompt);
  const frames = [
    {
      type: 'message_start',
      message: {
        id: 'msg-cache',
        model,
        usage: {
          input_tokens: 500,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 60,
          cache_creation: { ephemeral_1h_input_tokens: 40 },
        },
      },
    },
    {
      type: 'message_delta',
      usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, ...fields },
    },
    { type: 'message_stop' },
  ];
  sink?.onData?.(Buffer.from(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  sink?.onEnd?.();
  const segments = bridge.getTaskUsage('agent-a', sdkSessionId)?.billing?.segments;
  if (expected === undefined) {
    expect(segments).toBeUndefined();
  } else {
    expect(segments).toMatchObject([expected]);
  }
});

it('stamps wall-clock requestedAt on proxy receipts and never copies monotonic reservedAt in mergeProxyUsage', async () => {
  const before = Date.now();
  const bridge = new ClaudeSubagentUsageBridge();
  const sdkSessionId = 'sdk-wall-clock';
  const model = 'deepseek-chat';
  const prompt = 'Wall clock subagent task';
  bridge.registerTask({ taskId: 'agent-wall', parentToolUseId: 'tool-wall', prompt, model });
  createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
    reqId: 1,
    method: 'POST',
    url: '/v1/messages',
    headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'agent-wall' },
  });
  const sink = openObservation(bridge, 1, model, prompt);
  const frames = [
    {
      type: 'message_start',
      message: {
        id: 'msg-wall',
        model,
        usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
    { type: 'message_delta', usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ];
  sink?.onData?.(Buffer.from(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  sink?.onEnd?.();
  const after = Date.now();
  const billingSegment = bridge.getTaskUsage('agent-wall', sdkSessionId)?.billing?.segments[0];
  expect(billingSegment?.requestedAt).toBeGreaterThanOrEqual(before);
  expect(billingSegment?.requestedAt).toBeLessThanOrEqual(after);
  expect(billingSegment?.requestedAt).not.toBe(billingSegment?.reservedAt);

  const wallClockMs = Date.parse('2026-12-21T10:30:00+08:00');
  const queue = createAsyncQueue<AgentEvent>();
  const turn: TurnState = {
    text: '',
    toolUses: 0,
    apiCalls: 0,
    sawCompactBoundary: false,
    hasEmittedText: false,
    uiEmittedText: '',
    pendingApiError: null,
    pendingRefusal: null,
    interruptRequested: false,
    generation: 0,
    interruptGeneration: 0,
    lastAssistantMsgHadSubstance: true,
  };
  const ctx = {
    rt: newRuntimeState(),
    turn,
    log: { debug: () => {}, info: () => {}, warn: () => {} },
    getModel: () => model,
    getEffort: () => 'medium',
    getPermissionMode: () => 'auto',
    onSessionId: () => {},
    getSdkSessionId: () => sdkSessionId,
    getLogTitle: () => undefined,
    tracker: new UsageTracker(),
    getSubagentTaskUsage: (taskId: string) => {
      if (taskId !== 'agent-wall') return undefined;
      const monotonicAfterLaunch = performance.now() + 100;
      return {
        billing: {
          sdkSessionId,
          segments: [
            {
              reservedAt: monotonicAfterLaunch,
              parentToolUseId: 'tool-wall',
              id: 'msg-monotonic-only',
              model,
              modelConfirmed: true,
              complete: true,
              priceVariant: 'standard' as const,
              inputTokens: 100,
              outputTokens: 20,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              cacheCreate1hTokens: 0,
            },
            {
              reservedAt: monotonicAfterLaunch + 1,
              requestedAt: wallClockMs,
              parentToolUseId: 'tool-wall',
              id: 'msg-with-wall-clock',
              model,
              modelConfirmed: true,
              complete: true,
              priceVariant: 'standard' as const,
              inputTokens: 200,
              outputTokens: 30,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              cacheCreate1hTokens: 0,
            },
          ],
        },
      };
    },
  };
  translateSdkMessage(
    {
      type: 'assistant',
      message: {
        id: 'msg-main',
        model,
        content: [{ type: 'tool_use', id: 'tool-wall', name: 'Agent', input: { prompt } }],
        usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
    queue,
    ctx,
  );
  translateSdkMessage(
    {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-wall', content: 'launched' }] },
      tool_use_result: { isAsync: true, agentId: 'agent-wall', resolvedModel: model, prompt },
    },
    queue,
    ctx,
  );
  translateSdkMessage(
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
      usage: { input_tokens: 350, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {
        [model]: { inputTokens: 350, outputTokens: 60, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    },
    queue,
    ctx,
  );
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  const done = events.find((event) => event.type === 'done')?.data as {
    usageSegments?: Array<{ id?: string; requestedAt?: number }>;
  };
  const monotonicOnly = done.usageSegments?.find((seg) => seg.id === 'claude:proxy/msg-monotonic-only:tool-wall');
  const withWallClock = done.usageSegments?.find((seg) => seg.id === 'claude:proxy/msg-with-wall-clock:tool-wall');
  expect(monotonicOnly).toBeDefined();
  expect(monotonicOnly?.requestedAt).toBeUndefined();
  expect(withWallClock?.requestedAt).toBe(wallClockMs);
});

it('updates subagent billing requestedAt on markDispatched and prefers post-hook resolveRequestStartedAt in mergeProxyUsage', async () => {
  const reservationMs = Date.parse('2026-12-21T17:59:59+08:00');
  const postHookDispatchMs = Date.parse('2026-12-21T18:00:05+08:00');
  const bridge = new ClaudeSubagentUsageBridge();
  const sdkSessionId = 'sdk-post-hook-dispatch';
  const model = 'deepseek-chat';
  const prompt = 'Post hook subagent dispatch';
  bridge.registerTask({ taskId: 'agent-post', parentToolUseId: 'tool-post', prompt, model });
  createClaudeSubagentUsageRequestTransform(bridge)(requestPayload(model, prompt), {
    reqId: 7,
    method: 'POST',
    url: '/v1/messages',
    headers: { 'x-claude-code-session-id': sdkSessionId, 'x-claude-code-agent-id': 'agent-post' },
  });
  bridge.markDispatched(7, postHookDispatchMs);
  const sink = openObservation(bridge, 7, model, prompt);
  const frames = [
    {
      type: 'message_start',
      message: {
        id: 'msg-post-hook',
        model,
        usage: { input_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
    { type: 'message_delta', usage: { output_tokens: 30 } },
    { type: 'message_stop' },
  ];
  sink?.onData?.(Buffer.from(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  sink?.onEnd?.();
  const stampedSegment = bridge.getTaskUsage('agent-post', sdkSessionId)?.billing?.segments[0];
  expect(stampedSegment?.requestedAt).toBe(postHookDispatchMs);
  expect(stampedSegment?.requestedAt).not.toBe(stampedSegment?.reservedAt);

  const queue = createAsyncQueue<AgentEvent>();
  const turn: TurnState = {
    text: '',
    toolUses: 0,
    apiCalls: 0,
    sawCompactBoundary: false,
    hasEmittedText: false,
    uiEmittedText: '',
    pendingApiError: null,
    pendingRefusal: null,
    interruptRequested: false,
    generation: 0,
    interruptGeneration: 0,
    lastAssistantMsgHadSubstance: true,
  };
  const ctx = {
    rt: newRuntimeState(),
    turn,
    log: { debug: () => {}, info: () => {}, warn: () => {} },
    getModel: () => model,
    getEffort: () => 'medium',
    getPermissionMode: () => 'auto',
    onSessionId: () => {},
    getSdkSessionId: () => sdkSessionId,
    getLogTitle: () => undefined,
    tracker: new UsageTracker(),
    resolveRequestStartedAt: (messageId: string) =>
      messageId === 'msg-prefers-dispatch' ? postHookDispatchMs : undefined,
    getSubagentTaskUsage: (taskId: string) => {
      if (taskId !== 'agent-post') return undefined;
      return {
        billing: {
          sdkSessionId,
          segments: [
            {
              reservedAt: performance.now() + 100,
              requestedAt: reservationMs,
              parentToolUseId: 'tool-post',
              id: 'msg-prefers-dispatch',
              model,
              modelConfirmed: true,
              complete: true,
              priceVariant: 'standard' as const,
              inputTokens: 120,
              outputTokens: 30,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              cacheCreate1hTokens: 0,
            },
          ],
        },
      };
    },
  };
  translateSdkMessage(
    {
      type: 'assistant',
      message: {
        id: 'msg-main-post',
        model,
        content: [{ type: 'tool_use', id: 'tool-post', name: 'Agent', input: { prompt } }],
        usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
    queue,
    ctx,
  );
  translateSdkMessage(
    {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-post', content: 'launched' }] },
      tool_use_result: { isAsync: true, agentId: 'agent-post', resolvedModel: model, prompt },
    },
    queue,
    ctx,
  );
  translateSdkMessage(
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
      usage: { input_tokens: 170, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {
        [model]: { inputTokens: 170, outputTokens: 40, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
    },
    queue,
    ctx,
  );
  queue.end();
  const events: AgentEvent[] = [];
  for await (const event of queue) events.push(event);
  const done = events.find((event) => event.type === 'done')?.data as {
    usageSegments?: Array<{ id?: string; requestedAt?: number }>;
  };
  const mergedChild = done.usageSegments?.find((seg) => seg.id === 'claude:proxy/msg-prefers-dispatch:tool-post');
  expect(mergedChild?.requestedAt).toBe(postHookDispatchMs);
});
