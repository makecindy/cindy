import { EventEmitter } from 'node:events';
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

  it('never sends a saved Codex persistent preference as a Claude bridge reasoning effort', async () => {
    const efforts: string[] = [];
    const handler = createResponsesHandler({
      providers: [providerConfig({
        upstreamBase: 'https://chatgpt.com/backend-api/codex',
        supportedReasoningEfforts: () => ['high', 'xhigh', 'max', 'ultra', 'persistent'],
      })],
      fetchImpl: async (_url, init) => {
        efforts.push(JSON.parse(String(init?.body)).reasoning.effort);
        return new Response(sse(OK_SSE), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    await invoke(handler, { model: 'chatgpt/gpt-6.3-astra', messages: [] }, { prefs: { reasoningEffort: 'persistent' } });
    expect(efforts).toEqual(['max']);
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
    expect(r.text).toContain('"chatgpt/gpt-5.5"');
    expect(r.text).toContain('"service_tier":"priority"');
    expect(r.text).toContain('message_stop');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://upstream.example/responses');
    expect(seen[0].body.model).toBe('gpt-5.5');
    expect(seen[0].body.service_tier).toBe('priority');
    expect((seen[0].body.reasoning as Record<string, unknown>).effort).toBe('xhigh');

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
        providerConfig(),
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
    expect(strictOf(seen[0].body)).toEqual([true, false]);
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
    expect(askedModels).toEqual(['grok-4.5']);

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
    expect(seen[0]).toMatchObject({ body: { stream: true }, accept: 'text/event-stream' });
  });

  it('省略 stream 字段(cc 非流式 fallback 的真实形态)→ 返回 Message JSON,不回 SSE', async () => {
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

  it.each([
    [false, '\n', '', false], [false, '\n', '\n', false], [false, '\n', '\r', false],
    [undefined, '\r\n', '\r\n', false], [false, '\n', '\n\n', true],
    [false, '\n', '\r\r', true], [false, '\n', '\n\r', true],
    [undefined, '\r\n', '\r\n\r', true], [false, '\n', '\r\r\n', true],
    [undefined, '\r\n', '\r\n\r\n', true], [false, '\r', '\r\r', true],
  ] as const)('requires a true SSE blank line before returning a buffered message (%j, %j, %j)', async (stream, eol, ending, complete) => {
    const prefix = OK_SSE.slice(0, -1).map(event => `data: ${event}${eol}${eol}`).join('');
    const terminal = `data: ${OK_SSE.at(-1)}`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(rawStream(prefix + terminal + ending), {
      headers: { 'content-type': 'text/event-stream' },
    })));
    const result = await invoke(createResponsesHandler({ providers: [providerConfig()] }), {
      model: 'chatgpt/gpt-5.5', messages: [], stream,
    });
    if (complete) {
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text)).toMatchObject({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' });
    } else {
      expect(result.status).toBe(502);
      expect(result.text).toContain('stream_truncated');
    }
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

  it('detaches the response close listener after streaming, non-2xx, and network failures', async () => {
    class InspectableResponse extends EventEmitter {
      status = 0;
      chunks: string[] = [];
      ended = false;
      writeHead(status: number): this { this.status = status; return this; }
      write(chunk: string): boolean { this.chunks.push(chunk); return true; }
      end(chunk?: string): this { if (chunk) this.chunks.push(String(chunk)); this.ended = true; return this; }
    }

    const okBody = sse(OK_SSE);
    const failingBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.created', response: { id: 'r_err', model: 'gpt-5.5' } })}\n\n`));
        controller.error(new Error('mid-stream reset'));
      },
    });
    const scenarios: Array<{ fetchImpl: typeof fetch; expectedStatus: number; body?: ReadableStream<Uint8Array> }> = [
      {
        fetchImpl: vi.fn(async () => new Response(okBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch,
        expectedStatus: 200,
        body: okBody,
      },
      {
        fetchImpl: vi.fn(async () => new Response(failingBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch,
        expectedStatus: 200,
        body: failingBody,
      },
      {
        fetchImpl: vi.fn(async () => new Response('rate limited', { status: 429 })) as typeof fetch,
        expectedStatus: 429,
      },
      {
        fetchImpl: vi.fn(async () => { throw new Error('socket hang up'); }) as typeof fetch,
        expectedStatus: 502,
      },
    ];

    for (const scenario of scenarios) {
      const handler = createResponsesHandler({
        providers: [providerConfig()],
        fetchImpl: scenario.fetchImpl,
      });
      const res = new InspectableResponse();
      await handler.handle({
        parsedBody: { model: 'chatgpt/gpt-5.5', messages: [], stream: true },
        ctx: { method: 'POST', url: '/v1/messages', headers: {} },
        res: res as never,
      });
      expect(res.status).toBe(scenario.expectedStatus);
      expect(res.listenerCount('close')).toBe(0);
      if (scenario.body) {
        expect(scenario.body.locked).toBe(false);
      }
    }
  });

  it('assembles a large single-line SSE event split across many small chunks without newlines', async () => {
    const bigText = 'z'.repeat(64 * 1024);
    const wire = [
      `data: ${JSON.stringify({ type: 'response.created', response: { id: 'r_big', model: 'gpt-5.5' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: bigText })}\r\n\r\n`,
      `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
    ].join('');
    const bytes = new TextEncoder().encode(wire);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let off = 0; off < bytes.length; off += 512) {
          controller.enqueue(bytes.subarray(off, Math.min(off + 512, bytes.length)));
        }
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })));

    const handler = createResponsesHandler({ providers: [providerConfig()] });
    const result = await invoke(handler, { model: 'chatgpt/gpt-5.5', messages: [], stream: true });
    expect(result.status).toBe(200);
    expect(result.text).toContain(bigText);
    expect(result.text).toContain('event: message_stop');
  });

  it('converts premature zero-progress max_output_tokens truncation into an error instead of stop_reason max_tokens', async () => {
    const prematureSse = [
      JSON.stringify({ type: 'response.created', response: { id: 'r_premature', model: 'deepseek-v4.1-flash-1214' } }),
      JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', summary: [] } }),
      JSON.stringify({ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'We' }),
      JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'We' }] } }),
      JSON.stringify({
        type: 'response.incomplete',
        response: {
          id: 'r_premature',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          usage: { input_tokens: 640000, output_tokens: 1 },
        },
      }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse(prematureSse), { headers: { 'content-type': 'text/event-stream' } })));
    const handler = createResponsesHandler({ providers: [providerConfig({ maxOutputTokensSupported: true })] });

    const streamed = await invoke(handler, {
      model: 'chatgpt/deepseek-v4.1-flash-1214',
      max_tokens: 128000,
      messages: [{ role: 'user', content: 'continue' }],
      stream: true,
    });
    expect(streamed.status).toBe(200);
    expect(streamed.text).toContain('event: error');
    expect(streamed.text).toContain('stopped prematurely with max_tokens');
    expect(streamed.text).not.toContain('"stop_reason":"max_tokens"');
    expect(streamed.text).not.toContain('event: message_stop');

    const nonStreamed = await invoke(handler, {
      model: 'chatgpt/deepseek-v4.1-flash-1214',
      max_tokens: 128000,
      messages: [{ role: 'user', content: 'continue' }],
      stream: false,
    });
    expect(nonStreamed.status).toBe(502);
    expect(nonStreamed.text).toContain('stopped prematurely with max_tokens');
  });

  it('preserves stop_reason max_tokens for real thinking-budget truncation such as 4096 tokens', async () => {
    const budgetTruncatedSse = [
      JSON.stringify({ type: 'response.created', response: { id: 'r_budget', model: 'deepseek-v4.1-flash-1214' } }),
      JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', summary: [] } }),
      JSON.stringify({ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Analyzing '.repeat(40) }),
      JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Analyzing '.repeat(40) }] } }),
      JSON.stringify({
        type: 'response.incomplete',
        response: {
          id: 'r_budget',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          usage: { input_tokens: 640000, output_tokens: 4096 },
        },
      }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse(budgetTruncatedSse), { headers: { 'content-type': 'text/event-stream' } })));
    const handler = createResponsesHandler({ providers: [providerConfig({ maxOutputTokensSupported: true })] });

    const streamed = await invoke(handler, {
      model: 'chatgpt/deepseek-v4.1-flash-1214',
      max_tokens: 128000,
      messages: [{ role: 'user', content: 'continue' }],
      stream: true,
    });
    expect(streamed.status).toBe(200);
    expect(streamed.text).toContain('"stop_reason":"max_tokens"');
    expect(streamed.text).toContain('event: message_stop');
    expect(streamed.text).not.toContain('event: error');
  });

  it('preserves stop_reason max_tokens when the caller explicitly requested a tiny max_tokens budget', async () => {
    const tinyBudgetSse = [
      JSON.stringify({ type: 'response.created', response: { id: 'r_tiny', model: 'deepseek-v4.1-flash-1214' } }),
      JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', summary: [] } }),
      JSON.stringify({ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Thinking' }),
      JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Thinking' }] } }),
      JSON.stringify({
        type: 'response.incomplete',
        response: {
          id: 'r_tiny',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          usage: { input_tokens: 100, output_tokens: 16 },
        },
      }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(sse(tinyBudgetSse), { headers: { 'content-type': 'text/event-stream' } })));
    const handler = createResponsesHandler({ providers: [providerConfig({ maxOutputTokensSupported: true })] });

    const streamed = await invoke(handler, {
      model: 'chatgpt/deepseek-v4.1-flash-1214',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'ping' }],
      stream: true,
    });
    expect(streamed.status).toBe(200);
    expect(streamed.text).toContain('"stop_reason":"max_tokens"');
    expect(streamed.text).toContain('event: message_stop');
    expect(streamed.text).not.toContain('event: error');
  });
});
