import { createModelRequestIdentity, MODEL_REQUEST_SOURCE, MODEL_SUBAGENT_USAGE } from '@cindy/maker-core/tool-lifecycle';
import { expect, it, vi } from 'vitest';
import { captureModelResponse } from '../../maker-host/model-request-usage.js';
import { createGhostSessionTap } from '../index.js';

const { publish } = vi.hoisted(() => ({ publish: vi.fn() }));

vi.mock('../runtimePluginHost.desktop.js', () => ({
  createDesktopRuntimePluginHost: () => ({
    isGhostEligibleSession: async (agentKind: string) => ({ outcome: 'eligible', agentKind }),
    getGhostSubscriptionGateway: () => ({ publish }),
  }),
}));

it.each(['codex', 'claude-code'] as const)('attributes %s requests while the PR fallback observes the same turn', async agent => {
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
    await Promise.resolve();
    captureModelResponse(agent, identity, agent === 'codex' ? scope : undefined)!(response);
    tap.handleEvent({ type: 'done', source: agent, data });
    expect(publish).toHaveBeenCalledWith('turn', 'did-turn-end', expect.objectContaining({
      sessionId: agent, usage: { ...counts, requests: [{ ...counts, ...identity, agentRole: 'main', includedInTurnTotal: true }] },
    }));
    expect(captureModelResponse(agent, identity)).toBeUndefined();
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
