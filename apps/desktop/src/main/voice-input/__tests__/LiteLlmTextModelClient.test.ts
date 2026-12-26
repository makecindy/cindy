import { afterEach, describe, expect, it, vi } from 'vitest';
const accounting = vi.hoisted(() => ({ record: vi.fn(async () => {}), close: vi.fn() }));
vi.mock('../../usage/auxiliaryUsage.js', () => ({
  createAuxiliaryUsageRecorder: () => Object.assign(accounting.record, { close: accounting.close }),
}));

const undiciFetchMock = vi.fn();
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    fetch: (...args: unknown[]) => undiciFetchMock(...args),
  };
});

const reportKeyRejectedMock = vi.hoisted(() => vi.fn());
vi.mock('../../model-access/gatewayKeyRejection.js', () => ({
  reportCindyGatewayKeyRejected: reportKeyRejectedMock,
}));

import { LiteLlmTextModelClient } from '../LiteLlmTextModelClient.js';
import { isRefinerModelOutputError } from '../refinerErrorKind.js';

function makeChatCompletionSseResponse(events: unknown[], lineBreak = '\n'): Response {
  const body = events
    .map((event) => `data: ${JSON.stringify(event)}${lineBreak}${lineBreak}`)
    .join('') + `data: [DONE]${lineBreak}${lineBreak}`;
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function chatCompletionSseChunk(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

describe('LiteLlmTextModelClient', () => {
  afterEach(() => {
    undiciFetchMock.mockReset();
    accounting.record.mockClear(); accounting.close.mockClear();
    reportKeyRejectedMock.mockReset();
    vi.useRealTimers();
  });

  it('reports the Cindy AI key when the gateway proxy rejects it with HTTP 401', async () => {
    undiciFetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { message: 'invalid key' },
    }), { status: 401 }));

    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key-sent',
      baseUrl: 'https://llm-proxy.example.com',
    });

    await expect(client.requestJson({ model: 'm', schemaName: 's', system: 'sys', user: {} }))
      .rejects.toThrow();
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    expect(reportKeyRejectedMock).toHaveBeenCalledTimes(1);
    expect(reportKeyRejectedMock).toHaveBeenCalledWith('proxy-key-sent');
  });

  it('does not report non-401 proxy failures', async () => {
    undiciFetchMock.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key-sent',
      baseUrl: 'https://llm-proxy.example.com',
    });

    await expect(client.requestJson({ model: 'm', schemaName: 's', system: 'sys', user: {} }))
      .rejects.toThrow();
    expect(reportKeyRejectedMock).not.toHaveBeenCalled();
  });

  it('streams chat completion deltas, emits text snapshots, and reports usage', async () => {
    const usages: Array<{ promptTokens?: number; completionTokens?: number; cachedTokens?: number }> = [];
    const snapshots: string[] = [];
    let requestBody: Record<string, unknown> | null = null;
    undiciFetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      requestBody = JSON.parse(init.body) as Record<string, unknown>;
      return makeChatCompletionSseResponse([
        { choices: [{ delta: { content: '{"tex' } }] },
        { choices: [{ delta: { content: 't":"整理后' } }] },
        { choices: [{ delta: { content: '的文本。"}' } }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 8,
            prompt_tokens_details: { cached_tokens: 1024 },
          },
        },
      ]);
    });

    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
      onUsage: (usage) => usages.push(usage),
    });
    await expect(client.requestJson<{ text: string }>({
      model: 'qwen/qwen3.6-plus',
      schemaName: 'dictation_refinement',
      system: '系统提示词',
      user: { promptVersion: 'dictation-refinement.zh.v16', dictationText: '测试。' },
      promptCacheScope: 'session-1',
      onTextSnapshot: (text) => snapshots.push(text),
    })).resolves.toEqual({ text: '整理后的文本。' });

    expect(snapshots).toEqual(['整理后', '整理后的文本。']);
    expect(usages).toEqual([{ promptTokens: 1200, completionTokens: 8, cachedTokens: 1024 }]);
    expect(requestBody).toMatchObject({
      model: 'qwen/qwen3.6-plus',
      response_format: { type: 'json_object' },
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('finishes at a split [DONE] without waiting for EOF or cancellation', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const onUsage = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of [
          chatCompletionSseChunk('{"text":"完成"}'),
          'data: {"model":"served",\r',
          '\ndata: "usage":{"prompt_tokens":12,"completion_tokens":2}}\r\n\r\ndata: [DO',
          'NE]\r\n\r\ndata: {"error":{"message":"after done"}}\n\n',
        ]) controller.enqueue(encoder.encode(chunk));
      },
      cancel,
    });
    undiciFetchMock.mockResolvedValueOnce(new Response(stream));
    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
      onUsage,
    });
    const request = client.requestJson({ model: 'm', schemaName: 's', system: 'sys', user: {} });
    await expect(Promise.race([request, new Promise(resolve => setImmediate(() => resolve('pending')))]))
      .resolves.toEqual({ text: '完成' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({
      servedModel: 'served', promptTokens: 12, completionTokens: 2,
    }));
    expect(accounting.record).toHaveBeenCalledTimes(1);
  });

  it.each(['', '\n\ndata: [DONE]\n\n'])('propagates a stream error before EOF or [DONE] (%j)', async (end) => {
    undiciFetchMock.mockResolvedValueOnce(new Response(
      chatCompletionSseChunk('{"text":"partial"}') + 'data: {"error":{"message":"stream failed"}}' + end,
    ));
    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
    });
    await expect(client.requestJson({ model: 'm', schemaName: 's', system: 'sys', user: {} }))
      .rejects.toThrow('stream failed');
  });

  it('parses CRLF-delimited SSE frames from LiteLLM gateways', async () => {
    undiciFetchMock.mockImplementation(async () => makeChatCompletionSseResponse([
      { choices: [{ delta: { content: '{"text":"CRLF' } }] },
      { choices: [{ delta: { content: ' 分隔也能解析"}' } }] },
    ], '\r\n'));

    const snapshots: string[] = [];
    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
    });

    await expect(client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
      onTextSnapshot: (text) => snapshots.push(text),
    })).resolves.toEqual({ text: 'CRLF 分隔也能解析' });
    expect(snapshots).toEqual(['CRLF', 'CRLF 分隔也能解析']);
  });

  it('marks malformed model output as a model-output error (not transport)', async () => {
    undiciFetchMock.mockImplementation(async () => makeChatCompletionSseResponse([
      { choices: [{ delta: { content: '这不是 JSON' } }] },
    ]));

    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
    });

    const error = await client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect(isRefinerModelOutputError(error)).toBe(true);
  });

  it('accepts a long refinement whose SSE framing exceeds the output limit', async () => {
    const refined = '长'.repeat(1_000);
    const deltas = ['{"text":"', ...refined, '"}'];
    undiciFetchMock.mockImplementation(async () => makeChatCompletionSseResponse(deltas.map((content) => ({
      id: 'chatcmpl-EXxrC3CJkbLLnU1qOjh6Hn6s6iSdr',
      object: 'chat.completion.chunk',
      created: 1791763622,
      model: 'gpt-5.4-mini',
      choices: [{ index: 0, delta: { content } }],
    }))));

    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
    });

    await expect(client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
    })).resolves.toEqual({ text: refined });
  });

  it('rejects runaway model output as a model-output error', async () => {
    undiciFetchMock.mockImplementation(async () => makeChatCompletionSseResponse([
      { choices: [{ delta: { content: `{"text":"${'长'.repeat(64_001)}` } }] },
    ]));

    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
    });

    const error = await client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('exceeded 64000 characters');
    expect(isRefinerModelOutputError(error)).toBe(true);
  });

  it.each([
    ['one oversized event with little output', [
      { padding: 'x'.repeat(64_001), choices: [{ delta: { content: '{"text":"短"}' } }] },
    ]],
    ['endless framing-only events', Array.from({ length: 12_000 }, () => ({
      id: 'chatcmpl-EXxrC3CJkbLLnU1qOjh6Hn6s6iSdr',
      object: 'chat.completion.chunk',
      created: 1791763622,
      model: 'gpt-5.4-mini',
      choices: [{ index: 0, delta: {} }],
    }))],
  ])('bounds the stream when the gateway sends %s', async (_case, events) => {
    undiciFetchMock.mockImplementation(async () => makeChatCompletionSseResponse(events));

    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
    });

    const error = await client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toMatch(/exceeded \d+ characters/);
    expect(isRefinerModelOutputError(error)).toBe(true);
  });

  it('does not mark HTTP transport failures as model-output errors', async () => {
    undiciFetchMock.mockImplementation(async () => new Response('upstream exploded', { status: 502 }));

    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
    });

    const error = await client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect(isRefinerModelOutputError(error)).toBe(false);
  });

  it('refreshes a managed request target and retries once after HTTP 401', async () => {
    const requestTargetProvider = vi.fn(async (options?: { forceRefresh?: boolean }) => ({
      url: 'https://voice.example.com/api/voice/sessions/session-1/refine',
      authorization: options?.forceRefresh ? 'Bearer fresh-token' : 'Bearer stale-token',
    }));
    undiciFetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { code: 'TOKEN_EXPIRED', message: 'expired' },
      }), { status: 401 }))
      .mockResolvedValueOnce(makeChatCompletionSseResponse([
        { choices: [{ delta: { content: '{"text":"refined"}' } }] },
      ]));

    const beforeDispatch = vi.fn();
    const client = new LiteLlmTextModelClient({ requestTargetProvider, beforeDispatch });

    await expect(client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
    })).resolves.toEqual({ text: 'refined' });

    expect(requestTargetProvider).toHaveBeenNthCalledWith(1, undefined);
    expect(requestTargetProvider).toHaveBeenNthCalledWith(2, { forceRefresh: true });
    expect(undiciFetchMock).toHaveBeenCalledTimes(2);
    expect(beforeDispatch).toHaveBeenCalledTimes(2);
    expect(undiciFetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: expect.objectContaining({ Authorization: 'Bearer stale-token' }),
    });
    expect(undiciFetchMock.mock.calls[1]?.[1]).toMatchObject({
      headers: expect.objectContaining({ Authorization: 'Bearer fresh-token' }),
    });
    expect(reportKeyRejectedMock).not.toHaveBeenCalled();
  });

  it('keeps the first target URL when the auth retry resolves a newer session', async () => {
    const requestTargetProvider = vi.fn(async (options?: { forceRefresh?: boolean }) => ({
      url: `https://voice.example.com/api/voice/sessions/${options?.forceRefresh ? 'session-2' : 'session-1'}/refine`,
      authorization: options?.forceRefresh ? 'Bearer fresh-token' : 'Bearer stale-token',
    }));
    undiciFetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(makeChatCompletionSseResponse([
        { choices: [{ delta: { content: '{"text":"refined"}' } }] },
      ]));

    const client = new LiteLlmTextModelClient({ requestTargetProvider });
    await expect(client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
    })).resolves.toEqual({ text: 'refined' });

    expect(undiciFetchMock.mock.calls.map((call) => call[0])).toEqual([
      'https://voice.example.com/api/voice/sessions/session-1/refine',
      'https://voice.example.com/api/voice/sessions/session-1/refine',
    ]);
    expect(undiciFetchMock.mock.calls[1]?.[1]).toMatchObject({
      headers: expect.objectContaining({ Authorization: 'Bearer fresh-token' }),
    });
  });

  it('uses stream-idle timeout instead of total request duration', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    undiciFetchMock.mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(encoder.encode(chatCompletionSseChunk('{"text":"长')));
        }, 4_000);
        setTimeout(() => {
          controller.enqueue(encoder.encode(chatCompletionSseChunk('文本')));
        }, 8_000);
        setTimeout(() => {
          controller.enqueue(encoder.encode(chatCompletionSseChunk('完成"}')));
          controller.close();
        }, 12_000);
      },
    }), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const snapshots: string[] = [];
    const client = new LiteLlmTextModelClient({
      proxyApiKey: 'proxy-key',
      baseUrl: 'https://llm-proxy.example.com',
      timeoutMs: 5_000,
    });
    const promise = client.requestJson<{ text: string }>({
      model: 'm',
      schemaName: 's',
      system: 'sys',
      user: {},
      onTextSnapshot: (text) => snapshots.push(text),
    });

    await vi.advanceTimersByTimeAsync(12_000);
    await expect(promise).resolves.toEqual({ text: '长文本完成' });
    expect(snapshots).toEqual(['长', '长文本', '长文本完成']);
  });

  it('times out a managed stream that only sends heartbeats and empty deltas', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    let stream!: ReadableStreamDefaultController;
    let signal!: AbortSignal;
    undiciFetchMock.mockImplementation(async (_url: string, init: { signal: AbortSignal }) => {
      signal = init.signal;
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller;
          signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const client = new LiteLlmTextModelClient({
      requestTargetProvider: async () => ({ url: 'https://voice.example.com/refine', authorization: 'Bearer test-token' }),
      timeoutMs: 5_000,
    });
    const outcome = client.requestJson({ model: 'm', schemaName: 's', system: 'sys', user: {} })
      .then(() => 'completed', (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      stream.enqueue(encoder.encode(': heartbeat\n\ndata: {"choices":[{"delta":{"content":""}}]}\n\n'));
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signal.aborted).toBe(true);
    await expect(outcome).resolves.toContain('timed out');
  });
});

it('accounts for upstream usage when refinement output is invalid JSON', async () => {
  undiciFetchMock.mockResolvedValueOnce(makeChatCompletionSseResponse([
    { model: 'served-refiner', choices: [{ delta: { content: 'invalid json' } }] },
    { usage: { prompt_tokens: 100, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 40 } } },
  ]));
  const client = new LiteLlmTextModelClient({ proxyApiKey: 'test', baseUrl: 'https://gateway.invalid' });
  await expect(client.requestJson({ model: 'alias', system: 'test', user: {}, schemaName: 'test' })).rejects.toThrow();
  expect(accounting.record).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 60, outputTokens: 3,
    cacheReadTokens: 40 }), { model: 'served-refiner' });
  expect(accounting.close).toHaveBeenCalledOnce();
});

it('retains a complete usage data line read immediately before a transport failure', async () => {
  const bytes = new TextEncoder().encode('data: {"model":"actual","usage":{"prompt_tokens":10,"completion_tokens":2}}');
  let step = 0;
  const body = new ReadableStream<Uint8Array>({ pull(controller) {
    if (step++ === 0) controller.enqueue(bytes);
    else controller.error(new Error('stream disconnected'));
  } });
  undiciFetchMock.mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  const client = new LiteLlmTextModelClient({ proxyApiKey: 'test', baseUrl: 'https://gateway.invalid' });
  await expect(client.requestJson({ model: 'alias', system: 'test', user: {}, schemaName: 'test' })).rejects.toThrow();
  expect(accounting.record).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 10, outputTokens: 2 }),
    { model: 'actual' });
});
