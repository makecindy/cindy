import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  netFetch: vi.fn(),
  getAccessToken: vi.fn(),
  refresh: vi.fn(),
  invalidateSession: vi.fn(),
  session: 1,
  ownerScope: 'cloud:account-a:1',
  authRealm: 'global',
  ownerInvalidations: new Set<() => void>(),
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('electron', () => ({ net: { fetch: mocks.netFetch } }));
vi.mock('../appSessionState.js', () => ({
  activeOwnerScopeKey: () => mocks.ownerScope,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: mocks.ownerScope.split(':')[1], generation: Number(mocks.ownerScope.split(':')[2]) }),
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: (listener: () => void) => {
    mocks.ownerInvalidations.add(listener);
    return () => mocks.ownerInvalidations.delete(listener);
  },
}));
vi.mock('../authManager', () => ({
  getDeviceId: () => 'test-device',
  getActiveAuthRealm: () => mocks.authRealm,
  getAccessToken: mocks.getAccessToken,
  refresh: mocks.refresh,
  invalidateSession: mocks.invalidateSession,
  captureRequestSession: () => {
    const session = mocks.session;
    return () => mocks.session === session;
  },
}));
vi.mock('../i18n.desktop.js', () => ({
  getResolvedMainLocale: () => 'zh-CN',
}));
vi.mock('../clientEndpointsService.js', () => ({
  getClientEndpoint: () => 'https://models.example.test',
}));
vi.mock('../logger', () => ({
  createLogger: () => mocks.logger,
}));

import { serverApiFetch, ServerApiError } from '../serverApiClient.desktop';
import { createServerApiClient } from '../serverApiClient.js';
import { createCreditUsageRateLimitFetch, isCreditUsageTransportGated } from '../model-access/creditUsageRateLimit.js';

function creditHarness() {
  const state = { owner: 'member-a', generation: 1, enabled: true, endpoint: 'https://credit-a.example.test' };
  const transport = vi.fn();
  const refresh = vi.fn(async () => true);
  const fetch = createCreditUsageRateLimitFetch(createServerApiClient({
    fetch: transport, locale: () => 'en', log: mocks.logger,
    auth: { getAccessToken: () => 'fixture-token', refresh, invalidateSession: vi.fn() },
  }), () => state.enabled ? state : null);
  const read = (options = {}) => fetch('/api/model-access/credit-usage', { baseUrl: () => state.endpoint, ...options });
  const limited = () => new Response('{}', { status: 429, headers: { 'Retry-After': '120' } });
  return { state, transport, refresh, fetch, read, limited };
}

describe('serverApiFetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authRealm = 'global';
  });

  it('does not physically reread credit usage before Retry-After expires', async () => {
    vi.useFakeTimers();
    const baseUrl = 'https://credit-limit.example.test';
    const request = () => serverApiFetch('/api/model-access/credit-usage', { baseUrl });
    try {
      mocks.netFetch.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }));
      await expect(request()).rejects.toMatchObject({ statusCode: 429 });
      mocks.netFetch.mockResolvedValue(new Response('{"available":"7"}'));
      await expect(request()).rejects.toMatchObject({ statusCode: 429, retryAt: Date.now() + 120_000 });
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(request()).resolves.toEqual({ available: '7' });
      expect(mocks.netFetch).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); mocks.netFetch.mockReset(); }
  });

  it('isolates the same membership and endpoint in different authenticated realms', async () => {
    const baseUrl = 'https://credit-realms.example.test';
    const read = () => serverApiFetch('/api/model-access/credit-usage', { baseUrl });
    mocks.netFetch.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }));
    await expect(read()).rejects.toMatchObject({ statusCode: 429 });
    mocks.authRealm = 'cn';
    mocks.netFetch.mockResolvedValueOnce(new Response('{"available":"3"}'));
    await expect(read()).resolves.toEqual({ available: '3' });
    mocks.authRealm = 'global';
    await expect(read()).rejects.toMatchObject({ statusCode: 429 });
    expect(mocks.netFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps retry deadlines scoped to membership and endpoint across generation repairs', async () => {
    const h = creditHarness();
    h.transport.mockResolvedValueOnce(h.limited());
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    h.state.generation++;
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    h.transport.mockImplementation(async () => new Response('{"available":"8"}'));
    h.state.owner = 'member-b';
    await expect(h.read()).resolves.toEqual({ available: '8' });
    h.state.owner = 'member-a'; h.state.endpoint = 'https://credit-b.example.test';
    await expect(h.read()).resolves.toEqual({ available: '8' });
    h.state.endpoint = 'https://credit-a.example.test';
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    expect(h.transport).toHaveBeenCalledTimes(3);
  });

  it('blocks another credit read while the rate-limited response body is still pending', async () => {
    const h = creditHarness();
    let entered!: () => void, finish!: (body: object) => void;
    const bodyStarted = new Promise<void>(resolve => { entered = resolve; });
    const body = new Promise<object>(resolve => { finish = resolve; });
    h.transport.mockResolvedValueOnce({ status: 429, ok: false, headers: new Headers({ 'Retry-After': '120' }),
      json: () => { entered(); return body; },
    });
    const pending = h.read();
    try {
      await bodyStarted;
      h.transport.mockImplementation(async () => new Response('{}'));
      await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
      expect(h.transport).toHaveBeenCalledOnce();
      h.state.endpoint = 'https://credit-b.example.test';
      await expect(h.read()).resolves.toEqual({});
      expect(h.transport).toHaveBeenCalledTimes(2);
    } finally {
      finish({});
      await expect(pending).rejects.toMatchObject({ statusCode: 429 });
    }
  });

  it('preserves the HTTP rejection when a retry deadline observer throws', async () => {
    const h = creditHarness();
    h.transport.mockResolvedValueOnce(h.limited());
    await expect(h.read({ onRetryAfter: () => { throw new Error('private observer details'); } }))
      .rejects.toMatchObject({ statusCode: 429 });
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('private observer details');
    expect(h.transport).toHaveBeenCalledOnce();
  });

  it('rechecks the refreshed physical endpoint before sending a 401 retry', async () => {
    const h = creditHarness();
    h.state.endpoint = 'https://credit-b.example.test';
    h.transport.mockResolvedValueOnce(h.limited());
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    h.state.endpoint = 'https://credit-a.example.test';
    h.transport.mockResolvedValueOnce(new Response('{"error":{"code":"TOKEN_EXPIRED"}}', { status: 401 }));
    h.refresh.mockImplementationOnce(async () => { h.state.endpoint = 'https://credit-b.example.test'; return true; });
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429, servedBaseUrl: 'https://credit-b.example.test' });
    expect(h.refresh).toHaveBeenCalledOnce();
    expect(h.transport).toHaveBeenCalledTimes(2);
  });

  it('awaits and preserves an async authorization refusal on a refreshed write', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response('{"error":{"code":"TOKEN_EXPIRED"}}', { status: 401 }));
    let allowed = true;
    const refresh = vi.fn(async () => { allowed = false; return true; });
    const request = createServerApiClient({
      fetch, locale: () => 'en', log: mocks.logger,
      auth: { getAccessToken: () => 'fixture-token', refresh, invalidateSession: vi.fn() },
    });
    const refusal = new Error('GROUP_SCHEDULE_NEEDS_CONFIRMATION');
    const prepareHop = vi.fn(async () => {
      await Promise.resolve();
      if (!allowed) throw refusal;
    });
    const beforeHop = vi.fn();
    await expect(request('/v1/conversations/group/messages', {
      method: 'POST', baseUrl: 'https://chat.example.test', body: { text: 'scheduled result' }, prepareHop, beforeHop,
    })).rejects.toBe(refusal);
    expect(refresh).toHaveBeenCalledOnce();
    expect(prepareHop).toHaveBeenCalledTimes(2);
    expect(beforeHop).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not clear a concurrent 429 when an earlier success arrives late', async () => {
    const h = creditHarness();
    let finish!: (response: Response) => void;
    h.transport.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const earlier = h.read();
    h.transport.mockResolvedValueOnce(h.limited());
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    finish(new Response('{"available":"9"}'));
    await expect(earlier).resolves.toEqual({ available: '9' });
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    expect(h.transport).toHaveBeenCalledTimes(2);
  });

  it.each(['account', 'generation', 'endpoint', 'disabled'] as const)('drops a credit result overtaken by %s change', async change => {
    const h = creditHarness();
    let finish!: (response: Response) => void;
    h.transport.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const pending = h.read();
    if (change === 'account') h.state.owner = 'member-b';
    if (change === 'generation') h.state.generation++;
    if (change === 'endpoint') h.state.endpoint = 'https://credit-b.example.test';
    if (change === 'disabled') h.state.enabled = false;
    finish(new Response('{"available":"9"}'));
    await expect(pending).rejects.toMatchObject({ statusCode: 409 });
    expect(h.transport).toHaveBeenCalledOnce();
  });

  it('shares a 503 Retry-After deadline for credit usage and isolates it by account/endpoint', async () => {
    vi.useFakeTimers();
    const h = creditHarness();
    try {
      h.transport.mockResolvedValueOnce(new Response('Service Unavailable', {
        status: 503,
        headers: { 'Retry-After': '90' },
      }));
      const physical = await h.read().catch((err: unknown) => err);
      expect(physical).toMatchObject({ statusCode: 503, retryAt: Date.now() + 90_000 });
      expect(isCreditUsageTransportGated(physical)).toBe(false);

      const gated = await h.read().catch((err: unknown) => err);
      expect(gated).toMatchObject({ statusCode: 503, retryAt: Date.now() + 90_000 });
      expect(isCreditUsageTransportGated(gated)).toBe(true);
      expect(h.transport).toHaveBeenCalledTimes(1);

      h.state.endpoint = 'https://credit-b.example.test';
      h.transport.mockResolvedValueOnce(new Response('{"available":"5"}'));
      await expect(h.read()).resolves.toEqual({ available: '5' });
      expect(h.transport).toHaveBeenCalledTimes(2);

      h.state.endpoint = 'https://credit-a.example.test';
      await expect(h.read()).rejects.toMatchObject({ statusCode: 503 });
      await vi.advanceTimersByTimeAsync(90_000);
      h.transport.mockResolvedValueOnce(new Response('{"available":"6"}'));
      await expect(h.read()).resolves.toEqual({ available: '6' });
      expect(h.transport).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });

  it('does not invent a transport deadline for 503 without Retry-After', async () => {
    const h = creditHarness();
    h.transport.mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));
    const error = await h.read().catch((err: unknown) => err);
    expect(error).toMatchObject({ statusCode: 503, retryAt: undefined });
    h.transport.mockResolvedValueOnce(new Response('{"available":"4"}'));
    await expect(h.read()).resolves.toEqual({ available: '4' });
    expect(h.transport).toHaveBeenCalledTimes(2);
  });

  it('keeps a Retry-After learned before a caller aborts a stalled 429 body', async () => {
    const h = creditHarness();
    const controller = new AbortController();
    let entered!: () => void;
    const bodyStarted = new Promise<void>(resolve => { entered = resolve; });
    h.transport.mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve({
      status: 429, ok: false, headers: new Headers({ 'Retry-After': '120' }),
      json: () => new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        entered();
      }),
    }));
    const pending = h.read({ signal: controller.signal });
    await bodyStarted;
    const reason = new Error('caller stopped waiting');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    expect(h.transport).toHaveBeenCalledOnce();
  });

  it('does not let an obsolete generation record a deadline for the new generation', async () => {
    const h = creditHarness();
    let finish!: (response: Response) => void;
    h.transport.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const pending = h.read();
    h.state.generation++;
    finish(h.limited());
    await expect(pending).rejects.toMatchObject({ statusCode: 409 });
    h.transport.mockResolvedValueOnce(new Response('{"available":"4"}'));
    await expect(h.read()).resolves.toEqual({ available: '4' });
    expect(h.transport).toHaveBeenCalledTimes(2);
  });

  it('does not throttle other routes, writes, explicit credentials or a 429 without a deadline', async () => {
    const h = creditHarness();
    h.transport.mockResolvedValueOnce(new Response('{}', { status: 429 }));
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    h.transport.mockResolvedValueOnce(h.limited());
    await expect(h.read()).rejects.toMatchObject({ statusCode: 429 });
    h.transport.mockImplementation(async () => new Response('{}'));
    await expect(h.fetch('/api/model-access/balance', { baseUrl: h.state.endpoint })).resolves.toEqual({});
    await expect(h.fetch('/api/model-access/models', { baseUrl: h.state.endpoint })).resolves.toEqual({});
    await expect(h.read({ method: 'POST', body: {} })).resolves.toEqual({});
    await expect(h.read({ token: 'explicit-fixture-token' })).resolves.toEqual({});
    expect(h.transport).toHaveBeenCalledTimes(6);
  });

  it('accepts 204 without a body while retaining malformed JSON rejection', async () => {
    mocks.netFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(serverApiFetch<void>('/api/plugins/example/reviews/mine', {
      baseUrl: 'https://api.example.invalid', method: 'DELETE',
    })).resolves.toBeUndefined();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
    mocks.netFetch.mockResolvedValueOnce(new Response('', { status: 200 }));
    await expect(serverApiFetch('/api/plugins/example/reviews/mine', {
      baseUrl: 'https://api.example.invalid',
    })).rejects.toMatchObject({ code: 'EMPTY_RESPONSE', statusCode: 200 });
  });

  it.each(['fetch', 'refresh'] as const)('cancels during %s without a late HTTP retry or logout', async stage => {
    const controller = new AbortController(), expired = new Error('query deadline expired');
    let entered!: () => void, finish!: (value: boolean) => void;
    const started = new Promise<void>(yes => { entered = yes; });
    const refreshing = new Promise<boolean>(yes => { finish = yes; });
    if (stage === 'fetch') {
      mocks.netFetch.mockImplementationOnce((_url: string, opts: RequestInit) => new Promise((_yes, no) => {
        opts.signal?.addEventListener('abort', () => no(opts.signal!.reason), { once: true });
        entered();
      }));
    } else {
      mocks.getAccessToken.mockReturnValue('token-a');
      mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }));
      mocks.refresh.mockImplementationOnce(() => { entered(); return refreshing; });
    }
    let observed: unknown;
    const result = serverApiFetch('/api/device-link/provider-shares/delegations/check', {
      baseUrl: 'https://api.example.invalid', signal: controller.signal,
    }).then(() => { observed = 'success'; }, error => { observed = error; });
    try {
      await started;
      controller.abort(expired);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(observed).toBe(expired);
      await result;
      finish(true);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      expect(mocks.invalidateSession).not.toHaveBeenCalled();
    } finally { finish(true); }
  });

  it.each([
    { retryAfter: '120', delay: 120_000 },
    { retryAfter: 'Wed, 07 Oct 2026 06:02:00 GMT', date: 'Wed, 07 Oct 2026 06:00:00 GMT', delay: 120_000 },
    { retryAfter: 'not-a-date', delay: undefined },
  ])('exposes a safe retry deadline for 429: $retryAfter', async ({ retryAfter, date, delay }) => {
    const now = Date.now();
    const headers = new Headers({ 'Retry-After': retryAfter });
    if (date) headers.set('Date', date);
    mocks.netFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: 'RATE_LIMITED', message: 'private upstream details' },
    }), { status: 429, headers }));
    try {
      await serverApiFetch('/api/device-link/provider-shares/delegations/check', {
        baseUrl: 'https://api.example.invalid', redactErrorDetails: true,
      });
      expect.fail('the verification must reject');
    } catch (error) {
      expect(error).toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 });
      if (!(error instanceof ServerApiError)) throw error;
      if (delay === undefined) expect(error.retryAt).toBeUndefined();
      else {
        expect(error).toHaveProperty('retryAt', expect.any(Number));
        expect(error.retryAt).toBeGreaterThanOrEqual(now + delay);
        expect(error.retryAt).toBeLessThanOrEqual(Date.now() + delay);
      }
    }
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('private upstream details');
  });

  it('reports a stalled response body as a temporary status-0 failure', async () => {
    mocks.netFetch.mockImplementationOnce((_url: string, opts: RequestInit) => Promise.resolve({
      ok: true,
      status: 200,
      json: () => new Promise((_yes, no) => {
        opts.signal?.addEventListener('abort', () => {
          const error = new Error('the body read was aborted');
          error.name = 'AbortError';
          no(error);
        }, { once: true });
      }),
    } as unknown as Response));
    try {
      await serverApiFetch('/api/device-link/devices', {
        baseUrl: 'https://api.example.invalid', timeoutMs: 5,
      });
      expect.fail('the stalled body must reject');
    } catch (error) {
      expect(error).toMatchObject({ code: 'NETWORK_ERROR', statusCode: 0 });
    }
  });

  it('keeps the 429 retry deadline when the response body stalls', async () => {
    const now = Date.now();
    const headers = new Headers({ 'Retry-After': '120' });
    mocks.netFetch.mockImplementationOnce((_url: string, opts: RequestInit) => Promise.resolve({
      ok: false,
      status: 429,
      headers,
      json: () => new Promise((_yes, no) => {
        opts.signal?.addEventListener('abort', () => {
          const error = new Error('the body read was aborted');
          error.name = 'AbortError';
          no(error);
        }, { once: true });
      }),
    } as unknown as Response));
    try {
      await serverApiFetch('/api/device-link/devices', {
        baseUrl: 'https://api.example.invalid', timeoutMs: 5,
      });
      expect.fail('the stalled body must reject');
    } catch (error) {
      expect(error).toBeInstanceOf(ServerApiError);
      expect(error).toHaveProperty('retryAt', expect.any(Number));
      expect((error as ServerApiError).retryAt).toBeGreaterThanOrEqual(now + 120_000);
    }
  });

  it('carries the base URL that actually served the 429 (servedBaseUrl) after a region-switching refresh', async () => {
    let baseUrl = 'https://resource.cn.example.com';
    mocks.getAccessToken.mockReturnValueOnce('token-cn').mockReturnValueOnce('token-global');
    mocks.refresh.mockImplementation(async () => {
      baseUrl = 'https://resource.global.example.com';
      return true;
    });
    mocks.netFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { code: 'TOKEN_EXPIRED' } }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': '60' }),
        json: async () => ({ error: { code: 'RATE_LIMITED', message: 'rate limited' } }),
      } as unknown as Response);
    const error = await serverApiFetch('/api/resource', {
      baseUrl: () => baseUrl,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServerApiError);
    expect((error as ServerApiError).statusCode).toBe(429);
    expect((error as ServerApiError).retryAt).toBeGreaterThan(Date.now());
    expect((error as ServerApiError).servedBaseUrl).toBe('https://resource.global.example.com');
  });

  it('keeps the 429 retry deadline when the caller deadline fires while the body stalls', async () => {
    const now = Date.now();
    const headers = new Headers({ 'Retry-After': '120' });
    mocks.netFetch.mockImplementationOnce((_url: string, opts: RequestInit) => Promise.resolve({
      ok: false,
      status: 429,
      headers,
      json: () => new Promise((_yes, no) => {
        opts.signal?.addEventListener('abort', () => {
          const error = new Error('the body read was aborted');
          error.name = 'AbortError';
          no(error);
        }, { once: true });
      }),
    } as unknown as Response));
    const controller = new AbortController();
    const expired = Object.assign(new Error('device directory read deadline'), { name: 'TimeoutError' });
    const pending = serverApiFetch('/api/device-link/devices', {
      baseUrl: 'https://api.example.invalid', signal: controller.signal,
    }).then(() => { throw new Error('the aborted request must not succeed'); }, (error: unknown) => error);
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(1));
    controller.abort(expired);
    const error = await pending;
    expect(error).toBe(expired);
    expect(error).toHaveProperty('retryAt', expect.any(Number));
    expect((error as { retryAt: number }).retryAt).toBeGreaterThanOrEqual(now + 120_000);
  });

  it('carries the already-known non-OK status on the abort reason when the body stalls', async () => {
    mocks.netFetch.mockImplementationOnce((_url: string, opts: RequestInit) => Promise.resolve({
      ok: false,
      status: 401,
      json: () => new Promise((_yes, no) => {
        opts.signal?.addEventListener('abort', () => {
          const error = new Error('the body read was aborted');
          error.name = 'AbortError';
          no(error);
        }, { once: true });
      }),
    } as unknown as Response));
    const controller = new AbortController();
    const expired = Object.assign(new Error('device directory read deadline'), { name: 'TimeoutError' });
    const pending = serverApiFetch('/api/device-link/devices', {
      baseUrl: 'https://api.example.invalid', signal: controller.signal,
    }).then(() => { throw new Error('the aborted request must not succeed'); }, (error: unknown) => error);
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(1));
    controller.abort(expired);
    const error = await pending;
    expect(error).toBe(expired);
    expect(error).toHaveProperty('httpStatus', 401);
  });

  it('does not attach a status when a 200 response body stalls', async () => {
    mocks.netFetch.mockImplementationOnce((_url: string, opts: RequestInit) => Promise.resolve({
      ok: true,
      status: 200,
      json: () => new Promise((_yes, no) => {
        opts.signal?.addEventListener('abort', () => {
          const error = new Error('the body read was aborted');
          error.name = 'AbortError';
          no(error);
        }, { once: true });
      }),
    } as unknown as Response));
    const controller = new AbortController();
    const expired = Object.assign(new Error('device directory read deadline'), { name: 'TimeoutError' });
    const pending = serverApiFetch('/api/device-link/devices', {
      baseUrl: 'https://api.example.invalid', signal: controller.signal,
    }).then(() => { throw new Error('the aborted request must not succeed'); }, (error: unknown) => error);
    await vi.waitFor(() => expect(mocks.netFetch).toHaveBeenCalledTimes(1));
    controller.abort(expired);
    const error = await pending;
    expect(error).toBe(expired);
    expect(error).not.toHaveProperty('httpStatus');
  });

  it('keeps the known status when our own deadline cuts a non-OK body short', async () => {
    mocks.getAccessToken.mockReturnValue('token-a');
    mocks.netFetch.mockImplementation((_url: string, opts: RequestInit) => Promise.resolve({
      ok: false,
      status: 401,
      json: () => new Promise((_yes, no) => {
        opts.signal?.addEventListener('abort', () => {
          const error = new Error('the body read was aborted');
          error.name = 'AbortError';
          no(error);
        }, { once: true });
      }),
    } as unknown as Response));
    const error = await serverApiFetch('/api/device-link/devices', {
      baseUrl: 'https://api.example.invalid', timeoutMs: 5,
    }).then(() => { throw new Error('the stalled body must reject'); }, (error: unknown) => error);
    expect(error).toBeInstanceOf(ServerApiError);
    expect((error as ServerApiError).statusCode).toBe(401);
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it('keeps an unfamiliar original error and its cause while redacting secrets before logging', async () => {
    const cause = Object.assign(new Error('proxy refused tunnel https://api.example.invalid/account/private-account#private-fragment'),
      { code: 'NEW_PROXY_FAILURE' });
    const error = new TypeError('fetch failed: https://api.example.invalid/?key=private-value', { cause });
    Object.assign(error, { request: { body: 'private request body', token: 'private-token' } });
    mocks.netFetch.mockRejectedValueOnce(error);
    await expect(serverApiFetch('/api/resource', { baseUrl: 'https://api.example.invalid' })).rejects.toBeTruthy();
    const logged = JSON.stringify(mocks.logger.error.mock.calls);
    expect(logged).toContain('fetch failed');
    expect(logged).toContain('proxy refused tunnel');
    expect(logged).toContain('NEW_PROXY_FAILURE');
    expect(logged).toContain('https://api.example.invalid');
    expect(logged).not.toContain('private-account');
    expect(logged).not.toContain('private-fragment');
    expect(logged).not.toContain('private-value');
    expect(logged).not.toContain('private request body');
    expect(logged).not.toContain('private-token');
  });

  it.each([
    { response: new Response('private display name'), logged: 'SyntaxError' },
    { response: { ok: true, status: 200,
      json: async () => { throw new TypeError('response stream closed'); } }, logged: 'response stream closed' },
  ])('logs a response failure without exposing its body or changing EMPTY_RESPONSE: $logged', async ({ response, logged }) => {
    mocks.netFetch.mockResolvedValueOnce(response);
    await expect(serverApiFetch('/api/resource', { baseUrl: 'https://api.example.invalid' }))
      .rejects.toMatchObject({ code: 'EMPTY_RESPONSE', statusCode: 200 });
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'response read failed', '/api/resource', { status: 200 }, logged,
    );
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('private display name');
  });

  it('TOKEN_EXPIRED refresh 后用新 token 和重新生成的 body 重试', async () => {
    mocks.getAccessToken.mockReturnValueOnce('token-a').mockReturnValueOnce('token-b');
    mocks.refresh.mockResolvedValue(true);
    mocks.netFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { code: 'TOKEN_EXPIRED' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      });
    const bodyFactory = vi
      .fn<() => { userName: string }>()
      .mockReturnValueOnce({ userName: 'Account A' })
      .mockReturnValueOnce({ userName: 'Account B' });

    await expect(
      serverApiFetch('/api/github/issues', {
        method: 'POST',
        bodyFactory,
        baseUrl: 'https://github-api.example.com',
      }),
    ).resolves.toEqual({ ok: true });

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledWith({ serverRejectedToken: true });
    expect(bodyFactory).toHaveBeenCalledTimes(2);
    expect(mocks.netFetch).toHaveBeenNthCalledWith(
      1,
      'https://github-api.example.com/api/github/issues',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Accept-Language': 'zh-CN',
          Authorization: 'Bearer token-a',
        }),
        body: JSON.stringify({ userName: 'Account A' }),
      }),
    );
    expect(mocks.netFetch).toHaveBeenNthCalledWith(
      2,
      'https://github-api.example.com/api/github/issues',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Accept-Language': 'zh-CN',
          Authorization: 'Bearer token-b',
        }),
        body: JSON.stringify({ userName: 'Account B' }),
      }),
    );
  });

  it('refresh 切换区域后重新解析业务端点，避免新 token 重试到旧区域', async () => {
    let baseUrl = 'https://resource.cn.example.com';
    mocks.getAccessToken.mockReturnValueOnce('token-cn').mockReturnValueOnce('token-global');
    mocks.refresh.mockImplementation(async () => {
      baseUrl = 'https://resource.global.example.com';
      return true;
    });
    mocks.netFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { code: 'TOKEN_EXPIRED' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      });
    const resolveBaseUrl = vi.fn(() => baseUrl);

    await expect(
      serverApiFetch('/api/resource', {
        baseUrl: resolveBaseUrl,
      }),
    ).resolves.toEqual({ ok: true });

    expect(resolveBaseUrl).toHaveBeenCalledTimes(2);
    expect(mocks.netFetch).toHaveBeenNthCalledWith(
      1,
      'https://resource.cn.example.com/api/resource',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token-cn' }),
      }),
    );
    expect(mocks.netFetch).toHaveBeenNthCalledWith(
      2,
      'https://resource.global.example.com/api/resource',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer token-global',
        }),
      }),
    );
  });

  it('ACCOUNT_UNAVAILABLE 不 refresh，直接完整退登', async () => {
    mocks.getAccessToken.mockReturnValue('token-a');
    mocks.invalidateSession.mockResolvedValue(undefined);
    mocks.netFetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: { code: 'ACCOUNT_UNAVAILABLE' } }),
    });

    await expect(
      serverApiFetch('/api/resource', {
        baseUrl: 'https://resource.example.com',
      }),
    ).rejects.toMatchObject({
      code: 'ACCOUNT_UNAVAILABLE',
      statusCode: 401,
    });

    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.invalidateSession).toHaveBeenCalledWith('account-unavailable');
  });

  it.each(['ACCOUNT_UNAVAILABLE', 'TOKEN_EXPIRED'])('a late %s cannot refresh, replay under, or sign out the next account', async (code) => {
    mocks.getAccessToken.mockReturnValue('test-token');
    mocks.netFetch.mockImplementationOnce(async () => {
      mocks.session++;
      return new Response(JSON.stringify({ error: { code } }), { status: 401 });
    });
    await expect(serverApiFetch('/api/resource', { method: 'POST', baseUrl: 'https://resource.example.test' }))
      .rejects.toMatchObject({ code, statusCode: 401 });
    expect(mocks.netFetch).toHaveBeenCalledOnce();
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
  });

  it('does not replay a request when the account changes while its token is refreshed', async () => {
    mocks.getAccessToken.mockReturnValue('test-token');
    mocks.refresh.mockImplementationOnce(async () => { mocks.session++; return true; });
    mocks.netFetch.mockImplementation(async () =>
      new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }));
    await expect(serverApiFetch('/api/resource', { method: 'POST', baseUrl: 'https://resource.example.test' }))
      .rejects.toMatchObject({ code: 'TOKEN_EXPIRED', statusCode: 401 });
    expect(mocks.netFetch).toHaveBeenCalledOnce();
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
  });

  it.each(['ACCOUNT_UNAVAILABLE', 'TOKEN_EXPIRED'])('detached teardown %s cannot refresh or invalidate the next account', async (code) => {
    mocks.getAccessToken.mockReturnValue('test-new-token');
    mocks.netFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: { code } }) });
    await expect(serverApiFetch('/api/resource', {
      baseUrl: 'https://old-resource.example.test', token: 'test-old-token',
      skipAutoRefresh: true, skipSessionInvalidation: true,
    })).rejects.toMatchObject({ code, statusCode: 401 });
    expect(mocks.netFetch).toHaveBeenCalledWith('https://old-resource.example.test/api/resource',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-old-token' }) }));
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
    expect(mocks.getAccessToken).not.toHaveBeenCalled();
  });

  it.each([
    ['read', 'ACCOUNT_UNAVAILABLE'], ['select', 'TOKEN_EXPIRED'], ['renew', 'ACCOUNT_UNAVAILABLE'],
  ] as const)('cancels the automation host %s request when its account changes', async (action, code) => {
    const { pluginAutomationAccount } = await import('../device-link/pluginAutomationHost.desktop.js');
    mocks.ownerScope = 'cloud:account-a:1';
    mocks.getAccessToken.mockReturnValue('test-token-a');
    let finish!: (response: Response) => void;
    mocks.netFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    const account = pluginAutomationAccount('public/cindy-contacts');
    const requests = {
      read: () => account.read(),
      select: () => account.select(1, true),
      renew: () => account.run('renew', 'test-run', new AbortController().signal),
    };
    const pending = requests[action]();
    expect(mocks.netFetch).toHaveBeenCalledOnce();
    const requestSignal: AbortSignal = mocks.netFetch.mock.calls[0][1].signal;
    for (const invalidate of mocks.ownerInvalidations) invalidate();
    mocks.ownerScope = 'cloud:account-b:2';
    finish(new Response(JSON.stringify({ error: { code } }), { status: 401 }));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestSignal.aborted).toBe(true);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
    expect(mocks.ownerInvalidations.size).toBe(0);
  });

  it('retries a host selection for the same account and releases its listener on success', async () => {
    const { pluginAutomationAccount } = await import('../device-link/pluginAutomationHost.desktop.js');
    mocks.getAccessToken.mockReturnValue('test-token');
    mocks.refresh.mockResolvedValueOnce(true);
    const choice = { revision: 2, selected: true, isPrimary: true, deviceName: 'Home' };
    mocks.netFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(choice)));
    await expect(pluginAutomationAccount('public/cindy-contacts').select(1, true)).resolves.toEqual(choice);
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(mocks.ownerInvalidations.size).toBe(0);
  });

  it('keeps legacy local selection available without sending either cross-device mutation', async () => {
    const { pluginAutomationAccount } = await import('../device-link/pluginAutomationHost.desktop.js');
    const legacyHost = { revision: 1, selected: true, isPrimary: true, deviceName: 'Home' };
    const cleared = { revision: 2, selected: false, isPrimary: false, deviceName: null };
    mocks.netFetch
      .mockResolvedValueOnce(new Response(JSON.stringify(legacyHost)))
      .mockResolvedValueOnce(new Response(JSON.stringify(cleared)));
    const account = pluginAutomationAccount('public/cindy-contacts');
    const role = await account.read();
    expect(account.prepareCrossDeviceSelection(role, { targetDeviceId: 'other' })).toBeNull();
    expect(account.prepareCrossDeviceSelection(role, { clearAnyDevice: true })).toBeNull();
    expect(mocks.netFetch).toHaveBeenCalledOnce();
    await expect(account.select(role.revision, false)).resolves.toEqual(cleared);
    expect(JSON.parse(mocks.netFetch.mock.calls[1][1].body))
      .toEqual({ key: 'public/cindy-contacts', revision: 1, useThisDevice: false });
  });

  it.each([
    { change: { targetDeviceId: 'other' }, selected: true, deviceId: 'other' },
    { change: { clearAnyDevice: true }, selected: false, deviceId: null },
  ])('verifies the account state returned for $change', async ({ change, selected, deviceId }) => {
    const { pluginAutomationAccount } = await import('../device-link/pluginAutomationHost.desktop.js');
    const role = { revision: 1, selected: true, isPrimary: false, deviceName: 'Home', deviceId: 'home' };
    const updatedRole = { revision: 2, selected, isPrimary: false, deviceName: selected ? 'Other' : null, deviceId };
    mocks.netFetch
      .mockResolvedValueOnce(new Response(JSON.stringify(updatedRole)))
      .mockResolvedValueOnce(new Response(JSON.stringify(role)));
    const account = pluginAutomationAccount('public/cindy-contacts');
    const select = account.prepareCrossDeviceSelection(role, change)!;
    await expect(select()).resolves.toEqual(updatedRole);
    expect(JSON.parse(mocks.netFetch.mock.calls[0][1].body))
      .toEqual({ key: 'public/cindy-contacts', revision: 1, useThisDevice: false, ...change });
    await expect(select()).rejects.toThrow('The automation host selection could not be verified');
    expect(mocks.netFetch).toHaveBeenCalledTimes(2);
  });

  it.each(['INVALID_TOKEN', 'UNAUTHORIZED'])('%s refresh 一次后重试', async (code) => {
    mocks.getAccessToken.mockReturnValueOnce('token-a').mockReturnValueOnce('token-b');
    mocks.refresh.mockResolvedValue(true);
    mocks.netFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { code } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      });

    await expect(
      serverApiFetch('/api/resource', {
        baseUrl: 'https://resource.example.com',
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledWith({ serverRejectedToken: true });
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
  });

  it('refresh 后仍返回可恢复 401 时完整退登', async () => {
    mocks.getAccessToken.mockReturnValue('token-a');
    mocks.refresh.mockResolvedValue(true);
    mocks.invalidateSession.mockResolvedValue(undefined);
    mocks.netFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { code: 'TOKEN_EXPIRED' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { code: 'UNAUTHORIZED' } }),
      });

    await expect(
      serverApiFetch('/api/resource', {
        baseUrl: 'https://resource.example.com',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 });
    expect(mocks.invalidateSession).toHaveBeenCalledWith('resource-unauthorized-after-refresh');
  });

  it.each([
    { name: '403', response: { ok: false, status: 403, json: async () => ({}) } },
    { name: 'network failure', response: new Error('offline') },
  ])('$name 不触发退登', async ({ response }) => {
    mocks.getAccessToken.mockReturnValue('token-a');
    if (response instanceof Error) mocks.netFetch.mockRejectedValue(response);
    else mocks.netFetch.mockResolvedValue(response);

    await expect(
      serverApiFetch('/api/resource', {
        baseUrl: 'https://resource.example.com',
      }),
    ).rejects.toBeTruthy();
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
  });

  it('redacted requests do not persist upstream messages, bodies, or network errors', async () => {
    mocks.getAccessToken.mockReturnValue('token-a');
    mocks.netFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: async () => ({
          error: {
            code: 'PROVIDER_PRIVATE_FAILURE',
            message: 'merchant private response body',
          },
        }),
      })
      .mockRejectedValueOnce(new Error('network URL contained private detail', { cause: { code: 'ECONNRESET' } }));

    await expect(
      serverApiFetch('/api/billing/orders/order-1', {
        baseUrl: 'https://model-access.example.com',
        redactErrorDetails: true,
      }),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      statusCode: 502,
      message: '请求失败 (502)',
    });
    await expect(
      serverApiFetch('/api/billing/orders/order-1', {
        baseUrl: 'https://model-access.example.com',
        redactErrorDetails: true,
      }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR', statusCode: 0 });

    const logged = JSON.stringify({
      error: mocks.logger.error.mock.calls,
      warn: mocks.logger.warn.mock.calls,
    });
    expect(logged).not.toContain('PROVIDER_PRIVATE_FAILURE');
    expect(logged).not.toContain('merchant private response body');
    expect(logged).not.toContain('private detail');
    expect(logged).not.toContain('order-1');
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'serverApiFetch.redacted_not_ok',
      'path=/api/billing/orders',
      'method=GET',
      'status=502',
      'code=INTERNAL_ERROR',
    );
    expect(mocks.logger.error).toHaveBeenCalledWith(
      'serverApiFetch.redacted_network_error',
      'path=/api/billing/orders',
      'method=GET',
      'code=ECONNRESET',
      expect.stringMatching(/^ms=\d+$/),
    );
    expect(mocks.logger.error).toHaveBeenCalledOnce();
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
  });

  it.each(['bodyFactory', 'serialization'] as const)('classifies %s failures as UNKNOWN before fetch', async failure => {
    const rejectBody = () => { throw Object.assign(new Error('PRIVATE_REQUEST_BODY'), { code: 'ENOTFOUND' }); };
    const bodyOptions = failure === 'bodyFactory' ? { bodyFactory: rejectBody } : { body: { toJSON: rejectBody } };
    await expect(serverApiFetch('/api/private-resource?token=PRIVATE_QUERY', {
      ...bodyOptions, baseUrl: 'https://api.example.invalid', method: 'POST',
      logLabel: '/api/resource', redactErrorDetails: true,
    })).rejects.toMatchObject({ code: 'NETWORK_ERROR', statusCode: 0 });

    expect(mocks.netFetch).not.toHaveBeenCalled();
    expect(mocks.logger.error.mock.calls).toEqual([[
      'serverApiFetch.redacted_network_error', 'path=/api/resource', 'method=POST', 'code=UNKNOWN', expect.stringMatching(/^ms=\d+$/),
    ]]);
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('distinguishes a local timeout from an external cancellation with a private reason', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const reason = Object.assign(new Error('PRIVATE_ABORT_REASON'), { code: 'ETIMEDOUT' });
      mocks.netFetch.mockImplementationOnce(() => new Promise(() => {}));
      mocks.netFetch.mockImplementationOnce(() => new Promise(() => {}));
      const options = { baseUrl: 'https://api.example.invalid', timeoutMs: 25, redactErrorDetails: true };

      const timedOut = expect(serverApiFetch('/api/resource', options)).rejects.toMatchObject({
        code: 'NETWORK_ERROR', statusCode: 0,
      });
      await vi.advanceTimersByTimeAsync(25);
      await timedOut;

      const aborted = expect(serverApiFetch('/api/resource', { ...options, signal: controller.signal })).rejects.toBe(reason);
      await vi.advanceTimersByTimeAsync(5);
      controller.abort(reason);
      await aborted;

      expect(mocks.logger.error.mock.calls).toEqual([[
        'serverApiFetch.redacted_network_error', 'path=/api/resource', 'method=GET', 'code=CLIENT_TIMEOUT', 'ms=25',
      ]]);
      expect(mocks.logger.debug.mock.calls).toEqual([[
        'serverApiFetch.redacted_network_error', 'path=/api/resource', 'method=GET', 'code=ABORTED', 'ms=5',
      ]]);
      expect(mocks.logger.warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('⚠️ logLabel 路由模板代替真实 path 记日志（插件 ID 在浅层、redactedLogPath 挡不住）', async () => {
    mocks.getAccessToken.mockReturnValue('token-a');
    mocks.netFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ error: { code: 'X', message: 'plugin cindy-github not found' } }),
      })
      .mockRejectedValueOnce(new Error('boom cindy-github'));

    await expect(
      serverApiFetch('/api/plugins/cindy-github/releases/rel-9/download', {
        baseUrl: 'https://plugins.example.com',
        redactErrorDetails: true,
        logLabel: '/api/plugins',
      }),
    ).rejects.toBeTruthy();
    await expect(
      serverApiFetch('/api/plugins/cindy-github', {
        baseUrl: 'https://plugins.example.com',
        redactErrorDetails: true,
        logLabel: '/api/plugins',
      }),
    ).rejects.toBeTruthy();

    const logged = JSON.stringify({
      error: mocks.logger.error.mock.calls,
      warn: mocks.logger.warn.mock.calls,
    });
    expect(logged).not.toContain('cindy-github');
    expect(logged).not.toContain('rel-9');
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'serverApiFetch.redacted_not_ok',
      'path=/api/plugins',
      'method=GET',
      'status=404',
      'code=HTTP_404',
    );
  });

  it('logLabel 在非 redact 分支也代替真实 path 且省掉 msg（上游 msg 可能回显身份）', async () => {
    mocks.getAccessToken.mockReturnValue('token-a');
    mocks.netFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({
        error: { code: 'SKILL_NOT_FOUND', message: 'skill secret-skill-name not found' },
      }),
    });
    await expect(
      serverApiFetch('/api/skills-hub/skills/secret-skill-name', {
        baseUrl: 'https://skills.example.com',
        logLabel: '/api/skills-hub',
      }),
    ).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' });
    const logged = JSON.stringify(mocks.logger.warn.mock.calls);
    expect(logged).not.toContain('secret-skill-name');
    expect(logged).not.toContain('msg=');
    expect(logged).toContain('path=/api/skills-hub');
    expect(logged).toContain('code=SKILL_NOT_FOUND');
  });

  it.each(['providers', 'credentials'])('logs the BYOK %s endpoint and allowed upstream code without response details', async (endpoint) => {
    mocks.netFetch.mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => ({
        error: { code: 'ORG_AI_GATEWAY_ERROR', message: 'private upstream body' },
        apiKey: 'invalid-test-secret',
      }),
    });
    const path = `/api/model-access/byok/${endpoint}`;
    await expect(serverApiFetch(`${path}?schemaVersion=1`, {
      baseUrl: 'https://model-access.example.com',
      redactErrorDetails: true,
      logLabel: path,
      allowedRedactedErrorCodes: ['ORG_AI_GATEWAY_ERROR'],
    })).rejects.toMatchObject({ code: 'ORG_AI_GATEWAY_ERROR', message: '请求失败 (502)' });
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'serverApiFetch.redacted_not_ok',
      `path=${path}`,
      'method=GET',
      'status=502',
      'code=ORG_AI_GATEWAY_ERROR',
    );
    const logged = JSON.stringify(mocks.logger.warn.mock.calls);
    expect(logged).not.toContain('private upstream body');
    expect(logged).not.toContain('invalid-test-secret');
    expect(logged).not.toContain('schemaVersion');
  });

  it('surfaces only explicitly allowed business codes on redacted requests', async () => {
    mocks.getAccessToken.mockReturnValue('token-a');
    mocks.netFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          error: {
            code: 'PLAN_CHANGE_NOT_AVAILABLE',
            message: 'private subscription detail',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          error: {
            code: 'PRIVATE_SUBSCRIPTION_STATE',
            message: 'another private subscription detail',
          },
        }),
      });

    await expect(
      serverApiFetch('/api/billing/subscription/plan-change-quotes', {
        baseUrl: 'https://model-access.example.com',
        redactErrorDetails: true,
        allowedRedactedErrorCodes: ['PLAN_CHANGE_NOT_AVAILABLE'],
      }),
    ).rejects.toMatchObject({
      code: 'PLAN_CHANGE_NOT_AVAILABLE',
      statusCode: 409,
      message: '请求失败 (409)',
    });
    await expect(
      serverApiFetch('/api/billing/subscription/plan-change-quotes', {
        baseUrl: 'https://model-access.example.com',
        redactErrorDetails: true,
        allowedRedactedErrorCodes: ['PLAN_CHANGE_NOT_AVAILABLE'],
      }),
    ).rejects.toMatchObject({
      code: 'HTTP_409',
      statusCode: 409,
      message: '请求失败 (409)',
    });

    const logged = JSON.stringify(mocks.logger.warn.mock.calls);
    expect(logged).toContain('code=PLAN_CHANGE_NOT_AVAILABLE');
    expect(logged).not.toContain('private subscription detail');
    expect(logged).not.toContain('PRIVATE_SUBSCRIPTION_STATE');
  });

  it('does not auto-refresh on 401 when no Authorization token was sent', async () => {
    mocks.getAccessToken.mockReturnValue(null);
    mocks.netFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: { code: 'UNAUTHORIZED', message: '缺少 Bearer token' } }),
    });

    await expect(
      serverApiFetch('/api/device-link/devices', {
        baseUrl: 'https://device-link.example.com',
      }),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      statusCode: 401,
    });

    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.invalidateSession).not.toHaveBeenCalled();
  });

  it.each([
    { status: 502, body: '<html>502 Bad Gateway</html>', randomValue: 0, expectedDelay: 200 },
    { status: 503, body: 'Service Temporarily Unavailable', randomValue: 0.5, expectedDelay: 400 },
    { status: 504, body: '<html>504 Gateway Time-out</html>', randomValue: 0.999, expectedDelay: 599 },
  ])('retries once with bounded jitter on transient gateway $status when opted in', async ({ status, body, randomValue, expectedDelay }) => {
    vi.useFakeTimers();
    try {
      const transport = vi.fn()
        .mockResolvedValueOnce(new Response(body, { status }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      const client = createServerApiClient({
        fetch: transport,
        locale: () => 'zh-CN',
        log: mocks.logger,
        auth: { getAccessToken: () => 'token-a', refresh: mocks.refresh, invalidateSession: mocks.invalidateSession },
        random: () => randomValue,
      });

      const pending = client('/api/device-link/provider-shares/delegations/check', {
        method: 'POST',
        body: { shareId: 'share-1' },
        baseUrl: 'https://device-link.example.invalid',
        timeoutMs: 15_000,
        transientGatewayRetries: 1,
        logLabel: '/api/device-link/provider-shares/delegations/check',
        redactErrorDetails: true,
      });

      await vi.advanceTimersByTimeAsync(expectedDelay - 1);
      expect(transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ ok: true });
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { label: 'default opt-out 502', status: 502, body: '{}', retry: undefined, headers: undefined },
    { label: '429 with Retry-After', status: 429, body: JSON.stringify({ error: { code: 'RATE_LIMITED' } }), retry: 1 as const, headers: { 'Retry-After': '120' } },
    { label: '400 bad request', status: 400, body: JSON.stringify({ error: { code: 'BAD_REQUEST' } }), retry: 1 as const, headers: undefined },
    { label: '404 not found', status: 404, body: JSON.stringify({ error: { code: 'NOT_FOUND' } }), retry: 1 as const, headers: undefined },
    { label: '500 internal error', status: 500, body: JSON.stringify({ error: { code: 'INTERNAL_ERROR' } }), retry: 1 as const, headers: undefined },
    { label: 'structured app 503', status: 503, body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'The assigned executor is busy' } }), retry: 1 as const, headers: undefined },
  ])('never retries $label', async ({ status, body, retry, headers }) => {
    vi.useFakeTimers();
    try {
      const transport = vi.fn().mockResolvedValueOnce(new Response(body, { status, headers }));
      const client = createServerApiClient({
        fetch: transport,
        locale: () => 'zh-CN',
        log: mocks.logger,
        auth: { getAccessToken: () => 'token-a', refresh: mocks.refresh, invalidateSession: mocks.invalidateSession },
        random: () => 0,
      });

      const rejected = client('/api/device-link/provider-shares/delegations', {
        method: 'POST',
        body: { shareId: 'share-1' },
        baseUrl: 'https://device-link.example.invalid',
        timeoutMs: 15_000,
        ...(retry !== undefined ? { transientGatewayRetries: retry } : {}),
        redactErrorDetails: true,
      }).catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(1_000);
      const error = await rejected;
      expect(error).toBeInstanceOf(ServerApiError);
      expect((error as ServerApiError).statusCode).toBe(status);
      if (status === 429) expect((error as ServerApiError).retryAt).toBeGreaterThan(Date.now());
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps consecutive 502 retries to one attempt and preserves redacted ServerApiError', async () => {
    vi.useFakeTimers();
    try {
      const transport = vi.fn().mockImplementation(async () => new Response(
        JSON.stringify({ error: { code: 'SECRET_UPSTREAM_CODE', message: 'private gateway detail' } }),
        { status: 502 },
      ));
      const client = createServerApiClient({
        fetch: transport,
        locale: () => 'zh-CN',
        log: mocks.logger,
        auth: { getAccessToken: () => 'token-a', refresh: mocks.refresh, invalidateSession: mocks.invalidateSession },
        random: () => 0,
      });

      const pending = client('/api/device-link/provider-shares/secret-share-id/check', {
        method: 'POST',
        baseUrl: 'https://device-link.example.invalid',
        timeoutMs: 15_000,
        transientGatewayRetries: 1,
        logLabel: '/api/device-link/provider-shares/delegations/check',
        redactErrorDetails: true,
      }).catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(5_000);
      const error = await pending;
      expect(error).toBeInstanceOf(ServerApiError);
      expect(error).toMatchObject({
        code: 'INTERNAL_ERROR',
        statusCode: 502,
        message: '请求失败 (502)',
        servedBaseUrl: 'https://device-link.example.invalid',
      });
      expect(transport).toHaveBeenCalledTimes(2);
      const logged = JSON.stringify({ debug: mocks.logger.debug.mock.calls, warn: mocks.logger.warn.mock.calls });
      expect(logged).not.toContain('secret-share-id');
      expect(logged).not.toContain('private gateway detail');
      expect(logged).not.toContain('SECRET_UPSTREAM_CODE');
      expect(logged).toContain('path=/api/device-link/provider-shares/delegations/check');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['abort-during-backoff', 'insufficient-timeout', 'scope-change-before-backoff', 'scope-change-during-backoff'] as const)(
    'stops transient retry immediately on %s',
    async scenario => {
      vi.useFakeTimers();
      try {
        let scopeCurrent = true;
        const scopeError = new Error('scope changed');
        const controller = new AbortController();
        const abortReason = new Error('caller cancelled');
        const transport = vi.fn().mockImplementationOnce(async () => {
          if (scenario === 'scope-change-before-backoff') scopeCurrent = false;
          if (scenario === 'insufficient-timeout') await vi.advanceTimersByTimeAsync(700);
          return new Response('<html>502</html>', { status: 502 });
        });
        const client = createServerApiClient({
          fetch: transport,
          locale: () => 'zh-CN',
          log: mocks.logger,
          auth: { getAccessToken: () => 'token-a', refresh: mocks.refresh, invalidateSession: mocks.invalidateSession },
          random: () => 0.5,
        });

        const pending = client('/api/device-link/provider-shares/delegations', {
          method: 'POST',
          baseUrl: () => {
            if (!scopeCurrent) throw scopeError;
            return 'https://device-link.example.invalid';
          },
          timeoutMs: scenario === 'insufficient-timeout' ? 1_200 : 15_000,
          signal: controller.signal,
          transientGatewayRetries: 1,
          redactErrorDetails: true,
        }).catch((error: unknown) => error);

        if (scenario === 'abort-during-backoff') {
          await vi.advanceTimersByTimeAsync(100);
          controller.abort(abortReason);
          expect(await pending).toBe(abortReason);
        } else if (scenario === 'scope-change-during-backoff') {
          await vi.advanceTimersByTimeAsync(100);
          scopeCurrent = false;
          await vi.advanceTimersByTimeAsync(400);
          expect(await pending).toBe(scopeError);
        } else if (scenario === 'scope-change-before-backoff') {
          await vi.advanceTimersByTimeAsync(0);
          expect(await pending).toBe(scopeError);
        } else {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(await pending).toMatchObject({ statusCode: 502 });
        }
        expect(transport).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { stage: 'fetch', status: null, random: 0, hopMs: 1500, extra: [] },
    { stage: 'body', status: null, random: 0, hopMs: 1500, extra: ['headersMs=300'] },
    { stage: 'fetch', status: 502, random: 0, hopMs: 1000, extra: ['backoffMs=200'] },
    { stage: 'fetch', status: 504, random: 0.999, hopMs: 601, extra: ['backoffMs=599'] },
    { stage: 'body', status: 401, random: 0, hopMs: 800, extra: ['headersMs=300', 'refreshMs=400'] },
  ])('attributes a shared GET deadline at $stage after $status without logging request data', async ({ stage, status, random, hopMs, extra }) => {
    vi.useFakeTimers();
    try {
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      const transport = vi.fn();
      if (status) transport.mockImplementationOnce(async () => {
        await wait(300);
        return new Response('{}', { status });
      });
      transport.mockImplementationOnce(async () => {
        if (stage === 'fetch') return new Promise<Response>(() => {});
        await wait(300);
        return { ok: true, status: 200, json: () => new Promise(() => {}) };
      });
      const client = createServerApiClient({
        fetch: transport, locale: () => 'en', log: mocks.logger, random: () => random,
        auth: { getAccessToken: () => 'private-token', refresh: async () => { await wait(400); return true; },
          invalidateSession: mocks.invalidateSession },
      });
      const pending = client('/api/device-link/provider-shares/received?private-query', {
        baseUrl: 'https://private.example.invalid', timeoutMs: 1500, transientGatewayRetries: 1, redactErrorDetails: true,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1500);
      expect(await pending).toMatchObject({ code: 'NETWORK_ERROR', statusCode: 0 });
      expect(transport).toHaveBeenCalledTimes(status ? 2 : 1);
      expect(mocks.invalidateSession).not.toHaveBeenCalled();
      expect(mocks.logger.warn).not.toHaveBeenCalled();
      expect(mocks.logger.error.mock.calls).toEqual([[
        'serverApiFetch.redacted_network_error', 'path=/api/device-link/provider-shares', 'method=GET',
        'code=CLIENT_TIMEOUT', 'ms=' + hopMs, 'phase=' + stage, 'budgetMs=1500', 'hopBudgetMs=' + hopMs, ...extra,
      ]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns timeout without invalidating session when 401 refresh finishes after deadline', async () => {
    vi.useFakeTimers();
    try {
      const invalidateSession = vi.fn();
      const refresh = vi.fn(async () => {
        vi.setSystemTime(Date.now() + 1_600);
        return true;
      });
      const transport = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401 }),
      );
      const client = createServerApiClient({
        fetch: transport,
        locale: () => 'zh-CN',
        log: mocks.logger,
        auth: { getAccessToken: () => 'token-a', refresh, invalidateSession },
        random: () => 0,
      });

      const error = await client('/api/device-link/provider-shares', {
        method: 'GET',
        baseUrl: 'https://device-link.example.invalid',
        timeoutMs: 1_500,
        transientGatewayRetries: 1,
        redactErrorDetails: true,
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ServerApiError);
      expect(error).toMatchObject({ code: 'NETWORK_ERROR', statusCode: 0 });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(invalidateSession).not.toHaveBeenCalled();
      expect(mocks.logger.warn.mock.calls).toEqual([[
        'serverApiFetch.redacted_not_ok', 'path=/api/device-link/provider-shares', 'method=GET', 'status=0', 'code=NETWORK_ERROR',
      ]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces timeoutMs and caller abort even when fetch or response.json ignores signal', async () => {
    vi.useFakeTimers();
    try {
      const hangingFetch = vi.fn(() => new Promise<Response>(() => {}));
      const client = createServerApiClient({
        fetch: hangingFetch,
        locale: () => 'en',
        log: mocks.logger,
        auth: { getAccessToken: () => 'token-a', refresh: vi.fn(async () => false), invalidateSession: vi.fn() },
      });

      const timedOut = client('/v1/me', {
        baseUrl: 'https://chat.example.invalid',
        timeoutMs: 1_000,
        redactErrorDetails: true,
      }).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await timedOut).toMatchObject({ code: 'NETWORK_ERROR', statusCode: 0 });

      const cancelBody = vi.fn(async () => undefined);
      const hangingBodyFetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: { cancel: cancelBody },
        json: () => new Promise(() => {}),
      }) as unknown as Response);
      const bodyClient = createServerApiClient({
        fetch: hangingBodyFetch,
        locale: () => 'en',
        log: mocks.logger,
        auth: { getAccessToken: () => 'token-a', refresh: vi.fn(async () => false), invalidateSession: vi.fn() },
      });

      const caller = new AbortController();
      const abortReason = new Error('CALLER_INVALIDATED');
      const aborted = bodyClient('/v1/actors', {
        baseUrl: 'https://chat.example.invalid',
        timeoutMs: 10_000,
        signal: caller.signal,
        redactErrorDetails: true,
      }).catch((err: unknown) => err);
      await Promise.resolve();
      caller.abort(abortReason);
      expect(await aborted).toBe(abortReason);
      expect(cancelBody).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
