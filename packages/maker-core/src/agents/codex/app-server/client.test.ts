import { describe, expect, it, vi } from 'vitest';

import {
  AppServerClient,
  AppServerResponseError,
  codexThreadStartupRejection,
  classifyStderrLine,
  detectAuthInvalidationReason,
  type OversizedNotification,
} from './client.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { Transport, LineHandler, StderrHandler, CloseHandler, TransportCloseInfo } from './transport.js';
import { Method } from './protocol.js';
import { readAccountRateLimitsWithRefresh } from './account-rate-limits.js';

it.each([
  ['thread/resume', 'unexpected status 404: {"error":{"code":"not_found"}}', 'http-not-found'],
  ['thread/start', 'HTTP 404 Not Found: route unavailable', 'http-not-found'],
  ['thread/start', 'HTTP 404\t Not Found.', 'http-not-found'],
  ['thread/resume', '404 \t:\tNot Found.', 'http-not-found'],
  ['thread/resume', '404. ', 'http-not-found'],
  ['thread/start', 'HTTP 404 invalid route', undefined],
  ['thread/resume', 'unexpected status 404: {"error":{"code":"model_not_found"}}', 'model-not-found'],
  ['thread/resume', '{"error":{"code":"not_found"}}', undefined],
  ['thread/start', 'upstream reported HTTP 404: not found', undefined],
  ['thread/start', 'unexpected status 404 Not Found: {"error":{"code":"model_not_found"}}, url: https://fixture.invalid', 'model-not-found'],
  ['thread/resume', 'unexpected status 404 Not Found: {"message":"escaped, url: inside","error":{"code":"model_not_found"}}, request id: abc', 'model-not-found'],
  ['thread/start', 'unexpected status 404: {"error":{"code":"not_found"}}, url: https://fixture.invalid/model_not_found', 'http-not-found'],
  ['thread/resume', 'unexpected status 404: {"request":{"error":{"code":"model_not_found"}}}, auth error code: model_not_found', 'http-not-found'],
  ['thread/start', 'unexpected status 404: {"error":{"code":"model_not_found"}, cf-ray: abc', 'http-not-found'],
  ['thread/start', 'unexpected status 400 Bad Request: {"error":{"code":"model_not_found","type":"invalid_request_error"}}', 'model-not-found'],
  ['thread/resume', 'HTTP 400: {"code":"model_not_found"}, request id: fixture', 'model-not-found'],
  ['thread/start', 'HTTP 400 Bad Request: {"error":{"code":"invalid_request_error"}}, url: https://fixture.invalid/model_not_found', undefined],
  ['thread/resume', 'unexpected status 400: {"error":{"code":"model_not_found"}, request id: fixture', undefined],
  ['turn/start', 'unexpected status 404: {"error":{"code":"not_found"}}', undefined],
] as const)('classifies %s rejection %s', (method, message, expected) => {
  const cause = new AppServerResponseError(method, { code: -32000, message });
  expect(codexThreadStartupRejection(new Error('startup failed', { cause }))).toBe(expected);
});

class FakeTransport implements Transport {
  readonly lines: string[] = [];
  private writeError: Error | null = null;
  private readonly lineHandlers = new Set<LineHandler>();
  private readonly stderrHandlers = new Set<StderrHandler>();
  private readonly closeHandlers = new Set<CloseHandler>();

  async writeLine(line: string): Promise<void> {
    this.lines.push(line);
    if (this.writeError) throw this.writeError;
  }

  onLine(handler: LineHandler): () => void {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }

  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onStderr(handler: StderrHandler): () => void {
    this.stderrHandlers.add(handler);
    return () => this.stderrHandlers.delete(handler);
  }

  async close(reason = 'test close'): Promise<void> {
    this.emitClose({ reason });
  }

  emitClose(info: TransportCloseInfo): void {
    for (const handler of this.closeHandlers) handler(info);
  }

  emitLine(value: unknown): void {
    const line = typeof value === 'string' ? value : JSON.stringify(value);
    for (const handler of this.lineHandlers) handler(line);
  }

  emitStderr(line: string): void {
    for (const handler of this.stderrHandlers) handler(line);
  }

  failWrites(error: Error): void {
    this.writeError = error;
  }
}

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: () => logger,
};

describe('detectAuthInvalidationReason', () => {
  const revokedRateLimitsError = {
    code: -32603,
    message:
      'failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized; content-type=text/plain; body={"error":{"message":"Encountered invalidated oauth token for user, failing request","code":"token_revoked"},"status":401}',
  };
  const cloudAuthError = (message: string, data: Record<string, unknown> = {}) => ({
    code: -32000,
    message,
    data: {
      reason: 'cloudRequirements',
      errorCode: 'Auth',
      ...data,
    },
  });

  it('maps provider-specific reasons inside structured cloud auth errors', () => {
    expect(
      detectAuthInvalidationReason(
        cloudAuthError('Your session has ended. Please log in again. (app_session_terminated)'),
      ),
    ).toBe('app_session_terminated');
    expect(
      detectAuthInvalidationReason(
        cloudAuthError('Your authentication token has been invalidated. (token_invalidated)'),
      ),
    ).toBe('token_invalidated');
    expect(
      detectAuthInvalidationReason(cloudAuthError('auth error code: token_revoked')),
    ).toBe('token_revoked');
    expect(
      detectAuthInvalidationReason(cloudAuthError('OAuth refresh token was already used')),
    ).toBe('refresh_token_reused');
  });

  it('uses token_invalidated for a generic structured relogin requirement', () => {
    expect(
      detectAuthInvalidationReason(
        cloudAuthError('Cloud requirements rejected the request', {
          errorCode: undefined,
          action: 'relogin',
        }),
      ),
    ).toBe('token_invalidated');
  });

  it('maps structured cloudConfigBundle auth errors from config load failures', () => {
    expect(
      detectAuthInvalidationReason({
        code: -32600,
        message:
          'failed to load configuration: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
        data: {
          reason: 'cloudConfigBundle',
          errorCode: 'Auth',
          action: 'relogin',
          statusCode: 401,
          detail:
            'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
        },
      }),
    ).toBe('token_revoked');
    expect(
      detectAuthInvalidationReason({
        code: -32600,
        message: 'failed to load configuration: request failed',
        data: { reason: 'cloudConfigBundle', errorCode: 'Network' },
      }),
    ).toBeNull();
  });

  it('maps the text-only config-load token refresh failure without structured data', () => {
    expect(
      detectAuthInvalidationReason({
        code: -32600,
        message:
          'failed to load configuration: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
      }),
    ).toBe('token_revoked');
    expect(
      detectAuthInvalidationReason({
        code: -32600,
        message:
          'failed to load configuration: Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.',
      }),
    ).toBe('token_invalidated');
    expect(
      detectAuthInvalidationReason({
        code: -32600,
        message:
          'failed to load configuration: Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
      }),
    ).toBe('refresh_token_reused');
  });

  it('rejects config-load errors and bare refresh sentences that lack the paired signal', () => {
    expect(
      detectAuthInvalidationReason({
        code: -32600,
        message: 'failed to load configuration: invalid TOML in config.toml',
      }),
    ).toBeNull();
    expect(
      detectAuthInvalidationReason({
        code: -32000,
        message:
          'Your access token could not be refreshed because your refresh token was revoked.',
      }),
    ).toBeNull();
  });

  it('rejects keyword matches without the structured cloud auth provenance', () => {
    expect(
      detectAuthInvalidationReason({
        code: -32000,
        message: 'tool output: source code mentions token_invalidated but no auth request failed',
      }),
    ).toBeNull();
    expect(
      detectAuthInvalidationReason({
        code: -32000,
        message: 'token_revoked',
        data: { reason: 'cloudRequirements', errorCode: 'Network' },
      }),
    ).toBeNull();
    expect(
      detectAuthInvalidationReason({
        code: -32000,
        message: 'refresh token was already used',
        data: { reason: 'toolExecution', errorCode: 'Auth', action: 'relogin' },
      }),
    ).toBeNull();
  });

  it('accepts an explicit 401 token error only for correlated account auth RPCs', () => {
    expect(
      detectAuthInvalidationReason(revokedRateLimitsError, Method.AccountRateLimitsRead),
    ).toBe('token_revoked');
    expect(
      detectAuthInvalidationReason(
        revokedRateLimitsError,
        Method.AccountRateLimitResetCreditConsume,
      ),
    ).toBe('token_revoked');
    expect(detectAuthInvalidationReason(revokedRateLimitsError, Method.ModelList)).toBeNull();
    expect(detectAuthInvalidationReason(revokedRateLimitsError)).toBeNull();
  });
});

describe('AppServerClient incoming envelopes', () => {
  it('keeps malformed frames and parser excerpts private while accepting the next response', async () => {
    const transport = new FakeTransport();
    const warn = vi.fn();
    const recording: Logger = { ...logger, warn, child: () => recording };
    const client = new AppServerClient({ createTransport: () => transport, logger: recording });
    client.start();
    try {
      const response = client.request('thread/resume');
      const broken = 'private history 🍎';
      const unknown = JSON.stringify({ text: 'private history 🍎' });
      transport.emitLine(broken);
      transport.emitLine(unknown);
      transport.emitLine({ id: 1, result: { ok: true } });
      await expect(response).resolves.toEqual({ ok: true });
      expect(warn.mock.calls).toEqual([
        ['invalid JSON line', { bytes: Buffer.byteLength(broken) }],
        ['unrecognized incoming message', { bytes: Buffer.byteLength(unknown) }],
      ]);
    } finally {
      await client.close();
    }
  });

  it('skips non-object JSON and keeps pending requests and notifications working', async () => {
    const transport = new FakeTransport();
    const warn = vi.fn();
    const recording: Logger = { ...logger, warn, child: () => recording };
    const client = new AppServerClient({ createTransport: () => transport, logger: recording });
    const onNotification = vi.fn();
    client.onNotification('thread/started', onNotification);
    client.start();
    try {
      const response = client.request('model/list');
      void response.catch(() => {});
      const request = JSON.parse(transport.lines[0]!);
      for (const line of ['42', 'null', 'true', '"private banner"', '[]', '[{"id":1,"result":{}}]']) {
        expect(() => transport.emitLine(line)).not.toThrow();
      }
      expect(warn.mock.calls).toEqual(Array.from({ length: 6 }, () => ['invalid incoming message envelope']));
      expect(onNotification).not.toHaveBeenCalled();

      transport.emitLine({ id: request.id, result: { data: [] } });
      transport.emitLine({ method: 'thread/started', params: { threadId: 'thread-1' } });
      await expect(response).resolves.toEqual({ data: [] });
      expect(onNotification).toHaveBeenCalledWith({ threadId: 'thread-1' });
    } finally {
      await client.close();
    }
  });
});

describe('AppServerClient response timing', () => {
  it('hands the timing line to the speed and keeps it out of the log', () => {
    const transport = new FakeTransport();
    const lines: string[] = [];
    const recording: Logger = {
      ...logger,
      debug: (_m: string, d?: { line?: string }) => { if (d?.line) lines.push(d.line); },
      warn: (_m: string, d?: { line?: string }) => { if (d?.line) lines.push(d.line); },
      error: (_m: string, d?: { line?: string }) => { if (d?.line) lines.push(d.line); },
      child: () => recording,
    };
    const onResponseTiming = vi.fn();
    const client = new AppServerClient({ createTransport: () => transport, logger: recording, onResponseTiming });
    client.start();
    const payload = JSON.stringify({ type: 'responsesapi.websocket_timing', timing_metrics: {
      response_id: 'resp_1', num_sampled_tokens_total: 51, critical_path: { sampling_and_stream_total_ms: 894 },
    } });
    transport.emitStderr(`TRACE codex_api::responses_websocket_timing: responses websocket timing thread_id="t" turn_id="u" warmup=false payload=${JSON.stringify(payload)}`);
    transport.emitStderr(`2026-12-02T00:00:00Z TRACE request{thread_id="outer"}:generate: codex_api::responses_websocket_timing: responses websocket timing thread_id="t" turn_id="u" warmup=false payload=${JSON.stringify(payload)}`);
    const jsonTiming = (fields: Record<string, unknown>) => JSON.stringify({
      level: 'TRACE',
      fields,
      target: 'codex_api::responses_websocket_timing',
      span: { name: 'request', thread_id: 'outer' },
    });
    const validFields = { message: 'responses websocket timing', thread_id: 't', turn_id: 'u', warmup: false, payload };
    transport.emitStderr(jsonTiming(validFields));
    transport.emitStderr('TRACE codex_api::responses_websocket_timing: responses websocket timing thread_id="t" payload="{"');
    transport.emitStderr('TRACE request{thread_id="outer"}: codex_api::responses_websocket_timing: thread_id="t" payload="{"');
    transport.emitStderr(jsonTiming({ ...validFields, turn_id: undefined }));
    transport.emitStderr(jsonTiming({ ...validFields, warmup: true }));
    transport.emitStderr(jsonTiming({ ...validFields, payload: 123 }));
    transport.emitStderr('{"level":"TRACE","target":"codex_api::responses_websocket_timing","fields":{"thread_id":"t","payload":');
    transport.emitStderr(jsonTiming({ ...validFields, payload: ' '.repeat(128 * 1024) + payload }));
    transport.emitStderr('WARN codex_core: something else');

    expect.soft(lines).toEqual(['WARN codex_core: something else']);
    const sample = {
      threadId: 't', turnId: 'u', responseId: 'resp_1', sampledTokensTotal: 51, samplingMs: 894,
    };
    expect(onResponseTiming.mock.calls).toEqual([[sample], [sample]]);
  });
});

describe('AppServerClient auth invalidation', () => {
  it('keeps stderr diagnostic-only even when it contains auth keywords', () => {
    const transport = new FakeTransport();
    const onAuthInvalidated = vi.fn();
    const client = new AppServerClient({
      createTransport: () => transport,
      logger,
      onAuthInvalidated,
    });
    client.start();

    transport.emitStderr('tool output: const code = "token_invalidated";');
    transport.emitStderr('app_session_terminated token_revoked refresh token was already used');

    expect(onAuthInvalidated).not.toHaveBeenCalled();
  });

  it('notifies once for correlated structured cloud auth response errors', async () => {
    const transport = new FakeTransport();
    const onAuthInvalidated = vi.fn();
    const client = new AppServerClient({
      createTransport: () => transport,
      logger,
      onAuthInvalidated,
    });
    client.start();

    const first = client.request('turn/start');
    const second = client.request('model/list');
    transport.emitLine({
      id: 1,
      error: {
        code: -32000,
        message: 'OAuth refresh token was already used',
        data: { reason: 'cloudRequirements', errorCode: 'Auth' },
      },
    });
    transport.emitLine({
      id: 2,
      error: {
        code: -32000,
        message: 'token_revoked',
        data: { reason: 'cloudRequirements', action: 'relogin' },
      },
    });

    await expect(first).rejects.toThrow(/refresh token was already used/i);
    await expect(second).rejects.toThrow(/token_revoked/i);
    expect(onAuthInvalidated).toHaveBeenCalledTimes(1);
    expect(onAuthInvalidated).toHaveBeenCalledWith('refresh_token_reused');
  });

  it('notifies for the account rate-limit 401 shape emitted by current codex-rs', async () => {
    const transport = new FakeTransport();
    const onAuthInvalidated = vi.fn();
    const client = new AppServerClient({
      createTransport: () => transport,
      logger,
      onAuthInvalidated,
    });
    client.start();

    const request = client.request(Method.AccountRateLimitsRead);
    transport.emitLine({
      id: 1,
      error: {
        code: -32603,
        message:
          'failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized; content-type=text/plain; body={"error":{"message":"Encountered invalidated oauth token for user, failing request","code":"token_revoked"},"status":401}',
      },
    });

    await expect(request).rejects.toThrow(/account\/rateLimits\/read.*401 Unauthorized/i);
    expect(onAuthInvalidated).toHaveBeenCalledTimes(1);
    expect(onAuthInvalidated).toHaveBeenCalledWith('token_revoked');
  });

  it('keeps auth correlation when an accepted write rejects before its response arrives', async () => {
    const transport = new FakeTransport();
    const onAuthInvalidated = vi.fn();
    const client = new AppServerClient({
      createTransport: () => transport,
      logger,
      onAuthInvalidated,
    });
    client.start();
    transport.failWrites(new Error('write callback failed after bytes were accepted'));

    const request = client.request('turn/start');
    await expect(request).rejects.toThrow(/write callback failed/i);
    expect(transport.lines).toHaveLength(1);

    transport.emitLine({
      id: 1,
      error: {
        code: -32000,
        message: 'token_revoked',
        data: { reason: 'cloudRequirements', errorCode: 'Auth' },
      },
    });

    expect(onAuthInvalidated).toHaveBeenCalledTimes(1);
    expect(onAuthInvalidated).toHaveBeenCalledWith('token_revoked');
  });

  it('does not trust structured auth errors for ids the client never issued', () => {
    const transport = new FakeTransport();
    const onAuthInvalidated = vi.fn();
    const client = new AppServerClient({
      createTransport: () => transport,
      logger,
      onAuthInvalidated,
    });
    client.start();

    transport.emitLine({
      id: 999,
      error: {
        code: -32000,
        message: 'token_invalidated',
        data: { reason: 'cloudRequirements', action: 'relogin' },
      },
    });

    expect(onAuthInvalidated).not.toHaveBeenCalled();
  });
});

describe('AppServerClient close completion', () => {
  it.each([false, true])('shares one close result without losing per-call error policy (failure=%s)', async (fails) => {
    const transport = new FakeTransport();
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const completion = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    const close = vi.spyOn(transport, 'close').mockImplementation(() => completion);
    const client = new AppServerClient({ createTransport: () => transport, logger });
    client.start();
    const requestFailure = expect(client.request('initialize')).rejects.toThrow('closed');
    const settled = vi.fn();
    const first = client.close().then(settled);
    const strict = client.close({ throwOnTransportError: true });
    const strictResult = fails
      ? expect(strict).rejects.toThrow('exit not confirmed')
      : expect(strict).resolves.toBeUndefined();
    await requestFailure;
    expect(settled).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    if (fails) fail(new Error('exit not confirmed'));
    else finish();
    await Promise.all([first, strictResult]);
    expect(close).toHaveBeenCalledOnce();
    if (fails) {
      await expect(client.close({ throwOnTransportError: true })).rejects.toThrow('exit not confirmed');
      expect(close).toHaveBeenCalledTimes(2);
      close.mockResolvedValue(undefined);
      await Promise.all([client.close(), client.close({ throwOnTransportError: true })]);
      expect(close).toHaveBeenCalledTimes(3);
      await expect(strict).rejects.toThrow('exit not confirmed');
    }
    await expect(client.close({ throwOnTransportError: true })).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(fails ? 3 : 1);
    await expect(client.request('initialize')).rejects.toThrow('after close');
  });
});

describe('AppServerClient turn encoding', () => {
  it('checks nested parameters without printing dynamic names or values', async () => {
    const transport = new FakeTransport();
    const client = new AppServerClient({ createTransport: () => transport, logger });
    client.start();
    try {
      for (const metadata of [{ 'private\ud83d': 'value' }, { private: 'value\uddfa' }]) {
        const failure = client.request(Method.TurnStart, { metadata }).catch(error => String(error));
        expect(transport.lines).toEqual([]);
        const message = await failure;
        expect(message).toMatch(/invalid Unicode/);
        expect(message).not.toMatch(/private|value/);
      }
    } finally {
      await client.close();
    }
  });

  it.each([
    [Method.TurnStart, '\ud83d'],
    [Method.TurnSteer, '\uddfa'],
  ])('rejects malformed %s before transport or timeout and still accepts the next turn', async (method, broken) => {
    const transport = new FakeTransport();
    const client = new AppServerClient({ createTransport: () => transport, logger });
    client.start();
    vi.useFakeTimers();
    try {
      const params = { input: [{ type: 'text', text: 'private' + broken + 'suffix' }] };
      const result = client.request(method, params, { timeoutMs: 60_000 }).catch(error => String(error));
      expect(transport.lines).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      const error = await result;
      expect(error).toContain(method);
      expect(error).toMatch(/Unicode.*text.*7/);
      expect(error).not.toMatch(/private|suffix/);

      const good = { input: [{ type: 'text', text: '地图 🗺️ C:\\ud83d' }] };
      const next = client.request(method, good);
      expect(transport.lines).toHaveLength(1);
      const { id } = JSON.parse(transport.lines[0]!);
      expect(transport.lines[0]).toBe(JSON.stringify({ id, method, params: good }));
      transport.emitLine({ id, result: { accepted: true } });
      await expect(next).resolves.toEqual({ accepted: true });
    } finally {
      vi.useRealTimers();
      await client.close();
    }
  });
});

describe('AppServerClient request timeout', () => {
  it.each([false, true])('settles stalled quota RPCs and permits a fresh read (renewed=%s)', async renewed => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = new AppServerClient({ createTransport: () => transport, logger });
    client.start();
    try {
      let outcome: unknown;
      const pending = readAccountRateLimitsWithRefresh((method, params, options) => client.request(method, params, options));
      void pending.then(value => { outcome = value; }, error => { outcome = error; });
      if (renewed) {
        const initial = JSON.parse(transport.lines.at(-1)!);
        transport.emitLine({ id: initial.id, error: { code: -32603, message: '401 token_expired' } });
        await vi.advanceTimersByTimeAsync(0);
        const refresh = JSON.parse(transport.lines.at(-1)!);
        expect(refresh.method).toBe('account/read');
        transport.emitLine({ id: refresh.id, result: {} });
        await vi.advanceTimersByTimeAsync(0);
      }
      const stalled = JSON.parse(transport.lines.at(-1)!);
      expect(stalled.method).toBe(Method.AccountRateLimitsRead);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain('timed out');
      const retry = readAccountRateLimitsWithRefresh((method, params, options) => client.request(method, params, options));
      const fresh = JSON.parse(transport.lines.at(-1)!);
      transport.emitLine({ id: stalled.id, result: { rateLimits: { planType: 'old' } } });
      transport.emitLine({ id: fresh.id, result: { rateLimits: { planType: 'plus' } } });
      await expect(retry).resolves.toEqual({ rateLimits: { planType: 'plus' } });
    } finally {
      await client.close();
      vi.useRealTimers();
    }
  });

  it('rejects and removes a pending request when the server stays connected without responding', async () => {
    vi.useFakeTimers();
    try {
      const transport = new FakeTransport();
      const client = new AppServerClient({
        createTransport: () => transport,
        logger,
      });
      client.start();

      const request = client.request(
        'thread/unsubscribe',
        { threadId: 'thread-1' },
        { timeoutMs: 25 },
      );
      const rejection = expect(request).rejects.toThrow(
        'codex app-server thread/unsubscribe timed out after 25ms',
      );
      await vi.advanceTimersByTimeAsync(25);

      await rejection;
      await expect(client.close()).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('extendWhileProgress (#5764)', () => {
    function started() {
      const transport = new FakeTransport();
      const client = new AppServerClient({ createTransport: () => transport, logger });
      client.start();
      const lastId = () => (JSON.parse(transport.lines.at(-1)!) as { id: number }).id;
      return { transport, client, lastId };
    }

    it('keeps waiting past the base timeout while the link still has traffic', async () => {
      vi.useFakeTimers();
      try {
        const { transport, client, lastId } = started();
        let lastProgressAt: number | null = Date.now();
        const request = client.request('thread/start', {}, {
          timeoutMs: 50,
          extendWhileProgress: { lastProgressAt: () => lastProgressAt, idleMs: 30, maxMs: 1_000 },
        });
        for (let elapsed = 0; elapsed < 200; elapsed += 10) {
          lastProgressAt = Date.now();
          await vi.advanceTimersByTimeAsync(10);
        }
        transport.emitLine({ id: lastId(), result: { thread: { id: 't1' } } });
        await expect(request).resolves.toEqual({ thread: { id: 't1' } });
      } finally {
        vi.useRealTimers();
      }
    });

    it('times out once the link goes quiet and reports how long it waited and why', async () => {
      vi.useFakeTimers();
      try {
        const { client } = started();
        let lastProgressAt: number | null = Date.now();
        const request = client.request('thread/start', {}, {
          timeoutMs: 50,
          extendWhileProgress: {
            lastProgressAt: () => lastProgressAt,
            idleMs: 30,
            maxMs: 1_000,
            describe: () => 'execution environment answered 3/4 requests',
          },
        });
        const rejection = expect(request).rejects.toThrow(
          'codex app-server thread/start timed out after 100ms (execution environment answered 3/4 requests)',
        );
        for (let elapsed = 0; elapsed < 70; elapsed += 10) {
          lastProgressAt = Date.now() + 10;
          await vi.advanceTimersByTimeAsync(10);
        }
        await vi.advanceTimersByTimeAsync(30);
        await rejection;
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the base timeout when there is no recent traffic, and stops at maxMs even if traffic continues', async () => {
      vi.useFakeTimers();
      try {
        const { client } = started();
        const quiet = client.request('thread/start', {}, {
          timeoutMs: 50,
          extendWhileProgress: { lastProgressAt: () => null, idleMs: 30, maxMs: 1_000 },
        });
        const quietRejection = expect(quiet).rejects.toThrow('codex app-server thread/start timed out after 50ms');
        await vi.advanceTimersByTimeAsync(50);
        await quietRejection;

        const busy = client.request('thread/start', {}, {
          timeoutMs: 50,
          extendWhileProgress: { lastProgressAt: () => Date.now(), idleMs: 30, maxMs: 200 },
        });
        const busyRejection = expect(busy).rejects.toThrow('codex app-server thread/start timed out after 200ms');
        await vi.advanceTimersByTimeAsync(200);
        await busyRejection;
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('AppServerClient server requests', () => {
  it('passes request id/method metadata to handlers and answers the original JSON-RPC request', async () => {
    const transport = new FakeTransport();
    const client = new AppServerClient({
      createTransport: () => transport,
      logger,
    });
    const handler = vi.fn(async (params, meta) => {
      expect(params).toEqual({ question: 'Pick one' });
      expect(meta).toEqual({ id: 'server-req-1', method: 'item/tool/requestUserInput' });
      return { answers: { q1: { answers: ['A'] } } };
    });

    client.setRequestHandler('item/tool/requestUserInput', handler);
    client.start();
    transport.emitLine({
      id: 'server-req-1',
      method: 'item/tool/requestUserInput',
      params: { question: 'Pick one' },
    });

    await vi.waitFor(() => {
      expect(transport.lines).toHaveLength(1);
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(JSON.parse(transport.lines[0] ?? '')).toEqual({
      id: 'server-req-1',
      result: { answers: { q1: { answers: ['A'] } } },
    });
  });
});

describe('AppServerClient oversized lines', () => {
  const LIMIT = 256;
  const bulk = 'x'.repeat(8 * 1024);

  function setup(onOversizedNotification?: (notification: OversizedNotification) => boolean) {
    const transport = new FakeTransport();
    const onTransportError = vi.fn();
    const client = new AppServerClient({
      createTransport: () => transport,
      logger,
      maxLineBytes: LIMIT,
      onTransportError,
      onOversizedNotification,
    });
    return { transport, client, onTransportError };
  }

  it('fails only the request whose response is oversized and keeps the connection usable', async () => {
    const { transport, client, onTransportError } = setup();
    client.start();

    const oversized = client.request('thread/resume');
    const normal = client.request('model/list');
    transport.emitLine({ id: 1, result: { history: bulk } });
    transport.emitLine({ id: 2, result: { data: [] } });

    await expect(oversized).rejects.toMatchObject({
      name: 'AppServerMessageTooLargeError',
      method: 'thread/resume',
      limit: LIMIT,
    });
    await expect(normal).resolves.toEqual({ data: [] });
    expect(onTransportError).not.toHaveBeenCalled();
  });

  it('answers an oversized server request with an error instead of invoking its handler', async () => {
    const { transport, client, onTransportError } = setup();
    const handler = vi.fn(async () => ({ decision: 'accept' }));
    client.setRequestHandler('item/fileChange/requestApproval', handler);
    client.start();

    transport.emitLine({ id: 'server-req-1', method: 'item/fileChange/requestApproval', params: { bulk } });

    await vi.waitFor(() => expect(transport.lines).toHaveLength(1));
    expect(JSON.parse(transport.lines[0] ?? '')).toMatchObject({
      id: 'server-req-1',
      error: { code: -32600 },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(onTransportError).not.toHaveBeenCalled();
  });

  it('drops an oversized notification nobody subscribed to without asking the host', () => {
    const onOversizedNotification = vi.fn<(notification: OversizedNotification) => boolean>(() => false);
    const { transport, client, onTransportError } = setup(onOversizedNotification);
    client.start();

    transport.emitLine({ method: 'item/commandExecution/outputDelta', params: { delta: bulk } });

    expect(onOversizedNotification).not.toHaveBeenCalled();
    expect(onTransportError).not.toHaveBeenCalled();
  });

  it('lets the host degrade a subscribed oversized notification and keeps delivering later ones', () => {
    const onOversizedNotification = vi.fn<(notification: OversizedNotification) => boolean>(() => true);
    const { transport, client, onTransportError } = setup(onOversizedNotification);
    const turnDiffUpdated = vi.fn();
    client.onNotification('turn/diff/updated', turnDiffUpdated);
    client.start();

    const line = JSON.stringify({
      method: 'turn/diff/updated',
      params: { threadId: 'thread-1', turnId: 'turn-1', diff: bulk },
    });
    transport.emitLine(line);
    transport.emitLine({ method: 'turn/diff/updated', params: { threadId: 'thread-1', turnId: 'turn-1', diff: 'small' } });

    expect(onOversizedNotification).toHaveBeenCalledWith({
      method: 'turn/diff/updated',
      threadId: 'thread-1',
      turnId: 'turn-1',
      length: line.length,
    });
    expect(turnDiffUpdated).toHaveBeenCalledTimes(1);
    expect(turnDiffUpdated).toHaveBeenCalledWith({ threadId: 'thread-1', turnId: 'turn-1', diff: 'small' });
    expect(onTransportError).not.toHaveBeenCalled();
  });

  it('reads item identity before the bulky value and its routing after it', () => {
    const onOversizedNotification = vi.fn<(notification: OversizedNotification) => boolean>(() => true);
    const { transport, client } = setup(onOversizedNotification);
    client.onNotification('item/completed', vi.fn());
    client.start();

    const line = JSON.stringify({
      method: 'item/completed',
      params: {
        item: {
          type: 'fileChange',
          id: 'patch-1',
          changes: [{ path: 'data.json', diff: bulk, meta: { kind: 'add', threadId: 'nested-thread' } }],
          status: 'completed',
        },
        threadId: 'thread-1',
        turnId: 'turn-1',
        completedAtMs: 5,
      },
    });
    transport.emitLine(line);

    expect(onOversizedNotification).toHaveBeenCalledWith({
      method: 'item/completed',
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'patch-1',
      itemType: 'fileChange',
      length: line.length,
    });
  });

  it.each([
    { routingFirst: false, emittedAtMs: undefined },
    { routingFirst: false, emittedAtMs: 60 },
    { routingFirst: true, emittedAtMs: undefined },
    { routingFirst: true, emittedAtMs: 60 },
  ])('routes item/started with routingFirst=$routingFirst and emittedAtMs=$emittedAtMs', ({ routingFirst, emittedAtMs }) => {
    const onOversizedNotification = vi.fn<(notification: OversizedNotification) => boolean>(() => true);
    const { transport, client } = setup(onOversizedNotification);
    client.onNotification('item/started', vi.fn());
    client.start();

    const route = { threadId: 'thread-1', turnId: 'turn-1' };
    const item = {
      id: 'patch-1',
      type: 'fileChange',
      changes: [{ path: 'data.json', diff: bulk + '},"threadId":"fake","turnId":"fake"},"emittedAtMs":1}' }],
      status: 'inProgress',
    };
    const line = JSON.stringify({
      method: 'item/started',
      params: routingFirst ? { ...route, item, startedAtMs: 50 } : { item, ...route, startedAtMs: 50 },
      emittedAtMs,
    });
    transport.emitLine(line);

    expect(onOversizedNotification).toHaveBeenCalledExactlyOnceWith({
      method: 'item/started', ...route, itemId: item.id, itemType: item.type, length: line.length,
    });
  });

  it('does not recover routing from nested item members or escaped text before emittedAtMs', () => {
    const onOversizedNotification = vi.fn<(notification: OversizedNotification) => boolean>(() => true);
    const { transport, client } = setup(onOversizedNotification);
    client.onNotification('item/started', vi.fn());
    client.start();

    transport.emitLine({
      method: 'item/started',
      params: {
        item: {
          type: 'fileChange',
          changes: [{ diff: bulk + '},"threadId":"fake","turnId":"fake"},"emittedAtMs":1}' }],
          threadId: 'nested-thread',
          turnId: 'nested-turn',
        },
      },
      emittedAtMs: 60,
    });

    expect(onOversizedNotification).toHaveBeenCalledExactlyOnceWith({
      method: 'item/started', itemType: 'fileChange', length: expect.any(Number),
    });
  });

  it.each([
    { extra: 1 },
    { emittedAtMs: '60' },
    { emittedAtMs: 60, extra: 1 },
  ])('leaves routing empty for unsupported trailing metadata %j', (metadata) => {
    const onOversizedNotification = vi.fn<(notification: OversizedNotification) => boolean>(() => true);
    const { transport, client } = setup(onOversizedNotification);
    client.onNotification('item/completed', vi.fn());
    client.start();

    transport.emitLine({
      method: 'item/completed',
      params: { item: { type: 'fileChange', content: bulk }, threadId: 'thread-1', turnId: 'turn-1' },
      ...metadata,
    });

    expect(onOversizedNotification).toHaveBeenCalledExactlyOnceWith({
      method: 'item/completed', itemType: 'fileChange', length: expect.any(Number),
    });
  });

  it.each([undefined, 60])('recovers a terminal turn and its nested error with emittedAtMs=%s', (emittedAtMs) => {
    const onOversizedNotification = vi.fn<(notification: OversizedNotification) => boolean>(() => true);
    const { transport, client } = setup(onOversizedNotification);
    client.onNotification('turn/completed', vi.fn());
    client.start();

    const line = JSON.stringify({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: {
          id: 'turn-1',
          items: [{ type: 'fileChange', id: 'patch-1', changes: [{ path: 'data.json', diff: bulk }] }],
          itemsView: 'full',
          status: 'failed',
          error: { message: 'boom', codexErrorInfo: null, additionalDetails: null },
          startedAt: 1,
          completedAt: 2,
          durationMs: 1000,
        },
      },
      emittedAtMs,
    });
    transport.emitLine(line);

    expect(onOversizedNotification).toHaveBeenCalledWith({
      method: 'turn/completed',
      threadId: 'thread-1',
      turnId: 'turn-1',
      turn: {
        itemsView: 'full',
        status: 'failed',
        error: { message: 'boom', codexErrorInfo: null, additionalDetails: null },
        startedAt: 1,
        completedAt: 2,
        durationMs: 1000,
      },
      length: line.length,
    });
  });

  it.each([
    ['the host cannot degrade the notification', { method: 'turn/completed', params: { bulk } }, () => false],
    ['the envelope is unrecognizable', { params: { bulk }, method: 'turn/completed' }, () => true],
  ])('retires the connection when %s', (_case, message, onOversizedNotification) => {
    const { transport, client, onTransportError } = setup(onOversizedNotification);
    client.onNotification('turn/completed', vi.fn());
    client.start();

    transport.emitLine(message);

    expect(onTransportError).toHaveBeenCalledTimes(1);
    expect(onTransportError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((onTransportError.mock.calls[0]?.[0] as Error).message).toMatch(/exceeds maxLineBytes/);
  });
});

describe('AppServerClient SSH recovery', () => {
  const threadId = 'remote-thread';
  const turnId = 'original-turn';
  const item = { id: 'assistant-item', type: 'agentMessage', text: 'Complete output' };

  class RespondingTransport extends FakeTransport {
    constructor(private readonly results: Record<string, unknown>) { super(); }

    async writeLine(line: string): Promise<void> {
      await super.writeLine(line);
      const { id, method, params } = JSON.parse(line) as { id?: number; method?: string; params?: { threadId: string } };
      if (id !== undefined && method && Object.hasOwn(this.results, method)) {
        const result = this.results[method];
        this.emitLine({ id, result: typeof result === 'function' ? result(params) : result });
      }
    }
  }

  async function startCase(
    snapshotStatus: 'inProgress' | 'completed',
    { waitingOnApproval = false, withChild = false, withSecondRoot = false, missingSecondTurn = false,
      idleSecondRoot = false, secondStatus = snapshotStatus, items = [item], onOversizedNotification }: {
      waitingOnApproval?: boolean | typeof threadId | 'second-root'; withChild?: boolean; withSecondRoot?: boolean;
      idleSecondRoot?: boolean; secondStatus?: 'inProgress' | 'completed';
      missingSecondTurn?: boolean; items?: Array<{ id: string; type: string; text?: string; server?: string; tool?: string }>;
      onOversizedNotification?: (notification: OversizedNotification) => boolean;
    } = {},
  ) {
    const initialize = { userAgent: 'test', platformFamily: 'unix', platformOs: 'linux', codexHome: '/tmp' };
    const replacement = new RespondingTransport({
      [Method.Initialize]: initialize,
      [Method.ThreadResume]: (params: { threadId: string }) => ({
        thread: { id: params.threadId, status: {
          type: 'active', activeFlags: waitingOnApproval === true || waitingOnApproval === params.threadId ? ['waitingOnApproval'] : [],
        } },
      }),
      [Method.ThreadTurnsList]: (params: { threadId: string }) => ({
        data: missingSecondTurn && params.threadId === 'second-root' ? [] : [{
          id: params.threadId === threadId ? turnId : params.threadId === 'second-root' ? 'second-turn' : 'child-turn',
          status: params.threadId === 'second-root' ? secondStatus : snapshotStatus, items,
        }],
      }),
      [Method.TurnInterrupt]: {},
      [Method.ThreadUnsubscribe]: { status: 'unsubscribed' },
      [Method.ConfigRead]: { config: {} },
      [Method.SkillsList]: { data: [] },
    });
    const transport = Object.assign(
      new RespondingTransport({ [Method.Initialize]: initialize, [Method.TurnStart]: { turn: { id: turnId } } }),
      { reconnect: vi.fn(async () => replacement) },
    );
    const fail = vi.fn();
    const client = new AppServerClient({
      createTransport: () => transport, logger, onTransportError: fail,
      onOversizedNotification, maxLineBytes: onOversizedNotification ? 4096 : undefined,
      getSubscribedThreadIds: () => withSecondRoot ? [threadId, 'second-root'] : [threadId],
      getRecoveryRootThreadId: (id) => withChild && id === 'owned-child' ? threadId : undefined,
    });
    const received: string[] = [];
    const completedThreads: string[] = [];
    client.onNotification('item/completed', () => { received.push('item'); });
    client.onNotification('turn/completed', (params) => {
      completedThreads.push((params as { threadId: string }).threadId);
      received.push('turn');
    });
    client.start();
    await client.initialize({ name: 'test', version: '1' });
    await client.request(Method.TurnStart, { threadId, input: [] });
    transport.emitLine({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    if (withSecondRoot && !idleSecondRoot) {
      transport.emitLine({ method: 'turn/started', params: { threadId: 'second-root', turn: { id: 'second-turn' } } });
    }
    if (withChild) {
      transport.emitLine({ method: 'turn/started', params: { threadId: 'owned-child', turn: { id: 'child-turn' } } });
      transport.emitLine({ method: 'turn/started', params: { threadId: 'unowned-thread', turn: { id: 'unowned-turn' } } });
    }
    return { client, transport, replacement, fail, received, completedThreads };
  }

  it.each(['inProgress', 'completed'] as const)('preserves the original %s turn without replaying input', async (status) => {
    const { client, transport, replacement, fail, received } = await startCase(status);
    try {
      transport.emitClose({ reason: 'proxy channel closed (exit code=null)', reconnectable: true });
      await vi.waitFor(() => expect(received[0]).toBe('item'));
      if (status === 'inProgress') {
        replacement.emitLine({ method: 'item/completed', params: { threadId, turnId, item } });
      }
      replacement.emitLine({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      expect(received).toEqual(['item', 'turn']);
      expect(fail).not.toHaveBeenCalled();
      const requests = replacement.lines.map((line) => JSON.parse(line));
      expect(requests.map(({ method }) => method)).toEqual([Method.Initialize, Method.ThreadResume, Method.ThreadTurnsList]);
      expect(requests[1].params).toEqual({ threadId, excludeTurns: true });
    } finally {
      await client.close();
    }
  });

  it.each(['idle', 'active'] as const)('ignores only an idle sibling without a rollout (%s)', async state => {
    const { client, transport, replacement, fail, completedThreads } = await startCase('completed', {
      withSecondRoot: true, idleSecondRoot: state === 'idle',
    });
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const { id, method, params } = JSON.parse(line);
      if (method === Method.ThreadResume && params.threadId === 'second-root') {
        replacement.emitLine({ id, error: { code: -32600, message: 'no rollout found for thread id second-root' } });
      } else await write(line);
    };
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      const queued = client.request(Method.ThreadUnsubscribe, { threadId });
      if (state === 'idle') {
        await expect(queued).resolves.toEqual({ status: 'unsubscribed' });
        expect(fail).not.toHaveBeenCalled();
      } else {
        await expect(queued).rejects.toThrow('transport failure');
        expect(fail).toHaveBeenCalledTimes(1);
      }
      expect(completedThreads).toEqual([threadId]);
    } finally {
      await client.close();
    }
  });

  it('delivers a verified terminal sibling before failing a rejected Stop', async () => {
    const { client, transport, replacement, fail, completedThreads, received } = await startCase('completed', {
      withSecondRoot: true, secondStatus: 'inProgress',
    });
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const { id, method } = JSON.parse(line);
      if (method === Method.TurnInterrupt) {
        replacement.emitLine({ id, error: { code: -32600, message: 'stop rejected' } });
      } else await write(line);
    };
    fail.mockImplementation(() => { received.push('failure'); });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await expect(client.request(Method.TurnInterrupt, { threadId: 'second-root', turnId: 'second-turn' }))
        .rejects.toThrow('transport failure');
      expect(received).toEqual(['item', 'turn', 'failure']);
      expect(completedThreads).toEqual([threadId]);
    } finally {
      await client.close();
    }
  });

  it('restores persisted items in order when the first item also arrives live', async () => {
    const second = { ...item, id: 'second-item' };
    const { client, transport, replacement, fail } = await startCase('completed', { items: [item, second] });
    const order: string[] = [];
    client.onNotification('item/completed', (params) => {
      order.push((params as { item: { id: string } }).item.id);
    });
    client.onNotification('turn/completed', () => { order.push('terminal'); });
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async (line) => {
      if (JSON.parse(line).method === Method.ThreadTurnsList) {
        replacement.emitLine({ method: 'item/completed', params: { threadId, turnId, item } });
      }
      await write(line);
    };
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await vi.waitFor(() => expect(order).toEqual([item.id, second.id, 'terminal']));
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('uses legacy snapshot order to deduplicate an already delivered message and preserve a repeated reply', async () => {
    const { client, transport, fail } = await startCase('completed', {
      items: [{ ...item, id: 'item-2' }, { ...item, id: 'item-3' }],
    });
    const delivered: string[] = [];
    client.onNotification('item/completed', (params) => {
      delivered.push((params as { item: { id: string } }).item.id);
    });
    client.onNotification('turn/completed', () => { delivered.push('terminal'); });
    try {
      transport.emitLine({ method: 'item/completed', params: { threadId, turnId, item } });
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await vi.waitFor(() => expect(delivered).toEqual([item.id, 'item-3', 'terminal']));
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each([
    { timing: 'before', expected: [item.id] },
    { timing: 'after', expected: ['item-2', item.id] },
    { timing: 'progress-before', expected: [item.id] },
    { timing: 'progress-after', expected: ['item-2', item.id] },
  ])('matches legacy IDs only from evidence at the snapshot boundary ($timing)', async ({ timing, expected }) => {
    const snapshotItem = { ...item, id: 'item-2' };
    const { client, transport, replacement, fail } = await startCase('inProgress', {
      items: [snapshotItem], withSecondRoot: true, idleSecondRoot: true,
    });
    const delivered: string[] = [];
    client.onNotification('item/completed', (params) => {
      delivered.push((params as { item: { id: string } }).item.id);
    });
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async (line) => {
      const { id, method } = JSON.parse(line) as { id: number; method: string };
      if (method !== Method.ThreadTurnsList) {
        await write(line);
        return;
      }
      const completion = { method: 'item/completed', params: { threadId, turnId, item } };
      const progress = { method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: item.id, delta: 'Complete' } };
      if (timing === 'before') replacement.emitLine(completion);
      if (timing === 'progress-before') replacement.emitLine(progress);
      replacement.emitLine({ id, result: { data: [{ id: turnId, status: 'inProgress', items: [snapshotItem] }] } });
      if (timing === 'progress-after') replacement.emitLine(progress);
      if (timing !== 'before') replacement.emitLine(completion);
    };
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await client.request(Method.ConfigRead, {});
      expect(delivered).toEqual(expected);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each([
    { method: 'item/agentMessage/delta', message: { itemId: item.id, delta: 'Complete' } },
    { method: 'item/started', message: { item: { ...item, text: 'Complete' } } },
    { method: 'item/updated', message: { item: { ...item, text: 'Complete' } } },
  ])('completes legacy replies under the ID first shown by $method', async ({ method, message }) => {
    const earlier = { ...item, id: 'earlier-reply' };
    const next = { ...item, id: 'later-reply' };
    const { client, transport, replacement, fail } = await startCase('inProgress', {
      items: [{ ...earlier, id: 'item-2' }, { ...item, id: 'item-3' }],
    });
    const delivered: string[] = [];
    client.onNotification('item/completed', (params) => {
      delivered.push((params as { item: { id: string } }).item.id);
    });
    try {
      transport.emitLine({ method: 'item/completed', params: { threadId, turnId, item: earlier } });
      transport.emitLine({ method, params: { threadId, turnId, ...message } });
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await client.request(Method.ConfigRead, {});
      replacement.emitLine({ method: 'item/completed', params: { threadId, turnId, item } });
      replacement.emitLine({ method: 'item/completed', params: { threadId, turnId, item: next } });

      expect(delivered).toEqual([earlier.id, item.id, next.id]);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('retains live IDs when a partially streamed reply is absent from the legacy snapshot', async () => {
    const earlier = { ...item, id: 'earlier-reply', text: 'Earlier reply' };
    const { client, transport, replacement, fail } = await startCase('inProgress', {
      items: [{ ...earlier, id: 'item-2' }],
    });
    const delivered: string[] = [];
    client.onNotification('item/completed', (params) => {
      delivered.push((params as { item: { id: string } }).item.id);
    });
    try {
      transport.emitLine({ method: 'item/completed', params: { threadId, turnId, item: earlier } });
      transport.emitLine({ method: 'item/agentMessage/delta', params: {
        threadId, turnId, itemId: item.id, delta: 'Complete',
      } });
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await client.request(Method.ConfigRead, {});
      expect(delivered).toEqual([earlier.id]);
      replacement.emitLine({ method: 'item/completed', params: { threadId, turnId, item } });
      expect(delivered).toEqual([earlier.id, item.id]);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each([false, true])('delivers one MCP anchor before the recovered result (start seen: %s)', async (startSeen) => {
    const mcp = { id: 'mcp-call', type: 'mcpToolCall', server: 'fixture', tool: 'lookup' };
    const { client, transport, fail } = await startCase('completed', { items: [mcp] });
    const events: string[] = [];
    client.onNotification('item/started', () => { events.push('start'); });
    client.onNotification('item/completed', () => { events.push('complete'); });
    client.onNotification('turn/completed', () => { events.push('terminal'); });
    try {
      if (startSeen) transport.emitLine({ method: 'item/started', params: { threadId, turnId, item: mcp } });
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await vi.waitFor(() => expect(events).toEqual(['start', 'complete', 'terminal']));
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each(['unconfirmed', 'interactive'] as const)('delivers a verified completed turn before failing recovery of an %s sibling', async failure => {
    const { client, transport, fail, completedThreads, received } = await startCase('completed', {
      withSecondRoot: true,
      missingSecondTurn: failure === 'unconfirmed',
      waitingOnApproval: failure === 'interactive' ? 'second-root' : false,
      secondStatus: failure === 'interactive' ? 'inProgress' : 'completed',
    });
    fail.mockImplementation(() => { received.push('failure'); });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await vi.waitFor(() => expect(fail).toHaveBeenCalledTimes(1));
      expect(received).toEqual(['item', 'turn', 'failure']);
      expect(completedThreads).toEqual([threadId]);
    } finally {
      await client.close();
    }
  });

  it('dispatches startup discovery and unsubscribes only after SSH recovery', async () => {
    const { client, transport, replacement, fail } = await startCase('completed', { withSecondRoot: true });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      const params = { threadId };
      const config = client.request(Method.ConfigRead, { includeLayers: false });
      const skills = client.request(Method.SkillsList, { cwds: ['/workspace'] });
      const unsubscribe = client.request(Method.ThreadUnsubscribe, params);
      await expect(Promise.all([config, skills, unsubscribe])).resolves.toEqual([
        { config: {} }, { data: [] }, { status: 'unsubscribed' },
      ]);
      expect(transport.lines.map(line => JSON.parse(line).method)).toEqual([Method.Initialize, Method.TurnStart]);
      expect(replacement.lines.slice(-3).map(line => JSON.parse(line))).toMatchObject([
        { method: Method.ConfigRead, params: { includeLayers: false } },
        { method: Method.SkillsList, params: { cwds: ['/workspace'] } },
        { method: Method.ThreadUnsubscribe, params },
      ]);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each(['snapshot', 'notification'] as const)('delivers a verified %s terminal before reporting an ambiguous sibling snapshot', async terminalSource => {
    const { client, transport, replacement, fail, completedThreads, received } = await startCase(
      terminalSource === 'snapshot' ? 'completed' : 'inProgress', {
        withSecondRoot: true, secondStatus: 'inProgress',
        items: [{ ...item, id: 'item-2' }, { ...item, id: 'item-3' }],
      },
    );
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const { method, params } = JSON.parse(line);
      if (method === Method.ThreadTurnsList && params.threadId === 'second-root') {
        replacement.emitLine({ method: 'item/completed', params: { threadId: 'second-root', turnId: 'second-turn', item } });
        replacement.emitLine({ method: 'turn/completed', params: { threadId: 'second-root', turn: { id: 'second-turn', status: 'completed', items: [] } } });
        if (terminalSource === 'notification') {
          replacement.emitLine({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
        }
      }
      await write(line);
    };
    fail.mockImplementation(() => { received.push('failure'); });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await vi.waitFor(() => expect(fail).toHaveBeenCalledTimes(1));
      expect(received).toEqual(['item', 'item', 'turn', 'failure']);
      expect(completedThreads).toEqual([threadId]);
    } finally {
      await client.close();
    }
  });

  it.each([
    { source: 'snapshot', failure: 'close' },
    { source: 'notification', failure: 'close' },
    { source: 'snapshot', failure: 'buffer limit' },
    { source: 'notification', failure: 'line limit' },
  ] as const)('delivers a verified $source result before reporting $failure', async ({ source, failure }) => {
    const { client, transport, replacement, fail, completedThreads, received } = await startCase(
      source === 'snapshot' ? 'completed' : 'inProgress', {
        withSecondRoot: true, secondStatus: 'inProgress', onOversizedNotification: () => false,
      },
    );
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const { id, method, params } = JSON.parse(line);
      if (method !== Method.ThreadTurnsList || params.threadId !== 'second-root') {
        await write(line);
        return;
      }
      if (source === 'notification') {
        replacement.emitLine({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
      }
      if (failure === 'close') {
        replacement.emitClose({ reason: 'replacement SSH dropped', reconnectable: true });
      } else {
        const delta = 'x'.repeat(failure === 'line limit' ? 5000 : 2500);
        const progress = { method: 'item/agentMessage/delta', params: {
          threadId: 'second-root', turnId: 'second-turn', itemId: 'sibling-item', delta,
        } };
        replacement.emitLine(progress);
        if (failure === 'buffer limit') replacement.emitLine(progress);
      }
      replacement.emitLine({ id, result: { data: [{ id: 'second-turn', status: 'completed', items: [item] }] } });
    };
    fail.mockImplementation(() => { received.push('failure'); });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await expect(client.request(Method.ConfigRead)).rejects.toThrow('transport failure');
      expect(received).toEqual(['item', 'turn', 'failure']);
      expect(completedThreads).toEqual([threadId]);
      expect(fail).toHaveBeenCalledOnce();
    } finally {
      await client.close();
    }
  });

  it.each([
    { event: 'snapshot terminal', recovers: true },
    { event: 'buffered terminal', recovers: true },
    { event: 'status cleared', recovers: true },
    { event: 'status cleared before resume', recovers: false },
    { event: 'status waiting again', recovers: false },
    { event: 'unresolved request', recovers: false },
  ] as const)('uses current interaction evidence after $event', async ({ event, recovers }) => {
    const { client, transport, replacement, fail, completedThreads } = await startCase(
      event === 'snapshot terminal' ? 'completed' : 'inProgress', {
        withSecondRoot: true, secondStatus: 'inProgress', waitingOnApproval: threadId,
      },
    );
    const clear = { method: 'thread/status/changed', params: { threadId, status: { type: 'active', activeFlags: [] } } };
    const waiting = { method: 'thread/status/changed', params: { threadId, status: { type: 'active', activeFlags: ['waitingOnApproval'] } } };
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const { method, params } = JSON.parse(line);
      if (event === 'status cleared before resume' && method === Method.ThreadResume && params.threadId === threadId) {
        replacement.emitLine(clear);
      }
      if (method === Method.ThreadTurnsList && params.threadId === 'second-root') {
        if (event === 'buffered terminal') {
          replacement.emitLine({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
        } else if (event !== 'snapshot terminal' && event !== 'status cleared before resume') {
          replacement.emitLine(waiting);
          replacement.emitLine(clear);
          if (event === 'status waiting again') replacement.emitLine(waiting);
          if (event === 'unresolved request') {
            replacement.emitLine({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId, turnId } });
          }
        }
      }
      await write(line);
    };
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      const read = client.request(Method.ConfigRead);
      if (recovers) {
        await expect(read).resolves.toEqual({ config: {} });
        expect(fail).not.toHaveBeenCalled();
        expect(completedThreads).toEqual(event.endsWith('terminal') ? [threadId] : []);
      } else {
        await expect(read).rejects.toThrow('transport failure');
        expect(fail).toHaveBeenCalledTimes(1);
      }
    } finally {
      await client.close();
    }
  });

  it('delivers buffered items and terminal evidence for the verified turn when its sibling fails lookup', async () => {
    const { client, transport, replacement, fail, completedThreads, received } = await startCase('inProgress', {
      withSecondRoot: true, missingSecondTurn: true, items: [],
    });
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const { method, params } = JSON.parse(line);
      if (method === Method.ThreadTurnsList && params.threadId === 'second-root') {
        replacement.emitLine({ method: 'item/completed', params: { threadId, turnId, item } });
        replacement.emitLine({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
        replacement.emitLine({ method: 'turn/completed', params: { threadId: 'second-root', turn: { id: 'second-turn', status: 'completed', items: [] } } });
        replacement.emitLine({ method: 'turn/completed', params: { threadId: 'second-root', turn: { id: 'foreign', status: 'completed', items: [] } } });
      }
      await write(line);
    };
    fail.mockImplementation(() => { received.push('failure'); });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await vi.waitFor(() => expect(fail).toHaveBeenCalledTimes(1));
      expect(received).toEqual(['item', 'turn', 'failure']);
      expect(completedThreads).toEqual([threadId]);
    } finally {
      await client.close();
    }
  });

  it.each([
    { resolution: 'matching', recovers: true },
    { resolution: 'wrong thread', recovers: false },
    { resolution: 'wrong ID type', recovers: false },
    { resolution: 'before request', recovers: false },
    { resolution: 'ID reused', recovers: false },
  ] as const)('matches a buffered interaction resolution only to its request ($resolution)', async ({ resolution, recovers }) => {
    const { client, transport, replacement, fail } = await startCase('inProgress', { withSecondRoot: true });
    const onResolved = vi.fn();
    const onRequest = vi.fn(async () => ({}));
    const method = 'item/commandExecution/requestApproval';
    client.onNotification('serverRequest/resolved', onResolved);
    client.setRequestHandler(method, onRequest);
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const request = JSON.parse(line);
      if (request.method === Method.ThreadTurnsList && request.params.threadId === 'second-root') {
        const interaction = { id: 900, method, params: { threadId, turnId } };
        const resolved = { method: 'serverRequest/resolved', params: {
          threadId: resolution === 'wrong thread' ? 'second-root' : threadId,
          requestId: resolution === 'wrong ID type' ? '900' : 900,
        } };
        if (resolution === 'before request') replacement.emitLine(resolved);
        replacement.emitLine(interaction);
        if (resolution !== 'before request') replacement.emitLine(resolved);
        if (resolution === 'ID reused') replacement.emitLine(interaction);
      }
      await write(line);
    };
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      const read = client.request(Method.ConfigRead);
      if (recovers) {
        await expect(read).resolves.toEqual({ config: {} });
        expect(onResolved).toHaveBeenCalledOnce();
        expect(fail).not.toHaveBeenCalled();
      } else {
        await expect(read).rejects.toThrow('transport failure');
        expect(fail).toHaveBeenCalledOnce();
      }
      expect(onRequest).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each([
    { match: true, statusFirst: false },
    { match: true, statusFirst: true },
    { match: false, statusFirst: false },
  ])('tracks an oversized terminal before sibling recovery (match: $match, status first: $statusFirst)', async ({ match, statusFirst }) => {
    const onOversizedNotification = vi.fn(() => true);
    const { client, transport, replacement, fail } = await startCase('inProgress', {
      withSecondRoot: true, onOversizedNotification,
    });
    const items = [{ ...item, text: 'x'.repeat(5000) }];
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const request = JSON.parse(line);
      if (match && request.method === Method.ThreadTurnsList && request.params.threadId === threadId) {
        replacement.emitLine({ id: request.id, result: { data: [{ id: turnId, status: 'completed', items }] } });
        return;
      }
      await write(line);
    };
    try {
      const id = match ? turnId : 'older-turn';
      const turn = statusFirst ? { id, status: 'completed', items } : { id, items, status: 'completed' };
      transport.emitLine({ method: 'turn/completed', params: { threadId, turn } });
      expect(onOversizedNotification).toHaveBeenCalledWith(expect.objectContaining({
        threadId, turnId: id, turn: expect.objectContaining({ status: 'completed' }),
      }));
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await expect(client.request(Method.ConfigRead)).resolves.toEqual({ config: {} });
      const lookups = replacement.lines.map(line => JSON.parse(line))
        .filter(({ method }) => method === Method.ThreadTurnsList)
        .map(({ params }) => params.threadId);
      expect(lookups).toEqual(match ? ['second-root'] : [threadId, 'second-root']);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each(['mcpToolCall', 'commandExecution'])('restores one %s start without suppressing its later completion', async type => {
    const toolItem = { id: 'tool-during-gap', type, status: 'inProgress', server: 'fixture', tool: 'test' };
    const { client, transport, replacement, fail } = await startCase('inProgress', { items: [toolItem] });
    const events: string[] = [];
    client.onNotification('item/started', () => { events.push('start'); });
    client.onNotification('item/completed', () => { events.push('complete'); });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await client.request(Method.ConfigRead);
      replacement.emitLine({ method: 'item/started', params: { threadId, turnId, item: toolItem } });
      replacement.emitLine({ method: 'item/completed', params: { threadId, turnId, item: { ...toolItem, status: 'completed' } } });
      expect(events).toEqual(['start', 'complete']);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each(['snapshot', 'stream'] as const)('delivers a snapshot at the line limit before its %s terminal', async source => {
    const { client, transport, replacement, fail, received } = await startCase('completed', {
      onOversizedNotification: () => false,
    });
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const { id, method } = JSON.parse(line);
      if (method !== Method.ThreadTurnsList) return write(line);
      const largeItem = { ...item, text: '' };
      const turn = { id: turnId, status: 'completed', items: [largeItem] };
      const response = { id, result: { data: [turn] } };
      largeItem.text = 'x'.repeat(4096 - JSON.stringify(response).length);
      expect(JSON.stringify({ method: 'item/completed', params: { threadId, turnId, item: largeItem } }).length)
        .toBeGreaterThan(4096);
      replacement.emitLine(response);
      if (source === 'stream') {
        replacement.emitLine({ method: 'turn/completed', params: { threadId, turn: { ...turn, items: [] } } });
      }
    };
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await client.request(Method.ConfigRead);
      expect(received).toEqual(['item', 'turn']);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('uses the existing terminal error when the resumed thread is awaiting approval', async () => {
    const { client, transport, replacement, fail, received } = await startCase('inProgress', { waitingOnApproval: true });
    try {
      transport.emitClose({ reason: 'proxy channel closed (exit code=null)', reconnectable: true });
      await vi.waitFor(() => expect(fail).toHaveBeenCalledTimes(1));
      expect(received).toEqual([]);
      expect(replacement.lines.map((line) => JSON.parse(line).method))
        .toEqual([Method.Initialize, Method.ThreadResume, Method.ThreadTurnsList]);
    } finally {
      await client.close();
    }
  });

  it.each(['inProgress', 'completed'] as const)('settles the user Stop for the original %s turn', async (status) => {
    const { client, transport, replacement, fail, received } = await startCase(status, {
      waitingOnApproval: status === 'inProgress',
    });
    const deliveryOrder: string[] = [];
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async (line) => {
      if (JSON.parse(line).method === Method.TurnInterrupt) {
        deliveryOrder.push('interrupt sent');
        replacement.emitLine({
          method: 'thread/status/changed',
          params: { threadId, status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
        });
      }
      await write(line);
    };
    client.onNotification('item/completed', () => { deliveryOrder.push('item delivered'); });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      const stop = client.request(Method.TurnInterrupt, { threadId, turnId });
      const duplicateStop = client.request(Method.TurnInterrupt, { threadId, turnId });
      await Promise.all([stop, duplicateStop]);
      await expect(client.request(Method.ConfigRead)).resolves.toEqual({ config: {} });
      expect(stop).toBe(duplicateStop);
      const writes = replacement.lines
        .map((line) => JSON.parse(line))
        .filter(({ method }) => method === Method.TurnInterrupt);
      if (status === 'inProgress') {
        expect(writes).toEqual([expect.objectContaining({ params: { threadId, turnId } })]);
      } else {
        expect(writes).toEqual([]);
        expect(received).toContain('turn');
      }
      expect(deliveryOrder).toEqual(status === 'inProgress' ? ['interrupt sent', 'item delivered'] : ['item delivered']);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('stops only the requested turn when two tasks share the recovered connection', async () => {
    const { client, transport, replacement, fail, completedThreads } = await startCase('inProgress', { withSecondRoot: true });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await client.request(Method.TurnInterrupt, { threadId, turnId });
      const interrupts = replacement.lines.map((line) => JSON.parse(line))
        .filter(({ method }) => method === Method.TurnInterrupt)
        .map(({ params }) => params);
      expect(interrupts).toEqual([{ threadId, turnId }]);
      replacement.emitLine({
        method: 'turn/completed',
        params: { threadId: 'second-root', turn: { id: 'second-turn', status: 'completed' } },
      });
      expect(completedThreads).toEqual(['second-root']);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each([false, true])('honors Stop arriving during sibling recovery (sibling lookup fails: %s)', async (missingSecondTurn) => {
    const { client, transport, replacement, fail } = await startCase('inProgress', {
      withSecondRoot: true, waitingOnApproval: threadId, missingSecondTurn,
    });
    let stop: Promise<unknown> | undefined;
    const write = replacement.writeLine.bind(replacement);
    replacement.writeLine = async line => {
      const { method, params } = JSON.parse(line);
      if (method === Method.ThreadResume && params.threadId === 'second-root') {
        stop = client.request(Method.TurnInterrupt, { threadId, turnId });
        void stop.catch(() => {});
      }
      await write(line);
    };
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      const config = client.request(Method.ConfigRead, { includeLayers: false });
      if (missingSecondTurn) {
        await expect(config).rejects.toThrow('transport failure');
        expect(fail).toHaveBeenCalledTimes(1);
      } else {
        await expect(config).resolves.toEqual({ config: {} });
        expect(fail).not.toHaveBeenCalled();
      }
      expect(stop).toBeDefined();
      await expect(stop).resolves.toEqual({});
      const interrupts = replacement.lines.map(line => JSON.parse(line))
        .filter(({ method }) => method === Method.TurnInterrupt);
      expect(interrupts).toEqual([expect.objectContaining({ params: { threadId, turnId } })]);
    } finally {
      await client.close();
    }
  });

  it('ends recovery without acknowledging Stop when the host exhausts its retries', async () => {
    const { client, transport, replacement, fail, completedThreads } = await startCase('inProgress');
    const sshError = Object.assign(new Error('SSH agent is unavailable'), { code: 'SSH_AGENT_UNAVAILABLE' });
    transport.reconnect.mockRejectedValueOnce(sshError);
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await expect(client.request(Method.TurnInterrupt, { threadId, turnId }))
        .rejects.toThrow('remote turn status could not be confirmed');
      expect(fail).toHaveBeenCalledTimes(1);
      expect(fail).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining(sshError.message),
        cause: sshError,
      }));
      expect(replacement.lines).toEqual([]);
      expect(completedThreads).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('rejects a waiting task without dispatching it when recovery fails', async () => {
    const { client, transport, replacement, fail } = await startCase('inProgress', { waitingOnApproval: true });
    const beforeDispatch = vi.fn();
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      const queued = client.request(Method.ThreadStart, {}, { beforeDispatch });
      await expect(queued).rejects.toThrow('transport failure');
      expect(fail).toHaveBeenCalledTimes(1);
      expect(beforeDispatch).not.toHaveBeenCalled();
      expect(replacement.lines.map((line) => JSON.parse(line).method))
        .toEqual([Method.Initialize, Method.ThreadResume, Method.ThreadTurnsList]);
    } finally {
      await client.close();
    }
  });

  it('reattaches owned descendants and skips unrelated native threads', async () => {
    const { client, transport, replacement, fail, completedThreads } = await startCase('completed', { withChild: true });
    try {
      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await vi.waitFor(() => expect(completedThreads).toEqual([threadId, 'owned-child']));
      const resumed = replacement.lines.map((line) => JSON.parse(line))
        .filter(({ method }) => method === Method.ThreadResume)
        .map(({ params }) => params.threadId);
      expect(resumed).toEqual([threadId, 'owned-child']);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it.each([
    { method: Method.ConfigRead, writeFails: false },
    { method: Method.SkillsList, writeFails: false },
    { method: Method.ConfigRead, writeFails: true },
    { method: Method.SkillsList, writeFails: true },
  ])('isolates pre-drop $method from turn recovery (write fails: $writeFails)', async ({ method, writeFails }) => {
    const { client, transport, replacement, fail, received } = await startCase('completed');
    try {
      if (writeFails) transport.failWrites(new Error('read write failed'));
      const read = client.request(method, {}, { timeoutMs: 5_000 });
      const rejected = expect(read).rejects.toThrow(writeFails ? 'read write failed' : 'SSH dropped');
      if (writeFails) await rejected;

      transport.emitClose({ reason: 'SSH dropped', reconnectable: true });
      await rejected;
      await vi.waitFor(() => expect(received).toEqual(['item', 'turn']));
      expect(transport.reconnect).toHaveBeenCalledTimes(1);
      expect(replacement.lines.map(line => JSON.parse(line).method)).not.toContain(method);
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('does not reattach while the outcome of a write is unknown', async () => {
    const { client, transport, fail } = await startCase('inProgress');
    const unknown = client.request(Method.TurnInterrupt, { threadId, turnId });
    const rejected = expect(unknown).rejects.toThrow('transport failure');
    transport.emitClose({ reason: 'proxy channel closed (exit code=null)', reconnectable: true });
    await rejected;
    expect(fail).toHaveBeenCalledTimes(1);
    expect(transport.reconnect).not.toHaveBeenCalled();
    await client.close();
  });
});

describe('AppServerClient stderr classification', () => {
  it.each([
    '2026-11-25T02:00:00Z  WARN codex_core::context_manager::normalize: Orphan function call output for call id: call_abc123',
    'WARN codex_core::context_manager::normalize: Orphan custom tool call output for call id: call_custom_1',
    'WARN codex_core::context_manager::normalize: Orphan tool search output for call id: call_search_9',
    'WARN rmcp::transport::streamable_http_client: fail to delete session: HTTP 404 Unknown session',
    'WARN rmcp::transport::streamable_http_client: Server does not support delete session',
    'WARN rmcp::transport::worker: worker quit with reason: ClientClosed',
  ])('downgrades expected normalize and session-404/client-closed rmcp noise during active runs: %s', (line) => {
    expect(classifyStderrLine(line, { closing: false })).toBe('debug');
  });

  it.each([
    ['WARN Orphan function call output for call id: unprefixed_tool_output', 'warn'],
    ['WARN rmcp::transport::streamable_http_client: fail to delete session: HTTP 500 Internal Server Error', 'warn'],
    ['WARN rmcp::transport::streamable_http_client: fail to delete session: HTTP 401 Unauthorized', 'warn'],
    ['WARN rmcp::transport::streamable_http_client: fail to delete session: request timed out', 'warn'],
    ['WARN rmcp::transport::streamable_http_client: session cleanup timed out after 2s', 'warn'],
    ['WARN rmcp::transport::worker: worker quit with reason: TransportClosed', 'warn'],
    ['ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed', 'error'],
    ['WARN rmcp::service: Failed to close session: channel closed', 'warn'],
    ['WARN rmcp::service: fail to close sink: broken pipe', 'warn'],
    ['WARN codex_rmcp_client: Could not schedule remote MCP server process termination on drop', 'warn'],
    ['ERROR codex_mcp::mcp_connection_manager: MCP startup failed: connection refused', 'error'],
    ['WARN codex_rmcp_client: handshaking with MCP server failed: 502 Bad Gateway', 'warn'],
    ['ERROR rmcp::service: Protocol error on incoming message: invalid json', 'error'],
    ['ERROR rmcp::transport::sse_client: sse client event stream terminated with error: EOF', 'error'],
    ['ERROR rmcp::transport::worker: worker quit with join error: task panicked', 'error'],
    ['ERROR rmcp::transport::worker: worker quit with fatal: I/O error: connection reset by peer', 'error'],
  ] as const)('keeps mid-run transport closes, 401/5xx delete failures, and genuine MCP errors loud while running (%s -> %s)', (line, expected) => {
    expect(classifyStderrLine(line, { closing: false })).toBe(expected);
  });

  it('downgrades rmcp teardown transport closes only after AppServerClient enters close(), while keeping 401/5xx and I/O fatals loud', async () => {
    const transport = new FakeTransport();
    const spyLogger: Logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      child: () => spyLogger,
    };
    const client = new AppServerClient({ createTransport: () => transport, logger: spyLogger });
    client.start();

    transport.emitStderr('WARN rmcp::transport::worker: worker quit with reason: TransportClosed');
    expect(spyLogger.warn).toHaveBeenCalledTimes(1);

    await client.close();
    vi.mocked(spyLogger.warn).mockClear();
    vi.mocked(spyLogger.error).mockClear();
    vi.mocked(spyLogger.debug).mockClear();

    for (const closingNoise of [
      'WARN rmcp::transport::worker: worker quit with reason: TransportClosed',
      'ERROR rmcp::transport::worker: worker quit with fatal: Transport [StreamableHttp] channel closed',
      'WARN rmcp::service: Failed to close session: channel closed',
      'WARN rmcp::service: fail to close sink: broken pipe',
      'WARN rmcp::transport::streamable_http_client: session cleanup timed out after 2s',
      'WARN rmcp::transport::streamable_http_client: fail to delete session: connection refused',
      'WARN codex_rmcp_client: Could not schedule remote MCP server process termination on drop',
    ]) {
      transport.emitStderr(closingNoise);
    }
    expect(spyLogger.warn).not.toHaveBeenCalled();
    expect(spyLogger.error).not.toHaveBeenCalled();
    expect(spyLogger.debug).toHaveBeenCalledTimes(7);

    transport.emitStderr('WARN rmcp::transport::streamable_http_client: fail to delete session: HTTP 502 Bad Gateway');
    transport.emitStderr('WARN rmcp::transport::streamable_http_client: fail to delete session: HTTP 401 Unauthorized');
    transport.emitStderr('ERROR rmcp::transport::worker: worker quit with fatal: I/O error: connection reset by peer');
    expect(spyLogger.warn).toHaveBeenCalledTimes(2);
    expect(spyLogger.error).toHaveBeenCalledTimes(1);
  });

  it('filters only confirmed cleanup noise in both tracing formats', async () => {
    const transport = new FakeTransport();
    const debug = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const recording = { ...logger, debug, warn, error, child: () => recording };
    const client = new AppServerClient({ createTransport: () => transport, logger: recording });
    client.start();

    const stream = 'rmcp::transport::streamable_http_client';
    const service = 'rmcp::service';
    const json = (target: string, message: string, reason: object = {}, level = 'ERROR') =>
      JSON.stringify({ level, fields: { message, ...reason }, target });
    const deleteMessage = 'fail to delete session: unexpected server response: DELETE returned HTTP 404';
    const delete404 = json(stream, deleteMessage, { session_id: 'fixture' });
    const textDelete404 = 'ERROR ' + stream + ': ' + deleteMessage + ' session_id="fixture"';
    const activeClose = json(service, 'fail to close sink', { e: 'broken pipe' }, 'WARN');
    const tool404 = json(stream, 'tools/call failed: HTTP 404 Unknown session');
    const orphan = json('codex_core::context_manager::normalize', 'Orphan function call output for call id: call_fixture', {}, 'WARN');
    for (const line of [delete404, textDelete404, activeClose, tool404, orphan]) transport.emitStderr(line);

    await client.close();
    const expectedClose = json(service, 'Failed to close session', { error: 'channel closed' });
    const textClose = 'ERROR rmcp::service: fail to close sink e=broken pipe';
    const textJoinError = textClose + ' error=tokio join error: task panicked';
    const joinError = json(service, 'Failed to close session', { e: 'tokio join error: task panicked' });
    const ioError = json(service, 'fail to close sink', { e: 'broken pipe', error: 'I/O permission denied' });
    const deleteForbidden = json(stream, 'fail to delete session', { error: 'DELETE returned HTTP 403' });
    const mismatchedStatus = json(stream, 'fail to delete session: HTTP 404', { error: 'DELETE returned HTTP 400' });
    const unknownClose = json(service, 'fail to close sink', { error: { kind: 'unexpected' } });
    for (const line of [expectedClose, textClose, joinError, textJoinError, ioError, deleteForbidden, mismatchedStatus, unknownClose]) {
      transport.emitStderr(line);
    }

    const stderrLines = (log: typeof debug) =>
      log.mock.calls.filter(([message]) => message === 'stderr').map(([, data]) => data.line);
    expect.soft(stderrLines(debug)).toEqual([delete404, textDelete404, orphan, expectedClose, textClose]);
    expect.soft(stderrLines(warn)).toEqual([activeClose]);
    expect(stderrLines(error)).toEqual([tool404, joinError, textJoinError, ioError, deleteForbidden, mismatchedStatus, unknownClose]);
  });

  it('classifies HTTP 410 delete-session responses as debug while keeping 502/500/401 and non-delete 410 loud', () => {
    const stream = 'rmcp::transport::streamable_http_client';
    const json = (target: string, message: string, reason: object = {}, level = 'ERROR') =>
      JSON.stringify({ level, fields: { message, ...reason }, target });

    const benign410Lines = [
      `ERROR ${stream}: fail to delete session: unexpected server response: DELETE returned HTTP 410 session_id="11111111-2222-3333-4444-555555555555"`,
      `WARN ${stream}: fail to delete session: HTTP 410 Gone`,
      `ERROR ${stream}: fail to delete session: HTTP 410: Session retired session_id="fixture"`,
      json(stream, 'fail to delete session: unexpected server response: DELETE returned HTTP 410', { session_id: 'fixture' }),
      json(stream, 'fail to delete session', { error: 'DELETE returned HTTP 410 Gone' }),
    ];
    for (const line of benign410Lines) {
      expect(classifyStderrLine(line, { closing: false }), line).toBe('debug');
      expect(classifyStderrLine(line, { closing: true }), line).toBe('debug');
    }

    const loudCases: ReadonlyArray<readonly [string, 'warn' | 'error']> = [
      [`ERROR ${stream}: fail to delete session: unexpected server response: DELETE returned HTTP 502 session_id="11111111-2222-3333-4444-555555555555"`, 'error'],
      [`WARN ${stream}: fail to delete session: HTTP 502 Bad Gateway`, 'warn'],
      [`WARN ${stream}: fail to delete session: HTTP 500 Internal Server Error`, 'warn'],
      [`WARN ${stream}: fail to delete session: HTTP 401 Unauthorized`, 'warn'],
      [`ERROR ${stream}: tools/call failed: HTTP 410 Gone`, 'error'],
      ['ERROR codex_rmcp_client: fail to delete session: HTTP 410 Gone', 'error'],
      [json(stream, 'fail to delete session: HTTP 410', { error: 'DELETE returned HTTP 502' }), 'error'],
      [`ERROR ${stream}: fail to delete session: HTTP 4100`, 'error'],
      [`ERROR ${stream}: fail to delete session: HTTP 410 unexpected payload`, 'error'],
    ];
    for (const [line, expected] of loudCases) {
      expect(classifyStderrLine(line, { closing: false }), line).toBe(expected);
      expect(classifyStderrLine(line, { closing: true }), line).toBe(expected);
    }
  });

  it('downgrades codex_core::util orphan tool output errors across text, span, and json formats while keeping missing outputs and attached errors loud', () => {
    const utilTarget = 'codex_core::util';
    const json = (target: string, message: string, fields: Record<string, unknown> = {}, level = 'ERROR') =>
      JSON.stringify({ level, fields: { message, ...fields }, target });

    const benignOrphanLines = [
      `2026-12-13T12:34:56.789Z ERROR ${utilTarget}: Orphan function call output for call id: call_fn_1`,
      `2026-12-13T12:34:56.789Z ERROR ${utilTarget}: Orphan custom tool call output for call id: call_custom_1`,
      `2026-12-13T12:34:56.789Z ERROR ${utilTarget}: Orphan tool search output for call id: call_search_1`,
      `2026-12-13T12:34:56.789Z ERROR session_loop{thread_id="thr_1"}:normalize: ${utilTarget}: Orphan custom tool call output for call id: call_span_1`,
      `2026-12-13T12:34:56.789Z  WARN session_loop{thread_id="thr_1"}: codex_core::context_manager::normalize: Orphan function call output for call id: call_span_2`,
      json(utilTarget, 'Orphan function call output for call id: call_json_fn'),
      json(utilTarget, 'Orphan custom tool call output for call id: call_json_custom'),
      json(utilTarget, 'Orphan tool search output for call id: call_json_search'),
      JSON.stringify({
        timestamp: '2026-12-13T12:34:56.789Z',
        level: 'ERROR',
        target: utilTarget,
        fields: { message: 'Orphan custom tool call output for call id: call_json_span' },
        span: { name: 'session_loop', thread_id: 'thr_1' },
      }),
    ];
    for (const line of benignOrphanLines) {
      expect(classifyStderrLine(line, { closing: false }), line).toBe('debug');
      expect(classifyStderrLine(line, { closing: true }), line).toBe('debug');
    }

    const loudErrorLines = [
      `ERROR ${utilTarget}: Custom tool call output is missing for call id: call_1`,
      `ERROR ${utilTarget}: Function call output is missing for call id: call_2`,
      `ERROR ${utilTarget}: Local shell call output is missing for call id: call_shell_1`,
      `ERROR ${utilTarget}: Tool search output is missing for call id: call_search_missing`,
      `ERROR ${utilTarget}: Orphan custom tool call output for call id: call_3 e="boom"`,
      `ERROR ${utilTarget}: Orphan custom tool call output for call id: call_3 error="boom"`,
      `ERROR ${utilTarget}: Orphan custom tool call output for call id: call_3 thread_id="t" unexpected trailing failure`,
      json(utilTarget, 'Orphan custom tool call output for call id: call_3', { e: 'boom' }),
      json(utilTarget, 'Orphan custom tool call output for call id: call_3', { error: 'boom' }),
      json(utilTarget, 'Orphan custom tool call output for call id: call_3', { cause: 'unexpected' }),
      'ERROR Orphan custom tool call output for call id: call_4',
      `ERROR ${utilTarget}: Orphan custom tool call output for call id: call_5 unexpected trailing failure`,
      'ERROR codex_core::session: Orphan custom tool call output for call id: call_6',
      json(utilTarget, 'Custom tool call output is missing for call id: call_7'),
    ];
    for (const line of loudErrorLines) {
      expect(classifyStderrLine(line, { closing: false }), line).toBe('error');
      expect(classifyStderrLine(line, { closing: true }), line).toBe('error');
    }

    const transport = new FakeTransport();
    const debug = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const recording = { ...logger, debug, warn, error, child: () => recording };
    const client = new AppServerClient({ createTransport: () => transport, logger: recording });
    client.start();

    const benignViaClient = `2026-12-13T12:34:56.789Z ERROR ${utilTarget}: Orphan custom tool call output for call id: call_e2e_1`;
    const benignJsonViaClient = json(utilTarget, 'Orphan tool search output for call id: call_e2e_2');
    const missingViaClient = `2026-12-13T12:34:56.789Z ERROR ${utilTarget}: Custom tool call output is missing for call id: call_e2e_3`;
    const attachedErrViaClient = json(utilTarget, 'Orphan custom tool call output for call id: call_e2e_4', { e: 'boom' });

    for (const line of [benignViaClient, benignJsonViaClient, missingViaClient, attachedErrViaClient]) {
      transport.emitStderr(line);
    }

    const stderrLines = (log: typeof debug) =>
      log.mock.calls.filter(([message]) => message === 'stderr').map(([, data]) => data.line);
    expect(stderrLines(debug)).toEqual([benignViaClient, benignJsonViaClient]);
    expect(stderrLines(warn)).toEqual([]);
    expect(stderrLines(error)).toEqual([missingViaClient, attachedErrViaClient]);
  });
});
