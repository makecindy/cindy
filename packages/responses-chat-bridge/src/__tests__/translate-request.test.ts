import { chatCompatibilityCapabilities } from '@cindy/model-compat';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  translateResponsesRequest,
  translateResponsesRequestWithContext,
} from '../translate-request.js';
import { ChatBridgeToolContext } from '../tool-context.js';
import { UnsupportedResponsesFeatureError, type ResponsesRequest } from '../types.js';

function base(overrides: Partial<ResponsesRequest> = {}): ResponsesRequest {
  return {
    model: 'deepseek-chat',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    ...overrides,
  };
}

describe('translateResponsesRequest', () => {
  it('maps instructions, messages, tools and supported tuning fields', () => {
    const source = base({
      instructions: 'be concise',
      tools: [{ type: 'function', name: 'Bash', description: 'run', parameters: { type: 'object' }, strict: true }],
      tool_choice: { type: 'function', name: 'Bash' },
      parallel_tool_calls: true,
      max_output_tokens: 128,
      reasoning: { effort: 'high' },
    });
    const out = translateResponsesRequest(source, {
      capabilities: {
        developerRole: 'developer',
        parallelToolCalls: true,
        maxTokensField: 'max_completion_tokens',
        reasoningField: 'reasoning_effort',
        streamUsage: true,
      },
    });
    expect(out).toEqual({
      model: 'deepseek-chat',
      messages: [
        { role: 'developer', content: 'be concise' },
        { role: 'user', content: 'hello' },
      ],
      stream: true,
      tools: [{
        type: 'function',
        function: { name: 'Bash', description: 'run', parameters: { type: 'object' }, strict: true },
      }],
      tool_choice: { type: 'function', function: { name: 'Bash' } },
      parallel_tool_calls: true,
      max_completion_tokens: 128,
      reasoning_effort: 'high',
      stream_options: { include_usage: true },
    });
    expect(source.instructions).toBe('be concise');
  });

  it('downgrades developer-role input messages per capability (default system), not just instructions', () => {
    const source = base({
      instructions: 'top-level dev prompt',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'mid-conversation dev note' }] },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    });
    // 默认（未声明 developerRole）→ system：instructions 与 input 里的 developer 消息都降级为 system。
    const out = translateResponsesRequest(source);
    expect(out.messages).toEqual([
      { role: 'system', content: 'top-level dev prompt' },
      { role: 'system', content: 'mid-conversation dev note' },
      { role: 'user', content: 'hi' },
    ]);
    // 上游原生支持 developer 时（capability 显式声明）保留 developer。
    const keep = translateResponsesRequest(source, { capabilities: { developerRole: 'developer' } });
    expect(keep.messages[0]).toEqual({ role: 'developer', content: 'top-level dev prompt' });
    expect(keep.messages[1]).toEqual({ role: 'developer', content: 'mid-conversation dev note' });
  });

  it('accepts a single structured content part in a partner bootstrap message (#10605)', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'additional_tools', role: 'developer', tools: [] },
        { type: 'message', role: 'user', content: { type: 'input_text', text: 'welcome' } },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'user', content: 'welcome' },
      { role: 'user', content: 'hello' },
    ]);
  });

  it('accepts a single structured content part in a collaboration message (#10605)', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'agent_message', author: 'researcher', content: { type: 'output_text', text: 'ready' } },
        { type: 'message', role: 'user', content: 'continue' },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'assistant', content: '[collab researcher]\nready' },
      { role: 'user', content: 'continue' },
    ]);
  });

  // #10844 / #11080：会话里换到 Chat Completions 兼容模型后，Codex 重放历史。工具容器声明
  // 占据 input[0]，指令消息落到 input[1]，且带 internal_chat_message_metadata_passthrough。
  // 修复前（#10607 之前）单段 content 对象整条被判成 unsupported_feature，报 input[1].content，
  // 切换后的第一轮消息全部失败。现有 #10605 用例只覆盖 user / agent_message 角色，没覆盖
  // 换模型后重放的 developer 消息形状。
  it.each([
    {
      label: 'a single structured content part',
      content: { type: 'input_text', text: 'team note' },
      expected: 'team note',
    },
    {
      label: 'two input_text parts',
      content: [
        { type: 'input_text', text: 'team note ' },
        { type: 'input_text', text: 'continued' },
      ],
      expected: 'team note continued',
    },
  ])('translates the developer message a model switch replays at input[1] with $label', ({ content, expected }) => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'additional_tools', role: 'developer', tools: [] },
        {
          type: 'message',
          role: 'developer',
          content,
          internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' },
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'system', content: expected },
      { role: 'user', content: 'hello' },
    ]);
  });

  it('still rejects a content object without a recognized part type', () => {
    expect(() => translateResponsesRequest(base({
      input: [{ type: 'message', role: 'user', content: { text: 'malformed' } }],
    }))).toThrow('input[0].content');
  });

  it('coalesces mid-conversation system/developer into one leading system when asked', () => {
    const source = base({
      instructions: 'top-level',
      input: [
        { type: 'message', role: 'user', content: 'first' },
        { type: 'message', role: 'assistant', content: 'ok' },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'later note' }] },
        { type: 'message', role: 'user', content: 'second' },
      ],
    });
    const out = translateResponsesRequest(source, {
      capabilities: { systemMessagePolicy: 'coalesce-leading' },
    });
    expect(out.messages).toEqual([
      { role: 'system', content: 'top-level\n\nlater note' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
    ]);
    const unchanged = translateResponsesRequest(source);
    expect(unchanged.messages.filter((message) => message.role === 'system')).toHaveLength(2);
  });

  it.each([
    { type: 'input_image', image_url: 'https://example.com/image.png' },
    { type: 'input_file', file_data: 'data:text/plain;base64,eA==' },
    { type: 'input_audio', input_audio: { data: 'YQ==', format: 'wav' } },
    { type: 'input_text' },
    { type: 'unknown_part' },
  ])('rejects unsupported or malformed instruction parts: $type', (part) => {
    expect(() => translateResponsesRequest(base({ instructions: [part] }))).toThrow(
      /instructions\[0\]/,
    );
  });

  it('keeps probing when a collision occupies the first custom fallback name', () => {
    const fallback = ChatBridgeToolContext.fromRequest({
      model: 'm',
      input: [],
      tools: [
        { type: 'function', name: 'foo' },
        { type: 'custom', name: 'foo' },
      ],
    }).chatNameForResponse('foo', undefined, 'custom');
    const context = ChatBridgeToolContext.fromRequest({
      model: 'm',
      input: [],
      tools: [
        { type: 'function', name: 'foo' },
        { type: 'function', name: fallback },
        { type: 'custom', name: 'foo' },
      ],
    });

    const customName = context.chatNameForResponse('foo', undefined, 'custom');
    expect(customName).not.toBe(fallback);
    expect(context.lookupChatName(customName)).toEqual(expect.objectContaining({ kind: 'custom' }));
    expect(context.chatTools).toHaveLength(3);
  });

  it('converts assistant calls and tool outputs while keeping call ids', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] },
        { type: 'function_call', call_id: 'call_1', name: 'Bash', arguments: '{"cmd":"pwd"}' },
        { type: 'function_call_output', call_id: 'call_1', output: { ok: true } },
        { type: 'message', role: 'user', content: 'continue' },
      ],
    }));
    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: 'checking',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'Bash', arguments: '{"cmd":"pwd"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
      { role: 'user', content: 'continue' },
    ]);
  });

  it('degrades untranslatable tool-output media to a placeholder instead of failing the request (#2805)', () => {
    // 上下文压缩 / 历史重放会把此前被拦截的图片以 input_image 重新带进工具
    // 输出:纯文本路由(无 imageInput 能力)此前 fail-closed 拒绝整单,会话
    // 从此每轮都被拒 —— 应降级为占位文本,保会话可用。
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'call_img', name: 'ReadImage', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'call_img',
          output: [
            { type: 'input_text', text: 'here is the screenshot' },
            { type: 'input_image', image_url: 'data:image/png;base64,QUJD' },
          ],
        },
        { type: 'message', role: 'user', content: 'continue after compaction' },
      ],
    }));
    const tool = out.messages.find((m) => m.role === 'tool') as { content: string };
    expect(tool.content).toContain('here is the screenshot');
    expect(tool.content).toContain('[media omitted');
    expect(tool.content).not.toContain('base64');
    expect(out.messages.at(-1)).toEqual({ role: 'user', content: 'continue after compaction' });
  });

  it('still moves translatable tool-output media to a user message on image routes', () => {
    // 对照组:路由支持图片时维持既有「搬运到后续 user 消息」语义。
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'call_img', name: 'ReadImage', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'call_img',
          output: [{ type: 'input_image', image_url: 'https://img.example/a.png' }],
        },
        { type: 'message', role: 'user', content: 'go on' },
      ],
    }), { capabilities: { imageInput: 'image_url' } });
    const tool = out.messages.find((m) => m.role === 'tool') as { content: string };
    expect(tool.content).toContain('[media moved to the following user message]');
    const mediaMessage = out.messages.find(
      (m) => m.role === 'user' && Array.isArray((m as { content: unknown }).content),
    ) as { content: Array<{ type: string }> };
    expect(mediaMessage.content.some((part) => part.type === 'image_url')).toBe(true);
  });

  it('degrades untranslatable audio and file tool-output media the same way', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'call_m', name: 'Fetch', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'call_m',
          output: [
            { type: 'input_audio', input_audio: { data: 'QUJD', format: 'wav' } },
            { type: 'input_file', file_id: 'file_123' },
          ],
        },
        { type: 'message', role: 'user', content: 'continue' },
      ],
    }));
    const tool = out.messages.find((m) => m.role === 'tool') as { content: string };
    expect(tool.content).toContain('[media omitted');
    expect(tool.content).not.toContain('QUJD');
    expect(tool.content).not.toContain('file_123');
  });

  it('injects a reasoning_content placeholder on tool-call assistant messages for thinking models', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        { type: 'message', role: 'user', content: 'next' },
      ],
    }), { capabilities: { toolCallReasoningPlaceholder: true } });
    const assistant = out.messages[0] as { role: string; reasoning_content?: string; tool_calls?: unknown[] };
    // DeepSeek/Kimi 要求带 tool_calls 的 assistant 携带非空 reasoning_content,否则上游 400。
    expect(assistant.role).toBe('assistant');
    expect(assistant.reasoning_content).toBe('tool call');
    // 未开启该 capability 时不注入(标准 OpenAI 不需要)。
    const plain = translateResponsesRequest(base({
      input: [{ type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{}' }],
    }));
    expect((plain.messages[0] as { reasoning_content?: string }).reasoning_content).toBeUndefined();
  });

  it('injects the official Gemini thought-signature fallback on only the first call in each step', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'function_call',
          call_id: 'c1',
          name: 'Read',
          arguments: '{}',
          extra_content: {
            vendor: { cache_key: 'keep-me' },
            google: { other_extension: 'keep-me-too' },
          },
        },
        { type: 'function_call', call_id: 'c2', name: 'Search', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        { type: 'function_call_output', call_id: 'c2', output: 'ok' },
      ],
    }), { capabilities: { googleThoughtSignaturePlaceholder: true } });
    const assistant = out.messages[0] as {
      tool_calls?: Array<{ extra_content?: { google?: { thought_signature?: string } } }>;
    };
    expect(assistant.tool_calls?.[0]?.extra_content).toEqual({
      vendor: { cache_key: 'keep-me' },
      google: {
        other_extension: 'keep-me-too',
        thought_signature: 'skip_thought_signature_validator',
      },
    });
    expect(assistant.tool_calls?.[1]?.extra_content).toBeUndefined();

    const plain = translateResponsesRequest(base({
      input: [{ type: 'function_call', call_id: 'c1', name: 'Read', arguments: '{}' }],
    }));
    expect(
      (plain.messages[0] as { tool_calls?: Array<{ extra_content?: unknown }> })
        .tool_calls?.[0]?.extra_content,
    ).toBeUndefined();
  });

  it.each([
    '',
    '   ',
    123,
    { malformed: true },
  ])('replaces an invalid Gemini thought signature: %j', (thoughtSignature) => {
    const out = translateResponsesRequest(base({
      input: [{
        type: 'function_call',
        call_id: 'c1',
        name: 'Read',
        arguments: '{}',
        extra_content: {
          google: { thought_signature: thoughtSignature as string },
        },
      }],
    }), { capabilities: { googleThoughtSignaturePlaceholder: true } });
    expect(
      (out.messages[0] as {
        tool_calls?: Array<{ extra_content?: { google?: { thought_signature?: string } } }>;
      }).tool_calls?.[0]?.extra_content?.google?.thought_signature,
    ).toBe('skip_thought_signature_validator');
  });

  it('drops malformed Google tool-call metadata instead of spreading it as an object', () => {
    const input = base({
      input: [{
        type: 'function_call',
        call_id: 'c1',
        name: 'Read',
        arguments: '{}',
        extra_content: {
          vendor: { cache_key: 'keep-me' },
          google: 'malformed',
        },
      }],
    });
    const plain = translateResponsesRequest(input);
    expect(
      (plain.messages[0] as { tool_calls?: Array<{ extra_content?: unknown }> })
        .tool_calls?.[0]?.extra_content,
    ).toEqual({ vendor: { cache_key: 'keep-me' } });

    const gemini = translateResponsesRequest(input, {
      capabilities: { googleThoughtSignaturePlaceholder: true },
    });
    expect(
      (gemini.messages[0] as { tool_calls?: Array<{ extra_content?: unknown }> })
        .tool_calls?.[0]?.extra_content,
    ).toEqual({
      vendor: { cache_key: 'keep-me' },
      google: { thought_signature: 'skip_thought_signature_validator' },
    });
  });

  it('normalizes custom tool history and flattens text-like tool output parts', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'custom_tool_call',
          call_id: 'custom_1',
          name: 'exec',
          input: 'console.log(1)',
        },
        {
          type: 'custom_tool_call_output',
          call_id: 'custom_1',
          output: [{ type: 'input_text', text: 'done' }, { type: 'input_text', text: 'ok' }],
        },
        {
          type: 'function_call_output',
          call_id: 'function_1',
          output: [{ type: 'input_text', text: '{"ok":true}' }],
        },
      ],
    }));
    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'custom_1',
          type: 'function',
          function: { name: 'exec', arguments: '{"input":"console.log(1)"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'custom_1', content: 'done\nok' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'function_1',
          type: 'function',
          function: { name: 'unknown_tool', arguments: '{}' },
        }],
      },
      { role: 'tool', tool_call_id: 'function_1', content: '{"ok":true}' },
    ]);
  });

  it('omits tool_choice/parallel_tool_calls when all tools were dropped (empty-tools guard)', () => {
    const out = translateResponsesRequest(base({
      tools: [{ type: 'namespace', name: 'multi_agent_v1' }],
      tool_choice: 'auto',
      parallel_tool_calls: true,
    }));
    expect(out.tools).toBeUndefined();
    expect(out.tool_choice).toBeUndefined();
    expect(out.parallel_tool_calls).toBeUndefined();
  });

  it('downgrades forced tool_choice to auto for thinking models', () => {
    const forced = translateResponsesRequest(base({
      tools: [{ type: 'function', name: 'Bash', parameters: { type: 'object' } }],
      tool_choice: { type: 'function', name: 'Bash' },
    }), { capabilities: { forceAutoToolChoice: true } });
    expect(forced.tool_choice).toBe('auto');
    const required = translateResponsesRequest(base({
      tools: [{ type: 'function', name: 'Bash', parameters: { type: 'object' } }],
      tool_choice: 'required',
    }), { capabilities: { forceAutoToolChoice: true } });
    expect(required.tool_choice).toBe('auto');
    // 不开 forceAutoToolChoice 时保留具名强制。
    const kept = translateResponsesRequest(base({
      tools: [{ type: 'function', name: 'Bash', parameters: { type: 'object' } }],
      tool_choice: { type: 'function', name: 'Bash' },
    }));
    expect(kept.tool_choice).toEqual({ type: 'function', function: { name: 'Bash' } });
  });

  it('normalizes unknown/latest_reminder roles to user and forces function parameters.type=object', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'latest_reminder', content: 'reminder text' },
        { type: 'message', role: 'user', content: 'hi' },
      ],
      tools: [{ type: 'function', name: 'NoParams' }],
    }));
    expect(out.messages[0]).toEqual({ role: 'user', content: 'reminder text' });
    expect(out.tools?.[0].function.parameters).toEqual({ type: 'object', properties: {} });
  });

  it('ignores replayed reasoning but rejects unknown context-bearing items', () => {
    expect(translateResponsesRequest(base({
      input: [
        { type: 'reasoning', encrypted_content: 'opaque' },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    })).messages).toEqual([{ role: 'user', content: 'hi' }]);

    expect(() => translateResponsesRequest(base({
      input: [{ type: 'computer_call', id: 'x' }],
    }))).toThrowError(UnsupportedResponsesFeatureError);
  });

  it.each([
    { type: 'search', query: 'image editor', queries: ['image editor', 'canvas export'], sources: [{ url: 'https://example.com/docs' }] },
    { type: 'open_page', url: 'https://example.com/docs' },
    { type: 'find_in_page', url: 'https://example.com/docs', pattern: 'export' },
  ])('preserves completed web search $type history as assistant text', (action) => {
    const input: ResponsesRequest = base({
      input: [
        { type: 'message', role: 'user', content: 'Research image editors' },
        { type: 'web_search_call', id: 'ws_history', status: 'completed', action },
        { type: 'message', role: 'assistant', content: 'Findings: https://example.com/docs' },
        { type: 'message', role: 'user', content: 'Continue' },
      ],
    });
    const original = JSON.stringify(input);
    const out = translateResponsesRequest(input);

    expect(out.messages).toEqual([
      { role: 'user', content: 'Research image editors' },
      { role: 'assistant', content: '[completed web search]\n' + JSON.stringify(action) },
      { role: 'assistant', content: 'Findings: https://example.com/docs' },
      { role: 'user', content: 'Continue' },
    ]);
    expect(JSON.stringify(input)).toBe(original);
    expect(out.tools).toBeUndefined();
  });

  it.each([
    { status: 'in_progress', action: { type: 'search', query: 'image editor' } },
    { status: 'searching', action: { type: 'search', query: 'image editor' } },
    { status: 'failed', action: { type: 'search', query: 'image editor' } },
    { action: { type: 'search', query: 'image editor' } },
    { status: 'completed' },
    { status: 'completed', action: 'image editor' },
    { status: 'completed', action: {} },
  ])('rejects unfinished or malformed web search history: %j', (item) => {
    expect(() => translateResponsesRequest(base({
      input: [
        { type: 'web_search_call', ...item },
        { type: 'message', role: 'user', content: 'Continue' },
      ],
    }))).toThrow("input item 'web_search_call'");
  });

  it('keeps completed web search history after a pending function result', () => {
    const action = { type: 'search', query: 'image editor' };
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{}' },
        { type: 'web_search_call', id: 'ws_history', status: 'completed', action },
        { type: 'function_call_output', call_id: 'call_1', output: 'done' },
        { type: 'message', role: 'user', content: 'Continue' },
      ],
    }));

    expect(out.messages).toEqual([
      {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'done' },
      { role: 'assistant', content: '[completed web search]\n' + JSON.stringify(action) },
      { role: 'user', content: 'Continue' },
    ]);
  });

  it.each([
    { outputIds: ['call_1'] },
    { outputIds: ['call_1', 'call_2'] },
    { outputIds: ['call_2', 'call_1'] },
  ])('preserves real results when web search interleaves calls: $outputIds', ({ outputIds }) => {
    const action = { type: 'search', query: 'image editor' };
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{}' },
        { type: 'web_search_call', id: 'ws_history', status: 'completed', action },
        { type: 'function_call', call_id: 'call_2', name: 'shell', arguments: '{}' },
        ...outputIds.map((callId) => ({
          type: 'function_call_output', call_id: callId, output: 'result for ' + callId,
        })),
        { type: 'message', role: 'user', content: 'Continue' },
      ],
    }));

    expect(out.messages[0]).toEqual({
      role: 'assistant', content: null,
      tool_calls: ['call_1', 'call_2'].map((callId) => ({
        id: callId, type: 'function', function: { name: 'shell', arguments: '{}' },
      })),
    });
    const results = out.messages.filter((message) => message.role === 'tool');
    for (const callId of outputIds) {
      expect(results.find((message) => message.tool_call_id === callId)?.content)
        .toBe('result for ' + callId);
    }
    expect(out.messages.slice(-2)).toEqual([
      { role: 'assistant', content: '[completed web search]\n' + JSON.stringify(action) },
      { role: 'user', content: 'Continue' },
    ]);
    expect(out.messages.map((message) => message.role))
      .toEqual(['assistant', 'tool', 'tool', 'assistant', 'user']);
  });

  it('converts replayed agent messages to assistant text', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'user', content: 'start' },
        {
          type: 'agent_message',
          author: 'researcher\r\nreviewer',
          content: [
            { type: 'output_text', text: '  Findings' },
            { type: 'encrypted_content', encrypted_content: 'opaque' },
          ],
        },
        {
          type: 'agent_message',
          author: 'reviewer',
          content: [{ type: 'encrypted_content', encrypted_content: 'opaque' }],
        },
        {
          type: 'agent_message',
          author: 'observer',
          content: [{ type: 'output_text', text: '   ' }],
        },
        { type: 'message', role: 'assistant', content: 'Final answer' },
        { type: 'message', role: 'user', content: 'finish' },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'user', content: 'start' },
      {
        role: 'assistant',
        content: [
          '[collab researcher reviewer]\n  Findings',
          '[collab message from reviewer; encrypted payload omitted]',
          '[collab message from observer; empty content]',
        ].join('\n'),
      },
      { role: 'assistant', content: 'Final answer' },
      { role: 'user', content: 'finish' },
    ]);
  });

  it.each(['input_text', 'output_text', 'text'])(
    'reports a malformed agent message %s part by path',
    (type) => {
      expect(() => translateResponsesRequest(base({
        input: [{ type: 'agent_message', content: [{ type }] }],
      }))).toThrow(`input[0].content.${type}`);
    },
  );

  it('reports an unknown agent message part by path', () => {
    expect(() => translateResponsesRequest(base({
      input: [{ type: 'agent_message', content: [{ type: 'image_url' }] }],
    }))).toThrow('input[0].content.image_url');
  });

  it('skips an assistant history item that has no content and only supported metadata (#9344)', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'user', content: 'start' },
        { type: 'message', role: 'assistant', content: null, id: 'msg_0', status: 'completed' },
        { type: 'message', role: 'user', content: 'again' },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'user', content: 'start' },
      { role: 'user', content: 'again' },
    ]);
  });

  it('keeps an assistant history item whose empty content carries unsupported fields (#9344)', () => {
    expect(() => translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'assistant', content: null, tool_calls: [{ id: 'call_1' }] },
      ],
    }))).toThrow('input[0].content');
  });

  it('degrades an agent message without content instead of rejecting the request (#9344)', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'user', content: 'start' },
        { type: 'agent_message', author: 'researcher', content: null },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'user', content: 'start' },
      { role: 'assistant', content: '[collab message from researcher; empty content]' },
    ]);
  });

  it('promotes an additional_tools input item into the catalog instead of failing (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [
            {
              type: 'namespace',
              name: 'clock',
              tools: [{ type: 'function', name: 'now', parameters: { type: 'object', properties: {} } }],
            },
          ],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    }));

    expect(out.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(out.tools?.map(tool => (tool as { function: { name: string } }).function.name)).toEqual(['clock__now']);
  });

  it('ignores an additional_tools item in the middle of replayed history (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'user', content: 'start' },
        { type: 'additional_tools', role: 'developer', tools: [] },
        { type: 'message', role: 'user', content: 'again' },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'user', content: 'start' },
      { role: 'user', content: 'again' },
    ]);
  });

  it('catalogs only the newest inline additional_tools group (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'function', name: 'stale_tool', parameters: { type: 'object' } }],
        },
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'function', name: 'fresh_tool', parameters: { type: 'object' } }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    }));

    expect(out.tools?.map(tool => (tool as { function: { name: string } }).function.name))
      .toEqual(['fresh_tool']);
  });

  it('resolves a bare tool_choice selector against an inline namespace group (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{
            type: 'namespace',
            name: 'clock',
            tools: [{ type: 'function', name: 'now', parameters: { type: 'object' } }],
          }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'now' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'clock__now' } });
  });

  it('leaves an ambiguous bare tool_choice selector unqualified (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [
            { type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'now', parameters: { type: 'object' } }] },
            { type: 'namespace', name: 'timer', tools: [{ type: 'function', name: 'now', parameters: { type: 'object' } }] },
          ],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'now' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'now' } });
  });

  it('keeps an inline web_search fail-closed when the choice requires search (#9715)', () => {
    expect(() => translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'web_search' }],
        },
        { type: 'message', role: 'user', content: 'search the web' },
      ],
      tool_choice: 'required',
    }))).toThrow('tool_choice.web_search');
  });

  it('rejects a malformed additional_tools wrapper instead of dropping it (#9715)', () => {
    expect(() => translateResponsesRequest(base({
      input: [
        { type: 'additional_tools', role: 'developer' },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: 'required',
    }))).toThrow('input[0].tools');
  });

  it('catalogues the reserved functions group as bare tools (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{
            type: 'namespace',
            name: 'functions',
            tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
          }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'read' },
    }));

    expect(out.tools?.map(tool => (tool as { function: { name: string } }).function.name)).toEqual(['read']);
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'read' } });
  });

  it('rejects a tool_choice with a non-string namespace (#9715)', () => {
    expect(() => translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{
            type: 'namespace',
            name: 'clock',
            tools: [{ type: 'function', name: 'now', parameters: { type: 'object' } }],
          }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'now', namespace: 1 },
    }))).toThrow('tool_choice.namespace');
  });

  it('does not resolve a bare tool_choice against replayed-only history (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'custom_tool_call', call_id: 'call_1', name: 'run', namespace: 'old', input: '{}' },
        { type: 'custom_tool_call_output', call_id: 'call_1', output: 'done' },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'custom', name: 'run' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'run' } });
  });

  it('resolves a fully qualified reserved functions selector to the bare Chat tool (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{
            type: 'namespace',
            name: 'functions',
            tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
          }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'read', namespace: 'functions' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'read' } });
  });

  it('skips malformed inline declarations instead of throwing (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [
            { type: 'function', name: 1 },
            { type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'now' }] },
          ],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    }));

    expect(out.tools?.map(tool => (tool as { function: { name: string } }).function.name)).toEqual(['clock__now']);
  });

  it('resolves a dotted namespace selector for a non-bare child (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{
            type: 'namespace',
            name: 'clock',
            tools: [{ type: 'function', name: 'exec', parameters: { type: 'object' } }],
          }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'clock.exec' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'clock__exec' } });
  });

  it('drops a non-string inline function description (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'function', name: 'lookup', description: 1, parameters: { type: 'object' } }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    }));

    expect(out.tools?.map(tool => (tool as { function: { name: string } }).function.name)).toEqual(['lookup']);
  });

  it('keeps an undeclared qualified selector qualified (#9715)', () => {
    const out = translateResponsesRequest(base({
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      tool_choice: { type: 'function', name: 'read', namespace: 'missing' },
    }));

    // Dropping to the bare name would force a tool the selector never named.
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'missing__read' } });
  });

  it('resolves a qualified selector for a tool loaded by tool_search_output (#9715)', () => {
    const { request } = translateResponsesRequestWithContext(base({
      input: [
        {
          type: 'tool_search_output',
          tools: [{ type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'now', parameters: { type: 'object' } }] }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'now', namespace: 'clock' },
    }));

    expect(request.tool_choice).toEqual({ type: 'function', function: { name: 'clock__now' } });
  });

  it('does not let a functions selector borrow another namespace child (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'read', namespace: 'functions' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'read' } });
  });

  it('does not honour a bare selector whose kind contradicts the declaration (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'custom', name: 'read' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'read' } });
  });

  it('keeps the namespace when a qualified selector has the wrong kind (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'now', parameters: { type: 'object' } }] }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'custom', name: 'now', namespace: 'clock' },
    }));

    // The declared kind is function; a custom selector must not be flattened onto it, and a
    // qualified miss keeps the namespace so the provider rejects the undeclared selector.
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'clock__now' } });
  });

  it('leaves a selector ambiguous when a bare and a namespaced tool share the name (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [
            { type: 'function', name: 'now', parameters: { type: 'object' } },
            { type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'now', parameters: { type: 'object' } }] },
          ],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'now' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'now' } });
  });

  it('tolerates a non-string custom description instead of throwing (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'custom', name: 'writer', description: 1 }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    }));

    expect(out.tools?.map(tool => (tool as { function: { name: string } }).function.name)).toEqual(['writer']);
  });

  it('sanitizes dotted inline tool names for the Chat wire (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'namespace', name: 'mcp.server', tools: [{ type: 'function', name: 'read.file', parameters: { type: 'object' } }] }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    }));

    const names = (out.tools ?? []).map((tool) => (tool as { function: { name: string } }).function.name);
    expect(names).toHaveLength(1);
    // Dots are legal in Responses identities but not in a Chat function name.
    expect(names[0]).not.toContain('.');
    expect(names[0]).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('keeps a qualified loaded web_search function when the built-in is dropped (#9715)', () => {
    const out = translateResponsesRequest(base({
      tools: [{ type: 'web_search' }],
      input: [
        {
          type: 'tool_search_output',
          tools: [{ type: 'namespace', name: 'search', tools: [{ type: 'function', name: 'web_search', parameters: { type: 'object' } }] }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'web_search', namespace: 'search' },
    }));

    // The qualified loaded tool is advertised as search__web_search and must count as retained.
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'search__web_search' } });
  });

  it('keeps a tool_search-loaded web_search function when the built-in is dropped (#9715)', () => {
    const out = translateResponsesRequest(base({
      tools: [{ type: 'web_search' }],
      input: [
        {
          type: 'tool_search_output',
          tools: [{ type: 'function', name: 'web_search', parameters: { type: 'object' } }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'web_search' },
    }));

    // The loaded function keeps the bare name, so it must still count as retained.
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'web_search' } });
  });

  it('keeps a namespaced web_search function when search itself is dropped (#9715)', () => {
    const out = translateResponsesRequest(base({
      tools: [{ type: 'web_search' }],
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'namespace', name: 'search', tools: [{ type: 'function', name: 'web_search' }] }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      tool_choice: { type: 'function', name: 'web_search' },
    }));

    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'search__web_search' } });
  });

  it('keeps current inline metadata when history replays the same custom tool (#9715)', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'custom_tool_call', call_id: 'call_1', name: 'patch', input: '{}' },
        { type: 'custom_tool_call_output', call_id: 'call_1', output: 'done' },
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'custom', name: 'patch', description: 'Apply a unified diff.' }],
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    }));

    const tools = (out.tools ?? []) as Array<{ function?: { name?: string; description?: string } }>;
    const patched = tools.find(tool => tool.function?.name === 'patch');
    expect(patched?.function?.description).toContain('Apply a unified diff.');
  });

  it('keeps agent messages after the preceding tool result', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{}' },
        {
          type: 'agent_message',
          author: 'researcher',
          content: [{ type: 'output_text', text: 'Findings' }],
        },
        { type: 'function_call_output', call_id: 'call_1', output: 'done' },
      ],
    }));

    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'done' },
      { role: 'assistant', content: '[collab researcher]\nFindings' },
    ]);
  });

  it('round-trips replayed Codex tool_search items without breaking tool-call merging', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'tool_search_call', id: 'ts_1' },
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'shell',
          arguments: '{"cmd":"ls"}',
        },
        { type: 'tool_search_output', id: 'ts_1', output: {} },
        { type: 'tool_search_call_output', call_id: 'ts_1', output: {} },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'ts_1', type: 'function', function: { name: 'tool_search', arguments: '{}' } },
          { id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{"cmd":"ls"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'ts_1', content: '{}' },
      { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
    ]);
  });

  it('serializes tools from tool_search outputs when output is absent', () => {
    const tools = [{
      type: 'function',
      name: 'search_result',
      parameters: { type: 'object' },
    }];
    const out = translateResponsesRequest(base({
      input: [
        { type: 'tool_search_call', id: 'ts_1' },
        { type: 'tool_search_output', id: 'ts_1', tools },
      ],
    }));
    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'ts_1', type: 'function', function: { name: 'tool_search', arguments: '{}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'ts_1',
        content: JSON.stringify(tools),
      },
    ]);
  });

  it('does not let replayed tool_search items split assistant merging', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'message',
          role: 'assistant',
          content: 'planning',
        },
        { type: 'tool_search_call', id: 'ts_1' },
        { type: 'tool_search_output', id: 'ts_1', output: {} },
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'shell',
          arguments: '{"cmd":"ls"}',
        },
        { type: 'tool_search_call_output', call_id: 'ts_1', output: {} },
        {
          type: 'function_call',
          call_id: 'call_2',
          name: 'shell',
          arguments: '{"cmd":"pwd"}',
        },
        { type: 'function_call_output', call_id: 'call_1', output: 'a' },
        { type: 'function_call_output', call_id: 'call_2', output: 'b' },
      ],
    }));

    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: 'planning',
        tool_calls: [
          { id: 'ts_1', type: 'function', function: { name: 'tool_search', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'ts_1', content: '{}' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{"cmd":"ls"}' } },
          { id: 'call_2', type: 'function', function: { name: 'shell', arguments: '{"cmd":"pwd"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'a' },
      { role: 'tool', tool_call_id: 'call_2', content: 'b' },
    ]);
  });

  it('translates user images when the upstream capability is enabled and preserves replayed history order', () => {
    const imageUrl = 'data:image/png;base64,aW1hZ2U=';
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'before' },
            { type: 'input_image', image_url: imageUrl },
            { type: 'input_text', text: 'after' },
          ],
        },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'seen' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
      ],
    }), { capabilities: { imageInput: 'image_url' } });

    expect(out.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'before' },
          { type: 'image_url', image_url: { url: imageUrl } },
          { type: 'text', text: 'after' },
        ],
      },
      { role: 'assistant', content: 'seen' },
      { role: 'user', content: 'continue' },
    ]);
  });

  it('drops unsupported images from replayed user history so a later text turn can recover', () => {
    const imageUrl = 'data:image/png;base64,aW1hZ2U=';
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'describe this' },
            { type: 'input_image', image_url: imageUrl },
          ],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue in text' }] },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'user', content: 'describe this' },
      { role: 'user', content: 'continue in text' },
    ]);
  });

  it('drops untranslatable file_id images from replayed history on image-url routes', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'describe this' },
            { type: 'input_image', file_id: 'file_1' },
          ],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue in text' }] },
      ],
    }), { capabilities: { imageInput: 'image_url' } });

    expect(out.messages).toEqual([
      { role: 'user', content: 'describe this' },
      { role: 'user', content: 'continue in text' },
    ]);
  });

  it('drops image-only replayed turns but keeps the newest unsupported image fail-closed', () => {
    const imageUrl = 'data:image/png;base64,aW1hZ2U=';
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: imageUrl }],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue in text' }] },
      ],
    }));

    expect(out.messages).toEqual([{ role: 'user', content: 'continue in text' }]);
    expect(() => translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'history' }] },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'describe this' },
            { type: 'input_image', image_url: imageUrl },
          ],
        },
      ],
    }))).toThrow("input content part 'input_image'");
    expect(() => translateResponsesRequest(base({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: imageUrl }],
        },
        { type: 'message', role: 'latest_reminder', content: 'current-turn reminder' },
      ],
    }))).toThrow("input content part 'input_image'");
  });

  it('drops empty user messages produced by auto-compact collapsing image-only turns', () => {
    // Codex auto-compact 的 replacement_history 把「无文字纯图片」用户消息折叠成单个
    // 空 input_text；桥接层若原样透传，Moonshot/Kimi 会以
    // "the message at position N with role 'user' must not be empty" 拒绝整次请求。
    const out = translateResponsesRequest(base({
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一条' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '   ' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '继续' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      ],
    }));

    expect(out.messages).toEqual([
      { role: 'user', content: '第一条' },
      { role: 'assistant', content: '继续' },
      { role: 'user', content: '继续' },
    ]);
  });

  it('keeps image-only user messages (no text) as valid multimodal content', () => {
    const imageUrl = 'data:image/png;base64,aW1hZ2U=';
    const out = translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: imageUrl }],
      }],
    }), { capabilities: { imageInput: 'image_url' } });

    expect(out.messages).toEqual([{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: imageUrl } }],
    }]);
  });

  it('keeps pure-text JSON shape unchanged when image capability is enabled', () => {
    const out = translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'hello' },
          { type: 'input_text', text: ' world' },
        ],
      }],
    }));

    expect(out.messages).toEqual([{ role: 'user', content: 'hello world' }]);
  });

  it('keeps invalid or non-user image inputs fail-closed', () => {
    expect(() => translateResponsesRequest(base({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', file_id: 'file_1' }] }],
    }))).toThrow("input content part 'input_image'");
    expect(() => translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', file_id: 'file_1', image_url: 'https://example.com/image.png' }],
      }],
    }), { capabilities: { imageInput: 'image_url' } })).toThrow('input_image.file_id');
    expect(() => translateResponsesRequest(base({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image' }] }],
    }))).toThrow("input content part 'input_image'");
    expect(() => translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'assistant',
        content: [{ type: 'input_image', image_url: 'data:image/png;base64,eA==' }],
      }],
    }))).toThrow("input content part 'input_image'");
    expect(() => translateResponsesRequest(base({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_audio', audio_url: 'x' }] }],
    }))).toThrow("input content part 'input_audio'");
  });

  it('allows normalized user-like roles such as latest_reminder to carry images', () => {
    const imageUrl = 'data:image/png;base64,eA==';
    const out = translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'latest_reminder',
        content: [{ type: 'input_image', image_url: imageUrl }],
      }],
    }), { capabilities: { imageInput: 'image_url' } });

    expect(out.messages).toEqual([{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: imageUrl } }],
    }]);
  });

  it('flattens namespace tools, drops unsupported built-ins, and keeps standard functions', () => {
    const dropped: Array<[string, number]> = [];
    const out = translateResponsesRequest(base({
      tools: [
        { type: 'function', name: 'Bash', parameters: { type: 'object' } },
        { type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'close_agent' }] },
        { type: 'web_search' },
      ],
    }), { onDroppedTool: (type, index) => dropped.push([type, index]) });
    // namespace 子工具展平为 Chat function；真正没有 Chat 等价物的内建工具仍降级丢弃。
    expect(out.tools).toEqual([
      { type: 'function', function: { name: 'Bash', parameters: { type: 'object' } } },
      {
        type: 'function',
        function: {
          name: 'multi_agent_v1__close_agent',
          parameters: { type: 'object', properties: {} },
        },
      },
    ]);
    expect(dropped).toEqual([['web_search', 2]]);
  });

  it('omits the tools field entirely when every tool is a dropped built-in', () => {
    const out = translateResponsesRequest(base({ tools: [{ type: 'namespace', name: 'multi_agent_v1' }] }));
    expect(out.tools).toBeUndefined();
  });

  it('preserves image detail from Responses content parts', () => {
    const out = translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_image',
          image_url: { url: 'https://example.com/image.png', detail: 'high' },
        }],
      }],
    }), { capabilities: { imageInput: 'image_url' } });

    expect(out.messages).toEqual([{
      role: 'user',
      content: [{
        type: 'image_url',
        image_url: { url: 'https://example.com/image.png', detail: 'high' },
      }],
    }]);
  });

  it('maps custom, namespace, and tool-search declarations into reversible Chat tools', () => {
    const out = translateResponsesRequest(base({
      tools: [
        { type: 'custom', name: 'apply_patch', description: 'edit files' },
        {
          type: 'namespace',
          name: 'mcp',
          tools: [{ type: 'function', name: 'query', parameters: { type: 'object' } }],
        },
        { type: 'tool_search' },
      ],
      tool_choice: { type: 'custom', name: 'apply_patch' },
    }));
    expect(out.tools?.map((tool) => tool.function.name)).toEqual([
      'apply_patch',
      'mcp__query',
      'tool_search',
    ]);
    expect(out.tools?.[0].function.parameters).toEqual({
      type: 'object',
      properties: { input: { type: 'string', description: expect.any(String) } },
      required: ['input'],
    });
    expect(out.tool_choice).toEqual({
      type: 'function',
      function: { name: 'apply_patch' },
    });
  });

  it('compacts only oversized top-level custom exec descriptions', () => {
    const execCatalog = `EXEC_CATALOG_START:${'nested-tool-doc;'.repeat(40_000)}:EXEC_CATALOG_END`;
    const ordinaryFunctionDescription = `FUNCTION_DOCS_START:${'function-doc;'.repeat(8_000)}`;
    const ordinaryCustomDescription = `CUSTOM_DOCS_START:${'custom-doc;'.repeat(8_000)}`;
    const out = translateResponsesRequest(base({
      tools: [
        { type: 'custom', name: 'exec', description: execCatalog },
        {
          type: 'function',
          name: 'large_function',
          description: ordinaryFunctionDescription,
          parameters: { type: 'object' },
        },
        { type: 'custom', name: 'large_custom', description: ordinaryCustomDescription },
      ],
      tool_choice: { type: 'custom', name: 'exec' },
    }));

    const execTool = out.tools?.[0]?.function;
    expect(execTool).toMatchObject({
      name: 'exec',
      parameters: {
        type: 'object',
        properties: { input: { type: 'string', description: expect.any(String) } },
        required: ['input'],
      },
    });
    expect(execTool?.description).not.toContain('EXEC_CATALOG_START');
    expect(execTool?.description).toContain('global `tools`');
    expect(execTool?.description).toContain('`ALL_TOOLS`');
    for (const protocol of [
      '`await tools.<name>(...)`',
      '`await tools.<namespace>__<name>(...)`',
      '`yield_control()`',
      '`exit()`',
      '`text(...)`',
      '`image(...)`',
      '`audio(...)`',
      '`generatedImage(...)`',
      '`store(key, value)`',
      '`load(key)`',
      '`notify(value)`',
    ]) {
      expect(execTool?.description).toContain(protocol);
    }
    expect(execTool?.description).not.toContain('`await tools.<namespace>.<name>(...)`');
    expect(Buffer.byteLength(JSON.stringify(out.tools?.[0]), 'utf8')).toBeLessThan(4_096);
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'exec' } });

    expect(out.tools?.[1]?.function.description).toBe(ordinaryFunctionDescription);
    const customDescription = out.tools?.[2]?.function.description ?? '';
    expect(customDescription).toContain(ordinaryCustomDescription);
    expect(customDescription.indexOf(ordinaryCustomDescription)).toBe(
      customDescription.lastIndexOf(ordinaryCustomDescription),
    );
  });

  it('does not apply the top-level exec adapter to a namespaced custom exec', () => {
    const namespacedDescription = `NAMESPACED_EXEC:${'namespace-doc;'.repeat(4_000)}`;
    const out = translateResponsesRequest(base({
      tools: [{
        type: 'namespace',
        name: 'plugin',
        tools: [{ type: 'custom', name: 'exec', description: namespacedDescription }],
      }],
    }));

    expect(out.tools?.[0]?.function).toMatchObject({
      name: 'plugin__exec',
      description: expect.stringContaining(namespacedDescription),
    });
  });

  it('keeps the built-in tool-search adapter distinct from a user tool_search name', () => {
    const out = translateResponsesRequest(base({
      tools: [
        { type: 'function', name: 'tool_search', parameters: { type: 'object' } },
        { type: 'tool_search' },
      ],
      input: [{ type: 'tool_search_call', id: 'ts_1' }],
    }));
    const toolNames = out.tools?.map((tool) => tool.function.name) ?? [];
    expect(toolNames).toHaveLength(2);
    expect(new Set(toolNames).size).toBe(2);
    expect(toolNames).toContain('tool_search');
    expect((out.messages[0] as {
      tool_calls?: Array<{ function: { name: string } }>;
    }).tool_calls?.[0]?.function.name).not.toBe('tool_search');
  });

  it('does not duplicate a large custom tool description in Chat metadata', () => {
    const description = 'x'.repeat(200);
    const out = translateResponsesRequest(base({
      tools: [{
        type: 'custom',
        name: 'exec',
        description,
        format: { type: 'text' },
      }],
    }));
    const chatDescription = out.tools?.[0]?.function.description ?? '';
    expect(chatDescription.split(description)).toHaveLength(2);
    expect(chatDescription).toContain('"format":{"type":"text"}');
    expect(chatDescription).not.toContain(`"description":"${description}"`);
  });

  it('keeps function and custom tools with the same name distinct', () => {
    const { request, toolContext } = translateResponsesRequestWithContext(base({
      tools: [
        { type: 'function', name: 'shared', parameters: { type: 'object' } },
        { type: 'custom', name: 'shared' },
      ],
      tool_choice: { type: 'custom', name: 'shared' },
      input: [{ type: 'custom_tool_call', call_id: 'c1', name: 'shared', input: 'raw' }],
    }));
    const toolNames = request.tools?.map((tool) => tool.function.name) ?? [];
    const customName = (request.tool_choice as {
      function: { name: string };
    }).function.name;
    expect(toolNames).toHaveLength(2);
    expect(new Set(toolNames).size).toBe(2);
    expect(toolNames).toContain('shared');
    expect(customName).not.toBe('shared');
    expect((request.messages[0] as {
      tool_calls?: Array<{ function: { name: string } }>;
    }).tool_calls?.[0]?.function.name).toBe(customName);
    expect(toolContext.lookupChatName(customName)?.kind).toBe('custom');
  });

  it('collects declarations only from top-level tool-search outputs', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'c1', name: 'inspect', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'c1',
          output: {
            nestedCall: { type: 'custom_tool_call', name: 'injected_custom' },
            nestedSearch: {
              type: 'tool_search_output',
              tools: [{ type: 'function', name: 'injected_function' }],
            },
          },
        },
        { type: 'tool_search_call', id: 'ts_1' },
        {
          type: 'tool_search_output',
          id: 'ts_1',
          tools: [{ type: 'function', name: 'loaded_function' }],
        },
      ],
    }));
    expect(out.tools?.map((tool) => tool.function.name)).toEqual([
      'tool_search',
      'loaded_function',
    ]);
  });

  it('preserves namespaces when cataloging custom tools from replayed history', () => {
    const { request, toolContext } = translateResponsesRequestWithContext(base({
      input: [{
        type: 'custom_tool_call',
        call_id: 'c1',
        namespace: 'mcp',
        name: 'exec',
        input: 'raw',
      }],
    }));
    expect(request.tools?.[0].function.name).toBe('mcp__exec');
    expect((request.messages[0] as {
      tool_calls?: Array<{ function: { name: string } }>;
    }).tool_calls?.[0]?.function.name).toBe('mcp__exec');
    expect(toolContext.lookupChatName('mcp__exec')).toMatchObject({
      kind: 'custom',
      name: 'exec',
      namespace: 'mcp',
    });
  });

  describe.each(['https://api.z.ai/api/coding/paas/v4', 'https://open.bigmodel.cn/api/coding/paas/v4'])(
    'GLM Coding Plan replay on %s',
    upstreamBase => {
      it.each([
        ['glm-5.3', undefined, 'tool call'],
        ['glm-5.4', undefined, 'tool call'],
        ['glm-5.4[1m]', undefined, 'tool call'],
        ['glm-5.4', 'inspect the file', 'inspect the file'],
        ['glm-5.4[1m]', 'inspect the file', 'inspect the file'],
      ])('serializes tool results for %s with reasoning %s', (model, reasoning, expected) => {
        const capabilities = chatCompatibilityCapabilities({ upstreamBase, model, harness: 'codex', protocol: 'openai-chat' });
        const input: ResponsesRequest['input'] = [
          { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
          { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        ];
        if (reasoning !== undefined) {
          input.unshift({ type: 'reasoning', content: [{ type: 'reasoning_text', text: reasoning }] });
        }
        const request = translateResponsesRequest(base({ model, input }), { capabilities });
        expect(request.messages).toMatchObject([
          { role: 'assistant', reasoning_content: expected, tool_calls: [{ id: 'c1' }] },
          { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        ]);
      });
    },
  );

  it('gates replayed reasoning history by provider capability', () => {
    const source = base({
      input: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'plan ' }] },
        { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'finish' }] },
        { type: 'message', role: 'assistant', content: 'done' },
      ],
    });
    expect(translateResponsesRequest(source).messages).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'c1',
          type: 'function',
          function: { name: 'Bash', arguments: '{}' },
        }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      { role: 'assistant', content: 'done' },
    ]);

    const out = translateResponsesRequest(source, {
      capabilities: { reasoningHistoryField: 'reasoning_content' },
    });
    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'plan ',
        tool_calls: [{
          id: 'c1',
          type: 'function',
          function: { name: 'Bash', arguments: '{}' },
        }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      { role: 'assistant', content: 'done', reasoning_content: 'finish' },
    ]);
  });

  it('repairs a dangling tool round without moving the following user barrier ahead of results', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{}' },
        { type: 'message', role: 'user', content: 'continue' },
      ],
    }));
    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'c1',
          type: 'function',
          function: { name: 'Bash', arguments: '{}' },
        }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: expect.stringContaining('execution status is unknown'),
      },
      { role: 'user', content: 'continue' },
    ]);
  });

  it('keeps real tool outputs when a later assistant round reuses the same call id', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{"round":1}' },
        { type: 'function_call_output', call_id: 'c1', output: 'first result' },
        { type: 'function_call', call_id: 'c1', name: 'Bash', arguments: '{"round":2}' },
        { type: 'function_call_output', call_id: 'c1', output: 'second result' },
      ],
    }));

    expect(out.messages.filter((message) => message.role === 'tool')).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: 'first result' },
      { role: 'tool', tool_call_id: 'c1', content: 'second result' },
    ]);
    expect(out.messages).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining('execution status is unknown') }),
    ]));
  });

  it('ignores a late duplicate from an older round while a deferred barrier opens a new round', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'old_1', name: 'Bash', arguments: '{"round":1}' },
        { type: 'function_call', call_id: 'old_2', name: 'Bash', arguments: '{"round":1,"part":2}' },
        { type: 'function_call_output', call_id: 'old_1', output: 'first result' },
        { type: 'message', role: 'user', content: 'continue' },
        { type: 'function_call', call_id: 'new_1', name: 'Bash', arguments: '{"round":2}' },
        { type: 'function_call_output', call_id: 'old_1', output: 'late duplicate' },
        { type: 'function_call_output', call_id: 'new_1', output: 'second result' },
      ],
    }));

    expect(out.messages.filter((message) => message.role === 'tool')).toEqual([
      { role: 'tool', tool_call_id: 'old_1', content: 'first result' },
      {
        role: 'tool',
        tool_call_id: 'old_2',
        content: expect.stringContaining('execution status is unknown'),
      },
      { role: 'tool', tool_call_id: 'new_1', content: 'second result' },
    ]);
    expect(out.messages).not.toEqual(expect.arrayContaining([
      { role: 'tool', tool_call_id: 'old_1', content: 'late duplicate' },
    ]));
  });

  it('ignores late results for synthesized missing calls without closing a newer tool round', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'old_1', name: 'Bash', arguments: '{"round":1}' },
        { type: 'message', role: 'user', content: 'continue' },
        { type: 'function_call', call_id: 'new_1', name: 'Bash', arguments: '{"round":2}' },
        { type: 'function_call_output', call_id: 'old_1', output: 'late result' },
        { type: 'function_call_output', call_id: 'new_1', output: 'new result' },
      ],
    }));

    expect(out.messages.filter((message) => message.role === 'tool')).toEqual([
      {
        role: 'tool',
        tool_call_id: 'old_1',
        content: expect.stringContaining('execution status is unknown'),
      },
      { role: 'tool', tool_call_id: 'new_1', content: 'new result' },
    ]);
    expect(out.messages).not.toEqual(expect.arrayContaining([
      { role: 'tool', tool_call_id: 'old_1', content: 'late result' },
      expect.objectContaining({
        role: 'tool',
        tool_call_id: 'new_1',
        content: expect.stringContaining('execution status is unknown'),
      }),
    ]));
  });

  it('normalizes synthesized orphan tool calls for reasoning and Gemini providers', () => {
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call_output', call_id: 'orphan_1', output: 'ok' },
      ],
    }), {
      capabilities: {
        toolCallReasoningPlaceholder: true,
        googleThoughtSignaturePlaceholder: true,
      },
    });
    expect(out.messages[0]).toMatchObject({
      role: 'assistant',
      content: null,
      reasoning_content: 'tool call',
      tool_calls: [{
        id: 'orphan_1',
        extra_content: {
          google: { thought_signature: 'skip_thought_signature_validator' },
        },
      }],
    });
  });

  it('converts file/audio input and moves tool-result media into a user multimodal message', () => {
    const out = translateResponsesRequest(base({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_file', file_data: 'BASE64_FILE', filename: 'notes.txt' },
            { type: 'input_audio', input_audio: { data: 'BASE64', format: 'wav' } },
          ],
        },
        { type: 'function_call', call_id: 'c1', name: 'inspect', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'c1',
          output: [{ type: 'input_text', text: 'see' }, { type: 'input_image', image_url: 'data:image/png;base64,x' }],
        },
      ],
    }), {
      capabilities: {
        imageInput: 'image_url',
        fileInput: 'file',
        audioInput: 'input_audio',
      },
    });
    expect(out.messages).toContainEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: 'see\n[media moved to the following user message]',
    });
    expect(out.messages).toContainEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Media returned by the preceding tool result:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,x' } },
      ],
    });
    expect(out.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'file', file: { file_data: 'BASE64_FILE', filename: 'notes.txt' } },
        { type: 'input_audio', input_audio: { data: 'BASE64', format: 'wav' } },
      ],
    });
  });

  it('rejects provider-scoped input_file ids instead of forwarding them cross-provider', () => {
    expect(() => translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_file', file_id: 'file_1', filename: 'notes.txt' }],
      }],
    }), { capabilities: { fileInput: 'file' } })).toThrow('input_file.file_id');
  });

  it('fails closed for file and audio inputs unless each capability is enabled', () => {
    expect(() => translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_file', file_data: 'BASE64', filename: 'notes.txt' }],
      }],
    }))).toThrow("input content part 'input_file'");
    expect(() => translateResponsesRequest(base({
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: 'BASE64', format: 'wav' } }],
      }],
    }))).toThrow("input content part 'input_audio'");
  });

  it('rejects file-backed images in tool results instead of silently dropping the file id', () => {
    expect(() => translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'c1', name: 'inspect', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'c1',
          output: [{ type: 'input_image', file_id: 'file_1', image_url: 'https://example.com/image.png' }],
        },
      ],
    }), { capabilities: { imageInput: 'image_url' } })).toThrow('input_image.file_id');
  });

  it('replaces unsupported media inside tool results with a placeholder instead of rejecting (#2805)', () => {
    // 行为变更(#2805):此前对工具结果里的不支持媒体 fail-closed 抛错,
    // 压缩 / 重放历史带回的媒体会让会话每轮被拒、彻底卡死 —— 改为占位
    // 降级,且不把原始媒体数据序列化进文本。
    for (const part of [
      { type: 'input_image', image_url: 'https://example.com/image.png' },
      { type: 'input_file', file_data: 'BASE64' },
      { type: 'input_audio', input_audio: { data: 'BASE64', format: 'wav' } },
    ]) {
      const out = translateResponsesRequest(base({
        input: [
          { type: 'function_call', call_id: 'c1', name: 'inspect', arguments: '{}' },
          { type: 'function_call_output', call_id: 'c1', output: [part] },
          { type: 'message', role: 'user', content: 'continue' },
        ],
      }));
      const tool = out.messages.find((m) => m.role === 'tool') as { content: string };
      expect(tool.content).toContain('[media omitted');
      expect(tool.content).not.toContain('BASE64');
      expect(tool.content).not.toContain('example.com');
    }
  });

  it('does not reject non-media metadata with a media-like type', () => {
    const metadata = { type: 'image', description: 'output schema metadata' };
    const out = translateResponsesRequest(base({
      input: [
        { type: 'function_call', call_id: 'c1', name: 'inspect', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: { metadata } },
      ],
    }));
    expect(out.messages).toContainEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: JSON.stringify({ metadata }),
    });
  });

  it('forwards only capability-approved Chat tuning fields and maps reasoning dialects', () => {
    const out = translateResponsesRequest(base({
      temperature: 0.2,
      top_p: 0.8,
      response_format: { type: 'json_object' },
      reasoning: { effort: 'high' },
    }), {
      capabilities: {
        passthroughFields: ['temperature', 'top_p', 'response_format'],
        reasoningField: 'enable_thinking',
        reasoningEffortMap: { high: true },
      },
    });
    expect(out.temperature).toBe(0.2);
    expect(out.top_p).toBe(0.8);
    expect(out.response_format).toEqual({ type: 'json_object' });
    expect(out.enable_thinking).toBe(true);
    expect(out).not.toHaveProperty('frequency_penalty');
  });

  it('falls back to the original reasoning effort for string dialects when a boolean map is supplied', () => {
    const out = translateResponsesRequest(base({
      reasoning: { effort: 'high' },
    }), {
      capabilities: {
        reasoningField: 'reasoning_effort',
        reasoningEffortMap: { high: true },
      },
    });
    expect(out.reasoning_effort).toBe('high');
  });

  it('converts Responses json_schema text.format to Chat response_format shape', () => {
    const out = translateResponsesRequest(base({
      text: {
        format: {
          type: 'json_schema',
          name: 'answer',
          description: 'structured answer',
          schema: { type: 'object', properties: { value: { type: 'string' } } },
          strict: true,
        },
      },
    }), { capabilities: { passthroughFields: ['response_format'] } });
    expect(out.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'answer',
        description: 'structured answer',
        schema: { type: 'object', properties: { value: { type: 'string' } } },
        strict: true,
      },
    });
  });
});


/*
 * 测试价值（properties from fix history）
 * - 生产入口与可观察结果：translateResponsesRequest / translateResponsesRequestWithContext，
 *   断言发往 Chat 上游的 messages / tools / tool_choice 结构（上游可见的请求体）。
 * - Bug依据：这一族修复都是「Codex 重放的某种合法历史形态让整单被判 unsupported 或被上游 400」：
 *   ea48875bf6d（单个 content part 对象）、fa5f484b636（additional_tools item）、
 *   fbca67f7aab（content:null 的 assistant）、b2c81aad401（tool_search 重放项）、
 *   22abecbfa73（auto-compact 产生的空 user）、776c93f2d14（已完成的 web_search 历史）、
 *   5032db09354（工具输出里不支持的媒体）、939e02bc9da（agent_message 历史）；
 *   工具目录：e15ddda1c15（Chat 工具名清洗）、f99c5136c68（非字符串 description）、
 *   d98fc56d389（畸形 inline custom 元数据）、fbaeeb81a86 / 57e923ba181 / 2a825a0beb8 /
 *   a3912d27da8 / eeb90cd18b5（tool_choice 选择器解析回本轮声明的 Chat 名）。
 * - 现有覆盖缺口：上方用例逐个钉住单一形态；没有用例把这些形态任意交错（孤儿输出、迟到重复、
 *   悬空调用、屏障延后、空 user 夹在工具轮次之间），也没有对任意工具名验证 Chat 名字母表与可逆性。
 * - 最小失败输入：见各 it 注释（回退对应修复后 fast-check 收缩出的反例）。
 * - tier：unit（纯函数，无 I/O）。实测耗时：本文件单独运行约 2s（property 部分 < 1s）。
 */
describe('properties from fix history', () => {
  const CHAT_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

  type Item = Record<string, unknown>;

  const textArb = fc.oneof(
    fc.constantFrom('', ' ', '\n', 'ok', '继续', 'a b'),
    fc.string({ maxLength: 8 }),
  );
  // Codex 实际会发的 content 形态：字符串、part 数组、单个 part 对象（ea48875bf6d）。
  const contentArb = (partType: 'input_text' | 'output_text') => fc.oneof(
    textArb,
    fc.array(textArb.map((text) => ({ type: partType, text })), { maxLength: 3 }),
    textArb.map((text) => ({ type: partType, text })),
  );
  const toolNameArb = fc.constantFrom('Bash', 'shell', 'apply_patch', 'mcp.server.read', '读取');
  const outputArb = fc.oneof(
    textArb,
    fc.constant([{ type: 'input_text', text: 'see image' }, { type: 'input_image', image_url: 'https://x/y.png' }]),
    fc.constant([{ type: 'input_file', file_url: 'https://x/a.pdf', filename: 'a.pdf' }]),
    fc.constant({ nested: { type: 'input_audio', data: 'AA==', format: 'wav' } }),
  );

  // 调用 id 由计数器发放（同一轮内唯一）；输出项可引用任意已发放 id（迟到重复、乱序）、未知 id（孤儿）或缺省。
  type Step =
    | { k: 'user'; content: unknown; role: string }
    | { k: 'dev'; content: string; role: string }
    | { k: 'assistant'; content: unknown }
    | { k: 'assistantNull' }
    | { k: 'agent'; content: unknown }
    | { k: 'reasoning'; text: string }
    | { k: 'web' }
    | { k: 'call'; type: 'function_call' | 'custom_tool_call' | 'tool_search_call'; name: string }
    | { k: 'out'; type: string; ref: number; output: unknown }
    | { k: 'extraTools' };
  const stepArb: fc.Arbitrary<Step> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ k: fc.constant('user' as const), content: contentArb('input_text'), role: fc.constantFrom('user', 'latest_reminder') }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('dev' as const), content: textArb, role: fc.constantFrom('developer', 'system') }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('assistant' as const), content: contentArb('output_text') }) },
    { weight: 1, arbitrary: fc.constant({ k: 'assistantNull' as const }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('agent' as const), content: fc.oneof(contentArb('input_text'), fc.constant(null), fc.constant([{ type: 'encrypted_content' }])) }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('reasoning' as const), text: textArb }) },
    { weight: 1, arbitrary: fc.constant({ k: 'web' as const }) },
    { weight: 4, arbitrary: fc.record({ k: fc.constant('call' as const), type: fc.constantFrom('function_call' as const, 'custom_tool_call' as const, 'tool_search_call' as const), name: toolNameArb }) },
    { weight: 4, arbitrary: fc.record({ k: fc.constant('out' as const), type: fc.constantFrom('function_call_output', 'custom_tool_call_output', 'tool_search_output'), ref: fc.integer({ min: -2, max: 6 }), output: outputArb }) },
    { weight: 1, arbitrary: fc.constant({ k: 'extraTools' as const }) },
  );

  function buildInput(steps: Step[]): Item[] {
    const issued: string[] = [];
    let next = 0;
    return steps.map((step): Item => {
      switch (step.k) {
        case 'user': return { type: 'message', role: step.role, content: step.content };
        case 'dev': return { type: 'message', role: step.role, content: step.content };
        case 'assistant': return { type: 'message', role: 'assistant', content: step.content };
        case 'assistantNull': return { type: 'message', id: 'msg_1', role: 'assistant', content: null, status: 'completed' };
        case 'agent': return { type: 'agent_message', author: 'worker', content: step.content };
        case 'reasoning': return { type: 'reasoning', summary: [{ type: 'summary_text', text: step.text }] };
        case 'web': return { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'q' } };
        case 'extraTools': return { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'late_tool', parameters: { type: 'object' } }] };
        case 'call': {
          const id = `c${next++}`;
          issued.push(id);
          if (step.type === 'tool_search_call') return { type: 'tool_search_call', id, arguments: { query: 'q' } };
          return step.type === 'custom_tool_call'
            ? { type: 'custom_tool_call', call_id: id, name: step.name, input: 'raw input' }
            : { type: 'function_call', call_id: id, name: step.name, arguments: '{"a":1}' };
        }
        case 'out': {
          const callId = step.ref === -2 ? undefined
            : step.ref === -1 || issued.length === 0 ? 'unknown_call'
              : issued[issued.length - 1 - (step.ref % issued.length)];
          return step.type === 'tool_search_output'
            ? { type: 'tool_search_output', call_id: callId, tools: [{ type: 'function', name: 'loaded', parameters: {} }] }
            : { type: step.type, ...(callId ? { call_id: callId } : {}), output: step.output };
        }
      }
    });
  }

  function userTexts(input: Item[]): string[] {
    const texts: string[] = [];
    for (const item of input) {
      if (item.type !== 'message' || item.role === 'assistant') continue;
      if (item.role !== 'user' && item.role !== 'latest_reminder') continue;
      const content = item.content;
      const text = typeof content === 'string' ? content
        : Array.isArray(content) ? content.map((part) => (part as { text: string }).text).join('')
          : (content as { text: string }).text;
      if (text.trim()) texts.push(text);
    }
    return texts;
  }

  const capabilitiesArb = fc.constantFrom<NonNullable<Parameters<typeof translateResponsesRequest>[1]>['capabilities']>(
    {},
    { imageInput: 'image_url', fileInput: 'file', audioInput: 'input_audio' },
    { toolCallReasoningPlaceholder: true, reasoningHistoryField: 'reasoning_content' },
    { systemMessagePolicy: 'coalesce-leading', googleThoughtSignaturePlaceholder: true },
  );

  it('any interleaving of replayable history items yields strict, non-empty Chat history in order', () => {
    // Reverting fbca67f7aab shrinks to [{role:'assistant',content:null,...}] → throws unsupported_feature;
    // reverting ea48875bf6d shrinks to a user message whose content is one {type:'input_text'} object.
    fc.assert(fc.property(fc.array(stepArb, { maxLength: 14 }), capabilitiesArb, (steps, capabilities) => {
      const input = buildInput(steps);
      const out = translateResponsesRequest(
        base({ input: input as ResponsesRequest['input'], tools: [{ type: 'function', name: 'Bash', parameters: {} }] }),
        { capabilities },
      );
      const messages = out.messages;
      for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (message.role === 'tool') {
          throw new Error(`tool message at ${index} does not answer the preceding assistant round`);
        }
        if (message.role === 'user') {
          const content = message.content;
          expect(typeof content === 'string' ? content.trim() : content.length).toBeTruthy();
        }
        if (message.role !== 'assistant') continue;
        const calls = message.tool_calls ?? [];
        if (calls.length === 0) {
          // A replayed assistant whose text is '' still becomes {role:'assistant',content:''}; that shape
          // is reported upstream-dependent, so the law only rules out the null content fbca67f7aab fixed.
          expect(typeof message.content === 'string' || Boolean(message.reasoning_content)).toBe(true);
          continue;
        }
        for (const call of calls) expect(call.function.name).toMatch(CHAT_TOOL_NAME);
        // Strict providers (Kimi/Moonshot, llama.cpp templates) need every call answered immediately.
        const answered = messages.slice(index + 1, index + 1 + calls.length);
        expect(answered.map((m) => m.role)).toEqual(calls.map(() => 'tool'));
        expect(answered.map((m) => (m as { tool_call_id: string }).tool_call_id).sort())
          .toEqual(calls.map((call) => call.id).sort());
        for (const m of answered) expect(typeof m.content).toBe('string');
        index += calls.length;
      }
      const outUserTexts = messages.flatMap((message) => {
        if (message.role !== 'user') return [];
        const content = message.content;
        if (typeof content === 'string') return [content];
        if (content[0]?.type === 'text' && content[0].text === 'Media returned by the preceding tool result:') return [];
        return [content.map((part) => (part.type === 'text' ? part.text : '')).join('')];
      });
      expect(outUserTexts).toEqual(userTexts(input));
    }), { seed: 0x5e01, numRuns: 400 });
  });

  const declNameArb = fc.oneof(
    fc.constantFrom('read', 'exec', 'web_search', 'tool_search', 'a.b', 'mcp__srv__x', 'x'.repeat(70), '读取文件', 'a b'),
    fc.string({ minLength: 1, maxLength: 12 }),
  );
  const childArb = fc.record({
    type: fc.constantFrom('function', 'custom'),
    name: declNameArb,
    description: fc.oneof(fc.string({ maxLength: 4 }), fc.constant(42 as unknown as string)),
  });
  const declArb = fc.oneof(
    fc.record({ type: fc.constant('function'), name: declNameArb, description: fc.oneof(fc.string({ maxLength: 4 }), fc.constant({ bad: true } as unknown as string)), parameters: fc.constant({ type: 'object' }) }),
    fc.record({ type: fc.constant('custom'), name: declNameArb, description: fc.oneof(fc.string({ maxLength: 4 }), fc.constant(7 as unknown as string)) }),
    fc.record({ type: fc.constant('namespace'), name: fc.constantFrom('mcp.server', 'functions', 'ns', 'ns.sub', '组'), tools: fc.array(childArb, { maxLength: 3 }) }),
    fc.constant({ type: 'tool_search' }),
    fc.constant({ type: 'web_search' }),
    declNameArb,
  );

  interface Declared { kind: 'function' | 'custom'; name: string; namespace?: string }
  function declaredTools(tools: unknown[]): Declared[] {
    const declared: Declared[] = [];
    for (const tool of tools) {
      if (typeof tool === 'string') {
        if (tool.trim()) declared.push({ kind: 'custom', name: tool });
        continue;
      }
      const record = tool as Record<string, unknown>;
      if ((record.type === 'function' || record.type === 'custom') && typeof record.name === 'string' && record.name.trim()) {
        declared.push({ kind: record.type, name: record.name });
      }
      if (record.type === 'namespace') {
        const namespace = record.name === 'functions' ? undefined : record.name as string;
        for (const child of record.tools as Array<Record<string, unknown>>) {
          if ((child.type === 'function' || child.type === 'custom') && typeof child.name === 'string' && child.name.trim()) {
            declared.push({ kind: child.type, name: child.name, namespace });
          }
        }
      }
    }
    return declared;
  }

  it('every declared tool gets a legal, unique, reversible Chat name and tool_choice resolves to it', () => {
    // Reverting e15ddda1c15 shrinks to tools:[{type:'function',name:'a.b'}] → Chat name 'a.b' fails the alphabet.
    fc.assert(fc.property(fc.array(declArb, { maxLength: 6 }), fc.boolean(), fc.nat(), (tools, inline, pick) => {
      const request = inline
        ? base({ input: [{ type: 'additional_tools', role: 'developer', tools } as never, { type: 'message', role: 'user', content: 'hi' }] })
        : base({ tools: tools as ResponsesRequest['tools'] });
      const { request: out, toolContext } = translateResponsesRequestWithContext(request);
      const names = (out.tools ?? []).map((tool) => (tool as { function: { name: string } }).function.name);
      for (const name of names) expect(name).toMatch(CHAT_TOOL_NAME);
      expect(new Set(names).size).toBe(names.length);
      for (const tool of out.tools ?? []) {
        const description = (tool as { function: { description?: unknown } }).function.description;
        if (description !== undefined) expect(typeof description).toBe('string');
      }

      const declared = declaredTools(tools);
      for (const decl of declared) {
        const chatName = toolContext.chatNameForResponse(decl.name, decl.namespace, decl.kind);
        expect(names).toContain(chatName);
        const spec = toolContext.lookupChatName(chatName);
        expect(spec?.name).toBe(decl.name);
        expect(spec?.namespace).toBe(decl.namespace);
      }

      // A selector spelled the way Codex spells it must force exactly the declared tool when the
      // spelling is unambiguous within this turn.
      if (declared.length === 0) return;
      const target = declared[pick % declared.length];
      const spelling = (decl: Declared): string => (decl.namespace ? `${decl.namespace}.${decl.name}` : decl.name);
      const sameSpelling = declared.filter((decl) => decl.kind === target.kind && spelling(decl) === spelling(target));
      const distinctIdentities = new Set(sameSpelling.map((decl) => `${decl.namespace ?? ''}\0${decl.name}`));
      if (distinctIdentities.size !== 1) return;
      if (target.namespace === undefined && declared.some((decl) => decl.kind === target.kind && decl.namespace !== undefined && decl.name === target.name)) return;
      if (target.namespace === undefined && declared.some((decl) => decl.kind === target.kind && decl.namespace !== undefined && `${decl.namespace}__${decl.name}` === target.name)) return;
      if (names.includes('web_search') === false && target.name === 'web_search' && tools.some((tool) => (tool as { type?: string }).type === 'web_search')) return;
      const choice = { type: target.kind, name: target.name, ...(target.namespace ? { namespace: target.namespace } : {}) };
      const forced = translateResponsesRequest({ ...request, tool_choice: choice as ResponsesRequest['tool_choice'] });
      const forcedName = (forced.tool_choice as { function: { name: string } }).function.name;
      expect(forcedName).toBe(toolContext.chatNameForResponse(target.name, target.namespace, target.kind));
    }), { seed: 0x5e02, numRuns: 400 });
  });

  it('tool_choice resolves only to the literal spelling or an unambiguous current-turn declaration of that kind', () => {
    // Selector rules fixed one by one in the #9715 series (eeb90cd18b5, 08ff93321ad, 57e923ba181,
    // 2a825a0beb8, fbaeeb81a86, f99c5136c68, 7c644b5b738, 7b59bc36bdc, e51542a36d5, cd6a3beccee,
    // a3912d27da8): a forced selector may stay literal (the provider then rejects an undeclared
    // name), but it may only be *rewritten* to a tool this turn declared, of the selector's kind,
    // that the spelling names unambiguously. Replayed groups and replayed custom calls never answer.
    const nameArb = fc.constantFrom('read', 'now', 'exec', 'a.b', 'clock__now');
    const nsArb = fc.constantFrom('clock', 'functions', 'mcp.x');
    const leafArb = fc.record({ type: fc.constantFrom('function', 'custom'), name: nameArb });
    const groupArb = fc.array(fc.oneof(
      leafArb,
      fc.record({ type: fc.constant('namespace'), name: nsArb, tools: fc.array(leafArb, { minLength: 1, maxLength: 3 }) }),
    ), { maxLength: 4 });
    const selectorArb = fc.record({
      type: fc.constantFrom('function' as const, 'custom' as const),
      name: nameArb,
      namespace: fc.option(fc.constantFrom('clock', 'functions', 'mcp.x', 'other'), { nil: undefined }),
    });
    const replayCallArb = fc.record({ name: nameArb, namespace: fc.option(nsArb, { nil: undefined }) });

    interface Decl { kind: 'function' | 'custom'; name: string; namespace?: string }
    const flatten = (group: Array<Record<string, unknown>>): Decl[] => group.flatMap((tool): Decl[] => {
      if (tool.type !== 'namespace') return [{ kind: tool.type as Decl['kind'], name: tool.name as string }];
      const namespace = tool.name === 'functions' ? undefined : tool.name as string;
      return (tool.tools as Array<{ type: Decl['kind']; name: string }>).map((leaf) => ({ kind: leaf.type, name: leaf.name, namespace }));
    });
    const spellings = (decl: Decl): string[] => (decl.namespace === undefined
      ? [decl.name]
      : [...(decl.name === 'exec' ? [] : [decl.name]), `${decl.namespace}.${decl.name}`, `${decl.namespace}__${decl.name}`]);

    fc.assert(fc.property(
      groupArb, fc.option(groupArb, { nil: undefined }), fc.option(groupArb, { nil: undefined }),
      fc.array(replayCallArb, { maxLength: 2 }), selectorArb,
      (topLevel, olderGroup, newestGroup, replayCalls, selector) => {
        const input: unknown[] = [];
        if (olderGroup) input.push({ type: 'additional_tools', role: 'developer', tools: olderGroup });
        input.push({ type: 'message', role: 'user', content: 'earlier' });
        replayCalls.forEach((call, index) => input.push(
          { type: 'custom_tool_call', call_id: `r${index}`, name: call.name, ...(call.namespace ? { namespace: call.namespace } : {}), input: '{}' },
          { type: 'custom_tool_call_output', call_id: `r${index}`, output: 'done' },
        ));
        if (newestGroup) input.push({ type: 'additional_tools', role: 'developer', tools: newestGroup });
        input.push({ type: 'message', role: 'user', content: 'now' });
        const currentGroup = newestGroup ?? olderGroup ?? [];
        const current = [...flatten(topLevel), ...flatten(currentGroup as Array<Record<string, unknown>>)];

        const { request, toolContext } = translateResponsesRequestWithContext(base({
          tools: topLevel as ResponsesRequest['tools'],
          input: input as ResponsesRequest['input'],
          tool_choice: { type: selector.type, name: selector.name, ...(selector.namespace ? { namespace: selector.namespace } : {}) } as ResponsesRequest['tool_choice'],
        }));
        if (!request.tools) return;
        const forced = (request.tool_choice as { function: { name: string } }).function.name;
        // The literal wire spelling an empty catalog would send (same clamp/hash as the bridge).
        const literal = ChatBridgeToolContext.fromRequest(base()).chatNameForResponse(
          selector.name,
          selector.namespace === 'functions' ? undefined : selector.namespace,
        );
        if (forced === literal) return;

        const sameKind = current.filter((decl) => decl.kind === selector.type);
        const chatNameOf = (decl: Decl): string => toolContext.chatNameForResponse(decl.name, decl.namespace, decl.kind);
        let allowed: Decl[];
        if (selector.namespace === 'functions') {
          allowed = sameKind.filter((decl) => decl.namespace === undefined && decl.name === selector.name);
        } else if (selector.namespace !== undefined) {
          allowed = sameKind.filter((decl) => decl.namespace === selector.namespace && decl.name === selector.name);
        } else {
          const bare = sameKind.filter((decl) => decl.namespace === undefined && decl.name === selector.name);
          const spelled = sameKind.filter((decl) => spellings(decl).includes(selector.name));
          const identities = new Set(spelled.map(chatNameOf));
          allowed = [...bare, ...(identities.size === 1 ? spelled : [])];
        }
        expect(allowed.map(chatNameOf)).toContain(forced);
      },
    ), { seed: 0x5e03, numRuns: 600 });
  });
});
