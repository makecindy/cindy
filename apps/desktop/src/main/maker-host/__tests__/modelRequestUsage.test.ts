import { describe, expect, it, vi } from 'vitest';
import { createModelRequestIdentity, MODEL_REQUEST_SOURCE } from '@cindy/maker-core/tool-lifecycle';
import type { GhostTurnUsageSegment } from '../../../shared/ghost.js';
import { bindHttpModelRequest, captureModelResponse, ModelRequestUsageTurn, ModelResponseHistory, observeClaudeModelResponse, takeHttpModelRequest, WebSocketModelUsage } from '../model-request-usage.js';

const scope = { threadId: 'main', turnId: 'turn' };
const source = { [MODEL_REQUEST_SOURCE]: { agent: 'codex' as const, ...scope } };
const counts = { inputTokens: 9, outputTokens: 3, cacheReadTokens: 7, cacheCreationTokens: 1 };
const receipt = (id: string, input = 17) => ({
  type: 'response.completed', response: {
    id, usage: { input_tokens: input, output_tokens: 3, input_tokens_details: { cached_tokens: 7 } },
  },
});

describe('request attribution at turn end', () => {
  it('matches distinct Codex responses out of order only within the same session, thread and turn', () => {
    const turn = new ModelRequestUsageTurn('a');
    const other = new ModelRequestUsageTurn('b');
    const first = createModelRequestIdentity();
    const second = createModelRequestIdentity();
    captureModelResponse('b', createModelRequestIdentity(), scope)!(receipt('id-1'));
    captureModelResponse('a', second, scope)!(receipt('id-2', 18));
    captureModelResponse('a', first, scope)!(receipt('id-1'));
    const rows = [{ ...counts }, { ...counts, inputTokens: 10 }];
    turn.project(source, rows[0]!);
    turn.project(source, rows[1]!);
    for (const mismatch of [{ threadId: 'child' }, { turnId: 'later' }]) {
      turn.project({ [MODEL_REQUEST_SOURCE]: { ...source[MODEL_REQUEST_SOURCE], ...mismatch } }, { ...counts });
    }
    other.close();
    turn.close();
    expect(rows).toEqual([{ ...counts, ...first }, { ...counts, inputTokens: 10, ...second }]);
  });

  it.each(['same usage', 'same response', 'same segment', 'unknown boundary', 'incomplete', 'failed response'])(
    'omits the association for %s without changing counts',
    reason => {
      const turn = new ModelRequestUsageTurn('session');
      const record = turn.observe(createModelRequestIdentity(), scope);
      const row: GhostTurnUsageSegment = { ...counts };
      if (reason === 'unknown boundary') row.requestBoundaryUnknown = true;
      if (reason === 'incomplete') row.complete = false;
      const expected = { ...row };
      record(reason === 'failed response' ? { ...receipt('a'), type: 'response.failed' } : receipt('a'));
      if (reason === 'same usage') turn.observe(createModelRequestIdentity(), scope)(receipt('b'));
      if (reason === 'same response') turn.observe(createModelRequestIdentity(), scope)(receipt('a', 19));
      turn.project(source, row);
      if (reason === 'same segment') turn.project(source, { ...counts });
      turn.close();
      expect(row).toEqual(expected);
    },
  );

  it('links only the confirmed parent across turns and transports without sharing upstream IDs', () => {
    const history = new ModelResponseHistory();
    const turn = new ModelRequestUsageTurn('codex', history);
    const parent = createModelRequestIdentity();
    const headers = {};
    bindHttpModelRequest(headers, 'codex', parent, scope);
    takeHttpModelRequest(headers)!(receipt('provider-parent'));
    const first = { ...counts };
    turn.project(source, first);
    turn.close();
    const next = new ModelRequestUsageTurn('codex', history);
    const child = createModelRequestIdentity();
    const socket = new WebSocketModelUsage();
    socket.begin(next.observe(child, { ...scope, previousResponseId: 'provider-parent' }));
    socket.receive({ type: 'response.created', response: { id: 'provider-child' } });
    socket.receive(receipt('provider-child', 18));
    const branch = createModelRequestIdentity();
    next.observe(branch, { ...scope, previousResponseId: 'provider-child' })(receipt('provider-branch', 19));
    const rows = [{ ...counts, inputTokens: 11 }, { ...counts, inputTokens: 10 }];
    for (const row of rows) next.project(source, row);
    next.close();
    expect(first).toEqual({ ...counts, ...parent });
    expect(rows).toEqual([
      { ...counts, inputTokens: 11, ...branch, previousRequestId: child.requestId },
      { ...counts, inputTokens: 10, ...child, previousRequestId: parent.requestId },
    ]);
  });

  it.each(['thread', 'provider', 'duplicate', 'unclaimed', 'incomplete', 'compacted', 'future', 'unknown', 'different response parent'])(
    'omits parent links for %s responses without dropping ordinary usage',
    reason => {
      const turn = new ModelRequestUsageTurn('codex');
      const parent = createModelRequestIdentity();
      const child = createModelRequestIdentity();
      const capture = () => turn.observe(child, { ...scope, previousResponseId: reason === 'unknown' ? 'unknown' : 'parent' });
      const early = reason === 'future' ? capture() : undefined;
      const parentScope = { ...scope, ...(reason === 'thread' ? { threadId: 'other' } : {}),
        ...(reason === 'provider' ? { providerId: 'other' } : {}) };
      const response = receipt('parent');
      if (reason === 'incomplete') response.type = 'response.incomplete';
      if (reason === 'compacted') Object.assign(response.response, { output: [{ type: 'compaction' }] });
      turn.observe(parent, parentScope)(response);
      if (reason === 'duplicate') turn.observe(createModelRequestIdentity(), scope)(receipt('parent', 20));
      const completion = receipt('child', 18);
      if (reason === 'different response parent') Object.assign(completion.response, { previous_response_id: 'other' });
      (early ?? capture())(completion);
      if (reason !== 'unclaimed') turn.project({ [MODEL_REQUEST_SOURCE]: { agent: 'codex', ...parentScope } }, { ...counts });
      const row = { ...counts, inputTokens: 10 };
      turn.project(source, row);
      turn.close();
      expect(row).toEqual({ ...counts, inputTokens: 10, ...child });
    },
  );

  it('does not reuse Claude message IDs from another request, a previous turn or a late observer', () => {
    const old = new ModelRequestUsageTurn('claude');
    const late = old.observe(createModelRequestIdentity());
    const message = { type: 'message', id: 'shared' };
    const raw = { [MODEL_REQUEST_SOURCE]: { agent: 'claude-code' as const, messageId: message.id } };
    late(message);
    old.close();
    const current = new ModelRequestUsageTurn('claude');
    late(message);
    const identity = createModelRequestIdentity();
    current.observe(identity)(message);
    const row = { ...counts };
    current.project(raw, row);
    current.close();
    expect(row).toEqual({ ...counts, ...identity });
    const duplicate = new ModelRequestUsageTurn('claude');
    duplicate.observe(createModelRequestIdentity())(message);
    duplicate.observe(createModelRequestIdentity())(message);
    const other = { ...counts };
    duplicate.project(raw, other);
    duplicate.close();
    expect(other).toEqual(counts);
    expect(captureModelResponse('claude', identity)).toBeUndefined();
  });

  it('drops attribution for an overfull turn and accepts the next one', () => {
    const turn = new ModelRequestUsageTurn('long');
    const row = { ...counts };
    const identity = createModelRequestIdentity();
    turn.observe(identity, scope)(receipt('first'));
    turn.project(source, row);
    const stream = turn.observe(createModelRequestIdentity(), scope);
    for (let index = 0; index < 4096; index++) stream(receipt('extra-' + index, index + 100));
    expect(captureModelResponse('long', identity)).toBeUndefined();
    turn.close();
    expect(row).toEqual(counts);
    const next = new ModelRequestUsageTurn('long');
    next.observe(identity, scope)(receipt('first'));
    next.project(source, row);
    next.close();
    expect(row).toEqual({ ...counts, ...identity });
  });

  it('links a Claude response observed from a local handler to the bound request', () => {
    const turn = new ModelRequestUsageTurn('local');
    const identity = createModelRequestIdentity();
    const headers = { 'x-claude-code-session-id': 'cc' };
    bindHttpModelRequest(headers, 'local', identity);
    const sink = observeClaudeModelResponse({
      reqId: 1, method: 'POST', url: '/v1/messages', upstreamBase: 'local-handler', status: 200,
      requestHeaders: headers, responseHeaders: { 'content-type': 'text/event-stream' },
      requestBody: Buffer.from('{}'),
    });
    sink?.onData?.(Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_local"}}\n\n'));
    sink?.onData?.(Buffer.from('event: message_stop\ndata: {}\n\n'));
    sink?.onEnd?.();
    const row: GhostTurnUsageSegment = { ...counts };
    turn.project({ [MODEL_REQUEST_SOURCE]: { agent: 'claude-code', messageId: 'msg_local' } }, row);
    turn.close();
    expect(row).toEqual({ ...counts, ...identity });
    expect(takeHttpModelRequest(headers)).toBeUndefined();
    expect(observeClaudeModelResponse({
      reqId: 2, method: 'POST', url: '/v1/messages', upstreamBase: 'local-handler', status: 200,
      requestHeaders: headers, responseHeaders: {},
      requestBody: Buffer.from('{}'),
    })).toBeNull();
  });

  it('requires a matching WebSocket creation and terminal event and discards overlapping attempts', () => {
    const socket = new WebSocketModelUsage();
    const record = vi.fn();
    const created = { type: 'response.created', response: { id: 'a' } };
    socket.begin(record);
    socket.receive(receipt('a'));
    socket.begin(record);
    socket.receive(created);
    socket.receive(receipt('other'));
    socket.begin(record);
    socket.begin(record);
    socket.receive(created);
    socket.receive(receipt('a'));
    socket.receive({ type: 'error' });
    socket.begin(record);
    socket.receive(created);
    socket.receive({ type: 'response.failed' });
    expect(record).not.toHaveBeenCalled();
    socket.begin(record);
    socket.receive(created);
    socket.receive(receipt('a'));
    socket.receive(receipt('a'));
    expect(record).toHaveBeenCalledExactlyOnceWith(receipt('a'));
  });
});
