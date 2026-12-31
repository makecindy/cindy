import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createResponsesHandler } from '../handler.js';
import type { BridgeProviderConfig } from '../types.js';

class MockResponse extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;

  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    if (headers) this.headers = headers;
    return this;
  }

  write(chunk: string | Buffer): boolean {
    this.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    return true;
  }

  end(chunk?: string | Buffer): this {
    if (chunk !== undefined) this.write(chunk);
    this.ended = true;
    this.emit('close');
    return this;
  }

  get body(): string {
    return this.chunks.join('');
  }
}

const enc = new TextEncoder();

const BASE_EVENTS = [
  { type: 'response.created', response: { id: 'resp_1', model: 'gpt-5.5' } },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
  { type: 'response.output_text.delta', output_index: 0, delta: '你好' },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message' } },
];

const COMPLETED_EVENT = {
  type: 'response.completed',
  response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 13, output_tokens: 5 } },
};

function sseFrame(event: unknown, nl = '\n'): string {
  return `data: ${JSON.stringify(event)}${nl}${nl}`;
}

function providerConfig(overrides?: Partial<BridgeProviderConfig>): BridgeProviderConfig {
  return {
    prefix: 'chatgpt/',
    upstreamBase: 'https://upstream.example',
    buildHeaders: async () => ({ authorization: 'Bearer test-token' }),
    ...overrides,
  };
}

function hangingStream(initialChunks: Array<string | Uint8Array>, closeOnStart = false): {
  stream: ReadableStream<Uint8Array>;
  controller: ReadableStreamDefaultController<Uint8Array>;
  wasCancelled: () => boolean;
} {
  let cancelled = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
      for (const part of initialChunks) {
        ctrl.enqueue(typeof part === 'string' ? enc.encode(part) : part);
      }
      if (closeOnStart) ctrl.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, controller, wasCancelled: () => cancelled };
}

async function startRealBridge(
  onUpstream: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
): Promise<{
  sockets: Set<unknown>;
  abortedCount: () => number;
  post: (stream: boolean, onChunk?: (text: string) => void) => Promise<{ status: number; text: string }>;
  close: () => Promise<void>;
}> {
  const sockets = new Set<unknown>();
  let aborted = 0;
  const upstream: Server = createServer((req, res) => {
    sockets.add(req.socket);
    req.resume();
    res.on('close', () => {
      if (!res.writableFinished) aborted += 1;
    });
    onUpstream(req, res);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = (upstream.address() as AddressInfo).port;

  const handler = createResponsesHandler({
    providers: [providerConfig({ upstreamBase: `http://127.0.0.1:${upPort}` })],
  });
  const bridge: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => parts.push(chunk));
    req.on('end', () => {
      const parsedBody = JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
      void handler.handle({
        parsedBody,
        ctx: { method: 'POST', url: '/v1/messages', headers: {} },
        res,
      });
    });
  });
  await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const bridgePort = (bridge.address() as AddressInfo).port;

  return {
    sockets,
    abortedCount: () => aborted,
    async post(stream: boolean, onChunk?: (text: string) => void) {
      const response = await fetch(`http://127.0.0.1:${bridgePort}/v1/messages`, {
        method: 'POST',
        body: JSON.stringify({ model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!onChunk || !response.body) {
        return { status: response.status, text: await response.text() };
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        onChunk(text);
      }
      text += decoder.decode();
      return { status: response.status, text };
    },
    async close() {
      upstream.closeAllConnections();
      bridge.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => upstream.close(() => resolve())),
        new Promise<void>((resolve) => bridge.close(() => resolve())),
      ]);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('terminal event EOF grace handling', () => {
  it('reuses a single HTTP/1.1 upstream connection when streaming terminal event and EOF arrive separately', async () => {
    let releaseEof: (() => void) | null = null;
    const rig = await startRealBridge((req, res) => {
      req.socket.setNoDelay(true);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write([...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join(''));
      releaseEof = () => res.end('data: [DONE]\n\n');
    });
    try {
      for (let i = 0; i < 10; i += 1) {
        let eofSent = false;
        const result = await rig.post(true, (text) => {
          if (!eofSent && text.includes('event: message_stop') && releaseEof) {
            eofSent = true;
            const release = releaseEof;
            releaseEof = null;
            release();
          }
        });
        expect(result.status).toBe(200);
        expect(result.text).toContain('你好');
        expect(result.text).toContain('event: message_stop');
        expect(result.text).not.toContain('event: error');
      }
      expect(rig.sockets.size).toBe(1);
      expect(rig.abortedCount()).toBe(0);
    } finally {
      await rig.close();
    }
  });

  it('reuses a single HTTP/1.1 upstream connection when non-streaming terminal event and EOF arrive separately', async () => {
    const rig = await startRealBridge((req, res) => {
      req.socket.setNoDelay(true);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write([...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join(''), () => {
        setImmediate(() => res.end('data: [DONE]\n\n'));
      });
    });
    try {
      for (let i = 0; i < 10; i += 1) {
        const result = await rig.post(false);
        expect(result.status).toBe(200);
        const body = JSON.parse(result.text) as { content: Array<{ text?: string }>; stop_reason: string };
        expect(body.content[0]?.text).toBe('你好');
        expect(body.stop_reason).toBe('end_turn');
      }
      expect(rig.sockets.size).toBe(1);
      expect(rig.abortedCount()).toBe(0);
    } finally {
      await rig.close();
    }
  });

  it.each([true, false])('completes over real HTTP when upstream hangs after response.completed (stream=%s)', async (stream) => {
    const rig = await startRealBridge((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write([...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join(''));
    });
    try {
      const result = await rig.post(stream);
      expect(result.status).toBe(200);
      if (stream) {
        expect(result.text).toContain('你好');
        expect(result.text).toContain('event: message_stop');
        expect(result.text).not.toContain('event: error');
      } else {
        const body = JSON.parse(result.text) as { content: Array<{ text?: string }>; stop_reason: string };
        expect(body.content[0]?.text).toBe('你好');
        expect(body.stop_reason).toBe('end_turn');
      }
      await vi.waitFor(() => expect(rig.abortedCount()).toBe(1));
    } finally {
      await rig.close();
    }
  });

  it.each([true, false])('completes over real HTTP when upstream resets connection after response.completed (stream=%s)', async (stream) => {
    const rig = await startRealBridge((req, res) => {
      req.socket.setNoDelay(true);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write([...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join(''), () => {
        setImmediate(() => res.destroy());
      });
    });
    try {
      const result = await rig.post(stream);
      expect(result.status).toBe(200);
      if (stream) {
        expect(result.text).toContain('你好');
        expect(result.text).toContain('event: message_stop');
        expect(result.text).not.toContain('event: error');
      } else {
        const body = JSON.parse(result.text) as { content: Array<{ text?: string }>; stop_reason: string };
        expect(body.content[0]?.text).toBe('你好');
        expect(body.stop_reason).toBe('end_turn');
      }
    } finally {
      await rig.close();
    }
  });

  it.each([true, false])('does not let continuous heartbeats extend the 1s EOF grace deadline (stream=%s)', async (stream) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const wire = [...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join('');
    const { stream: body, controller, wasCancelled } = hangingStream([wire]);
    const handler = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const res = new MockResponse();
    let settled = false;
    const run = handler.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: res as never,
    }).then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(0);
    if (stream) {
      expect(res.body).toContain('event: message_stop');
      expect(res.ended).toBe(false);
    }

    for (let step = 0; step < 4; step += 1) {
      await vi.advanceTimersByTimeAsync(200);
      expect(settled).toBe(false);
      controller.enqueue(enc.encode(': keepalive\n\n'));
    }

    await vi.advanceTimersByTimeAsync(199);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await run;

    expect(settled).toBe(true);
    expect(wasCancelled()).toBe(true);
    expect(res.status).toBe(200);
    expect(res.ended).toBe(true);
    if (stream) {
      expect(res.body).toContain('event: message_stop');
      expect(res.body).not.toContain('event: error');
    } else {
      const parsed = JSON.parse(res.body) as { content: Array<{ text?: string }>; stop_reason: string };
      expect(parsed.content[0]?.text).toBe('你好');
      expect(parsed.stop_reason).toBe('end_turn');
    }
  });

  it('aborts cleanly with client-aborted-while-buffering if client disconnects during non-stream 1s grace wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const wire = [...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join('');
    const { stream: body, wasCancelled } = hangingStream([wire]);
    const logged: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const handler = createResponsesHandler({
      providers: [providerConfig({ prefix: 'xai/' })],
      wireDiagnostics: true,
      logger: {
        debug(msg, meta) { logged.push({ msg, meta }); },
        info(msg, meta) { logged.push({ msg, meta }); },
        warn(msg, meta) { logged.push({ msg, meta }); },
        error(msg, meta) { logged.push({ msg, meta }); },
      },
      fetchImpl: (async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const res = new MockResponse();
    let settled = false;
    const run = handler.handle({
      parsedBody: { model: 'xai/grok-4.6', messages: [{ role: 'user', content: 'hi' }], stream: false },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: res as never,
    }).then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    res.emit('close');
    await run;

    expect(settled).toBe(true);
    expect(wasCancelled()).toBe(true);
    expect(res.status).toBe(0);
    expect(res.body).toBe('');
    expect(logged.some((entry) => entry.meta?.reason === 'client-aborted-while-buffering')).toBe(true);
  });

  it('stops waiting immediately if client disconnects during streaming 1s grace wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const wire = [...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join('');
    const { stream: body, wasCancelled } = hangingStream([wire]);
    const handler = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const res = new MockResponse();
    let settled = false;
    const run = handler.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: true },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: res as never,
    }).then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    res.emit('close');
    await run;

    expect(settled).toBe(true);
    expect(wasCancelled()).toBe(true);
  });

  it.each([
    {
      label: 'response.incomplete',
      events: [
        ...BASE_EVENTS,
        { type: 'response.incomplete', response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 10, output_tokens: 4 } } },
      ],
      nonStreamStatus: 200,
      streamMarker: 'event: message_stop',
      nonStreamContains: '"stop_reason":"max_tokens"',
    },
    {
      label: 'response.failed',
      events: [
        BASE_EVENTS[0],
        { type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } },
      ],
      nonStreamStatus: 502,
      streamMarker: 'event: error',
      nonStreamContains: '[server_error] boom',
    },
    {
      label: 'error',
      events: [
        BASE_EVENTS[0],
        { type: 'error', error: { message: 'boom' } },
      ],
      nonStreamStatus: 502,
      streamMarker: 'event: error',
      nonStreamContains: 'boom',
    },
    {
      label: 'typeless error object',
      events: [{ error: { message: 'typeless boom' } }],
      nonStreamStatus: 502,
      streamMarker: 'event: error',
      nonStreamContains: 'typeless boom',
    },
  ])('terminates after 1s grace on hanging $label in both streaming and non-streaming modes', async ({
    events, nonStreamStatus, streamMarker, nonStreamContains,
  }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const wire = events.map((e) => sseFrame(e)).join('');

    for (const stream of [true, false]) {
      const { stream: body, wasCancelled } = hangingStream([wire]);
      const handler = createResponsesHandler({
        providers: [providerConfig()],
        fetchImpl: (async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })) as never,
      });
      const res = new MockResponse();
      const run = handler.handle({
        parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream },
        ctx: { method: 'POST', url: '/v1/messages', headers: {} },
        res: res as never,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await run;

      expect(wasCancelled()).toBe(true);
      if (stream) {
        expect(res.status).toBe(200);
        expect(res.body).toContain(streamMarker);
      } else {
        expect(res.status).toBe(nonStreamStatus);
        expect(res.body).toContain(nonStreamContains);
      }
    }
  });

  it('detects terminal event with byte-by-byte CRLF arrival and missing content-type', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bytes = enc.encode([...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e, '\r\n')).join(''));
    const singleBytes = Array.from(bytes, (b) => new Uint8Array([b]));
    const { stream: body, wasCancelled } = hangingStream(singleBytes);
    const handler = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(body, { headers: {} })) as never,
    });
    const res = new MockResponse();
    const run = handler.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: res as never,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await run;

    expect(wasCancelled()).toBe(true);
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body) as { content: Array<{ text?: string }>; stop_reason: string };
    expect(parsed.content[0]?.text).toBe('你好');
    expect(parsed.stop_reason).toBe('end_turn');
  });

  it('returns 502 without hanging when malformed JSON appears before a hanging terminal event', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const wire = 'data: {bad\n\n' + [...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join('');
    const { stream: body, wasCancelled } = hangingStream([wire]);
    const handler = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const res = new MockResponse();
    const run = handler.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: res as never,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await run;

    expect(wasCancelled()).toBe(true);
    expect(res.status).toBe(502);
    expect(res.body).toContain('invalid upstream response');
  });

  it('preserves non-streaming size limit, empty body, truncated EOF, and incremental scanning on 15MB single event', async () => {
    const wire = [...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join('');

    const overLimit = hangingStream([': ' + 'x'.repeat(17 * 1024 * 1024), wire]);
    const h1 = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(overLimit.stream, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const r1 = new MockResponse();
    await h1.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: r1 as never,
    });
    expect(r1.status).toBe(502);
    expect(r1.body).toContain('exceeds 16777216 bytes');
    expect(overLimit.wasCancelled()).toBe(true);

    const truncated = hangingStream([sseFrame(BASE_EVENTS[0])], true);
    const h2 = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(truncated.stream, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const r2 = new MockResponse();
    await h2.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: r2 as never,
    });
    expect(r2.status).toBe(502);
    expect(r2.body).toContain('stream_truncated');

    const empty = hangingStream([], true);
    const h3 = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(empty.stream, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const r3 = new MockResponse();
    await h3.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: r3 as never,
    });
    expect(r3.status).toBe(502);
    expect(r3.body).toContain('empty response body');

    const bigParts = Array.from({ length: 900 }, (_, i) =>
      (i === 0 ? 'data: {"type":"x","p":"' : '') + 'y'.repeat(16_384),
    ).concat(['"}\n\n' + wire]);
    const large = hangingStream(bigParts, true);
    const h4 = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(large.stream, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const r4 = new MockResponse();
    await h4.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: r4 as never,
    });
    expect(r4.status).toBe(200);
    expect((JSON.parse(r4.body) as { stop_reason: string }).stop_reason).toBe('end_turn');
  });
});

describe('bytes after a confirmed terminal event', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const WIRE = [...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e)).join('');

  function start(chunks: Array<string | Uint8Array>, stream: boolean, closeOnStart = false) {
    const upstream = hangingStream(chunks, closeOnStart);
    let reads = 0;
    const getReader = upstream.stream.getReader.bind(upstream.stream);
    upstream.stream.getReader = (() => {
      const reader = getReader();
      const read = reader.read.bind(reader);
      reader.read = () => {
        reads += 1;
        return read();
      };
      return reader;
    }) as typeof upstream.stream.getReader;
    const handler = createResponsesHandler({
      providers: [providerConfig()],
      fetchImpl: (async () => new Response(upstream.stream, { headers: { 'content-type': 'text/event-stream' } })) as never,
    });
    const res = new MockResponse();
    let settled = false;
    const run = handler.handle({
      parsedBody: { model: 'chatgpt/gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream },
      ctx: { method: 'POST', url: '/v1/messages', headers: {} },
      res: res as never,
    }).then(() => { settled = true; });
    return { ...upstream, res, run, reads: () => reads, settled: () => settled };
  }

  function expectCompleted(res: MockResponse): void {
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body) as { content: Array<{ text?: string }>; stop_reason: string };
    expect(parsed.content[0]?.text).toBe('你好');
    expect(parsed.stop_reason).toBe('end_turn');
  }

  it('scans a large LF-only chunk of comment padding in linear time', async () => {
    const bestMs = async (kib: number): Promise<number> => {
      const chunk = ': keepalive\n\n'.repeat(Math.ceil((kib * 1024) / 13)) + WIRE;
      let best = Infinity;
      for (let i = 0; i < 3; i += 1) {
        const startedAt = performance.now();
        const h = start([chunk], false, true);
        await h.run;
        best = Math.min(best, performance.now() - startedAt);
        expectCompleted(h.res);
      }
      return best;
    };
    const small = await bestMs(128);
    expect((await bestMs(1024)) / small).toBeLessThan(24);
  }, 30_000);

  it('ignores a malformed tail in the same chunk as the terminal event', async () => {
    const h = start([`${WIRE}data: {bad\n\n`], false, true);
    await h.run;
    expectCompleted(h.res);
  });

  it.each([100, 1_100])('ignores a malformed tail that arrives %ims after the terminal event', async (delay) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = start([WIRE], false);
    await vi.advanceTimersByTimeAsync(delay);
    if (!h.wasCancelled()) {
      h.controller.enqueue(enc.encode('data: {bad\n\n'));
      h.controller.close();
    }
    await h.run;
    expectCompleted(h.res);
  });

  it('cancels upstream and keeps the result when the tail exceeds the body limit', async () => {
    const h = start([WIRE, `: ${'x'.repeat(17 * 1024 * 1024)}`], false);
    await h.run;
    expect(h.wasCancelled()).toBe(true);
    expectCompleted(h.res);
  });

  it.each([true, false])('does not start another read once the grace has expired (stream=%s)', async (stream) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = start([WIRE], stream);
    await vi.advanceTimersByTimeAsync(0);
    const reads = h.reads();
    vi.setSystemTime(Date.now() + 1_000);
    h.controller.enqueue(enc.encode(': keepalive\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.reads()).toBe(reads);
    expect(h.settled()).toBe(true);
    expect(h.wasCancelled()).toBe(true);
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('cuts at the end of the terminal event when %s framing arrives byte by byte or in one chunk', async (_label, nl) => {
    const wire = [...BASE_EVENTS, COMPLETED_EVENT].map((e) => sseFrame(e, nl)).join('') + `data: {bad${nl}${nl}`;
    const bytes = Array.from(enc.encode(wire), (b) => new Uint8Array([b]));
    for (const chunks of [[wire], bytes]) {
      const h = start(chunks, false, true);
      await h.run;
      expectCompleted(h.res);
    }
  });
});
