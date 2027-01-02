import { afterEach, describe, expect, it, vi } from 'vitest';
import { net } from 'electron';
vi.mock('electron', () => ({ app: { isReady: () => true }, net: { fetch: vi.fn(), isOnline: vi.fn(() => true) } }));
import {
  isTransientGetTransportReset,
  normalizeNetFetchError,
  performChatHttpRequest,
} from '../chatServerTransport.js';
import { ChatOfflineError } from '../chatTransportRecovery.js';

describe('chatServerTransport', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('uses fetchImpl with manual redirect and returns status, headers and body', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
    }));
    const res = await performChatHttpRequest({
      url: new URL('https://chat.cindy.app/v1/me'),
      method: 'GET',
      headers: { Authorization: 'Bearer tok', 'X-Chat-Desktop': '1' },
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://chat.cindy.app/v1/me',
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        headers: { Authorization: 'Bearer tok', 'X-Chat-Desktop': '1' },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({ ok: true });
  });

  it.each([
    ['302 status', new Response(null, { status: 302, headers: { Location: 'https://evil.test' } })],
    ['opaqueredirect', { type: 'opaqueredirect', status: 0, headers: new Headers(), body: null } as unknown as Response],
  ])('refuses redirects (%s) with CHAT_REDIRECT_REFUSED', async (_label, response) => {
    const fetchImpl = vi.fn(async () => response);
    await expect(performChatHttpRequest({
      url: new URL('https://chat.cindy.app/v1/me'),
      method: 'GET',
      headers: {},
      fetchImpl,
    })).rejects.toThrow('CHAT_REDIRECT_REFUSED');
  });

  it('aborts and rejects with RESPONSE_TOO_LARGE when streamed body exceeds maxBytes', async () => {
    let aborted = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
        controller.enqueue(new Uint8Array(64));
        controller.close();
      },
    });
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; });
      return new Response(stream, { status: 200 });
    });
    await expect(performChatHttpRequest({
      url: new URL('https://chat.cindy.app/v1/me'),
      method: 'GET',
      headers: {},
      maxBytes: 100,
      fetchImpl,
    })).rejects.toThrow('RESPONSE_TOO_LARGE');
    expect(aborted).toBe(true);
  });

  describe.each(['/conversations?limit=100', '/conversations/room/snapshot'])('GET %s while the system reports offline', route => {
    const options = { url: new URL(`https://chat.cindy.app/v1${route}`), method: 'GET', headers: {}, useNetFetch: true };
    const stalledFetch = async (_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
    });

    it('returns the response when the network is actually reachable', async () => {
      vi.useFakeTimers();
      vi.mocked(net.isOnline).mockReturnValue(false);
      vi.mocked(net.fetch).mockImplementation(async () => new Response('[]'));
      await expect(performChatHttpRequest(options)).resolves.toMatchObject({ status: 200, body: Buffer.from('[]') });
      expect(net.fetch).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      ['ERR_INTERNET_DISCONNECTED', false], ['ERR_NAME_NOT_RESOLVED', false], ['ERR_ADDRESS_UNREACHABLE', false],
      ['ERR_CONNECTION_FAILED', false], ['ERR_CONNECTION_ABORTED', false], ['ERR_NETWORK_IO_SUSPENDED', false], ['ERR_CONNECTION_RESET', true],
    ])('reports offline after one attempt fails with %s (reconnect once: %s)', async (code, reconnects) => {
      vi.useFakeTimers();
      vi.mocked(net.isOnline).mockReturnValue(false);
      vi.mocked(net.fetch).mockRejectedValue(new Error(`net::${code}`));
      const error = await performChatHttpRequest(options).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ChatOfflineError);
      expect(error).toMatchObject({ message: 'CHAT_UNAVAILABLE', cause: { code } });
      expect(isTransientGetTransportReset(error)).toBe(reconnects);
      expect(net.fetch).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stops waiting for an unanswered attempt after 5s', async () => {
      vi.useFakeTimers();
      vi.mocked(net.isOnline).mockReturnValue(false);
      vi.mocked(net.fetch).mockImplementation(stalledFetch);
      const settled = vi.fn();
      const result = performChatHttpRequest(options).catch((caught: unknown) => { settled(); return caught; });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toBeInstanceOf(ChatOfflineError);
      expect(net.fetch).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps the regular deadline once the server has answered', async () => {
      vi.useFakeTimers();
      let source!: ReadableStreamDefaultController<Uint8Array>;
      vi.mocked(net.isOnline).mockReturnValue(false);
      vi.mocked(net.fetch).mockImplementation(async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
        init?.signal?.addEventListener('abort', () => source.error(init.signal?.reason), { once: true });
        return new Response(stream);
      });
      const result = performChatHttpRequest(options);
      await vi.advanceTimersByTimeAsync(8_000);
      source.enqueue(new TextEncoder().encode('[]'));
      source.close();
      await expect(result).resolves.toMatchObject({ status: 200, body: Buffer.from('[]') });
    });

    it.each(['ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED'])('reports offline when the response body is cut off with %s', async code => {
      vi.mocked(net.isOnline).mockReturnValue(false);
      vi.mocked(net.fetch).mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array([91])); },
        pull(controller) { controller.error(new Error(`net::${code}`)); },
      }, { highWaterMark: 0 })));
      const error = await performChatHttpRequest(options).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ChatOfflineError);
      expect(error).toMatchObject({ cause: { code } });
      expect(net.fetch).toHaveBeenCalledOnce();
    });

    it('keeps server and certificate failures distinct from offline', async () => {
      vi.mocked(net.isOnline).mockReturnValue(false);
      vi.mocked(net.fetch).mockResolvedValueOnce(new Response('{}', { status: 503 }));
      await expect(performChatHttpRequest(options)).resolves.toMatchObject({ status: 503 });
      vi.mocked(net.fetch).mockRejectedValueOnce(new Error('net::ERR_CERT_AUTHORITY_INVALID'));
      await expect(performChatHttpRequest(options)).rejects.toMatchObject({ code: 'ERR_CERT_AUTHORITY_INVALID' });
    });

    it('keeps the original failure and full deadline when the system reports online', async () => {
      vi.useFakeTimers();
      vi.mocked(net.isOnline).mockReturnValue(true);
      vi.mocked(net.fetch).mockRejectedValueOnce(new Error('net::ERR_NAME_NOT_RESOLVED')).mockImplementationOnce(stalledFetch);
      await expect(performChatHttpRequest(options)).rejects.toMatchObject({ code: 'ERR_NAME_NOT_RESOLVED' });
      const settled = vi.fn();
      const stalled = performChatHttpRequest(options).catch((caught: unknown) => { settled(); return caught; });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await stalled).toMatchObject({ message: 'REQUEST_TIMEOUT' });
    });
  });

  it.each([['POST', 'https://chat.cindy.app/v1/conversations'], ['GET', 'http://127.0.0.1:3018/v1/conversations'],
    ['GET', 'https://chat.cindy.app/v1/conversations/room/messages']])('preserves %s %s when offline', async (method, url) => {
    vi.mocked(net.isOnline).mockReturnValue(false);
    vi.mocked(net.fetch).mockImplementation(async () => new Response('[]'));
    await expect(performChatHttpRequest({ url: new URL(url), method, headers: {}, useNetFetch: true })).resolves.toMatchObject({ status: 200 });
    expect(net.fetch).toHaveBeenCalledOnce();
  });

  it('enforces REQUEST_TIMEOUT even when fetchImpl ignores AbortSignal', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
    const pending = performChatHttpRequest({
      url: new URL('https://chat.cindy.app/v1/me'),
      method: 'GET',
      headers: {},
      timeoutMs: 250,
      fetchImpl,
    });
    const caught = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(250);
    const error = await caught;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('REQUEST_TIMEOUT');
  });

  it.each(['/conversations?limit=100', '/conversations/room/snapshot'])('cancels a stalled body at the 15s deadline for GET %s', async route => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(new Uint8Array([123]));
      },
      cancel,
    });
    const result = performChatHttpRequest({
      url: new URL(`https://chat.cindy.app/v1${route}`),
      method: 'GET',
      headers: {},
      fetchImpl: async () => new Response(stream),
    }).catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(stream.locked).toBe(true);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ message: 'REQUEST_TIMEOUT' });
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
    } finally {
      source.error(new Error('test teardown'));
      await result;
    }
  });

  it('cancels late response bodies and suppresses late rejections after REQUEST_TIMEOUT', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLate!: (error: Error) => void;
      const lateRejectFetch = vi.fn(() => new Promise<Response>((_resolve, reject) => { rejectLate = reject; }));
      const p1 = performChatHttpRequest({
        url: new URL('https://chat.cindy.app/v1/me'),
        method: 'GET',
        headers: {},
        timeoutMs: 100,
        fetchImpl: lateRejectFetch,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect((await p1 as Error).message).toBe('REQUEST_TIMEOUT');
      rejectLate(new Error('late network abort'));
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).toEqual([]);

      let resolveLate!: (res: Response) => void;
      const cancel = vi.fn(async () => undefined);
      const lateResolveFetch = vi.fn(() => new Promise<Response>((resolve) => { resolveLate = resolve; }));
      const p2 = performChatHttpRequest({
        url: new URL('https://chat.cindy.app/v1/me'),
        method: 'GET',
        headers: {},
        timeoutMs: 100,
        fetchImpl: lateResolveFetch,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect((await p2 as Error).message).toBe('REQUEST_TIMEOUT');
      resolveLate({ status: 200, type: 'basic', headers: new Headers(), body: { cancel } } as unknown as Response);
      await Promise.resolve();
      await Promise.resolve();
      expect(cancel).toHaveBeenCalledOnce();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('normalizes Chromium net::ERR_* errors and classifies transient GET resets', () => {
    const netReset = normalizeNetFetchError(new Error('net::ERR_CONNECTION_RESET'), false);
    expect((netReset as { code?: string }).code).toBe('ERR_CONNECTION_RESET');
    expect(isTransientGetTransportReset(netReset)).toBe(true);

    const h2Reset = normalizeNetFetchError(new Error('net::ERR_HTTP2_PROTOCOL_ERROR'), false);
    expect((h2Reset as { code?: string }).code).toBe('ERR_HTTP2_PROTOCOL_ERROR');
    expect(isTransientGetTransportReset(h2Reset)).toBe(true);

    expect(isTransientGetTransportReset(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientGetTransportReset(new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }))).toBe(true);

    expect(isTransientGetTransportReset(Object.assign(new Error('dns'), { code: 'ENOTFOUND' }))).toBe(false);
    expect(isTransientGetTransportReset(new Error('REQUEST_TIMEOUT'))).toBe(false);
    expect(isTransientGetTransportReset(new Error('CHAT_REDIRECT_REFUSED'))).toBe(false);
    expect(isTransientGetTransportReset(Object.assign(new Error('server error'), { status: 500, code: 'ECONNRESET' }))).toBe(false);
  });
});
