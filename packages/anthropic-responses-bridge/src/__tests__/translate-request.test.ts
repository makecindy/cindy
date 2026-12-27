import { describe, expect, it } from 'vitest';

import { translateRequest } from '../translate-request.js';
import type { AnthropicMessagesRequest } from '../types.js';

describe('translateRequest', () => {
  it('maps system → instructions and user text → input_text', () => {
    const req: AnthropicMessagesRequest = {
      model: 'chatgpt/gpt-5.5',
      system: 'You are terse.',
      messages: [{ role: 'user', content: 'hi' }],
    };
    const out = translateRequest(req, { model: 'gpt-5.5' });
    expect(out.model).toBe('gpt-5.5');
    expect(out.instructions).toBe('You are terse.');
    expect(out.store).toBe(false);
    expect(out.stream).toBe(true);
    expect(out.include).toContain('reasoning.encrypted_content');
    expect(out.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ]);
  });

  it('strict 逐工具判定:开关开启时合规工具 strict:true,不合规工具回落 strict:false', () => {
    const req: AnthropicMessagesRequest = {
      model: 'xai/grok-4.6',
      messages: [],
      tools: [
        {
          name: 'Conforming',
          input_schema: {
            type: 'object',
            properties: { file_path: { type: 'string' } },
            required: ['file_path'],
            additionalProperties: false,
          },
        },
        {
          name: 'Edit',
          input_schema: {
            type: 'object',
            properties: {
              file_path: { type: 'string' },
              old_string: { type: 'string' },
              new_string: { type: 'string' },
              replace_all: { type: 'boolean' },
            },
            required: ['file_path', 'old_string', 'new_string'],
            additionalProperties: false,
          },
        },
        {
          name: 'ghost_call',
          input_schema: {
            type: 'object',
            properties: {
              args: { type: 'object', propertyNames: { type: 'string' } },
            },
            required: ['args'],
            additionalProperties: false,
          },
        },
        {
          name: 'NoSchema',
        },
      ],
    };
    const strictFlags = (opts: Parameters<typeof translateRequest>[1]): boolean[] =>
      (translateRequest(req, opts).tools ?? []).map((t) => (t as { strict?: boolean }).strict === true);

    expect(strictFlags({ model: 'grok-4.6' })).toEqual([false, false, false, false]);
    expect(strictFlags({ model: 'grok-4.6', strictFunctionTools: true })).toEqual([true, false, false, false]);
  });

  it('上游恒流式:调用方 stream:false 也发 stream:true(codex 对 stream:false 返 400)', () => {
    const req: AnthropicMessagesRequest = {
      model: 'chatgpt/gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    };
    expect(translateRequest(req, { model: 'gpt-5.5' }).stream).toBe(true);
  });

  it('joins array-form system blocks', () => {
    const req: AnthropicMessagesRequest = {
      model: 'gpt-5.5',
      system: [
        { type: 'text', text: 'A' },
        { type: 'text', text: 'B' },
      ],
      messages: [{ role: 'user', content: 'x' }],
    };
    expect(translateRequest(req, { model: 'gpt-5.5' }).instructions).toBe('A\n\nB');
  });

  it('maps assistant tool_use → function_call and user tool_result → function_call_output', () => {
    const req: AnthropicMessagesRequest = {
      model: 'gpt-5.5',
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'checking' },
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Tokyo' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'sunny' }],
        },
      ],
    };
    const out = translateRequest(req, { model: 'gpt-5.5' });
    expect(out.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'weather?' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] },
      { type: 'function_call', name: 'get_weather', arguments: JSON.stringify({ city: 'Tokyo' }), call_id: 'call_1' },
      { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
    ]);
  });

  it('round-trips thinking (signature→encrypted_content) and redacted_thinking (data→encrypted_content),按 provider 前缀剥壳', () => {
    const req: AnthropicMessagesRequest = {
      model: 'chatgpt/gpt-5.5',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'let me think', signature: 'chatgpt/ENC_A' },
            { type: 'redacted_thinking', data: 'chatgpt/ENC_B' },
            { type: 'text', text: 'done' },
          ],
        },
      ],
    };
    const out = translateRequest(req, { model: 'gpt-5.5', providerPrefix: 'chatgpt/' });
    expect(out.input).toEqual([
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'let me think' }], encrypted_content: 'ENC_A' },
      { type: 'reasoning', summary: [], encrypted_content: 'ENC_B' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
    ]);
  });

  it('blob 带 `#id=rs_...#` 头 → 回放时还原原始 reasoning item id(OpenAI stateless 约定);无头老 blob 兼容', () => {
    const req: AnthropicMessagesRequest = {
      model: 'chatgpt/gpt-5.5',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'step', signature: 'chatgpt/#id=rs_abc123#ENC_A' },
            { type: 'redacted_thinking', data: 'chatgpt/#id=rs_def456#ENC_B' },
            { type: 'thinking', thinking: 'legacy', signature: 'chatgpt/ENC_LEGACY' },
          ],
        },
      ],
    };
    const out = translateRequest(req, { model: 'gpt-5.5', providerPrefix: 'chatgpt/' });
    expect(out.input).toEqual([
      { type: 'reasoning', id: 'rs_abc123', summary: [{ type: 'summary_text', text: 'step' }], encrypted_content: 'ENC_A' },
      { type: 'reasoning', id: 'rs_def456', summary: [], encrypted_content: 'ENC_B' },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'legacy' }], encrypted_content: 'ENC_LEGACY' },
    ]);
  });

  it('无 signature 的 thinking 不回放(出处无法证明,与出处不匹配同样丢弃,不合成 summary-only item)', () => {
    const req: AnthropicMessagesRequest = {
      model: 'chatgpt/gpt-5.5',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'visible thinking without signature' },
            { type: 'text', text: 'answer' },
          ],
        },
      ],
    };
    const out = translateRequest(req, { model: 'gpt-5.5', providerPrefix: 'chatgpt/' });
    expect(out.input).toEqual([
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
    ]);
  });

  it('出处不匹配的 reasoning blob 不回放(别家 provider / Anthropic 原生 thinking → 上游必 400)', () => {
    const req: AnthropicMessagesRequest = {
      model: 'xai/grok-4.3',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'from codex', signature: 'chatgpt/ENC_A' },
            { type: 'thinking', thinking: 'from opus', signature: 'AnthropicSigBase64' },
            { type: 'redacted_thinking', data: 'chatgpt/ENC_B' },
            { type: 'thinking', thinking: 'mine', signature: 'xai/ENC_C' },
            { type: 'text', text: 'done' },
          ],
        },
      ],
    };
    const out = translateRequest(req, { model: 'grok-4.3', providerPrefix: 'xai/' });
    expect(out.input).toEqual([
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'mine' }], encrypted_content: 'ENC_C' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
    ]);
  });

  it("reasoningEffort 'none' 时不回放任何 reasoning item(模型不支持 reasoning)", () => {
    const req: AnthropicMessagesRequest = {
      model: 'xai/grok-code-fast',
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 'xai/ENC' }, { type: 'text', text: 'ok' }] },
      ],
    };
    const out = translateRequest(req, { model: 'grok-code-fast', providerPrefix: 'xai/', reasoningEffort: 'none' });
    expect(out.input).toEqual([
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    ]);
  });

  it('maps tools + tool_choice and flattens tool_result content blocks', () => {
    const req: AnthropicMessagesRequest = {
      model: 'gpt-5.5',
      tools: [{ name: 'f', description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' } } } }],
      tool_choice: { type: 'any' },
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'r1' }, { type: 'text', text: 'r2' }] }] },
      ],
    };
    const out = translateRequest(req, { model: 'gpt-5.5' });
    expect(out.tools).toEqual([
      { type: 'function', name: 'f', description: 'd', strict: false, parameters: { type: 'object', properties: { a: { type: 'string' } } } },
    ]);
    expect(out.tool_choice).toBe('required');
    expect(out.parallel_tool_calls).toBe(true);
    expect(out.input).toEqual([{ type: 'function_call_output', call_id: 'c1', output: 'r1\nr2' }]);
  });

  it('keeps explicit failures distinguishable from empty tool successes', () => {
    for (const content of [undefined, '', []]) {
      const base = { type: 'tool_result', ...(content === undefined ? {} : { content }) } as const;
      const out = translateRequest({ model: 'example', messages: [{ role: 'user', content: [
        { ...base, tool_use_id: 'a', is_error: true },
        { ...base, tool_use_id: 'b', is_error: false },
        { ...base, tool_use_id: 'c' },
      ] }] }, { model: 'example' });
      expect(out.input).toEqual([
        { type: 'function_call_output', call_id: 'a', output: '[Tool reported an error without details.]' },
        { type: 'function_call_output', call_id: 'b', output: '' },
        { type: 'function_call_output', call_id: 'c', output: '' },
      ]);
    }
  });

  it('does not overwrite supplied failure output, even whitespace or a media-only result', () => {
    const out = translateRequest({ model: 'example', messages: [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'space', is_error: true, content: ' ' },
      { type: 'tool_result', tool_use_id: 'text', is_error: true, content: [{ type: 'text', text: 'details' }] },
      { type: 'tool_result', tool_use_id: 'image', is_error: true, content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
      ] },
    ] }] }, { model: 'example' });
    expect(out.input).toEqual([
      { type: 'function_call_output', call_id: 'space', output: ' ' },
      { type: 'function_call_output', call_id: 'text', output: 'details' },
      { type: 'function_call_output', call_id: 'image', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] },
    ]);
  });

  it('preserves base64 and URL images inside the original tool result', () => {
    const req: AnthropicMessagesRequest = {
      model: 'gpt-5.5',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'c1',
              content: [
                { type: 'text', text: 'screenshot below' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAABBBB' } },
                { type: 'text', text: 'second image' },
                { type: 'image', source: { type: 'url', url: 'https://example.com/fixture.png' } },
              ],
            },
          ],
        },
      ],
    };
    const out = translateRequest(req, { model: 'gpt-5.5' });
    expect(out.input).toEqual([{
      type: 'function_call_output', call_id: 'c1', output: [
        { type: 'input_text', text: 'screenshot below' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAABBBB' },
        { type: 'input_text', text: 'second image' },
        { type: 'input_image', image_url: 'https://example.com/fixture.png' },
      ],
    }]);
  });

  it('preserves an image-only result separately from a sibling text-only error result', () => {
    const out = translateRequest({ model: 'xai/grok-4.7', messages: [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'image', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AA==' } },
      ] },
      { type: 'tool_result', tool_use_id: 'error', is_error: true, content: [
        { type: 'text', text: 'File not found' }, { type: 'text', text: 'Retry another path' },
      ] },
    ] }] }, { model: 'grok-4.7' });
    expect(out.input).toEqual([
      { type: 'function_call_output', call_id: 'image', output: [
        { type: 'input_image', image_url: 'data:image/jpeg;base64,AA==' },
      ] },
      { type: 'function_call_output', call_id: 'error', output: 'File not found\nRetry another path' },
    ]);
  });

  it('reports a missing image source without serializing the image block as text', () => {
    const out = translateRequest({ model: 'xai/grok-4.7', messages: [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'c1', content: [
        { type: 'text', text: 'screenshot' }, { type: 'image', source: { type: 'base64' } },
      ] },
    ] }] }, { model: 'grok-4.7' });
    expect(out.input).toEqual([{ type: 'function_call_output', call_id: 'c1',
      output: 'screenshot\n[image omitted: missing or unsupported image source]' }]);
  });

  it('replaces inline PDF bytes with an explicit omission in tool results and user messages', () => {
    const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' } };
    const out = translateRequest({ model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'c1', content: [
        { type: 'text', text: 'PDF file read: /tmp/report.pdf (9 bytes)' }, pdf,
      ] },
      pdf,
      { type: 'text', text: 'Summarize it.' },
    ] }] }, { model: 'gpt-5.5' });

    expect(JSON.stringify(out.input)).not.toContain('JVBERi0xLjQK');
    expect(out.input).toEqual([
      { type: 'function_call_output', call_id: 'c1',
        output: expect.stringMatching(/^PDF file read: \/tmp\/report\.pdf \(9 bytes\)\n\[document omitted: /) },
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: expect.stringMatching(/^\[document omitted: /) },
        { type: 'input_text', text: 'Summarize it.' },
      ] },
    ]);
  });

  it('keeps readable document sources available to the model', () => {
    const plain = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'quarterly notes' } };
    const linked = { type: 'document', source: { type: 'url', url: 'https://example.com/report.pdf' } };
    const out = translateRequest({ model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'c1', content: [plain, linked] },
      plain,
      linked,
    ] }] }, { model: 'gpt-5.5' });

    expect(out.input).toEqual([
      { type: 'function_call_output', call_id: 'c1', output: `quarterly notes\n${JSON.stringify(linked)}` },
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'quarterly notes' },
        { type: 'input_text', text: JSON.stringify(linked) },
      ] },
    ]);
  });

  it('serverSideTools 恒定追加在 function tools 之后(位置固定 → 前缀稳定)', () => {
    const req: AnthropicMessagesRequest = {
      model: 'xai/grok-4.5',
      tools: [{ name: 'f', description: 'd', input_schema: { type: 'object', properties: {} } }],
      tool_choice: { type: 'auto' },
      messages: [],
    };
    const out = translateRequest(req, { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] });

    expect(out.tools).toEqual([
      { type: 'function', name: 'f', description: 'd', strict: false, parameters: { type: 'object', properties: {} } },
      { type: 'x_search' },
    ]);
    expect(out.parallel_tool_calls).toBe(true);
    expect(out.tool_choice).toBe('auto');
  });

  it('preserves serial auto, any, and named tool choices without changing their selection', () => {
    const basic = { model: 'bridge-model', messages: [], tools: [{ name: 'one' }, { name: 'two' }] };
    const opts = { model: 'upstream-model' };
    for (const choice of [{ type: 'auto' }, { type: 'any' }, { type: 'tool', name: 'two' }] as const) {
      const expected = choice.type === 'any' ? 'required' : choice.type === 'auto' ? 'auto' : { type: 'function', name: 'two' };
      const serial = translateRequest({ ...basic, tool_choice: { ...choice, disable_parallel_tool_use: true } }, opts);
      expect(serial.parallel_tool_calls).toBe(false);
      expect(serial.tool_choice).toEqual(expected);
      const allowed = translateRequest({ ...basic, tool_choice: { ...choice, disable_parallel_tool_use: false } }, opts);
      expect(allowed.parallel_tool_calls).toBe(true);
      expect(translateRequest({ ...basic, tool_choice: choice }, opts).parallel_tool_calls).toBe(true);
    }
  });

  it('does not change an invalid named choice or its existing parallel default', () => {
    const opts = { model: 'upstream-model' };
    for (const [requested, declared] of [
      [undefined, 'one'], [42, 'one'], ['', 'one'], ['missing', 'one'], ['ONE', 'one'],
      [' ', ' '], ['invalid.tool', 'invalid.tool'], ['a'.repeat(129), 'a'.repeat(129)],
    ] as const) {
      const choice = { type: 'tool' as const, name: requested, disable_parallel_tool_use: true };
      const out = translateRequest({
        model: 'bridge-model', messages: [], tools: [{ name: declared }],
        tool_choice: choice as NonNullable<AnthropicMessagesRequest['tool_choice']>,
      }, opts);
      expect(out.parallel_tool_calls).toBe(true);
      expect(out.tool_choice).toEqual({ type: 'function', name: requested });
    }
  });

  it('keeps the serial flag on a narrowed single function choice, but omits it without functions', () => {
    const base: AnthropicMessagesRequest = { model: 'bridge-model', messages: [], tool_choice: { type: 'any', disable_parallel_tool_use: true } };
    const opts = { model: 'upstream-model', serverSideTools: [{ type: 'x_search' }] };
    const one = translateRequest({ ...base, tools: [{ name: 'one' }] }, opts);
    expect(one.tool_choice).toEqual({ type: 'function', name: 'one' });
    expect(one.parallel_tool_calls).toBe(false);
    expect(translateRequest(base, opts).parallel_tool_calls).toBeUndefined();
  });

  it('tool_choice:any + 唯一 function tool → 收窄成指名该 function,工具声明不动', () => {
    const out = translateRequest(
      {
        model: 'xai/grok-4.5',
        tools: [{ name: 'f', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'any' },
        messages: [],
      },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );
    expect(out.tool_choice).toEqual({ type: 'function', name: 'f' });
    expect(out.tools?.at(-1)).toEqual({ type: 'x_search' });
  });

  it('tool_choice:any + 多个 function tool → 保留 required,工具声明仍不动(前缀稳定优先)', () => {
    const out = translateRequest(
      {
        model: 'xai/grok-4.5',
        tools: [
          { name: 'f1', input_schema: { type: 'object', properties: {} } },
          { name: 'f2', input_schema: { type: 'object', properties: {} } },
        ],
        tool_choice: { type: 'any' },
        messages: [],
      },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );
    expect(out.tool_choice).toBe('required');
    expect(out.tools?.at(-1)).toEqual({ type: 'x_search' });
  });

  it('没有服务端工具时 tool_choice:any 原样保持 required(不做多余收窄)', () => {
    const out = translateRequest(
      {
        model: 'chatgpt/gpt-5.5',
        tools: [{ name: 'f', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'any' },
        messages: [],
      },
      { model: 'gpt-5.5' },
    );
    expect(out.tool_choice).toBe('required');
  });

  it('tool_choice 指名具体 function / auto 时仍附加服务端工具(不会被顶替)', () => {
    const named = translateRequest(
      {
        model: 'xai/grok-4.5',
        tools: [{ name: 'f', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'tool', name: 'f' },
        messages: [],
      },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );
    expect(named.tool_choice).toEqual({ type: 'function', name: 'f' });
    expect(named.tools?.at(-1)).toEqual({ type: 'x_search' });

    const auto = translateRequest(
      {
        model: 'xai/grok-4.5',
        tools: [{ name: 'f', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'auto' },
        messages: [],
      },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );
    expect(auto.tools?.at(-1)).toEqual({ type: 'x_search' });
  });

  it('tool_choice:none 且没有 function tool → 仍下发 none(否则等于放开服务端工具)', () => {
    const out = translateRequest(
      { model: 'xai/grok-4.5', tool_choice: { type: 'none' }, messages: [] },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );
    expect(out.tools).toEqual([{ type: 'x_search' }]);
    expect(out.tool_choice).toBe('none');
    expect(out.parallel_tool_calls).toBeUndefined();
  });

  it('tool_choice:none 且有 function tool → 照常下发 none', () => {
    const out = translateRequest(
      {
        model: 'xai/grok-4.5',
        tools: [{ name: 'f', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'none' },
        messages: [],
      },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );
    expect(out.tool_choice).toBe('none');
  });

  it('tool_choice:{type:tool} 但没有 function tool → 不下发(会指向不存在的 function)', () => {
    const out = translateRequest(
      { model: 'xai/grok-4.5', tool_choice: { type: 'tool', name: 'ghost' }, messages: [] },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );
    expect(out.tool_choice).toBeUndefined();
  });

  it('tool_choice:any 但请求没带 function tool → 服务端工具照常下发,且不发 tool_choice', () => {
    const out = translateRequest(
      { model: 'xai/grok-4.5', tool_choice: { type: 'any' }, messages: [] },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );
    expect(out.tools).toEqual([{ type: 'x_search' }]);
    expect(out.tool_choice).toBeUndefined();
  });

  it('纯服务端工具轮(请求没带 function tool)也下发 tools,但不发 tool_choice / parallel_tool_calls', () => {
    const out = translateRequest(
      { model: 'xai/grok-4.5', messages: [] },
      { model: 'grok-4.5', serverSideTools: [{ type: 'x_search' }] },
    );

    expect(out.tools).toEqual([{ type: 'x_search' }]);
    expect(out.tool_choice).toBeUndefined();
    expect(out.parallel_tool_calls).toBeUndefined();
  });

  it('不传 serverSideTools 时 tools 行为与改造前一致(空数组不落 tools 字段)', () => {
    const out = translateRequest({ model: 'gpt-5.5', messages: [] }, { model: 'gpt-5.5' });
    expect(out.tools).toBeUndefined();

    const empty = translateRequest({ model: 'gpt-5.5', messages: [] }, { model: 'gpt-5.5', serverSideTools: [] });
    expect(empty.tools).toBeUndefined();
  });

  it('maps thinking budget → reasoning effort', () => {
    const low = translateRequest(
      { model: 'gpt-5.5', messages: [], thinking: { type: 'enabled', budget_tokens: 2000 } },
      { model: 'gpt-5.5' },
    );
    expect(low.reasoning?.effort).toBe('low');

    const high = translateRequest(
      { model: 'gpt-5.5', messages: [], thinking: { type: 'enabled', budget_tokens: 30000 } },
      { model: 'gpt-5.5' },
    );
    expect(high.reasoning?.effort).toBe('high');
  });

  it('max_tokens 默认不发(codex 端点不支持),置 maxOutputTokensSupported 才发', () => {
    const omitted = translateRequest({ model: 'gpt-5.5', messages: [], max_tokens: 4096 }, { model: 'gpt-5.5' });
    expect(omitted.max_output_tokens).toBeUndefined();

    const included = translateRequest(
      { model: 'gpt-5.5', messages: [], max_tokens: 4096 },
      { model: 'gpt-5.5', maxOutputTokensSupported: true },
    );
    expect(included.max_output_tokens).toBe(4096);
  });

  it('role:"system" 消息 → developer(codex 拒绝 system 角色);string / block 内容都覆盖', () => {
    const strForm = translateRequest(
      { model: 'gpt-5.5', messages: [{ role: 'system', content: 'deferred tools available' }] },
      { model: 'gpt-5.5' },
    );
    expect(strForm.input).toEqual([
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'deferred tools available' }] },
    ]);
    const blockForm = translateRequest(
      { model: 'gpt-5.5', messages: [{ role: 'system', content: [{ type: 'text', text: 'note' }] }] },
      { model: 'gpt-5.5' },
    );
    expect(blockForm.input).toEqual([
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'note' }] },
    ]);
  });

  it('reasoningEffort 控制:具体档 / none(不发)/ 默认', () => {
    const high = translateRequest({ model: 'grok-4.3', messages: [] }, { model: 'grok-4.3', reasoningEffort: 'high' });
    expect(high.reasoning).toEqual({ effort: 'high', summary: 'auto' });

    const none = translateRequest({ model: 'grok-code-fast', messages: [] }, { model: 'grok-code-fast', reasoningEffort: 'none' });
    expect(none.reasoning).toBeUndefined();

    const dflt = translateRequest({ model: 'gpt-5.5', messages: [] }, { model: 'gpt-5.5' });
    expect(dflt.reasoning).toEqual({ effort: 'medium', summary: 'auto' });
  });

  it('passes promptCacheKey through', () => {
    const out = translateRequest({ model: 'gpt-5.5', messages: [] }, { model: 'gpt-5.5', promptCacheKey: 'sess-1' });
    expect(out.prompt_cache_key).toBe('sess-1');
  });

  it('serviceTier(Fast)传入才发 service_tier,省略不发', () => {
    const fast = translateRequest({ model: 'gpt-5.5', messages: [] }, { model: 'gpt-5.5', serviceTier: 'priority' });
    expect(fast.service_tier).toBe('priority');

    const normal = translateRequest({ model: 'gpt-5.5', messages: [] }, { model: 'gpt-5.5' });
    expect(normal.service_tier).toBeUndefined();
  });
});

it('round-trips bare-model native tool state with thinking disabled without accepting another connection', async () => {
  const { SseTranslator } = await import('../translate-sse.js');
  const namespace = 'cindy-provider-fixture/';
  const translator = new SseTranslator('bare-model', 'default', namespace);
  const events = [
    { type: 'response.created', response: { id: 'resp_native', model: 'bare-model' } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_native', type: 'reasoning', summary: [] } },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_native', type: 'reasoning', summary: [], encrypted_content: 'opaque-tool-state' } },
  ].flatMap(event => translator.push(event));
  const block = events.find(event => event.event === 'content_block_start')!.data.content_block;
  const request = { model: 'bare-model', messages: [{ role: 'assistant', content: [block] }] } as AnthropicMessagesRequest;
  const settings = { model: 'bare-model', reasoningEffort: 'none' as const, providerPrefix: namespace, preserveReasoningState: true };
  expect(translateRequest(request, settings).input).toEqual([{ type: 'reasoning', id: 'rs_native', summary: [], encrypted_content: 'opaque-tool-state' }]);
  expect(translateRequest(request, { ...settings, providerPrefix: 'another-connection/' }).input).toEqual([]);
  expect(translateRequest(request, { ...settings, preserveReasoningState: false }).input).toEqual([]);
});
