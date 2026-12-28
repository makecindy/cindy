import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { classifyOllamaPullError } from '../../../shared/localModelRuntime.js';

import { fetchOllamaShow, fetchOllamaVersion, OllamaHttpError, streamOllamaPull } from '../ollamaClient.js';

const mocks = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => mocks }));

it.each([
  [{ values: ['low', 'high'], default: 'high' }, { kind: 'levels', efforts: ['low', 'high'], defaultEffort: 'high' }],
  [{ values: [false, true] }, { kind: 'toggle' }],
  [{ values: [false] }, { kind: 'unsupported' }],
  [{ values: ['low', false] }, undefined],
  [{ values: ['high', 'high'] }, undefined],
  [undefined, undefined],
] as const)('reads only explicitly supported thinking values from show: %j', async (thinking, expected) => {
  const show = await fetchOllamaShow(async () => new Response(JSON.stringify({
    thinking, capabilities: ['thinking'], details: { context_length: 4096 },
  }), { headers: { 'content-type': 'application/json' } }), 'local');
  expect(show.thinking).toEqual(expected);
  expect(show.contextLength).toBe(4096);
});

it.each([
  [24_576, 24_576],
  [undefined, 65_536],
  [0, 65_536],
  [-1, 65_536],
  [1.5, 65_536],
  ['32768', 65_536],
  [Number.MAX_SAFE_INTEGER + 1, 65_536],
] as const)('resolves the serving window %j before legacy context metadata', async (serving, expected) => {
  const show = await fetchOllamaShow(async () => new Response(JSON.stringify({
    serving_context_length: serving,
    details: { context_length: 65_536 },
    model_info: { 'qwen35.context_length': 262_144 },
  })), 'local');
  expect(show.contextLength).toBe(expected);
});

describe('fetchOllamaVersion', () => {
  it('accepts a version JSON body', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ version: '0.32.13' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await expect(fetchOllamaVersion(fetchImpl)).resolves.toEqual({ version: '0.32.13' });
  });

  it('treats a non-Ollama HTTP body as a port conflict', async () => {
    const fetchImpl = vi.fn(async () => new Response('<html>not ollama</html>', { status: 200 }));
    await expect(fetchOllamaVersion(fetchImpl)).rejects.toMatchObject({
      kind: 'conflict',
    } satisfies Partial<OllamaHttpError>);
  });
});

describe('streamOllamaPull regression contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mocks.warn.mockReset();
  });

  function mockPull(chunks: string[] | null, statusCode = 200, stream?: PassThrough) {
    const response = Object.assign(new EventEmitter(), {
      statusCode,
      destroy: vi.fn(),
      setEncoding: vi.fn(),
    });
    const request = Object.assign(new EventEmitter(), {
      write: vi.fn(),
      destroy: vi.fn(),
      end: () =>
        queueMicrotask(() => {
          callback((stream ? Object.assign(stream, { statusCode }) : response) as unknown as http.IncomingMessage);
          if (!chunks) return;
          for (const chunk of chunks) {
            if (response.destroy.mock.calls.length) return;
            response.emit('data', chunk);
          }
          response.emit('end');
        }),
    });
    let callback: (response: http.IncomingMessage) => void;
    const requestSpy = vi.spyOn(http, 'request').mockImplementation((...args: unknown[]) => {
      callback = args[args.length - 1] as typeof callback;
      return request as unknown as http.ClientRequest;
    });
    return { request, requestSpy, response };
  }

  it.each([
    ['manifest unknown', 'not-found'],
    ['access denied', 'unauthorized'],
    ['open: permission denied', 'permission-denied'],
    ['no space left on device', 'disk-full'],
    ['There is not enough space on the disk.', 'disk-full'],
    ['Access is denied.', 'permission-denied'],
    ['lookup models404.example: no such host', 'generic'],
    ['Get https://registry.example/v2/blobs: read: connection reset by peer', 'generic'],
    ['read ECONNRESET', 'generic'],
    ['connection refused', 'generic'],
  ])('only propagates a controlled summary for HTTP errors containing %s', async (detail, kind) => {
    mockPull(['{"err', 'or":"' + detail + ' /private/path Bearer sensitive"}'], 500);
    const onEvent = vi.fn();
    const failure = await streamOllamaPull('test', onEvent).catch((error: Error) => error);
    expect(failure).toMatchObject({ kind: 'http' });
    expect(String(failure)).not.toMatch(/private|Bearer|sensitive/);
    expect(classifyOllamaPullError(failure)).toBe(kind);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it.each(['not found /private/path', '{"error":42}', '', '{"error":"sensitive"}'])(
    'keeps the status alone for unrecognized body %s',
    async (body) => {
      mockPull([body], 404);
      await expect(streamOllamaPull('test', vi.fn())).rejects.toMatchObject({
        message: 'ollama /api/pull failed (404)',
      });
    },
  );

  it('bounds the total error read even when bytes arrive every second', async () => {
    vi.useFakeTimers();
    try {
      const { response } = mockPull(null, 500);
      const failure = streamOllamaPull('test', vi.fn()).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(0);
      for (let second = 1; second <= 4; second++) {
        await vi.advanceTimersByTimeAsync(1000);
        response.emit('data', 'x');
      }
      expect(response.destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(response.destroy).toHaveBeenCalledOnce();
      expect(await failure).toMatchObject({ kind: 'http', message: 'ollama /api/pull failed (500)' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the deadline when an error body completes', async () => {
    vi.useFakeTimers();
    try {
      const { response } = mockPull(['{"error":"manifest unknown"}'], 500);
      await expect(streamOllamaPull('test', vi.fn())).rejects.toThrow('not-found');
      await vi.advanceTimersByTimeAsync(5000);
      expect(response.destroy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops reading oversized error bodies by byte count', async () => {
    const { response } = mockPull(['{"error":"manifest unknown ', '界'.repeat(1500), '"}'], 500);
    await expect(streamOllamaPull('test', vi.fn())).rejects.toThrow('ollama /api/pull failed (500)');
    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it('keeps a custom tag and handles fragmented NDJSON with final success without a newline', async () => {
    const { request } = mockPull(['{"status":"pulling mani', 'fest"}\n{"status":"suc', 'cess"}']);
    const onEvent = vi.fn();
    await expect(
      streamOllamaPull('hf.co/example/Example-GGUF:Q6_K', onEvent),
    ).resolves.toBeUndefined();
    expect(request.write).toHaveBeenCalledWith(
      JSON.stringify({ name: 'hf.co/example/Example-GGUF:Q6_K', stream: true }),
    );
    expect(onEvent).toHaveBeenLastCalledWith({ status: 'success' });
  });

  it.each(['', '\n{"status":"success"}\n'])('stops at the first excess byte before EOF [%s]', async (suffix) => {
    const { request, response } = mockPull(null);
    const onEvent = vi.fn();
    const result = streamOllamaPull('test', onEvent).catch((error: Error) => error);
    await Promise.resolve();
    response.emit('data', 'private:');
    for (let index = 0; index < 63; index++) response.emit('data', 'x'.repeat(1024));
    response.emit('data', '界'.repeat(338) + 'xx');
    expect(response.destroy).not.toHaveBeenCalled();
    response.emit('data', 'x' + suffix);
    expect(response.destroy).toHaveBeenCalledOnce();
    expect(request.destroy).toHaveBeenCalledOnce();
    response.emit('data', '{"status":"success"}\n');
    response.emit('end');
    expect(onEvent).not.toHaveBeenCalled();
    expect(await result).toMatchObject({ kind: 'invalid', message: 'ollama pull event too large' });
    mockPull(['{"status":"success"}']);
    await expect(streamOllamaPull('test', vi.fn())).resolves.toBeUndefined();
  });

  it.each(['aborted', 'close', 'error'])('rejects %s even after a success line', async (event) => {
    const { response } = mockPull(null);
    const result = streamOllamaPull('test', vi.fn());
    await Promise.resolve();
    response.emit('data', '{"status":"success"}\n');
    response.emit(event, new Error('private content'));
    response.emit('end');
    await expect(result).rejects.toMatchObject({ message: 'ollama pull interrupted' });
  });

  it.each([
    ['aborted', undefined, 'unknown'],
    ['close', undefined, 'unknown'],
    ['error', Object.assign(new Error('private content'), { code: 'ECONNRESET' }), 'ECONNRESET'],
    ['error', Object.assign(new Error('private content'), { code: 'PRIVATE_ERROR' }), 'unknown'],
  ] as const)('records only controlled diagnostics for %s stream failures', async (event, error, code) => {
    const { response } = mockPull(null);
    const result = streamOllamaPull('test', vi.fn());
    await Promise.resolve();
    response.emit('data', '{"status":"pulling"}\n');
    response.emit(event, error);
    await expect(result).rejects.toMatchObject({ message: 'ollama pull interrupted' });

    expect(mocks.warn).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith('ollama pull progress stream interrupted', {
      operation: 'pull',
      stage: 'progress-stream',
      event,
      code,
    });
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('private content');
  });

  it('decodes split UTF-8 at the byte limit and resets the limit for the next line', async () => {
    const stream = new PassThrough();
    mockPull(null, 200, stream);
    const onEvent = vi.fn();
    const result = streamOllamaPull('test', onEvent);
    await Promise.resolve();
    const line = Buffer.from('{"status":"界","total":100000000000}');
    stream.write(line.subarray(0, 12));
    stream.write(line.subarray(12));
    stream.end(' '.repeat(65536 - line.length) + '\n{"status":"success"}');
    await result;
    expect(onEvent.mock.calls).toEqual([[{ status: '界', total: 100000000000 }], [{ status: 'success' }]]);
  });

  it('rejects EOF without a success event', async () => {
    mockPull(['{"status":"pulling manifest"}\n']);
    await expect(streamOllamaPull('example:Q6_K', vi.fn())).rejects.toThrow(
      'ollama pull ended without success',
    );
  });

  it('does not make a request when already canceled', async () => {
    const { requestSpy } = mockPull([]);
    const controller = new AbortController();
    controller.abort();
    await expect(streamOllamaPull('example:Q6_K', vi.fn(), controller.signal)).rejects.toThrow(
      'aborted',
    );
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('destroys the request when canceled during streaming', async () => {
    const { request } = mockPull(['{"status":"pulling manifest"}\n{"status":"success"}\n']);
    const controller = new AbortController();
    const onEvent = vi.fn(() => controller.abort());
    await expect(
      streamOllamaPull('example:Q6_K', onEvent, controller.signal),
    ).rejects.toThrow('aborted');
    expect(onEvent).toHaveBeenCalledOnce();
    expect(request.destroy).toHaveBeenCalledOnce();
  });

  it('keeps a streamed DNS failure generic through the actual pull entry', async () => {
    mockPull(['{"error":"lookup models404.example: no such host"}\n']);
    const error = await streamOllamaPull('example:Q6_K', vi.fn()).catch((error: unknown) => error);
    expect(error).toMatchObject({
      kind: 'invalid',
      message: 'lookup models404.example: no such host',
    });
    expect(classifyOllamaPullError(error)).toBe('generic');
  });

  it.each([
    'Get https://registry.example/v2/blobs: read: connection reset by peer',
    'read ECONNRESET',
    'connection refused',
  ])('does not report a streamed remote failure "%s" as a local service outage', async (detail) => {
    const onEvent = vi.fn();
    mockPull([JSON.stringify({ error: detail }) + '\n']);
    const error = await streamOllamaPull('example:Q6_K', onEvent).catch((failure: unknown) => failure);
    expect(classifyOllamaPullError(error)).toBe('generic');
    expect(onEvent).toHaveBeenCalledOnce();
    expect(classifyOllamaPullError(onEvent.mock.calls[0][0].error)).toBe('generic');
  });
});
