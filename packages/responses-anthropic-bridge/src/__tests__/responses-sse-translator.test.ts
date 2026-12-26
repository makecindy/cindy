import { describe, expect, it } from 'vitest';

import { AnthropicSseTranslator } from '../responses-sse-translator.js';
import { encodeThinkingBlock } from '../translate-request.js';

function translator() {
  return new AnthropicSseTranslator('claude', {
    byWireName: new Map([[
      'mcp__read',
      { wireName: 'mcp__read', name: 'read', namespace: 'mcp', kind: 'namespace' },
    ]]),
    byResponseName: new Map(),
  });
}

describe('Anthropic SSE → Responses translation', () => {
  it('emits the Responses lifecycle, text deltas, and sequence-compatible events', () => {
    const t = translator();
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_1', model: 'claude', usage: { input_tokens: 5 } } }),
      ...t.push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...t.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } }),
      ...t.push({ type: 'content_block_stop', index: 0 }),
      ...t.push({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
      ...t.push({ type: 'message_stop' }),
    ];
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'response.created' }),
      expect.objectContaining({ type: 'response.output_text.delta', delta: 'Hello' }),
      expect.objectContaining({ type: 'response.completed' }),
    ]));
    const completed = events.find((event) => (event as { type?: string }).type === 'response.completed') as { response: Record<string, unknown> };
    expect(completed.response.status).toBe('completed');
    expect((completed.response.usage as Record<string, unknown>).input_tokens).toBe(5);
  });

  it('maps tool_use to a namespaced function_call and keeps start-carried input', () => {
    const t = translator();
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_tool', model: 'claude' } }),
      ...t.push({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'call_1', name: 'mcp__read', input: { path: 'a' } },
      }),
      ...t.push({ type: 'content_block_stop', index: 0 }),
      ...t.push({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      ...t.push({ type: 'message_stop' }),
    ];
    const done = events.find((event) => (
      (event as { type?: string }).type === 'response.output_item.done'
      && (event as { item?: { type?: string } }).item?.type === 'function_call'
    )) as { item: Record<string, unknown> };
    expect(done.item).toMatchObject({
      type: 'function_call',
      name: 'read',
      namespace: 'mcp',
      arguments: '{"path":"a"}',
    });
  });

  it('keeps a stopped block final without suppressing a different block', () => {
    const t = translator();
    t.push({ type: 'message_start', message: { id: 'msg_replay' } });
    const first = {
      type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: 'call_first', name: 'lookup', input: { n: 1 } },
    };
    t.push(first);
    const stop = { type: 'content_block_stop', index: 0 };
    expect(t.push(stop)).toContainEqual(expect.objectContaining({
      type: 'response.output_item.done',
      item: expect.objectContaining({ call_id: 'call_first', arguments: '{"n":1}' }),
    }));

    t.push({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    expect(t.push({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '0' } })).toEqual([]);
    expect(t.push(first)).toEqual([]);
    expect(t.push(stop)).toEqual([]);
    expect(t.push({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'next' } })).toContainEqual(
      expect.objectContaining({ type: 'response.output_text.delta', delta: 'next' }),
    );
    t.push({ type: 'content_block_stop', index: 1 });
    expect(t.push({ type: 'message_stop' })).toContainEqual(expect.objectContaining({
      type: 'response.completed',
      response: expect.objectContaining({
        output: [
          expect.objectContaining({ type: 'function_call', call_id: 'call_first', arguments: '{"n":1}' }),
          expect.objectContaining({ type: 'message', content: [expect.objectContaining({ text: 'next' })] }),
        ],
      }),
    }));
  });

  it('preserves sequential content blocks from legacy streams that omit indexes', () => {
    const t = translator();
    t.push({ type: 'message_start', message: { id: 'msg_legacy' } });
    for (const text of ['one', 'two']) {
      t.push({ type: 'content_block_start', content_block: { type: 'text', text: '' } });
      t.push({ type: 'content_block_delta', delta: { type: 'text_delta', text } });
      t.push({ type: 'content_block_stop' });
    }
    expect(t.push({ type: 'message_stop' })).toContainEqual(expect.objectContaining({
      type: 'response.completed',
      response: expect.objectContaining({
        output: ['one', 'two'].map(text => expect.objectContaining({
          content: [expect.objectContaining({ text })],
        })),
      }),
    }));
  });

  it('restores custom tool input from the compatibility wrapper', () => {
    const t = new AnthropicSseTranslator('claude', {
      byWireName: new Map([[
        'apply_patch',
        { wireName: 'apply_patch', name: 'apply_patch', kind: 'custom' },
      ]]),
      byResponseName: new Map(),
    });
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_custom', model: 'claude' } }),
      ...t.push({
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'call_custom',
          name: 'apply_patch',
        },
      }),
      ...t.push({
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: '{"input":"*** Begin Patch"}',
        },
      }),
      ...t.push({ type: 'content_block_stop', index: 0 }),
      ...t.push({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      ...t.push({ type: 'message_stop' }),
    ];
    const done = events.find((event) => (
      (event as { type?: string }).type === 'response.output_item.done'
      && (event as { item?: { type?: string } }).item?.type === 'custom_tool_call'
    )) as { item: Record<string, unknown> };
    expect(done.item).toMatchObject({
      type: 'custom_tool_call',
      input: '*** Begin Patch',
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: 'response.custom_tool_call_input.done',
      input: '*** Begin Patch',
    }));
    expect(events.some((event) => (
      (event as { type?: string }).type === 'response.custom_tool_call_input.delta'
    ))).toBe(false);
  });

  it('restores tool_search with the Responses object shape and no function-call deltas', () => {
    const t = new AnthropicSseTranslator('claude', {
      byWireName: new Map([[
        'tool_search',
        { wireName: 'tool_search', name: 'tool_search', kind: 'tool_search' },
      ]]),
      byResponseName: new Map(),
    });
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_search', model: 'claude' } }),
      ...t.push({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'search_1', name: 'tool_search' },
      }),
      ...t.push({
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: '{"query":"bridge tests","limit":3}',
        },
      }),
      ...t.push({ type: 'content_block_stop', index: 0 }),
      ...t.push({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      ...t.push({ type: 'message_stop' }),
    ];
    const done = events.find((event) => (
      (event as { type?: string }).type === 'response.output_item.done'
      && (event as { item?: { type?: string } }).item?.type === 'tool_search_call'
    )) as { item: Record<string, unknown> };
    expect(done.item).toMatchObject({
      type: 'tool_search_call',
      call_id: 'search_1',
      execution: 'client',
      status: 'completed',
      arguments: { query: 'bridge tests', limit: 3 },
    });
    expect(done.item).not.toHaveProperty('name');
    expect(events.some((event) => (
      (event as { type?: string }).type === 'response.function_call_arguments.delta'
      || (event as { type?: string }).type === 'response.function_call_arguments.done'
    ))).toBe(false);
  });

  it('drops an empty pages argument from the Read tool after streaming completes', () => {
    const t = new AnthropicSseTranslator('claude', {
      byWireName: new Map([[
        'custom_Read',
        { wireName: 'custom_Read', name: 'Read', kind: 'function' },
      ]]),
      byResponseName: new Map(),
    });
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_read', model: 'claude' } }),
      ...t.push({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'call_read', name: 'custom_Read' },
      }),
      ...t.push({
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: '{"file_path":"/tmp/a","pages":""}',
        },
      }),
      ...t.push({ type: 'content_block_stop', index: 0 }),
      ...t.push({ type: 'message_stop' }),
    ];
    expect(events).toContainEqual(expect.objectContaining({
      type: 'response.function_call_arguments.done',
      arguments: '{"file_path":"/tmp/a"}',
    }));
    expect(events.some((event) => (
      (event as { type?: string }).type === 'response.function_call_arguments.delta'
    ))).toBe(false);
  });

  it('preserves pages for a user-defined tool that only shares the Read name', () => {
    const t = new AnthropicSseTranslator('claude', {
      byWireName: new Map([[
        'custom_Read__user',
        { wireName: 'custom_Read__user', name: 'Read', kind: 'function' },
      ]]),
      byResponseName: new Map(),
    });
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_user_read', model: 'claude' } }),
      ...t.push({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'call_user_read', name: 'custom_Read__user' },
      }),
      ...t.push({
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: '{"file_path":"/tmp/a","pages":""}',
        },
      }),
      ...t.push({ type: 'content_block_stop', index: 0 }),
      ...t.push({ type: 'message_stop' }),
    ];
    expect(events).toContainEqual(expect.objectContaining({
      type: 'response.function_call_arguments.done',
      arguments: '{"file_path":"/tmp/a","pages":""}',
    }));
  });

  it('carries signed thinking in encrypted_content for the next request', () => {
    const t = translator();
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_reason', model: 'claude' } }),
      ...t.push({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      ...t.push({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }),
      ...t.push({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_123456789' } }),
      ...t.push({ type: 'content_block_stop', index: 0 }),
      ...t.push({ type: 'message_stop' }),
    ];
    const done = events.find((event) => (
      (event as { type?: string }).type === 'response.output_item.done'
      && (event as { item?: { type?: string } }).item?.type === 'reasoning'
    )) as { item: Record<string, unknown> };
    expect(done.item.encrypted_content).toBe(encodeThinkingBlock({
      type: 'thinking',
      thinking: 'hmm',
      signature: 'sig_123456789',
    }));
  });

  it('treats reasoning blocks as reasoning in both streaming and JSON responses', () => {
    const streamed = translator();
    const streamEvents = [
      ...streamed.push({ type: 'message_start', message: { id: 'msg_reasoning', model: 'claude' } }),
      ...streamed.push({ type: 'content_block_start', index: 0, content_block: { type: 'reasoning' } }),
      ...streamed.push({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'reasoning_delta', reasoning: 'working' },
      }),
      ...streamed.push({ type: 'content_block_stop', index: 0 }),
      ...streamed.push({ type: 'message_stop' }),
    ];
    expect(streamEvents).toContainEqual(expect.objectContaining({
      type: 'response.reasoning_summary_text.delta',
      delta: 'working',
    }));
    expect(streamEvents.some((event) => (
      (event as { type?: string; item?: { type?: string } }).type === 'response.output_item.added'
      && (event as { item?: { type?: string } }).item?.type === 'message'
    ))).toBe(false);

    const jsonEvents = translator().pushJson({
      id: 'msg_reasoning_json',
      type: 'message',
      model: 'claude',
      content: [{ type: 'reasoning', reasoning: 'json reasoning' }],
      stop_reason: 'end_turn',
    });
    const jsonDone = jsonEvents.find((event) => (
      (event as { type?: string }).type === 'response.output_item.done'
      && (event as { item?: { type?: string } }).item?.type === 'reasoning'
    )) as { item: { summary: Array<{ text: string }> } };
    expect(jsonDone.item.summary).toEqual([{ type: 'summary_text', text: 'json reasoning' }]);
  });

  it('turns a JSON response into the same SSE lifecycle', () => {
    const events = new AnthropicSseTranslator('claude', {
      byWireName: new Map(),
      byResponseName: new Map(),
    }).pushJson({
      id: 'msg_json',
      type: 'message',
      model: 'claude',
      content: [{ type: 'text', text: 'json' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 1 },
    });
    expect(events.some((event) => (event as { type?: string }).type === 'response.output_text.delta')).toBe(true);
    expect(events.some((event) => (event as { type?: string }).type === 'response.completed')).toBe(true);
  });

  it('keeps both thinking text and its signature when translating JSON', () => {
    const events = new AnthropicSseTranslator('claude', {
      byWireName: new Map(),
      byResponseName: new Map(),
    }).pushJson({
      id: 'msg_thinking_json',
      type: 'message',
      model: 'claude',
      content: [{
        type: 'thinking',
        thinking: 'hmm',
        signature: 'sig_123456789',
      }],
      stop_reason: 'end_turn',
    });
    const done = events.find((event) => (
      (event as { type?: string }).type === 'response.output_item.done'
      && (event as { item?: { type?: string } }).item?.type === 'reasoning'
    )) as { item: Record<string, unknown> };
    expect(done.item.encrypted_content).toBe(encodeThinkingBlock({
      type: 'thinking',
      thinking: 'hmm',
      signature: 'sig_123456789',
    }));
  });

  it('fails unrelated JSON envelopes without promoting their payload to message output', () => {
    for (const value of [
      {}, { type: 'list', data: [] },
      { type: 'message_start', message: { type: 'message', content: [] } },
      { type: 'message_batch', processing_status: 'in_progress', content: [{ type: 'text', text: 'not a reply' }] },
      { type: 'message', content: null },
    ]) {
      const events = translator().pushJson(value);
      expect(events.map((event) => (event as { type: string }).type)).toEqual([
        'response.created', 'response.in_progress', 'response.failed',
      ]);
    }
  });

  it('keeps content arrays from untyped gateways and valid empty Messages distinct from errors', () => {
    for (const message of [
      { id: 'msg_legacy', content: [{ type: 'text', text: 'legacy' }], stop_reason: 'end_turn' },
      { id: 'msg_empty', type: 'message', content: [], stop_reason: 'end_turn' },
    ]) {
      expect(translator().pushJson(message).at(-1)).toMatchObject({ type: 'response.completed' });
    }
    expect(translator().pushJson({ type: 'message', content: [], stop_reason: 'refusal' }).at(-1))
      .toMatchObject({ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' } } });
    expect(translator().pushJson({ type: 'error', error: { message: 'provider detail' } }).at(-1))
      .toMatchObject({ type: 'response.failed', response: { error: { message: 'provider detail' } } });
  });

  it('starts the Responses lifecycle before reporting an upstream error frame', () => {
    const events = new AnthropicSseTranslator('claude', {
      byWireName: new Map(),
      byResponseName: new Map(),
    }).push({ type: 'error', error: { message: 'bad request' } });
    expect(events.map((event) => (event as { type: string }).type)).toEqual([
      'response.created',
      'response.in_progress',
      'response.failed',
    ]);
  });

  it('reports a stream that ends without a stop reason as failed while preserving partial output', () => {
    const t = translator();
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_partial', model: 'claude' } }),
      ...t.push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...t.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }),
      ...t.finish(),
    ];
    expect(events.some((event) => (event as { type?: string }).type === 'response.failed')).toBe(true);
    const terminal = events.find((event) => ['response.completed', 'response.incomplete', 'response.failed'].includes((event as { type?: string }).type ?? '')) as { response: { status: string } };
    expect(terminal.response.status).toBe('failed');
    expect(terminal.response).toMatchObject({
      error: {
        code: 'upstream_error',
        message: expect.stringContaining('stream_truncated'),
      },
    });
    const item = events.find((event) => (
      (event as { type?: string }).type === 'response.output_item.done'
    )) as { item: { status: string } };
    expect(item.item.status).toBe('incomplete');
  });

  it('reports max_tokens as incomplete even when the stream ends before message_stop', () => {
    const t = translator();
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_max_tokens', model: 'claude' } }),
      ...t.push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...t.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }),
      ...t.push({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }),
      ...t.finish(),
    ];
    const terminal = events.find((event) => (
      (event as { type?: string }).type === 'response.incomplete'
    )) as { response: { status: string; incomplete_details: { reason: string } } };
    expect(terminal.response).toMatchObject({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    });
    expect(events.some((event) => (event as { type?: string }).type === 'response.failed')).toBe(false);
  });

  it('accepts reasoning_delta as an alias for thinking_delta', () => {
    const t = translator();
    t.push({ type: 'message_start', message: { id: 'msg_reasoning_delta', model: 'claude' } });
    t.push({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } });
    const events = t.push({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'reasoning_delta', reasoning: 'working' },
    });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'response.reasoning_summary_text.delta',
        delta: 'working',
      }),
    ]));
  });

  it('does not mark a truncated tool call as completed', () => {
    const t = translator();
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_partial_tool', model: 'claude' } }),
      ...t.push({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'call_1', name: 'mcp__read' },
      }),
      ...t.push({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"path":' },
      }),
      ...t.finish(),
    ];
    expect(events.some((event) => (
      (event as { type?: string }).type === 'response.function_call_arguments.done'
    ))).toBe(false);
    expect(events.some((event) => (event as { type?: string }).type === 'response.output_item.done')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      response: { output: [{ type: 'function_call', status: 'incomplete' }] },
    });
    expect(events.some((event) => (
      (event as { type?: string }).type === 'response.failed'
    ))).toBe(true);
  });

  it.each([
    ['error', 'failed', '{"x":1}'],
    ['eof', 'failed', '{"x":'],
    ['max_tokens', 'incomplete', '{"x":'],
    ['max_tokens-eof', 'incomplete', '{"x":1}'],
    ['refusal', 'incomplete', '{"x":1}'],
  ])('retains confirmed tools without delivering an unclosed tool on %s', (reason, status, args) => {
    const t = translator();
    const start = (index: number, id: string) => ({
      type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'lookup' },
    });
    const delta = (index: number, value: string) => ({
      type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: value },
    });
    const events = [
      ...t.push({ type: 'message_start', message: { id: 'msg_two_tools', model: 'claude' } }),
      ...t.push(start(0, 'a')),
      ...t.push(delta(0, '{}')),
      ...t.push({ type: 'content_block_stop', index: 0 }),
      ...t.push(start(1, 'b')),
      ...t.push(delta(1, args)),
    ];
    if (reason === 'error') {
      events.push(...t.push({ type: 'error', error: { message: 'upstream rejected the tool output' } }));
    } else if (reason !== 'eof') {
      events.push(...t.push({
        type: 'message_delta', delta: { stop_reason: reason === 'max_tokens-eof' ? 'max_tokens' : reason },
      }));
      if (reason !== 'max_tokens-eof') events.push(...t.push({ type: 'message_stop' }));
    }
    events.push(...t.finish());
    const wire = events as Array<{ type: string; arguments?: string; item?: { call_id?: string } }>;
    expect(wire.filter(e => e.type === 'response.output_item.done').map(e => e.item?.call_id)).toEqual(['a']);
    expect(wire.filter(e => e.type === 'response.function_call_arguments.done').map(e => e.arguments)).toEqual(['{}']);
    expect(wire.at(-1)).toMatchObject({
      type: 'response.' + status,
      response: { status, output: [
        { call_id: 'a', status: 'completed' },
        { call_id: 'b', status: 'incomplete', arguments: args },
      ] },
    });
    expect(t.push({ type: 'content_block_stop', index: 1 })).toEqual([]);
  });
});
