/**
 * handler 单测(不联网):mock global fetch,验证
 *   - prefs(effort / fast)→ 上游请求体的 reasoning.effort / service_tier 映射
 *   - 上游 SSE → Anthropic SSE 的端到端写回(经真实 ServerResponse)
 *   - count_tokens 本地估算、no-provider 400、buildHeaders 失败 502、未实现 wireProtocol fail-fast
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createResponsesHandler, type BridgeSessionPrefs, type ResponsesBridgeHandler } from '../handler.js';
import type { BridgeProviderConfig } from '../types.js';

function sse(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const l of lines) controller.enqueue(enc.encode(`data: ${l}\n\n`));
      controller.close();
    },
  });
}

const OK_SSE = [
  JSON.stringify({ type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } }),
  JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }),
  JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'hi' }),
  JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message' } }),
  JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } }),
];

/** 原样投递一段 SSE 文本(用于构造跨多行 data: 的事件)。 */
function rawStream(text: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(text));
      controller.close();
    },
  });
}

function providerConfig(overrides?: Partial<BridgeProviderConfig>): BridgeProviderConfig {
  return {
    prefix: 'chatgpt/',
    upstreamBase: 'https://upstream.example',
    fastServiceTier: 'priority',
    buildHeaders: async () => ({ authorization: 'Bearer t' }),
    ...overrides,
  };
}

/** 经真实 HTTP 往返调 handler(拿真 ServerResponse,断言写回字节)。 */
async function invoke(
  handler: ResponsesBridgeHandler,
  body: unknown,
  opts?: { url?: string; prefs?: BridgeSessionPrefs; onData?: (text: string, res: IncomingMessage) => void },
): Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }> {
  const server: Server = createServer((req, res) => {
    void handler.handle({
      parsedBody: body,
      ctx: { method: 'POST', url: opts?.url ?? '/v1/messages', headers: { 'x-claude-code-session-id': 's1' } },
      res,
      prefs: opts?.prefs,
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    // 用 node:http 直连 harness —— 全局 fetch 已被 stub 成 mock 上游,不能拿来打 harness。
    return await new Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, method: 'POST', path: '/' }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => {
          chunks.push(c);
          opts?.onData?.(Buffer.concat(chunks).toString('utf8'), res);
        });
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
          headers: res.headers,
        }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createResponsesHandler', () => {
  // #9469: translator-only tests cannot detect a later provider rewrite dropping
  // tool images. Capture the serialized upstream request after all normalization.
  it.each([
    { prefix: 'xai/', model: 'grok-4.7', upstreamBase: 'https://api.x.ai/v1' },
    { prefix: 'chatgpt/', model: 'gpt-5.5', upstreamBase: 'https://chatgpt.com/backend-api/codex' },
  ])('delivers Claude Code tool images to $prefix Responses', async ({ prefix, model, upstreamBase }) => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(sse(OK_SSE), { headers: { 'content-type': 'text/event-stream' } });
    }));
    const result = await invoke(createResponsesHandler({ providers: [providerConfig({ prefix, upstreamBase })] }), {
      model: prefix + model, stream: true, messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'read_image', name: 'Read', input: { file_path: '/fixture.png' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read_image', content: [
          { type: 'text', text: 'image loaded' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
        ] }] },
      ],
    });
    expect(result.status).toBe(200);
    expect(result.text).toContain('message_stop');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(upstreamBase + '/responses');
    expect(seen[0].body.input).toEqual([
      { type: 'function_call', call_id: 'read_image', name: 'Read', arguments: '{"file_path":"/fixture.png"}' },
      { type: 'function_call_output', call_id: 'read_image', output: [
        { type: 'input_text', text: 'image loaded' },
        { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
      ] },
    ]);
  });

  it.each(['max', 'ultra'])('honors declared %s capability without changing legacy providers', async (effort) => {
    const seen: Array<{ reasoning: { effort: string } }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)));
      return new Response(sse(OK_SSE), { headers: { 'content-type': 'text/event-stream' } });
    }));
    const capabilities = vi.fn((model: string) => model === 'gpt-6-astra'
      ? ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] : ['low', 'high', 'xhigh']);
    const handler = createResponsesHandler({ providers: [providerConfig({ supportedReasoningEfforts: capabilities })] });
    await invoke(handler, { model: 'chatgpt/gpt-6-astra', messages: [] }, { prefs: { reasoningEffort: effort } });
    await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [] }, { prefs: { reasoningEffort: effort } });
    expect(capabilities).toHaveBeenCalledWith('gpt-6-astra');
    expect(seen.map((body) => body.reasoning.effort)).toEqual([effort, 'xhigh']);
  });

  it('prefs.fast + effort → 上游请求体 service_tier / reasoning.effort;SSE 翻译写回', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(sse(OK_SSE), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const r = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true }, { prefs: { fast: true, reasoningEffort: 'xhigh' } });
    expect(r.status).toBe(200);
    expect(r.text).toContain('message_start');
    expect(r.text).toContain('"chatgpt/gpt-5.5"'); // message_start 回显带前缀 model(记账判据)
    expect(r.text).toContain('"service_tier":"priority"');
    expect(r.text).toContain('message_stop');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://upstream.example/responses');
    expect(seen[0].body.model).toBe('gpt-5.5');
    expect(seen[0].body.service_tier).toBe('priority');
    expect((seen[0].body.reasoning as Record<string, unknown>).effort).toBe('xhigh');

    // fast=false / provider 无 fastServiceTier → 不发 service_tier。
    seen.length = 0;
    const standard = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true }, { prefs: { fast: false } });
    expect(seen[0].body.service_tier).toBeUndefined();
    expect(standard.text).toContain('"service_tier":"default"');
  });

  it.each([true, false])('Fast model mapping changes wire model only, preserves billing identity (stream=%s)', async stream => {
    const seen: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)));
      return new Response(sse(OK_SSE), { headers: { 'content-type': 'text/event-stream' } });
    }));
    const handler = createResponsesHandler({ providers: [providerConfig({ prefix: 'xai/',
      fastModel: model => model === 'grok-4.7' ? 'grok-4.7-build-fast' : undefined,
    })] });
    const result = await invoke(handler, { model: 'xai/grok-4.7', messages: [], stream }, { prefs: { fast: true } });
    expect(seen[0].model).toBe('grok-4.7-build-fast');
    expect(seen[0].service_tier).toBeUndefined();
    expect(result.text).toContain('"model":"xai/grok-4.7"');
    expect(result.text).toContain('"service_tier":"priority"');
    await invoke(handler, { model: 'xai/grok-4.7', messages: [], stream }, { prefs: { fast: false } });
    expect(seen[1].model).toBe('grok-4.7');
    expect(seen[1].service_tier).toBeUndefined();
  });

  it('provider.strictFunctionTools 是生产控制面:启用 provider 逐工具 strict,未启用 provider 全 false', async () => {
    const seen: Array<{ body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      seen.push({ body: JSON.parse(String(init.body)) });
      return new Response(sse(OK_SSE), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    const handler = createResponsesHandler({
      providers: [
        providerConfig(), // chatgpt/:未声明 strictFunctionTools → 默认全 false
        providerConfig({ prefix: 'xai/', strictFunctionTools: () => true }),
      ],
    });
    const tools = [
      {
        name: 'Conforming',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      },
      {
        // Edit 真实形态:optional replace_all → 即使 provider 启用也回落 strict:false
        name: 'Edit',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' }, replace_all: { type: 'boolean' } },
          required: ['file_path'],
          additionalProperties: false,
        },
      },
    ];

    await invoke(handler, { model: 'xai/grok-4.6', messages: [], stream: true, tools });
    await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true, tools });

    expect(seen).toHaveLength(2);
    const strictOf = (body: Record<string, unknown>): Array<boolean | undefined> =>
      (body.tools as Array<{ strict?: boolean }>).map((t) => t.strict);
    // xai/:合规工具 strict:true,不合规工具回落 false
    expect(strictOf(seen[0].body)).toEqual([true, false]);
    // chatgpt/:provider 未启用 → 全 false
    expect(strictOf(seen[1].body)).toEqual([false, false]);
  });

  it('上游 200 但整流零事件(非 SSE 正文)→ 合成带正文前缀的 error 事件而非空 200,并留 warn(#941)', async () => {
    const warns: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"error":{"message":"prompt too large for context window"}}'));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    const handler = createResponsesHandler({
      providers: [providerConfig()],
      logger: { warn: (msg) => warns.push(msg) },
    });
    const r = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true });
    expect(r.status).toBe(200);
    expect(r.text).toContain('event: error');
    expect(r.text).toContain('no translatable SSE events');
    // 上游正文前缀进错误信息:真实错误不再被空 200 掩盖。
    expect(r.text).toContain('prompt too large for context window');
    expect(warns).toContain('upstream 2xx with non-SSE content-type');
    expect(warns).toContain('upstream stream yielded no translatable events');
  });

  it('content-type 判定大小写不敏感:Text/Event-Stream 不触发 non-SSE warn', async () => {
    const warns: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse(OK_SSE), {
      status: 200,
      headers: { 'content-type': 'Text/Event-Stream; charset=utf-8' },
    })));
    const handler = createResponsesHandler({
      providers: [providerConfig()],
      logger: { warn: (msg) => warns.push(msg) },
    });
    const r = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true });
    expect(r.text).toContain('message_stop');
    expect(warns).not.toContain('upstream 2xx with non-SSE content-type');
  });

  it('已写出部分事件后断流 → error 事件收尾,不补 message_stop 伪装正常完成(#941 review)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      (() => {
        // pull 式逐块投递:start 里 enqueue 后立即 error 会按 Streams 规范丢弃整个
        // 未读队列,前面的块根本到不了 handler。
        let step = 0;
        return new ReadableStream<Uint8Array>({
          pull(c) {
            if (step < 3) {
              c.enqueue(new TextEncoder().encode(`data: ${OK_SSE[step]}\n\n`));
              step += 1;
            } else {
              c.error(new Error('socket reset'));
            }
          },
        });
      })(),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )));
    const handler = createResponsesHandler({ providers: [providerConfig()] });
    const r = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true });
    expect(r.text).toContain('message_start');
    expect(r.text).toContain('upstream stream error: socket reset');
    // 截断响应必须以 error 事件收尾,不能以 message_stop 伪装正常完成。
    expect(r.text).not.toContain('message_stop');
  });

  it('上游流内 OpenAI 风格 error 帧 → 透传为 Anthropic error 事件,不合成零事件错误(#941)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      sse([JSON.stringify({ error: { message: 'boom', code: 'server_error' } })]),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )));
    const handler = createResponsesHandler({ providers: [providerConfig()] });
    const r = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true });
    expect(r.status).toBe(200);
    expect(r.text).toContain('[server_error] boom');
    expect(r.text).not.toContain('no translatable SSE events');
  });

  it('wire model 带 [1m] 后缀 → 上游 model 剥后缀(目录 1M 模型经 toSdkModelString 会带)', async () => {
    const seen: Array<{ body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      seen.push({ body: JSON.parse(String(init.body)) });
      return new Response(sse(OK_SSE), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    const handler = createResponsesHandler({ providers: [providerConfig({ prefix: 'xai/' })] });

    const r = await invoke(handler, { model: 'xai/grok-4.3[1m]', messages: [], stream: true });
    expect(r.status).toBe(200);
    expect(seen[0].body.model).toBe('grok-4.3');
  });

  it('provider.serverSideTools 按去前缀 model 决定,并随请求下发给上游', async () => {
    const seen: Array<{ body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      seen.push({ body: JSON.parse(String(init.body)) });
      return new Response(sse(OK_SSE), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    const askedModels: string[] = [];
    const handler = createResponsesHandler({
      providers: [providerConfig({
        prefix: 'xai/',
        serverSideTools: (model) => {
          askedModels.push(model);
          return model.startsWith('grok-code') ? [] : [{ type: 'x_search' }];
        },
      })],
    });

    await invoke(handler, { model: 'xai/grok-4.5', messages: [], stream: true });
    expect(seen[0].body.tools).toEqual([{ type: 'x_search' }]);
    // 门控拿到的是剥掉前缀与 [1m] 后缀的真实 model id。
    expect(askedModels).toEqual(['grok-4.5']);

    // 编码模型:门控返回空 → 完全不发 tools。
    seen.length = 0;
    await invoke(handler, { model: 'xai/grok-code-fast', messages: [], stream: true });
    expect(seen[0].body.tools).toBeUndefined();
  });

  it('stream:false → 上游仍恒 stream:true + SSE Accept,下游返回完整 Anthropic Message JSON', async () => {
    const seen: Array<{ body: Record<string, unknown>; accept: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      seen.push({
        body: JSON.parse(String(init.body)),
        accept: new Headers(init.headers).get('accept') ?? '',
      });
      return new Response(JSON.stringify({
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
        usage: { input_tokens: 4, output_tokens: 2 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const result = await invoke(handler, {
      model: 'chatgpt/gpt-5.6-sol',
      messages: [],
      stream: false,
    });

    expect(result.status).toBe(200);
    expect(String(result.headers['content-type'])).toContain('application/json');
    const message = JSON.parse(result.text) as Record<string, unknown>;
    expect(message).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'chatgpt/gpt-5.6-sol',
      stop_reason: 'tool_use',
      usage: { input_tokens: 4, output_tokens: 2 },
    });
    expect(message.content).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'pwd' } },
    ]);
    // 上游恒流式:codex 对 stream:false 返 400 `{"detail":"Stream must be set to true"}`,
    // 非流式只体现在**下游**表示上。本用例同时覆盖上游直接给 Responses JSON 的兼容路径。
    expect(seen[0]).toMatchObject({ body: { stream: true }, accept: 'text/event-stream' });
  });

  it('省略 stream 字段(cc 非流式 fallback 的真实形态)→ 返回 Message JSON,不回 SSE', async () => {
    // Claude Code 的非流式 fallback 走 SDK 的 messages.create(),请求体**没有 stream 字段**
    // (随包 cc 二进制实测)。按 `stream !== false` 判会把它误当流式、回 SSE,CLI 随即报
    // "empty or malformed response (HTTP 200)" —— 正是用户截图那条。
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse(OK_SSE), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [] });

    expect(result.status).toBe(200);
    expect(String(result.headers['content-type'])).toContain('application/json');
    expect(result.text).not.toContain('event: ');
    expect(JSON.parse(result.text)).toMatchObject({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      stop_reason: 'end_turn',
    });
  });

  it('stream:false 上游返回 SSE(真实形态)→ bridge 缓冲后返回 Anthropic Message JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse(OK_SSE), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const result = await invoke(handler, {
      model: 'chatgpt/gpt-5.5',
      messages: [],
      stream: false,
    });

    expect(result.status).toBe(200);
    expect(String(result.headers['content-type'])).toContain('application/json');
    expect(JSON.parse(result.text)).toMatchObject({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      stop_reason: 'end_turn',
    });
  });

  it.each([false, undefined])('缺少 Content-Type 的 SSE 在非流式 fallback 中仍收集完整 Message (stream=%s)', async stream => {
    const fetchMock = vi.fn(async () => new Response(sse(OK_SSE), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], ...(stream === undefined ? {} : { stream }) });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(200);
    expect(JSON.parse(result.text)).toMatchObject({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });

  it('缺少 Content-Type 的 Responses JSON 不被误认作 SSE', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rawStream(JSON.stringify({
      id: 'resp_1',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'json' }] }],
      usage: { input_tokens: 2, output_tokens: 1 },
    })), { status: 200 })));
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: false });

    expect(result.status).toBe(200);
    expect(JSON.parse(result.text)).toMatchObject({ content: [{ type: 'text', text: 'json' }] });
  });

  it.each([true, false, undefined])('多行 data: 按事件合并（stream=%s）', async (stream) => {
    // SSE 规范允许同一事件由多条 data: 行组成(以 \n 拼接)。逐行独立 JSON.parse 会在
    // 第一段就抛错,把一个合法响应变成 502。
    const body = [
      'event: response.created',
      'data: {"type":"response.created",',
      'data:  "response":{"id":"r","model":"gpt-5.5"}}',
      '',
      'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}',
      '',
      'data: {"type":"response.output_text.delta","output_index":0,',
      'data:  "delta":"hi"}',
      '',
      'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message"}}',
      '',
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1,"output_tokens":1}}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rawStream(body), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream });

    expect(result.status).toBe(200);
    if (stream) {
      expect(result.headers['content-type']).toContain('text/event-stream');
      expect(result.text).toContain('"text":"hi"');
      expect(result.text.match(/event: message_stop/g)).toHaveLength(1);
      expect(result.text).not.toContain('event: error');
      return;
    }
    expect(JSON.parse(result.text)).toMatchObject({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      stop_reason: 'end_turn',
    });
  });

  it('streams multiline events before EOF across byte, UTF-8 and CRLF boundaries', async () => {
    const encoder = new TextEncoder();
    const frame = (json: string) => `: keepalive\r\nevent: response\r\ndata: ${json.replace(',"', ',\r\ndata: "')}\r\n\r\n`;
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { upstream = controller; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      headers: { 'content-type': 'text/event-stream' },
    })));
    // A byte per chunk splits JSON, CRLF and the multibyte text at every boundary.
    for (const byte of encoder.encode(OK_SSE.slice(0, 3).map(event => frame(event.replace('hi', '你好🌿'))).join(''))) {
      upstream.enqueue(Uint8Array.of(byte));
    }
    let sawDeltaBeforeEof = false;
    const result = await invoke(createResponsesHandler({ providers: [providerConfig()] }), {
      model: 'chatgpt/gpt-5.5', messages: [], stream: true,
    }, { onData(text) {
      if (sawDeltaBeforeEof || !text.includes('你好🌿')) return;
      sawDeltaBeforeEof = true;
      upstream.enqueue(encoder.encode(OK_SSE.slice(3).map(frame).join('') + 'data: [DONE]\r\n\r\n'));
      upstream.close();
    } });
    expect(sawDeltaBeforeEof).toBe(true);
    expect(result.text).toContain('"text":"你好🌿"');
    expect(result.text.match(/event: message_stop/g)).toHaveLength(1);
    expect(result.text).not.toContain('event: error');
  });

  it('aborts the upstream when the client disconnects during a multiline event', async () => {
    const encoder = new TextEncoder();
    let signal: AbortSignal | undefined;
    const warn = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      signal = init.signal!;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(encoder.encode(`data: ${OK_SSE[0]}\n\ndata: {"type":\n`));
        signal!.addEventListener('abort', () => controller.error(new Error('cancelled upstream read')), { once: true });
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }));
    let received = '';
    await expect(invoke(createResponsesHandler({ providers: [providerConfig()], logger: { warn } }), {
      model: 'chatgpt/gpt-5.5', messages: [], stream: true,
    }, { onData(text, res) {
      received = text;
      res.destroy(new Error('client cancelled'));
    } })).rejects.toThrow('client cancelled');
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(received).toContain('message_start');
    expect(received).not.toContain('message_stop');
    expect(received).not.toContain('event: error');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([true, false])('cancels an oversized unfinished SSE event (multiline=%s)', async (multiline) => {
    const encoder = new TextEncoder();
    const cancel = vi.fn();
    const chunk = encoder.encode((multiline ? 'data: ' : '') + 'x'.repeat(1024 * 1024) + (multiline ? '\n' : ''));
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(pulls++ === 0 ? encoder.encode(`data: ${OK_SSE[0]}\n\n`) : chunk);
      },
      cancel,
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })));
    const result = await invoke(createResponsesHandler({ providers: [providerConfig()] }), {
      model: 'chatgpt/gpt-5.5', messages: [], stream: true,
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(pulls).toBeLessThanOrEqual(19);
    expect(result.text).toContain('upstream SSE event exceeds');
    expect(result.text).toContain('event: error');
    expect(result.text).not.toContain('message_stop');
  });

  it('resets the event limit at each blank line, including within one large chunk', async () => {
    // More than the per-event limit overall; each complete event is below it.
    const padding = ': ' + 'x'.repeat(9 * 1024 * 1024) + '\n';
    const body = OK_SSE.map(event => `${padding}data: ${event}\n\n`).join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rawStream(body), {
      headers: { 'content-type': 'text/event-stream' },
    })));
    const result = await invoke(createResponsesHandler({ providers: [providerConfig()] }), {
      model: 'chatgpt/gpt-5.5', messages: [], stream: true,
    });
    expect(result.text).toContain('"text":"hi"');
    expect(result.text).toContain('message_stop');
    expect(result.text).not.toContain('event: error');
  });

  it('does not dispatch an unterminated terminal event at EOF', async () => {
    const body = OK_SSE.slice(0, 3).map(json => `data: ${json}\n\n`).join('')
      + `data: ${OK_SSE[4]}\n`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rawStream(body), {
      headers: { 'content-type': 'text/event-stream' },
    })));
    const result = await invoke(createResponsesHandler({ providers: [providerConfig()] }), {
      model: 'chatgpt/gpt-5.5', messages: [], stream: true,
    });
    expect(result.text).toContain('stream_truncated');
    expect(result.text).not.toContain('message_stop');
  });

  it('translates multiline tool arguments without joining adjacent events', async () => {
    const events = [
      JSON.parse(OK_SSE[0]),
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc', call_id: 'call', name: 'Read' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":' },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"a.txt"}' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
      JSON.parse(OK_SSE[4]),
    ];
    const body = events.map(event => 'data: ' + JSON.stringify(event, null, 2).split('\n').join('\ndata: ') + '\n\n').join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rawStream(body), {
      headers: { 'content-type': 'text/event-stream' },
    })));
    const result = await invoke(createResponsesHandler({ providers: [providerConfig()] }), {
      model: 'chatgpt/gpt-5.5', messages: [], stream: true,
    });
    const output = result.text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
    expect(output.find(event => event.type === 'content_block_start')?.content_block).toMatchObject({ type: 'tool_use', name: 'Read' });
    expect(output.filter(event => event.delta?.type === 'input_json_delta').map(event => event.delta.partial_json).join('')).toBe('{"path":"a.txt"}');
    expect(result.text.match(/event: message_stop/g)).toHaveLength(1);
    expect(result.text).not.toContain('event: error');
  });

  it('stream:false 上游返回流内错误 / 无内容 → 502 带上游原因,不回空 message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      id: 'resp_1',
      status: 'failed',
      error: { code: 'context_length_exceeded', message: 'prompt too large' },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const failed = createResponsesHandler({ providers: [providerConfig()] });
    const failedResult = await invoke(failed, { model: 'chatgpt/gpt-5.5', messages: [], stream: false });
    expect(failedResult.status).toBe(502);
    expect(failedResult.text).toContain('[context_length_exceeded] prompt too large');

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      id: 'resp_2',
      status: 'completed',
      output: [],
      usage: { input_tokens: 1, output_tokens: 0 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const empty = createResponsesHandler({ providers: [providerConfig()] });
    const emptyResult = await invoke(empty, { model: 'chatgpt/gpt-5.5', messages: [], stream: false });
    expect(emptyResult.status).toBe(502);
    expect(emptyResult.text).toContain('no content blocks');
  });

  it('上游 HTTP 200 无 body → 返回 502,不保留伪成功状态', async () => {
    const onUpstreamError = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
    const handler = createResponsesHandler({
      providers: [providerConfig({ onUpstreamError })],
    });

    const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [] });

    expect(result.status).toBe(502);
    expect(result.text).toContain('successful response without a body');
    expect(onUpstreamError).not.toHaveBeenCalled();
  });

  it('上游 SSE clean EOF 且未完成 → error 事件收尾,不补 message_stop', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse(OK_SSE.slice(0, 3)), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true });

    expect(result.status).toBe(200);
    expect(result.text).toContain('stream_truncated');
    expect(result.text).toContain('event: error');
    expect(result.text).not.toContain('message_stop');
  });

  it('count_tokens 本地估算;无匹配 provider → 400;buildHeaders 抛错 → 502', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('should not fetch'); }));
    const handler = createResponsesHandler({ providers: [providerConfig()] });

    const count = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'abcd'.repeat(100) }] }, { url: '/v1/messages/count_tokens' });
    expect(count.status).toBe(200);
    expect(JSON.parse(count.text).input_tokens).toBeGreaterThan(50);

    const nope = await invoke(handler, { model: 'xai/grok-4.3', messages: [] });
    expect(nope.status).toBe(400);
    expect(nope.text).toContain('no bridge provider');

    const authFail = createResponsesHandler({
      providers: [providerConfig({ buildHeaders: async () => { throw new Error('no token'); } })],
    });
    const r = await invoke(authFail, { model: 'chatgpt/gpt-5.5', messages: [] });
    expect(r.status).toBe(502);
    expect(r.text).toContain('authentication_error');
  });

  it('buildHeaders 抛 owner-boundary pending → 503,不是 authentication_error,也不 fetch', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('should not fetch'); });
    vi.stubGlobal('fetch', fetchMock);
    const pending = Object.assign(
      new Error('App session is switching; retry after the owner boundary settles.'),
      { name: 'OwnerBoundaryPendingError', code: 'owner_boundary_pending' },
    );
    const handler = createResponsesHandler({
      providers: [providerConfig({ buildHeaders: async () => { throw pending; } })],
    });
    const r = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [] });
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('1');
    expect(JSON.parse(r.text)).toMatchObject({
      type: 'error',
      error: { type: 'owner_boundary_pending', code: 'owner_boundary_pending' },
    });
    expect(r.text).not.toContain('authentication_error');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('xAI buildHeaders 抛同一条 pending 错误同样 503', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('should not fetch'); });
    vi.stubGlobal('fetch', fetchMock);
    const pending = new Error('App session is switching; retry after the owner boundary settles.');
    pending.name = 'OwnerBoundaryPendingError';
    const handler = createResponsesHandler({
      providers: [providerConfig({
        prefix: 'xai/',
        buildHeaders: async () => { throw pending; },
      })],
    });
    const r = await invoke(handler, { model: 'xai/grok-4.6', messages: [] });
    expect(r.status).toBe(503);
    expect(JSON.parse(r.text).error.code).toBe('owner_boundary_pending');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('上游非 2xx → 先等待 provider 收口错误状态,再透传原始响应', async () => {
    const callbackFinished = vi.fn();
    const onUpstreamError = vi.fn(async () => {
      await Promise.resolve();
      callbackFinished();
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('{"error":{"code":"token_invalidated"}}', { status: 401 }),
      ),
    );
    const handler = createResponsesHandler({
      providers: [providerConfig({ onUpstreamError })],
    });

    const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [] });

    expect(result.status).toBe(401);
    expect(result.text).toContain('token_invalidated');
    expect(callbackFinished).toHaveBeenCalledOnce();
    expect(onUpstreamError).toHaveBeenCalledWith({
      status: 401,
      body: '{"error":{"code":"token_invalidated"}}',
      requestHeaders: { authorization: 'Bearer t' },
    });

    const callbackFailure = createResponsesHandler({
      providers: [
        providerConfig({
          onUpstreamError: async () => {
            throw new Error('cleanup failed');
          },
        }),
      ],
    });
    const preserved = await invoke(callbackFailure, {
      model: 'chatgpt/gpt-5.5',
      messages: [],
    });
    expect(preserved.status).toBe(401);
    expect(preserved.text).toContain('token_invalidated');
  });

  it('注册未实现的 wireProtocol → 装配即抛(fail-fast)', () => {
    expect(() => createResponsesHandler({
      providers: [providerConfig({ wireProtocol: 'openai-chat' as never })],
    })).toThrow(/wireProtocol/);
  });
});

/*
 * 测试价值（properties from fix history）
 * - 生产入口与可观察结果：createResponsesHandler().handle（真实 ServerResponse 写回给 Claude Code 的
 *   Anthropic SSE / 非流式 Message JSON）。
 * - Bug依据：1ed8ec57fe9（同一事件的多条 data: 行未拼接，合法响应被当坏帧）、ff385ab4aa6（缺
 *   Content-Type 的 SSE 在非流式 fallback 中不被识别）、461d7205129 / c7291e9c7ab（非流式 fallback
 *   返回空 200）、89473f62587（上游流内错误被吞成空 200 SSE）。
 * - 现有覆盖缺口：上方用例各用一种固定的分帧／切分；没有把「多行 data、CRLF、event/注释行、
 *   任意字节切分（含 UTF-8 中间）、有无 Content-Type、流式／非流式、正常／失败／截断」组合起来。
 * - 最小失败输入：回退 1ed8ec57fe9 → 单个跨两行 data: 的 output_text.delta 事件，文本丢失。
 * - tier：unit（loopback listen(0) + stub fetch，与本文件其它用例相同）。实测耗时：property 部分约 1s。
 */
describe('properties from fix history', () => {
  const ending = fc.constantFrom('completed' as const, 'failed' as const, 'truncated' as const);
  it('any SSE framing and byte chunking yields exactly the upstream text, and failures never end as success', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.string({ unit: 'grapheme', maxLength: 6 }), { minLength: 1, maxLength: 4 }),
      fc.record({
        newline: fc.constantFrom('\n', '\r\n'),
        multiline: fc.boolean(),
        eventLines: fc.boolean(),
        comments: fc.boolean(),
        contentType: fc.boolean(),
        stream: fc.boolean(),
      }),
      ending,
      fc.array(fc.nat(), { maxLength: 8 }),
      async (deltas, format, end, cuts) => {
        const nl = format.newline;
        const events: Array<Record<string, unknown>> = [
          { type: 'response.created', response: { id: 'r', model: 'gpt-5.5' } },
          { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
          ...deltas.map((delta) => ({ type: 'response.output_text.delta', output_index: 0, delta })),
          { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
        ];
        if (end === 'completed') events.push({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } });
        if (end === 'failed') events.push({ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'boom' } } });
        const body = events.map((event) => {
          // Pretty-printing puts one JSON value over several data: lines (legal SSE).
          const json = format.multiline ? JSON.stringify(event, null, 1) : JSON.stringify(event);
          return (format.comments ? `: ping${nl}` : '')
            + (format.eventLines ? `event: ${String(event.type)}${nl}` : '')
            + json.split('\n').map((line) => `data: ${line}`).join(nl) + nl + nl;
        }).join('') + (end === 'completed' ? `data: [DONE]${nl}${nl}` : '');
        const bytes = new TextEncoder().encode(body);
        const offsets = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].sort((a, b) => a - b);
        const pieces = [0, ...offsets].map((start, index, all) => bytes.subarray(start, all[index + 1] ?? bytes.length));
        vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            for (const piece of pieces) controller.enqueue(piece);
            controller.close();
          },
        }), { status: 200, headers: format.contentType ? { 'content-type': 'text/event-stream' } : {} })));
        const handler = createResponsesHandler({ providers: [providerConfig()] });
        const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], ...(format.stream ? { stream: true } : {}) });
        const text = deltas.join('');

        if (!format.stream) {
          if (end !== 'completed') {
            expect(result.status).not.toBe(200);
            return;
          }
          expect(result.status).toBe(200);
          const message = JSON.parse(result.text) as { content: Array<{ type: string; text?: string }> };
          expect(message.content.filter((block) => block.type === 'text').map((block) => block.text).join('')).toBe(text);
          return;
        }
        expect(result.status).toBe(200);
        const downstream = result.text.split('\n\n').filter(Boolean).map((frame) => ({
          event: /^event: (.*)$/m.exec(frame)?.[1],
          data: JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] ?? 'null') as Record<string, unknown> | null,
        }));
        const streamed = downstream
          .filter((frame) => frame.event === 'content_block_delta')
          .map((frame) => (frame.data?.delta as { text?: string } | undefined)?.text ?? '')
          .join('');
        expect(streamed).toBe(text);
        const stops = downstream.filter((frame) => frame.event === 'message_stop').length;
        const errors = downstream.filter((frame) => frame.event === 'error').length;
        if (end === 'completed') {
          expect([stops, errors]).toEqual([1, 0]);
        } else {
          expect(errors).toBe(1);
          expect(stops).toBe(0);
        }
      },
    ), { seed: 0x5e06, numRuns: 80 });
  });
});
