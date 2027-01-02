import { createModelRequestIdentity, MODEL_REQUEST_SOURCE, MODEL_SUBAGENT_USAGE } from '@cindy/maker-core/tool-lifecycle';
import { expect, it, vi } from 'vitest';
import { captureModelResponse } from '../../maker-host/model-request-usage.js';
import { createGhostSessionTapWith } from '../ghostTaskObserversCore.js';
import { createGhostSessionTap } from '../index.js';
import { pendingPrPublishFallback } from '../prPublishFallback.js';

const { publish, eligibility } = vi.hoisted(() => ({
  publish: vi.fn(),
  eligibility: vi.fn(async (agentKind: string): Promise<{ outcome: string; agentKind?: string; prPublishFallbackEligible?: boolean }> =>
    ({ outcome: 'eligible', agentKind })),
}));

vi.mock('../runtimePluginHost.desktop.js', () => ({
  createDesktopRuntimePluginHost: () => ({
    isGhostEligibleSession: eligibility,
    getGhostSubscriptionGateway: () => ({ publish }),
  }),
}));

it.each([
  ['codex', 'before request'], ['claude-code', 'before request'],
  ['codex', 'before response'], ['claude-code', 'before response'],
  ['codex', 'after turn'], ['claude-code', 'after turn'],
] as const)('attributes %s requests with the PR fallback when eligibility resolves %s', async (agent, timing) => {
  publish.mockClear();
  const tap = createGhostSessionTap(agent);
  const scope = { threadId: 'main', turnId: 'turn' };
  const identity = createModelRequestIdentity();
  const source = agent === 'codex' ? { agent, ...scope } : { agent, messageId: 'msg' };
  const response = agent === 'codex'
    ? { type: 'response.completed', response: { id: 'id', usage: { input_tokens: 17, output_tokens: 3, input_tokens_details: { cached_tokens: 7 } } } }
    : { type: 'message', id: 'msg' };
  const counts = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 7 };
  const rows = [{ ...counts, [MODEL_REQUEST_SOURCE]: source }];
  const data = agent === 'codex'
    ? { usage: { ...counts, segments: rows } }
    : { usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 7 }, usageSegments: rows };
  try {
    tap.handleEvent({ type: 'status', source: agent, data: { isRunning: true } });
    expect(publish).not.toHaveBeenCalled();
    if (timing === 'before request') await Promise.resolve();
    const record = captureModelResponse(agent, identity, agent === 'codex' ? scope : undefined);
    expect(record).toBeDefined();
    if (timing === 'before response') await Promise.resolve();
    record!(response);
    tap.handleEvent({ type: 'done', source: agent, data });
    if (timing === 'after turn') {
      expect(publish).not.toHaveBeenCalled();
      await Promise.resolve();
    }
    expect(publish.mock.calls.map(call => call[1])).toEqual(['did-turn-start', 'did-turn-end']);
    expect(publish).toHaveBeenCalledWith('turn', 'did-turn-end', expect.objectContaining({
      sessionId: agent, usage: { ...counts, requests: [{ ...counts, ...identity, agentRole: 'main', includedInTurnTotal: true }] },
    }));
    expect(captureModelResponse(agent, identity)).toBeUndefined();
  } finally {
    tap.dispose();
  }
});

it('keeps pending turns separate across an eligibility retry and ignores a late response', async () => {
  publish.mockClear();
  eligibility.mockResolvedValueOnce({ outcome: 'retry' });
  const tap = createGhostSessionTap('claude-code', 'claude-code');
  const first = createModelRequestIdentity();
  const second = createModelRequestIdentity();
  const status = { type: 'status', data: { isRunning: true } };
  const response = { type: 'message', id: 'msg' };
  const row = { inputTokens: 5, [MODEL_REQUEST_SOURCE]: { agent: 'claude-code', messageId: 'msg' } };
  const done = { type: 'done', data: { usageSegments: [row] } };
  try {
    tap.handleEvent(status);
    const late = captureModelResponse('claude-code', first)!;
    await Promise.resolve();
    tap.handleEvent(done);
    tap.handleEvent(status);
    late(response);
    captureModelResponse('claude-code', second)!(response);
    tap.handleEvent(done);
    expect(publish).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(publish.mock.calls.map(call => call[1])).toEqual([
      'did-turn-start', 'did-turn-end', 'did-turn-start', 'did-turn-end',
    ]);
    expect(publish.mock.calls[1]![2].usage.requests[0]).not.toHaveProperty('requestId');
    expect(publish.mock.calls[3]![2].usage.requests[0]).toMatchObject(second);
  } finally {
    tap.dispose();
  }
});

it.each(['ineligible', 'pr-only', 'disposed'] as const)('discards unpublished observations when the tap is %s', async outcome => {
  publish.mockClear();
  if (outcome !== 'disposed') {
    eligibility.mockResolvedValueOnce({ outcome: 'ineligible', prPublishFallbackEligible: outcome === 'pr-only' });
  }
  const tap = createGhostSessionTap('codex');
  const identity = createModelRequestIdentity();
  try {
    tap.handleEvent({ type: 'status', source: 'codex', data: { isRunning: true } });
    expect(captureModelResponse('codex', identity)).toBeDefined();
    if (outcome === 'disposed') tap.dispose();
    await Promise.resolve();
    expect(captureModelResponse('codex', identity)).toBeUndefined();
    tap.handleEvent({ type: 'done', source: 'codex' });
    expect(publish).not.toHaveBeenCalled();
  } finally {
    tap.dispose();
  }
});

it('keeps Pi child rows inside the parent total and scopes anonymous IDs to each session', async () => {
  const records = [];
  for (const sessionId of ['one', 'two']) {
    const tap = createGhostSessionTap(sessionId);
    publish.mockClear();
    try {
      tap.handleEvent({ type: 'status', source: 'pi', data: { isRunning: true } });
      await Promise.resolve();
      const segment = { id: 'inner', inputTokens: 10, [MODEL_SUBAGENT_USAGE]: { childId: 'private-child', includedInTurnTotal: true } };
      tap.handleEvent({ type: 'done', source: 'pi', data: { usage: {
        inputTokens: 30, segments: [segment, { inputTokens: 20, subagentId: 'fake', agentRole: 'subagent', usageId: 'fake' }],
      } } });
      expect(publish.mock.calls.map(call => call[1])).toEqual(['did-turn-start', 'did-turn-end']);
      const { usage } = publish.mock.calls[1]![2];
      expect(usage).toEqual({ inputTokens: 30, requests: [{
        inputTokens: 10, agentRole: 'subagent', includedInTurnTotal: true,
        usageId: expect.any(String), subagentId: expect.any(String),
      }, { inputTokens: 20 }] });
      records.push(usage.requests[0]);
    } finally {
      tap.dispose();
    }
  }
  expect(records[0].subagentId).not.toBe(records[1].subagentId);
  expect(records[0].usageId).not.toBe(records[1].usageId);
});

it('isolates matching Codex counts across a parent, concurrent children and ambiguous child receipts', async () => {
  publish.mockClear();
  const tap = createGhostSessionTap('codex');
  try {
    tap.handleEvent({ type: 'status', source: 'codex', data: { isRunning: true } });
    await Promise.resolve();
    const ids = ['root', 'a', 'b'].map(threadId => {
      const id = createModelRequestIdentity();
      captureModelResponse('codex', id, { threadId, turnId: 't' })!({
        type: 'response.completed', response: { id: 'response-' + threadId, usage: { input_tokens: 10, output_tokens: 5 } },
      });
      return id;
    });
    const row = (threadId: string) => ({
      inputTokens: 10, outputTokens: 5, [MODEL_REQUEST_SOURCE]: { agent: 'codex', threadId, turnId: 't' },
    });
    for (const [id, child] of ['b', 'a', 'b'].entries()) {
      tap.handleEvent({ type: 'account_usage', source: 'codex', data: {
        type: 'codex/usage_receipt', isSubagent: true,
        usage: { segments: [{ ...row(child), id: String(id), [MODEL_SUBAGENT_USAGE]: { childId: child, includedInTurnTotal: false } }] },
      } });
    }
    tap.handleEvent({ type: 'done', source: 'codex', data: { usage: { segments: [row('root')] } } });
    const children = publish.mock.calls.filter(c => c[1] === 'did-subagent-usage').map(c => c[2].requests[0]);
    expect(children).toHaveLength(3);
    expect(children.filter(c => c.requestId)).toMatchObject([{ ...ids[1], includedInTurnTotal: false }]);
    expect(publish.mock.calls.at(-1)![2].usage.requests).toMatchObject([{ ...ids[0], agentRole: 'main' }]);
  } finally {
    tap.dispose();
  }
});

it.each(['pi', 'codex'] as const)('reports late %s child receipts exactly once outside the parent total', async agent => {
  publish.mockClear();
  const tap = createGhostSessionTap(agent);
  const segment = { id: 'private-1', inputTokens: 21, cacheCreateTokens: 3, [MODEL_SUBAGENT_USAGE]: { childId: 'private-child', includedInTurnTotal: false } };
  const rows = [segment, { ...segment, id: 'private-2' }, { ...segment, [MODEL_SUBAGENT_USAGE]: { childId: 'private-sibling', includedInTurnTotal: false } }];
  const event = { type: 'account_usage', source: agent, data: {
    type: agent === 'pi' ? 'pi/request_usage' : 'codex/usage_receipt', isSubagent: true,
    usage: { settlementId: 'pi-subagent:run', segments: [...rows, { inputTokens: 999, id: 'fake', agentRole: 'subagent', subagentId: 'fake' }] },
  } };
  try {
    tap.handleEvent({ type: 'status', source: agent, data: { isRunning: true } });
    await Promise.resolve();
    tap.handleEvent({ ...event, data: { ...event.data, isSubagent: false, usage: { segments: [segment] } } });
    expect(publish.mock.calls.map(call => call[1])).toEqual(['did-turn-start']);
    tap.handleEvent({ type: 'done', source: agent, data: { usage: { inputTokens: 7 } } });
    tap.handleEvent(event);
    tap.handleEvent(event);
    expect(publish.mock.calls.map(call => call[1])).toEqual(['did-turn-start', 'did-turn-end', 'did-subagent-usage']);
    expect(publish.mock.calls[1]![2].usage).toEqual({ inputTokens: 7 });
    const [, , { requests }] = publish.mock.calls[2]!;
    expect(requests).toHaveLength(3);
    expect(requests[0].subagentId).toBe(requests[1].subagentId);
    expect(requests[0].subagentId).not.toBe(requests[2].subagentId);
    expect(new Set(requests.map((row: { usageId: string }) => row.usageId)).size).toBe(3);
    for (const row of requests) expect(row).toEqual({
      agentRole: 'subagent', includedInTurnTotal: false, inputTokens: 21, cacheCreationTokens: 3,
      usageId: expect.any(String), subagentId: expect.any(String),
    });
    expect(JSON.stringify(requests)).not.toContain('private');
  } finally {
    tap.dispose();
  }
});

it.each(['pi', 'codex'] as const)('delivers a late %s child receipt stamped with another turn origin', async agent => {
  publish.mockClear();
  const tap = createGhostSessionTap(agent);
  const segment = { id: 'late-goal', inputTokens: 9, [MODEL_SUBAGENT_USAGE]: { childId: 'child', includedInTurnTotal: false } };
  const event = {
    type: 'account_usage', source: agent, turnOrigin: { kind: 'goal' },
    data: {
      type: agent === 'pi' ? 'pi/request_usage' : 'codex/usage_receipt', isSubagent: true,
      usage: { settlementId: 'pi-subagent:run', segments: [segment] },
    },
  };
  try {
    tap.handleEvent({ type: 'status', source: agent, data: { isRunning: true } });
    await Promise.resolve();
    tap.handleEvent(event);
    expect(publish.mock.calls.map(call => call[1])).toEqual(['did-turn-start', 'did-subagent-usage']);
    expect(publish.mock.calls[1]![2].requests).toMatchObject([{ agentRole: 'subagent', includedInTurnTotal: false, inputTokens: 9 }]);
  } finally {
    tap.dispose();
  }
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

function createPrTurnEvents(prNumber: number) {
  return [
    { type: 'status', source: 'codex', data: { isRunning: true } },
    {
      type: 'tool_use',
      source: 'codex',
      data: {
        toolUseId: `tu-pr-${prNumber}`,
        toolName: 'bash',
        input: { command: `gh pr create --title "pr-${prNumber}"` },
      },
    },
    {
      type: 'tool_result',
      source: 'codex',
      data: {
        toolUseId: `tu-pr-${prNumber}`,
        fullText: `https://github.com/acme/demo/pull/${prNumber}`,
      },
    },
    { type: 'done', source: 'codex', data: {} },
  ] as const;
}

it.each([
  ['async-reject', 'eligible'],
  ['async-reject', 'pr-fallback-only'],
  ['sync-throw', 'eligible'],
  ['sync-throw', 'pr-fallback-only'],
] as const)('recovers from %s eligibility error and replays queued events on %s resolution', async (failureMode, secondOutcome) => {
  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandledRejection);

  const tapPublish = vi.fn();
  const onUnhandledPrs = vi.fn();
  const log = { debug: vi.fn(), warn: vi.fn() };
  const firstDeferred = createDeferred<{ outcome: 'eligible'; agentKind?: string; workdir?: string }>();
  const secondDeferred = createDeferred<
    | { outcome: 'eligible'; agentKind?: string; workdir?: string }
    | { outcome: 'ineligible'; agentKind?: string; prPublishFallbackEligible?: boolean }
  >();
  const isEligible = vi.fn()
    .mockImplementationOnce(() => {
      if (failureMode === 'sync-throw') throw new Error('sync eligibility failure');
      return firstDeferred.promise;
    })
    .mockImplementationOnce(() => secondDeferred.promise);

  const sessionId = `session-${failureMode}-${secondOutcome}`;
  const tap = createGhostSessionTapWith({
    gateway: () => ({ publish: tapPublish }),
    isEligible,
    observeTool: vi.fn(),
    onUnhandledPrs,
    log,
  }, sessionId);

  const [statusEv, toolUseEv, toolResultEv, doneEv] = createPrTurnEvents(42);
  const identity = createModelRequestIdentity();
  try {
    if (failureMode === 'async-reject') {
      tap.handleEvent(statusEv);
      expect(captureModelResponse(sessionId, identity)).toBeDefined();
      tap.handleEvent(toolUseEv);
      tap.handleEvent(toolResultEv);
      tap.handleEvent(doneEv);
      expect(isEligible).toHaveBeenCalledTimes(1);
      firstDeferred.reject(new Error('async eligibility failure'));
      await flushAsync();
      expect(unhandled).toEqual([]);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(tapPublish).not.toHaveBeenCalled();
      expect(onUnhandledPrs).not.toHaveBeenCalled();

      tap.handleEvent({ type: 'status', source: 'codex', data: { isRunning: true } });
      tap.handleEvent({ type: 'done', source: 'codex', data: {} });
      expect(isEligible).toHaveBeenCalledTimes(2);
    } else {
      expect(() => tap.handleEvent(statusEv)).not.toThrow();
      expect(isEligible).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(captureModelResponse(sessionId, identity)).toBeDefined();
      tap.handleEvent(toolUseEv);
      expect(isEligible).toHaveBeenCalledTimes(2);
      tap.handleEvent(toolResultEv);
      tap.handleEvent(doneEv);
    }

    secondDeferred.resolve(
      secondOutcome === 'eligible'
        ? { outcome: 'eligible', agentKind: 'codex' }
        : { outcome: 'ineligible', agentKind: 'codex', prPublishFallbackEligible: true },
    );
    await flushAsync();

    expect(unhandled).toEqual([]);
    expect(isEligible).toHaveBeenCalledTimes(2);
    expect(onUnhandledPrs).toHaveBeenCalledTimes(1);
    expect(onUnhandledPrs).toHaveBeenCalledWith(
      sessionId,
      [expect.objectContaining({ owner: 'acme', repo: 'demo', prNumber: 42 })],
    );
    if (secondOutcome === 'eligible') {
      const expectedTurns = failureMode === 'async-reject'
        ? ['did-turn-start', 'did-turn-end', 'did-turn-start', 'did-turn-end']
        : ['did-turn-start', 'did-turn-end'];
      expect(tapPublish.mock.calls.map(call => call[1])).toEqual(expectedTurns);
    } else {
      expect(tapPublish).not.toHaveBeenCalled();
      expect(captureModelResponse(sessionId, identity)).toBeUndefined();
    }
  } finally {
    tap.dispose();
    process.off('unhandledRejection', onUnhandledRejection);
  }
});

it('stays ineligible when dispose runs before a pending eligibility check rejects', async () => {
  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandledRejection);

  const tapPublish = vi.fn();
  const onUnhandledPrs = vi.fn();
  const log = { debug: vi.fn(), warn: vi.fn() };
  const pendingCheck = createDeferred<{ outcome: 'eligible'; agentKind?: string }>();
  const isEligible = vi.fn(() => pendingCheck.promise);

  const tap = createGhostSessionTapWith({
    gateway: () => ({ publish: tapPublish }),
    isEligible,
    observeTool: vi.fn(),
    onUnhandledPrs,
    log,
  }, 'session-dispose-race');

  const identity = createModelRequestIdentity();
  try {
    tap.handleEvent({ type: 'status', source: 'codex', data: { isRunning: true } });
    expect(isEligible).toHaveBeenCalledTimes(1);
    tap.dispose();
    pendingCheck.reject(new Error('late failure after dispose'));
    await flushAsync();

    tap.interactionObserver.onStart({ kind: 'permission', requestId: 'req-after-dispose' });
    tap.handleEvent({ type: 'status', source: 'codex', data: { isRunning: true } });
    tap.handleEvent({ type: 'done', source: 'codex', data: {} });
    await flushAsync();

    expect(unhandled).toEqual([]);
    expect(isEligible).toHaveBeenCalledTimes(1);
    expect(tapPublish).not.toHaveBeenCalled();
    expect(onUnhandledPrs).not.toHaveBeenCalled();
    expect(captureModelResponse('session-dispose-race', identity)).toBeUndefined();
  } finally {
    tap.dispose();
    process.off('unhandledRejection', onUnhandledRejection);
  }
});

it('enables and replays after 4 mixed failures when attempt 5 succeeds, and stops cleanly after 5 consecutive failures', async () => {
  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandledRejection);

  const tapPublish = vi.fn();
  const onUnhandledPrs = vi.fn();
  const log = { debug: vi.fn(), warn: vi.fn() };
  const isEligible = vi.fn()
    .mockRejectedValueOnce(new Error('fail-1'))
    .mockResolvedValueOnce({ outcome: 'retry' })
    .mockImplementationOnce(() => { throw new Error('fail-3'); })
    .mockRejectedValueOnce(new Error('fail-4'))
    .mockResolvedValueOnce({ outcome: 'eligible', agentKind: 'codex' });

  const tapSuccess = createGhostSessionTapWith({
    gateway: () => ({ publish: tapPublish }),
    isEligible,
    observeTool: vi.fn(),
    onUnhandledPrs,
    log,
  }, 'session-fifth-succeeds');

  const [statusEv, toolUseEv, toolResultEv, doneEv] = createPrTurnEvents(77);
  try {
    tapSuccess.handleEvent(statusEv);
    await flushAsync();
    tapSuccess.handleEvent(toolUseEv);
    await flushAsync();
    tapSuccess.handleEvent(toolResultEv);
    await flushAsync();
    tapSuccess.handleEvent(doneEv);
    await flushAsync();
    expect(isEligible).toHaveBeenCalledTimes(4);
    expect(tapPublish).not.toHaveBeenCalled();
    expect(onUnhandledPrs).not.toHaveBeenCalled();

    tapSuccess.interactionObserver.onStart({ kind: 'permission', requestId: 'req-5' });
    await flushAsync();

    expect(unhandled).toEqual([]);
    expect(isEligible).toHaveBeenCalledTimes(5);
    expect(log.warn).toHaveBeenCalledTimes(3);
    expect(tapPublish.mock.calls.map(call => call[1])).toEqual([
      'did-turn-start',
      'did-turn-end',
      'did-approval-start',
    ]);
    expect(onUnhandledPrs).toHaveBeenCalledWith(
      'session-fifth-succeeds',
      [expect.objectContaining({ owner: 'acme', repo: 'demo', prNumber: 77 })],
    );
  } finally {
    tapSuccess.dispose();
  }

  const failPublish = vi.fn();
  const failPrs = vi.fn();
  const failLog = { debug: vi.fn(), warn: vi.fn() };
  const failEligible = vi.fn()
    .mockRejectedValueOnce(new Error('exhaust-1'))
    .mockImplementationOnce(() => { throw new Error('exhaust-2'); })
    .mockResolvedValueOnce({ outcome: 'retry' })
    .mockRejectedValueOnce(new Error('exhaust-4'))
    .mockRejectedValueOnce(new Error('exhaust-5'))
    .mockResolvedValue({ outcome: 'eligible', agentKind: 'codex' });

  const tapExhaust = createGhostSessionTapWith({
    gateway: () => ({ publish: failPublish }),
    isEligible: failEligible,
    observeTool: vi.fn(),
    onUnhandledPrs: failPrs,
    log: failLog,
  }, 'session-five-failures');

  const identity = createModelRequestIdentity();
  try {
    tapExhaust.handleEvent(statusEv);
    expect(captureModelResponse('session-five-failures', identity)).toBeDefined();
    await flushAsync();
    tapExhaust.handleEvent(toolUseEv);
    await flushAsync();
    tapExhaust.handleEvent(toolResultEv);
    await flushAsync();
    tapExhaust.handleEvent(doneEv);
    await flushAsync();
    tapExhaust.handleEvent({ type: 'status', source: 'codex', data: { isRunning: true } });
    await flushAsync();

    expect(failEligible).toHaveBeenCalledTimes(5);
    expect(captureModelResponse('session-five-failures', identity)).toBeUndefined();
    expect(failPublish).not.toHaveBeenCalled();
    expect(failPrs).not.toHaveBeenCalled();

    tapExhaust.handleEvent({ type: 'done', source: 'codex', data: {} });
    tapExhaust.interactionObserver.onStart({ kind: 'permission', requestId: 'req-after-5' });
    await flushAsync();

    expect(unhandled).toEqual([]);
    expect(failEligible).toHaveBeenCalledTimes(5);
    expect(failLog.warn).toHaveBeenCalledTimes(4);
    expect(failPublish).not.toHaveBeenCalled();
    expect(failPrs).not.toHaveBeenCalled();
  } finally {
    tapExhaust.dispose();
    process.off('unhandledRejection', onUnhandledRejection);
  }
});

it.each(['sync-null-proto', 'async-null-proto'] as const)(
  'converges state and retries when eligibility fails with %s',
  async mode => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandledRejection);

    const tapPublish = vi.fn();
    const onUnhandledPrs = vi.fn();
    const log = { debug: vi.fn(), warn: vi.fn() };
    const isEligible = vi.fn()
      .mockImplementationOnce(() => {
        const reason = Object.create(null);
        if (mode === 'sync-null-proto') throw reason;
        return Promise.reject(reason);
      })
      .mockResolvedValueOnce({ outcome: 'eligible', agentKind: 'codex' });

    const sessionId = `session-${mode}`;
    const tap = createGhostSessionTapWith({
      gateway: () => ({ publish: tapPublish }),
      isEligible,
      observeTool: vi.fn(),
      onUnhandledPrs,
      log,
    }, sessionId);

    const [statusEv, toolUseEv, toolResultEv, doneEv] = createPrTurnEvents(91);
    try {
      expect(() => tap.handleEvent(statusEv)).not.toThrow();
      await flushAsync();
      expect(isEligible).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith('ghost session tap eligibility check failed', {
        sessionId,
        attempt: 1,
        reason: 'object',
      });
      expect(unhandled).toEqual([]);

      tap.handleEvent(toolUseEv);
      tap.handleEvent(toolResultEv);
      tap.handleEvent(doneEv);
      await flushAsync();

      expect(unhandled).toEqual([]);
      expect(isEligible).toHaveBeenCalledTimes(2);
      expect(tapPublish.mock.calls.map(call => call[1])).toEqual(['did-turn-start', 'did-turn-end']);
      expect(onUnhandledPrs).toHaveBeenCalledWith(
        sessionId,
        [expect.objectContaining({ owner: 'acme', repo: 'demo', prNumber: 91 })],
      );
    } finally {
      tap.dispose();
      process.off('unhandledRejection', onUnhandledRejection);
    }
  },
);

it.each(['sync-throw', 'async-reject'] as const)(
  'converges state and retries even when log.warn throws during %s failure handling',
  async mode => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandledRejection);

    const tapPublish = vi.fn();
    const onUnhandledPrs = vi.fn();
    const log = {
      debug: vi.fn(),
      warn: vi.fn(() => { throw new Error('logger broken'); }),
    };
    const isEligible = vi.fn()
      .mockImplementationOnce(() => {
        if (mode === 'sync-throw') throw new Error('sync boom');
        return Promise.reject(new Error('async boom'));
      })
      .mockResolvedValueOnce({ outcome: 'eligible', agentKind: 'codex' });

    const sessionId = `session-warn-throws-${mode}`;
    const tap = createGhostSessionTapWith({
      gateway: () => ({ publish: tapPublish }),
      isEligible,
      observeTool: vi.fn(),
      onUnhandledPrs,
      log,
    }, sessionId);

    const [statusEv, toolUseEv, toolResultEv, doneEv] = createPrTurnEvents(92);
    try {
      expect(() => tap.handleEvent(statusEv)).not.toThrow();
      await flushAsync();
      expect(isEligible).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);

      tap.handleEvent(toolUseEv);
      tap.handleEvent(toolResultEv);
      tap.handleEvent(doneEv);
      await flushAsync();

      expect(unhandled).toEqual([]);
      expect(isEligible).toHaveBeenCalledTimes(2);
      expect(tapPublish.mock.calls.map(call => call[1])).toEqual(['did-turn-start', 'did-turn-end']);
      expect(onUnhandledPrs).toHaveBeenCalledWith(
        sessionId,
        [expect.objectContaining({ owner: 'acme', repo: 'demo', prNumber: 92 })],
      );
    } finally {
      tap.dispose();
      process.off('unhandledRejection', onUnhandledRejection);
    }
  },
);

it('discards subscription and clears prPending on the 5th failure even with null-proto reason and throwing warn', async () => {
  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandledRejection);

  const tapPublish = vi.fn();
  const onUnhandledPrs = vi.fn();
  const log = {
    debug: vi.fn(),
    warn: vi.fn(() => { throw new Error('logger broken on attempt 5'); }),
  };
  const isEligible = vi.fn()
    .mockImplementationOnce(() => { throw Object.create(null); })
    .mockImplementationOnce(() => Promise.reject(Object.create(null)))
    .mockResolvedValueOnce({ outcome: 'retry' })
    .mockRejectedValueOnce(new Error('fail-4'))
    .mockImplementationOnce(() => Promise.reject(Object.create(null)))
    .mockResolvedValue({ outcome: 'eligible', agentKind: 'codex' });

  const sessionId = 'session-five-null-proto-warn-throw';
  const tap = createGhostSessionTapWith({
    gateway: () => ({ publish: tapPublish }),
    isEligible,
    observeTool: vi.fn(),
    onUnhandledPrs,
    log,
  }, sessionId);

  const [statusEv, toolUseEv, toolResultEv, doneEv] = createPrTurnEvents(93);
  const identity = createModelRequestIdentity();
  try {
    expect(() => tap.handleEvent(statusEv)).not.toThrow();
    expect(captureModelResponse(sessionId, identity)).toBeDefined();
    await flushAsync();
    tap.handleEvent(toolUseEv);
    await flushAsync();
    tap.handleEvent(toolResultEv);
    await flushAsync();
    tap.handleEvent(doneEv);
    await flushAsync();
    tap.handleEvent({ type: 'status', source: 'codex', data: { isRunning: true } });
    await flushAsync();

    expect(unhandled).toEqual([]);
    expect(isEligible).toHaveBeenCalledTimes(5);
    expect(captureModelResponse(sessionId, identity)).toBeUndefined();
    expect(tapPublish).not.toHaveBeenCalled();
    expect(onUnhandledPrs).not.toHaveBeenCalled();

    tap.handleEvent({ type: 'done', source: 'codex', data: {} });
    tap.interactionObserver.onStart({ kind: 'permission', requestId: 'req-after-5-null-proto' });
    await flushAsync();

    expect(unhandled).toEqual([]);
    expect(isEligible).toHaveBeenCalledTimes(5);
    expect(tapPublish).not.toHaveBeenCalled();
    expect(onUnhandledPrs).not.toHaveBeenCalled();
  } finally {
    tap.dispose();
    process.off('unhandledRejection', onUnhandledRejection);
  }
});

it('tracks pendingPrPublishFallback while resolving, clears it on rejection, and re-tracks on retry', async () => {
  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandledRejection);

  const first = Promise.withResolvers<{ outcome: 'eligible' | 'retry' | 'ineligible'; agentKind?: string; prPublishFallbackEligible?: boolean }>();
  const second = Promise.withResolvers<{ outcome: 'eligible' | 'retry' | 'ineligible'; agentKind?: string; prPublishFallbackEligible?: boolean }>();
  const tapPublish = vi.fn();
  const onUnhandledPrs = vi.fn();
  const log = { debug: vi.fn(), warn: vi.fn() };
  const isEligible = vi.fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);

  const sessionId = 'session-pending-pr-fallback-retry';
  const tap = createGhostSessionTapWith({
    gateway: () => ({ publish: tapPublish }),
    isEligible,
    observeTool: vi.fn(),
    onUnhandledPrs,
    log,
  }, sessionId);

  const [statusEv, toolUseEv, toolResultEv, doneEv] = createPrTurnEvents(94);
  try {
    expect(pendingPrPublishFallback(sessionId)).toBeUndefined();

    tap.handleEvent(statusEv);
    const pendingFirst = pendingPrPublishFallback(sessionId);
    expect(pendingFirst).toBeDefined();
    let firstSettled = false;
    void pendingFirst!.then(() => { firstSettled = true; });
    await Promise.resolve();
    expect(firstSettled).toBe(false);

    first.reject(new Error('eligibility-network-error'));
    await pendingFirst;
    await flushAsync();
    expect(firstSettled).toBe(true);
    expect(pendingPrPublishFallback(sessionId)).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      'ghost session tap eligibility check failed',
      expect.objectContaining({ sessionId, attempt: 1, reason: 'Error' }),
    );

    tap.handleEvent(toolUseEv);
    const pendingSecond = pendingPrPublishFallback(sessionId);
    expect(pendingSecond).toBeDefined();
    tap.handleEvent(toolResultEv);
    tap.handleEvent(doneEv);

    second.resolve({ outcome: 'eligible', agentKind: 'codex' });
    await pendingSecond;
    await flushAsync();
    expect(pendingPrPublishFallback(sessionId)).toBeUndefined();
    expect(unhandled).toEqual([]);
    expect(isEligible).toHaveBeenCalledTimes(2);
    expect(onUnhandledPrs).toHaveBeenCalledTimes(1);
    expect(onUnhandledPrs).toHaveBeenCalledWith(
      sessionId,
      [expect.objectContaining({ prNumber: 94 })],
    );
  } finally {
    tap.dispose();
    process.off('unhandledRejection', onUnhandledRejection);
  }
});
