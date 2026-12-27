import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { __testing as authOwnerTesting, invalidateMobileAuthOwnerForSwitch, rememberMobileAccessToken, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { i18n } from '@/i18n';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { serializeMobileDebugRecord } from '@/debug/mobileDebugRecord';
import {
  ApiError,
  apiFetchRaw,
  registerAccountUnavailableHandler,
} from '@/api/client';
import { __testing as relayRoutingTesting, setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
const nativeMedia = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@/device-link/agentNetMediaApi', () => ({ mobileAgentNetMediaRequest: nativeMedia.request }));

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('apiFetchRaw', () => {
  afterEach(() => {
    nativeMedia.request.mockReset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setMobileDebugSink(undefined);
  });
  it('routes an encrypted reference through its native adapter without passing the account token to it or HTTP', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const value = { getUrl: 'file:///unit-cache/decrypted', expiresAt: '2099-01-01T00:00:00Z' };
    nativeMedia.request.mockResolvedValue({ handled: true, value });
    await expect(apiFetchRaw('/api/device-link/media/presign-get', { baseUrl: 'https://relay.example.invalid',
      method: 'POST', body: { key: 'agent-net-v3/public-unit-reference' }, token: 'unit-account-token' })).resolves.toBe(value);
    expect(nativeMedia.request.mock.calls[0][1]).not.toHaveProperty('token');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects a native media result when the caller scope changes while the native operation is pending', async () => {
    let finish!: (result: unknown) => void, current = true;
    nativeMedia.request.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const work = apiFetchRaw('/api/device-link/media/presign-get', { baseUrl: 'https://relay.example.invalid', method: 'POST',
      body: { key: 'agent-net-v3/public-unit-reference' }, assertCurrent: () => { if (!current) throw new Error('OWNER_CHANGED'); } });
    const rejected = expect(work).rejects.toThrow('OWNER_CHANGED');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 1, timeout: 80 });
    current = false; finish({ handled: true, value: {} }); await rejected;
  });

  it('passes an explicit redirect refusal to the native transport', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await apiFetchRaw('/api/shares', { baseUrl: 'https://share.example.invalid', redirect: 'error' });
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
  });

  it.each([
    { response: new Response('private response body'), logged: 'SyntaxError' },
    { response: { ok: true, status: 200,
      json: async () => { throw new TypeError('response stream closed'); } }, logged: 'response stream closed' },
  ])(
    'rejects a failed successful-response body and logs its cause without body excerpts: $logged', async ({ response, logged }) => {
      const logs: string[] = [];
      setMobileDebugSink((level, scope, args) => { logs.push(serializeMobileDebugRecord(level, scope, args)); });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
      await expect(apiFetchRaw('/api/resource', { baseUrl: 'https://api.example.invalid' }))
        .rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 200 });
      expect(logs.join('')).toContain(logged);
      expect(logs.join('')).not.toContain('private response body');
    },
  );

  it('logs the original transport cause through the existing redactor before mapping the UI error', async () => {
    const logs: string[] = [];
    setMobileDebugSink((level, scope, args) => { logs.push(serializeMobileDebugRecord(level, scope, args)); });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Network request failed', {
      cause: new Error('proxy rejected CONNECT https://api.example.invalid/?key=private-key'),
    })));
    await expect(apiFetchRaw('/api/resource', { baseUrl: 'https://api.example.invalid' }))
      .rejects.toMatchObject({ code: 'NETWORK_UNAVAILABLE' });
    expect(logs.join('')).toContain('proxy rejected CONNECT');
    expect(logs.join('')).not.toContain('private-key');
  });

  it('still accepts an explicitly empty 204 response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    await expect(apiFetchRaw('/api/resource', { baseUrl: 'https://api.example.invalid' })).resolves.toBeNull();
  });

  it('sends extra headers without letting them replace auth or content type', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
    vi.stubGlobal('fetch', fetch);
    await apiFetchRaw('/v1/preferences', { baseUrl: 'https://chat.example.invalid', token: 'tok',
      headers: { 'X-Chat-Actor': 'actor-1', Authorization: 'Bearer other', 'Content-Type': 'text/plain' } });
    expect(fetch.mock.calls[0]![1].headers).toMatchObject({ 'X-Chat-Actor': 'actor-1', Authorization: 'Bearer tok', 'Content-Type': 'application/json' });
  });

  it.each([
    ['RN', new TypeError('Network request failed')],
    ['Expo Android DNS', new Error('fetch failed: java.net.UnknownHostException: Unable to resolve host "relay.example.invalid": No address associated with hostname')],
  ])('classifies %s offline failures as localized NETWORK_UNAVAILABLE', async (_runtime, transportError) => {
    const log = vi.fn();
    setMobileDebugSink(log);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(transportError));

    const err = await apiFetchRaw('/api/auth/login', { baseUrl: 'https://auth.example.invalid' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('NETWORK_UNAVAILABLE');
    expect((err as ApiError).message).toBe(i18n.t('apiErrors.networkUnavailable', { webHint: '' }));
    expect(log).toHaveBeenCalledWith('warn', 'network', ['request failed', transportError]);
  });

  it.each([
    'fetch failed: javax.net.ssl.SSLHandshakeException: Certificate rejected',
    'fetch failed: java.lang.SecurityException: Permission denied',
  ])('preserves other Expo transport rejections (%s)', async (message) => {
    const error = new Error(message);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error));
    await expect(apiFetchRaw('/api/resource', { baseUrl: 'https://api.example.invalid' })).rejects.toBe(error);
  });

  it('turns browser fetch failures into an actionable local-dev message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    vi.stubGlobal('document', {});

    const err = await apiFetchRaw('/api/auth/login', { baseUrl: 'https://auth.example.invalid' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('NETWORK_UNAVAILABLE');
    expect((err as ApiError).message).toContain('Web 预览可能被浏览器 CORS 拦截');
  });

  it('allows device-link calls to target a split relay base URL', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ devices: [] }),
    } as Response));
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiFetchRaw('/api/device-link/devices', {
      baseUrl: 'https://relay.example.com',
      token: 'access-token',
    })).resolves.toEqual({ devices: [] });

    expect(fetchMock).toHaveBeenCalledWith('https://relay.example.com/api/device-link/devices', expect.objectContaining({
      method: 'GET',
      headers: {
        Authorization: 'Bearer access-token',
        'Content-Type': 'application/json',
      },
      body: undefined,
    }));
  });

  it('passes no-store to fetch and HTTP cache directives for native transports', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ iceServers: [], expiresAt: null }),
    } as Response));
    vi.stubGlobal('fetch', fetchMock);
    await apiFetchRaw('/api/device-link/ice-servers', {
      baseUrl: 'https://relay.example.com',
      token: 'access-token',
      cache: 'no-store',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://relay.example.com/api/device-link/ice-servers',
      expect.objectContaining({
        cache: 'no-store',
        headers: {
          Authorization: 'Bearer access-token',
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store',
          Pragma: 'no-cache',
        },
      }),
    );
  });

  it.each([0, 100])('aborts caller-owned requests without a timeout/auth side effect (timeout=%s)', async timeoutMs => {
    vi.useFakeTimers();
    let nativeSignal: AbortSignal | null | undefined;
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
      nativeSignal = init.signal; return new Promise<Response>(resolve => { finish = resolve; });
    }));
    const terminal = vi.fn(); const dispose = registerAccountUnavailableHandler(terminal);
    const controller = new AbortController();
    const request = apiFetchRaw('/v1/media', { baseUrl: 'https://chat.example.invalid', signal: controller.signal, timeoutMs });
    void request.catch(() => {});
    try {
      controller.abort();
      expect(nativeSignal?.aborted).toBe(true);
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      finish(new Response(JSON.stringify({ error: { code: 'ACCOUNT_UNAVAILABLE' } }), { status: 401 }));
      await Promise.resolve(); await Promise.resolve();
      expect(terminal).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    } finally { dispose(); finish(new Response('{}')); }
  });

  it('cancels while the response body is still pending', async () => {
    vi.useFakeTimers();
    let startedBody!: () => void;
    const bodyStarted = new Promise<void>(resolve => { startedBody = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: () => {
      startedBody(); return new Promise(() => {});
    } })));
    const controller = new AbortController();
    const request = apiFetchRaw('/v1/media', { baseUrl: 'https://chat.example.invalid', signal: controller.signal });
    await bodyStarted; controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start a fetch after its caller already cancelled', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(() => new Promise<Response>(() => {})); vi.stubGlobal('fetch', fetch);
    const controller = new AbortController(); controller.abort();
    const request = apiFetchRaw('/v1/media', { baseUrl: 'https://chat.example.invalid', signal: controller.signal }).catch(error => error);
    expect(fetch).not.toHaveBeenCalled();
    await expect(request).resolves.toMatchObject({ name: 'AbortError' });
  });

  it('aborts hung requests instead of leaving the UI in a connecting state', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      });
    }));
    vi.stubGlobal('fetch', fetchMock);

    const request = apiFetchRaw('/api/device-link/devices', {
      baseUrl: 'https://relay.example.com',
      timeoutMs: 100,
    });

    const assertion = expect(request).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      status: 0,
      message: '请求超时，请稍后重试',
    });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });

  it('keeps the timeout active while a response body is still being parsed', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"devices":'));
      },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const request = apiFetchRaw('/api/device-link/devices', {
      baseUrl: 'https://relay.example.com',
      timeoutMs: 100,
    });

    const assertion = expect(request).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      status: 0,
    });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });

  it('parses top-level device-link relay errors', async () => {
    const logs: string[] = [];
    setMobileDebugSink((level, scope, args) => { logs.push(serializeMobileDebugRecord(level, scope, args)); });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ code: 'REMOTE_DISABLED', message: 'remote disabled',
        details: { reason: 'private server details' } }),
    } as Response)));

    await expect(apiFetchRaw('/api/device-link/devices', {
      baseUrl: 'https://relay.example.com',
    })).rejects.toMatchObject({
      code: 'REMOTE_DISABLED',
      status: 403,
      message: 'remote disabled',
      details: { reason: 'private server details' },
    });
    expect(logs).toEqual([]);
  });

  it('notifies the terminal auth boundary for ACCOUNT_UNAVAILABLE', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    const dispose = registerAccountUnavailableHandler(handler);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: false,
            status: 401,
            json: async () => ({
              error: {
                code: 'ACCOUNT_UNAVAILABLE',
                message: 'account unavailable',
              },
            }),
          }) as Response,
      ),
    );

    try {
      await expect(
        apiFetchRaw('/api/resource', {
          baseUrl: 'https://resource.example.com',
          token: 'access-token',
        }),
      ).rejects.toMatchObject({
        code: 'ACCOUNT_UNAVAILABLE',
        status: 401,
      });
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it.each([
    { change: 'nothing', apply: () => {}, calls: 1 },
    { change: 'the token was renewed', apply: () => rememberMobileAccessToken('token-a2'), calls: 1 },
    { change: 'a switch is in progress', apply: () => invalidateMobileAuthOwnerForSwitch(), calls: 0 },
    { change: 'a switch failed', apply: () => { invalidateMobileAuthOwnerForSwitch(); setMobileAuthOwner('account-a'); }, calls: 1 },
    { change: 'another account signed in', apply: () => { setMobileAuthOwner('account-b'); rememberMobileAccessToken('token-b'); }, calls: 0 },
    { change: 'the same account moved to another region', apply: () => setMobileAuthOwner('account-a', 'cn'), calls: 0 },
    { change: 'a switch is in progress for an unknown token', token: 'unknown', apply: () => invalidateMobileAuthOwnerForSwitch(), calls: 0 },
  ])('ends the session for a late ACCOUNT_UNAVAILABLE only while its account is current: $change', async ({ apply, calls, token = 'token-a' }) => {
    const handler = vi.fn();
    const dispose = registerAccountUnavailableHandler(handler);
    let respond!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
    setMobileAuthOwner('account-a');
    rememberMobileAccessToken('token-a');
    try {
      const request = apiFetchRaw('/api/resource', { baseUrl: 'https://resource.example.com', token });
      apply();
      respond(new Response(JSON.stringify({ error: { code: 'ACCOUNT_UNAVAILABLE' } }), { status: 401 }));
      await expect(request).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE', status: 401 });
      expect(handler).toHaveBeenCalledTimes(calls);
    } finally {
      dispose();
      authOwnerTesting.reset();
    }
  });

  it.each([31, 32])('keeps the account captured at send after %i other token bindings', async count => {
    const callback = vi.fn();
    const off = registerAccountUnavailableHandler(callback);
    const pending = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn(() => pending.promise));
    try {
      setMobileAuthOwner('a', 'cn');
      rememberMobileAccessToken('fixture-before');
      const response = apiFetchRaw('/x', { baseUrl: 'https://resource.example.invalid', token: 'fixture-before' });
      setMobileAuthOwner('b', 'cn');
      for (let i = 0; i < count; i++) rememberMobileAccessToken('fixture-' + i);
      pending.resolve(new Response(JSON.stringify({ error: { code: 'ACCOUNT_UNAVAILABLE' } }), { status: 401 }));
      await expect(response).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      off();
      authOwnerTesting.reset();
      vi.unstubAllGlobals();
    }
  });

  it('parses Retry-After onto ApiError.retryAt for 429 and 503 responses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T04:00:00.000Z'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }),
      { status: 429, headers: { 'Retry-After': '12' } },
    )));
    await expect(apiFetchRaw('/v1/conversations', { baseUrl: 'https://chat.example.invalid' }))
      .rejects.toMatchObject({
        code: 'RATE_LIMITED',
        status: 429,
        retryAt: Date.parse('2026-11-26T04:00:12.000Z'),
      });
  });

  it('logs redacted http error diagnostics for 429 and 503 without leaking ids, queries, or response bodies', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T04:00:00Z'));
    const logs: string[] = [];
    setMobileDebugSink((level, scope, args) => { logs.push(serializeMobileDebugRecord(level, scope, args)); });
    const roomId = '11111111-2222-4333-8444-555555555555';
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'secret-body-429' } }), {
        status: 429,
        headers: { 'Retry-After': '4' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'UPSTREAM_BUSY', message: 'secret-body-503' } }), {
        status: 503,
      })));

    await expect(apiFetchRaw(`/v1/conversations/${roomId}/messages?after=99&token=secret-query`, {
      baseUrl: 'https://chat.example.invalid',
      method: 'POST',
    })).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED' });

    await expect(apiFetchRaw('/v1/items/987654321/send?foo=bar', {
      baseUrl: 'https://chat.example.invalid',
      method: 'GET',
    })).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_BUSY' });

    const joined = logs.join('\n');
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain('"level":"warn"');
    expect(logs[0]).toContain('"scope":"network"');
    expect(logs[0]).toContain('/v1/conversations/:id/messages');
    expect(logs[0]).toContain('"status":429');
    expect(logs[0]).toContain('"retryAfterMs":4000');
    expect(logs[1]).toContain('/v1/items/:id/send');
    expect(logs[1]).toContain('"status":503');
    expect(joined).not.toContain(roomId);
    expect(joined).not.toContain('987654321');
    expect(joined).not.toContain('secret-query');
    expect(joined).not.toContain('secret-body-429');
    expect(joined).not.toContain('secret-body-503');
  });
});

describe('apiFetchRaw with a self-hosted relay', () => {
  const RELAY = 'https://relay.home.example';
  afterEach(() => {
    vi.unstubAllGlobals();
    relayRoutingTesting.reset();
  });

  it('sends the relay credential instead of the account token; a relay 401 cannot sign the account out', async () => {
    setActiveSelfHostedRelay({ relayId: 'relay-1', name: 'Home', baseUrl: RELAY, credential: 'relay-credential', signing: null });
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { code: 'ACCOUNT_UNAVAILABLE' } }), { status: 401 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const terminal = vi.fn();
    const dispose = registerAccountUnavailableHandler(terminal);
    try {
      await expect(apiFetchRaw('/api/device-link/devices', { baseUrl: RELAY, token: 'account-token' }))
        .rejects.toMatchObject({ code: 'RELAY_CREDENTIAL_INVALID', status: 401 });
      const headers = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
      expect(headers.Authorization).toBe('CindyRelay relay-credential');
      expect(JSON.stringify(headers)).not.toContain('account-token');
      expect(terminal).not.toHaveBeenCalled();
    } finally { dispose(); }
  });

  it('never sends the account token to a known relay without a usable credential', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    setActiveSelfHostedRelay({ relayId: 'relay-1', name: 'Home', baseUrl: RELAY, credential: null, signing: null });
    await expect(apiFetchRaw('/api/device-link/devices', { baseUrl: RELAY, token: 'account-token' }))
      .rejects.toMatchObject({ code: 'RELAY_CREDENTIAL_UNAVAILABLE' });
    setActiveSelfHostedRelay(null);
    await expect(apiFetchRaw('/api/device-link/media', { baseUrl: 'https://RELAY.home.example/', token: 'account-token' }))
      .rejects.toMatchObject({ code: 'RELAY_CREDENTIAL_UNAVAILABLE' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
