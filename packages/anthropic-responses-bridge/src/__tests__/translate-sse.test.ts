import { describe, expect, it } from 'vitest';

import { AnthropicMessageCollector } from '../anthropic-message-collector.js';
import { SseTranslator, type AnthropicSseEvent } from '../translate-sse.js';

function run(events: unknown[]): AnthropicSseEvent[] {
  const t = new SseTranslator('gpt-5.5');
  const out: AnthropicSseEvent[] = [];
  for (const e of events) out.push(...t.push(e));
  return out;
}

const types = (evs: AnthropicSseEvent[]) => evs.map((e) => e.event);
const byType = (evs: AnthropicSseEvent[], t: string) => evs.filter((e) => e.event === t);

function assertSequentialBlocks(evs: AnthropicSseEvent[]): void {
  let open: number | null = null;
  let lastIndex = -1;
  for (const e of evs) {
    const idx = e.data.index as number;
    if (e.event === 'content_block_start') {
      expect(open).toBeNull();
      expect(idx).toBe(lastIndex + 1);
      open = idx;
      lastIndex = idx;
    } else if (e.event === 'content_block_delta') {
      expect(open).toBe(idx);
    } else if (e.event === 'content_block_stop') {
      expect(open).toBe(idx);
      open = null;
    }
  }
  expect(open).toBeNull();
}

describe('SseTranslator', () => {
  it('全序列(reasoning 无 summary + 文本 + 工具调用)映射正确 —— 对齐 Phase0 探针实测流', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'resp_1', model: 'gpt-5.5' } },
      { type: 'response.in_progress', response: { id: 'resp_1' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning' } },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'ENC', summary: [] } },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.content_part.added', output_index: 1, content_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'hello ' },
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'world' },
      { type: 'response.output_text.done', output_index: 1, text: 'hello world' },
      { type: 'response.content_part.done', output_index: 1 },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.output_item.added', output_index: 2, item: { id: 'fc_1', type: 'function_call', name: 'get_weather', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"city":' },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '"Tokyo"}' },
      { type: 'response.function_call_arguments.done', output_index: 2, arguments: '{"city":"Tokyo"}' },
      { type: 'response.output_item.done', output_index: 2, item: { id: 'fc_1', type: 'function_call', name: 'get_weather', call_id: 'call_1', arguments: '{"city":"Tokyo"}' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 22, input_tokens_details: { cached_tokens: 2 }, output_tokens: 6 } } },
    ];
    const out = run(events);

    expect(byType(out, 'message_start')).toHaveLength(1);
    expect((out[0].data.message as Record<string, unknown>).model).toBe('gpt-5.5');

    const starts = byType(out, 'content_block_start');
    const redacted = starts.find((e) => (e.data.content_block as Record<string, unknown>).type === 'redacted_thinking');
    expect(redacted).toBeDefined();
    expect((redacted!.data.content_block as Record<string, unknown>).data).toBe('#id=rs_1#ENC');

    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('hello world');

    const toolStart = starts.find((e) => (e.data.content_block as Record<string, unknown>).type === 'tool_use');
    expect(toolStart).toBeDefined();
    expect((toolStart!.data.content_block as Record<string, unknown>).id).toBe('call_1');
    expect((toolStart!.data.content_block as Record<string, unknown>).name).toBe('get_weather');
    const jsonDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'input_json_delta',
    );
    expect(jsonDeltas.map((e) => (e.data.delta as Record<string, unknown>).partial_json).join('')).toBe('{"city":"Tokyo"}');

    const msgDelta = byType(out, 'message_delta');
    expect(msgDelta).toHaveLength(1);
    expect((msgDelta[0].data.delta as Record<string, unknown>).stop_reason).toBe('tool_use');
    expect(msgDelta[0].data.usage).toEqual({
      input_tokens: 20,
      output_tokens: 6,
      cache_read_input_tokens: 2,
      cache_creation_input_tokens: 0,
    });

    expect(byType(out, 'message_stop')).toHaveLength(1);

    expect(byType(out, 'content_block_start').length).toBe(byType(out, 'content_block_stop').length);
  });

  it('reasoning 有可见 summary → thinking 块 + 末尾 signature_delta', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'think ' },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'hard' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', encrypted_content: 'SIG', summary: [{ type: 'summary_text', text: 'think hard' }] } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 3 } } },
    ];
    const out = run(events);

    const start = byType(out, 'content_block_start')[0];
    expect((start.data.content_block as Record<string, unknown>).type).toBe('thinking');

    const thinkingDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'thinking_delta',
    );
    expect(thinkingDeltas.map((e) => (e.data.delta as Record<string, unknown>).thinking).join('')).toBe('think hard');

    const sig = byType(out, 'content_block_delta').find(
      (e) => (e.data.delta as Record<string, unknown>).type === 'signature_delta',
    );
    expect(sig).toBeDefined();
    expect((sig!.data.delta as Record<string, unknown>).signature).toBe('SIG');

    expect((byType(out, 'message_delta')[0].data.delta as Record<string, unknown>).stop_reason).toBe('end_turn');
  });

  it('多段 reasoning summary 之间保留段落分隔,流式与 JSON 回复一致', () => {
    const parts = ['**Inspecting files**\n\nI need the config.', '**Planning the fix**\n\nEdit one line.'];
    const item = {
      id: 'rs_1',
      type: 'reasoning',
      encrypted_content: 'SIG',
      summary: parts.map((text) => ({ type: 'summary_text', text })),
    };
    const thinking = (events: AnthropicSseEvent[]) => {
      assertSequentialBlocks(events);
      return byType(events, 'content_block_delta')
        .map((event) => (event.data.delta as Record<string, unknown>).thinking ?? '')
        .join('');
    };
    const streamed = run([
      { type: 'response.created', response: { id: 'r' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
      ...parts.flatMap((text, summaryIndex) => [
        { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: summaryIndex, part: { type: 'summary_text', text: '' } },
        { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: summaryIndex, delta: text.slice(0, 5) },
        { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: summaryIndex, delta: text.slice(5) },
        { type: 'response.reasoning_summary_text.done', output_index: 0, summary_index: summaryIndex, text },
      ]),
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { status: 'completed' } },
    ]);
    const json = new SseTranslator('gpt-5.5').pushJson({ id: 'r', status: 'completed', output: [item] });

    expect(thinking(streamed)).toBe(parts.join('\n\n'));
    expect(thinking(json)).toBe(parts.join('\n\n'));
  });

  it('带前缀 wire model → signature / redacted data 打出处前缀(供请求侧按 provider 过滤回放)', () => {
    const t = new SseTranslator('chatgpt/gpt-5.5');
    const out: AnthropicSseEvent[] = [];
    for (const ev of [
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'think' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', encrypted_content: 'SIG' } },
    ]) out.push(...t.push(ev));
    const sig = byType(out, 'content_block_delta').find(
      (e) => (e.data.delta as Record<string, unknown>).type === 'signature_delta',
    );
    expect((sig!.data.delta as Record<string, unknown>).signature).toBe('chatgpt/SIG');
  });

  it('message_start.model 固定为构造时的 wire model(带前缀),不被上游裸 model 覆盖', () => {
    const t = new SseTranslator('chatgpt/gpt-5.5');
    const out: AnthropicSseEvent[] = [];
    out.push(...t.push({ type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } }));
    const start = byType(out, 'message_start')[0];
    expect((start.data.message as Record<string, unknown>).model).toBe('chatgpt/gpt-5.5');
  });

  it('response.incomplete(max_output_tokens)→ stop_reason max_tokens', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'partial' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
      { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    expect((byType(out, 'message_delta')[0].data.delta as Record<string, unknown>).stop_reason).toBe('max_tokens');
  });

  it('preserves content filtering as a refusal even when a tool was emitted before the stop', () => {
    for (const item of [
      { type: 'message', id: 'msg', content: [{ type: 'output_text', text: 'partial' }] },
      { type: 'function_call', id: 'fc', call_id: 'call', name: 'lookup', arguments: '{}', status: 'completed' },
    ]) {
      const response = {
        id: 'r', status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [item],
      };
      for (const events of [
        run([
          { type: 'response.created', response: { id: 'r' } },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.incomplete', response },
        ]),
        new SseTranslator('m').pushJson(response),
      ]) {
        expect(byType(events, 'message_delta').map(ev => ev.data.delta)).toEqual([
          { stop_reason: 'refusal', stop_sequence: null },
        ]);
        expect(byType(events, 'message_stop')).toHaveLength(1);
      }
    }
  });

  it('accepts an empty aggregate only for an explicit, complete filtered response', () => {
    const filtered = { id: 'r', status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] };
    const collect = (events: AnthropicSseEvent[]) => {
      const collector = new AnthropicMessageCollector();
      for (const event of events) collector.push(event);
      return collector.finish();
    };
    for (const events of [
      run([{ type: 'response.incomplete', response: filtered }]),
      new SseTranslator('m').pushJson(filtered),
    ]) {
      expect(collect(events)).toMatchObject({ ok: true, message: { content: [], stop_reason: 'refusal' } });
      expect(collect(events.filter(event => event.event !== 'message_stop')).ok).toBe(false);
      expect(byType(events, 'message_stop').map(event => event.data)).toEqual([{ type: 'message_stop' }]);
    }
    for (const invalid of [
      { ...filtered, status: 'completed' }, { ...filtered, status: 'failed' },
      { ...filtered, incomplete_details: { reason: 'max_output_tokens' } }, { ...filtered, incomplete_details: {} },
      { ...filtered, output: undefined }, { ...filtered, output: 'malformed' }, { ...filtered, output: [{ type: 'unknown' }] },
      { ...filtered, id: undefined }, { ...filtered, id: '  ' }, { ...filtered, error: { message: 'failed' } },
    ]) {
      expect(collect(new SseTranslator('m').pushJson(invalid)).ok).toBe(false);
      expect(collect(run([{ type: 'response.incomplete', response: invalid }])).ok).toBe(false);
    }
    const created = (id: string) => ({ type: 'response.created', response: { id } });
    const terminal = { type: 'response.incomplete', response: filtered };
    expect(collect(run([created('r'), terminal])).ok).toBe(true);
    for (const prelude of [
      [created('other')], [created('r'), { type: 'response.in_progress', response: { id: 'other' } }],
      [created('other'), created('r')], [created('')],
      [{ type: 'response.created', response: { id: 'r', output: [{ type: 'message' }] } }],
      [{ type: 'response.in_progress', response: { id: 'r', error: { message: 'failed' } } }],
      [{ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }],
      [{ type: 'response.output_item.added', output_index: 0, item: { type: 'unknown' } }],
      [{ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' }],
    ]) {
      expect(collect(run([...prelude, terminal])).ok).toBe(false);
    }
    expect(collect(run([{ type: 'response.completed', response: filtered }])).ok).toBe(false);
  });

  it('response.failed → 关块 + error 事件', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'x' },
      { type: 'response.failed', response: { error: { message: 'boom' } } },
    ]);
    expect(types(out)).toContain('error');
    const err = byType(out, 'error')[0];
    expect((err.data.error as Record<string, unknown>).message).toBe('boom');
    expect(byType(out, 'content_block_stop').length).toBeGreaterThanOrEqual(1);
  });

  it('OpenAI 风格流内错误帧(data 无 type,只有 error 对象)→ error 事件并透传 code(#941)', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } },
      { error: { message: 'context window exceeded', code: 'context_length_exceeded' } },
    ]);
    expect(types(out)).toContain('error');
    const err = byType(out, 'error')[0];
    expect((err.data.error as Record<string, unknown>).message).toBe(
      '[context_length_exceeded] context window exceeded',
    );
  });

  it('错误帧 code 缺失时用 type 字段;两者都无则只透传 message', () => {
    const withType = run([{ error: { message: 'boom', type: 'server_error' } }]);
    expect((byType(withType, 'error')[0].data.error as Record<string, unknown>).message).toBe(
      '[server_error] boom',
    );
    const bare = run([{ error: { message: 'boom' } }]);
    expect((byType(bare, 'error')[0].data.error as Record<string, unknown>).message).toBe('boom');
  });

  it('grok 交错流:message item 挂着不关、中间穿插 function_call → 强制关块保持单开块不变量,text 不重复', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'r', model: 'grok-4.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'plan' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'ENC' } },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.content_part.added', output_index: 1, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 1, delta: '我来跑几条命令。' },
      { type: 'response.output_item.added', output_index: 2, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"a":1}' },
      { type: 'response.output_item.done', output_index: 2, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.output_item.added', output_index: 3, item: { id: 'fc_2', type: 'function_call', name: 'Bash', call_id: 'call_2' } },
      { type: 'response.output_item.done', output_index: 3, item: { id: 'fc_2', type: 'function_call', name: 'Bash', call_id: 'call_2' } },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.output_item.added', output_index: 4, item: { id: 'fc_3', type: 'function_call', name: 'Bash', call_id: 'call_3' } },
      { type: 'response.output_item.done', output_index: 4, item: { id: 'fc_3', type: 'function_call', name: 'Bash', call_id: 'call_3' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const out = run(events);

    assertSequentialBlocks(out);

    const starts = byType(out, 'content_block_start');
    const textStarts = starts.filter((e) => (e.data.content_block as Record<string, unknown>).type === 'text');
    expect(textStarts).toHaveLength(1);
    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('我来跑几条命令。');

    const toolStarts = starts.filter((e) => (e.data.content_block as Record<string, unknown>).type === 'tool_use');
    expect(toolStarts.map((e) => (e.data.content_block as Record<string, unknown>).id)).toEqual(['call_1', 'call_2', 'call_3']);
  });

  it('grok 交错流:text 被强制关掉后又续写 → 开新 text 块续内容(不丢、不重复)', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'r', model: 'grok-4.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.content_part.added', output_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 0, delta: '前半段;' },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.output_text.delta', output_index: 0, delta: '后半段。' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const out = run(events);

    assertSequentialBlocks(out);

    const starts = byType(out, 'content_block_start');
    const textStarts = starts.filter((e) => (e.data.content_block as Record<string, unknown>).type === 'text');
    expect(textStarts).toHaveLength(2);
    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('前半段;后半段。');
  });

  it('同一 output_index 重复 output_item.added 不重置块状态、不重发 tool_use start', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'r', model: 'grok-4.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"a":1}' },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const out = run(events);

    assertSequentialBlocks(out);
    expect(byType(out, 'content_block_start')).toHaveLength(1);
    expect(byType(out, 'content_block_stop')).toHaveLength(1);
  });

  it('tool_use 块流参数期间被别的 item 交错 → 其它事件暂存,args 完整不丢(review P2 场景)', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'r', model: 'grok-4.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"cmd":' },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.content_part.added', output_index: 1, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 1, delta: '跑个命令。' },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"ls"}' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1', arguments: '{"cmd":"ls"}' } },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const out = run(events);

    assertSequentialBlocks(out);
    const jsonDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'input_json_delta',
    );
    expect(jsonDeltas.map((e) => (e.data.delta as Record<string, unknown>).partial_json).join('')).toBe('{"cmd":"ls"}');
    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('跑个命令。');
    const starts = byType(out, 'content_block_start');
    expect((starts[0].data.content_block as Record<string, unknown>).type).toBe('tool_use');
    expect((starts[1].data.content_block as Record<string, unknown>).type).toBe('text');
  });

  it('两个 tool_use 参数流交错 → 后者暂存,双方 args 都完整', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'r', model: 'grok-4.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"a":' },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_2', type: 'function_call', name: 'Bash', call_id: 'call_2' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"b":2}' },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '1}' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1', arguments: '{"a":1}' } },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'fc_2', type: 'function_call', name: 'Bash', call_id: 'call_2' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const out = run(events);

    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).id)).toEqual(['call_1', 'call_2']);
    const argsByIndex = new Map<number, string>();
    for (const e of byType(out, 'content_block_delta')) {
      const d = e.data.delta as Record<string, unknown>;
      if (d.type !== 'input_json_delta') continue;
      const idx = e.data.index as number;
      argsByIndex.set(idx, (argsByIndex.get(idx) ?? '') + String(d.partial_json));
    }
    expect([...argsByIndex.values()]).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('队列中 fc2.done 被压在 msg.added 后面 → 不搁浅,fc2 正常收尾后再回放 msg(review 第三轮 P2 场景)', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'r', model: 'grok-4.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"a":1}' },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_2', type: 'function_call', name: 'Bash', call_id: 'call_2' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"b":' },
      { type: 'response.output_item.added', output_index: 2, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'fc_2', type: 'function_call', name: 'Bash', call_id: 'call_2', arguments: '{"b":2}' } },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1', arguments: '{"a":1}' } },
      { type: 'response.output_text.delta', output_index: 2, delta: '好了。' },
      { type: 'response.output_item.done', output_index: 2, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const out = run(events);

    assertSequentialBlocks(out);
    const argsByIndex = new Map<number, string>();
    for (const e of byType(out, 'content_block_delta')) {
      const d = e.data.delta as Record<string, unknown>;
      if (d.type !== 'input_json_delta') continue;
      argsByIndex.set(e.data.index as number, (argsByIndex.get(e.data.index as number) ?? '') + String(d.partial_json));
    }
    expect([...argsByIndex.values()]).toEqual(['{"a":1}', '{"b":2}']);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['tool_use', 'tool_use', 'text']);
    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('好了。');
  });

  it('可见 thinking 打开期间被其它 item 交错 → 暂存不强关,signature 完整挂上(review 第四轮 P2 场景)', () => {
    const t = new SseTranslator('xai/grok-4.5');
    const out: AnthropicSseEvent[] = [];
    for (const ev of [
      { type: 'response.created', response: { id: 'r', model: 'grok-4.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'thinking...' },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.output_text.delta', output_index: 1, delta: '正文。' },
      { type: 'response.output_item.added', output_index: 2, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'ENC', summary: [{ type: 'summary_text', text: 'thinking...' }] } },
      { type: 'response.output_item.done', output_index: 2, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1', arguments: '{}' } },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]) out.push(...t.push(ev));

    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['thinking', 'text', 'tool_use']);
    const sig = byType(out, 'content_block_delta').find(
      (e) => (e.data.delta as Record<string, unknown>).type === 'signature_delta',
    );
    expect(sig).toBeDefined();
    expect((sig!.data.delta as Record<string, unknown>).signature).toBe('xai/#id=rs_1#ENC');
    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('正文。');
  });

  it('上游只发 arguments 终值不发 delta → item.done 时补发完整 args', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1', arguments: '{"x":9}' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assertSequentialBlocks(out);
    const jsonDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'input_json_delta',
    );
    expect(jsonDeltas.map((e) => (e.data.delta as Record<string, unknown>).partial_json).join('')).toBe('{"x":9}');
  });

  it('断流 finish() 时暂存事件强制回放,不静默丢内容', () => {
    const t = new SseTranslator('grok-4.5');
    const out: AnthropicSseEvent[] = [];
    out.push(...t.push({ type: 'response.created', response: { id: 'r', model: 'grok-4.5' } }));
    out.push(...t.push({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } }));
    out.push(...t.push({ type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message' } }));
    out.push(...t.push({ type: 'response.output_text.delta', output_index: 1, delta: '半截话' }));
    out.push(...t.finish());
    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('半截话');
    expect(types(out)).toContain('error');
    expect(types(out)).not.toContain('message_stop');
  });

  it('既有顺序流(codex 风格)行为不变:块序与内容与修复前一致', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'think' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', encrypted_content: 'SIG' } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'message' } },
      { type: 'response.content_part.added', output_index: 1, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 1, delta: 'hi' },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'message' } },
      { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{}' },
      { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assertSequentialBlocks(out);
    expect(byType(out, 'content_block_start')).toHaveLength(3);
    expect(byType(out, 'content_block_stop')).toHaveLength(3);
  });

  it('message item 无任何文本 delta(纯工具轮)→ 不产出空 text 块', () => {
    const events: unknown[] = [
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.6-sol' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.content_part.added', output_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{}' },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1', arguments: '{}' } },
      { type: 'response.content_part.done', output_index: 0 },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const out = run(events);

    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['tool_use']);
  });

  it('content_part.added 后才来非空 delta → text 块开在首个非空 delta 上,内容完整', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.6-sol' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.content_part.added', output_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 0, delta: '' },
      { type: 'response.output_text.delta', output_index: 0, delta: '正文' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['text']);
    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('正文');
  });

  it('纯空白 text delta(工具轮前的换行)→ 不开 text 块,不产出纯空白块(review P1)', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.6-sol' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.content_part.added', output_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 0, delta: '\n' },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{}' },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1', arguments: '{}' } },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['tool_use']);
  });

  it('前导空白 delta 后跟正文 → 单个 text 块,空白随首个非空白 delta 一并发出(内容不丢)', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.6-sol' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: '\n\n' },
      { type: 'response.output_text.delta', output_index: 0, delta: '正文' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['text']);
    const textDeltas = byType(out, 'content_block_delta').filter(
      (e) => (e.data.delta as Record<string, unknown>).type === 'text_delta',
    );
    expect(textDeltas.map((e) => (e.data.delta as Record<string, unknown>).text).join('')).toBe('\n\n正文');
  });

  it('reasoning 只发空 summary delta 且被其它 item 交错 → 仍占位 defer,redacted_thinking 顺序不错位(review P1)', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.6-sol' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: '' },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{}' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'ENC', summary: [] } },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'fc_1', type: 'function_call', name: 'Bash', call_id: 'call_1', arguments: '{}' } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['redacted_thinking', 'tool_use']);
    expect((starts[0].data.content_block as Record<string, unknown>).data).toBe('#id=rs_1#ENC');
  });

  it('reasoning 只发纯空白 summary delta → 不开 thinking 块,encrypted_content 走 redacted_thinking', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.6-sol' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: '\n ' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'ENC', summary: [] } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['redacted_thinking']);
  });

  it('reasoning item 只发空 summary delta → 不开 thinking 块,encrypted_content 走 redacted_thinking', () => {
    const out = run([
      { type: 'response.created', response: { id: 'r', model: 'gpt-5.6-sol' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: '' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'ENC', summary: [] } },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    assertSequentialBlocks(out);
    const starts = byType(out, 'content_block_start');
    expect(starts.map((e) => (e.data.content_block as Record<string, unknown>).type)).toEqual(['redacted_thinking']);
    expect((starts[0].data.content_block as Record<string, unknown>).data).toBe('#id=rs_1#ENC');
  });

  it('clean EOF before response.completed → error without message_stop', () => {
    const t = new SseTranslator('gpt-5.5');
    const out: AnthropicSseEvent[] = [];
    out.push(...t.push({ type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } }));
    out.push(...t.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }));
    out.push(...t.push({ type: 'response.output_text.delta', output_index: 0, delta: 'x' }));
    out.push(...t.finish());
    expect(types(out)).toContain('error');
    expect(types(out)).not.toContain('message_delta');
    expect(types(out)).not.toContain('message_stop');
    expect((byType(out, 'error')[0].data.error as Record<string, unknown>).message).toContain('stream_truncated');
    expect(t.finish()).toHaveLength(0);
  });

  it('streams refusal fragments once and fills in missing text per content part', () => {
    const t = new SseTranslator('test');
    const item = { type: 'message', id: 'msg_1' };
    const part = { item_id: item.id, output_index: 0, content_index: 0 };
    const out = t.push({ type: 'response.output_item.added', output_index: 0, item });
    out.push(...t.push({ ...part, type: 'response.refusal.delta', delta: 'I cannot' }));
    expect(byType(out, 'content_block_delta')[0]?.data.delta).toEqual({ type: 'text_delta', text: 'I cannot' });
    out.push(...t.push({ ...part, type: 'response.refusal.delta', delta: ' help.' }));
    out.push(...t.push({ ...part, type: 'response.refusal.done', refusal: 'I cannot help.' }));
    out.push(...t.push({ ...part, content_index: 1, type: 'response.refusal.done', refusal: ' Try again.' }));
    out.push(...t.push({ type: 'response.output_item.done', output_index: 0, item }));
    out.push(...t.push({ type: 'response.completed', response: { status: 'completed' } }));
    assertSequentialBlocks(out);
    expect(byType(out, 'content_block_delta').map((event) => event.data.delta)).toEqual([
      { type: 'text_delta', text: 'I cannot' },
      { type: 'text_delta', text: ' help.' },
      { type: 'text_delta', text: ' Try again.' },
    ]);
    expect(byType(out, 'message_delta')[0].data.delta).toMatchObject({ stop_reason: 'end_turn' });
  });

  it('defers a refusal until an in-flight tool block closes', () => {
    const tool = { type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{}' };
    const out = run([
      { type: 'response.output_item.added', output_index: 0, item: tool },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'message' } },
      { type: 'response.refusal.delta', output_index: 1, content_index: 0, delta: 'Cannot' },
      { type: 'response.refusal.done', output_index: 1, content_index: 0, refusal: 'Cannot help.' },
      { type: 'response.output_item.done', output_index: 0, item: tool },
      { type: 'response.completed', response: { status: 'completed' } },
    ]);
    assertSequentialBlocks(out);
    expect(byType(out, 'content_block_delta').map((event) => event.data.delta)).toEqual([
      { type: 'input_json_delta', partial_json: '{}' },
      { type: 'text_delta', text: 'Cannot' },
      { type: 'text_delta', text: ' help.' },
    ]);
  });

  it('preserves JSON refusal text alongside ordinary output in content order', () => {
    const out = new SseTranslator('test').pushJson({
      status: 'completed',
      output: [{ type: 'message', content: [
        { type: 'output_text', text: 'Sorry. ' },
        { type: 'refusal', refusal: 'I cannot help.' },
      ] }],
    });
    assertSequentialBlocks(out);
    expect(byType(out, 'content_block_delta').map((event) => event.data.delta)).toEqual([
      { type: 'text_delta', text: 'Sorry. ' },
      { type: 'text_delta', text: 'I cannot help.' },
    ]);
  });

  it('非流式 Responses JSON 复用状态机翻译 text / tool / usage', () => {
    const t = new SseTranslator('chatgpt/gpt-5.6-sol');
    const out = t.pushJson({
      id: 'resp_1',
      model: 'gpt-5.6-sol',
      status: 'completed',
      output: [
        {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'hello' }],
        },
        {
          id: 'fc_1',
          type: 'function_call',
          call_id: 'call_1',
          name: 'Bash',
          arguments: '{"command":"pwd"}',
        },
      ],
      usage: { input_tokens: 3, output_tokens: 2 },
    });
    expect(types(out)).toContain('message_start');
    expect(types(out)).toContain('message_stop');
    expect((byType(out, 'message_delta')[0].data.delta as Record<string, unknown>).stop_reason).toBe('tool_use');
    const text = byType(out, 'content_block_delta')
      .filter((event) => (event.data.delta as Record<string, unknown>).type === 'text_delta')
      .map((event) => (event.data.delta as Record<string, unknown>).text)
      .join('');
    expect(text).toBe('hello');
    const toolInput = byType(out, 'content_block_delta')
      .filter((event) => (event.data.delta as Record<string, unknown>).type === 'input_json_delta')
      .map((event) => (event.data.delta as Record<string, unknown>).partial_json)
      .join('');
    expect(toolInput).toBe('{"command":"pwd"}');
  });
});
