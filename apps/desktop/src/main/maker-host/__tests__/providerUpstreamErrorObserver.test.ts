import { createServer, request, type RequestOptions, type IncomingMessage } from 'node:http';
import { gzipSync } from 'node:zlib';

import { describe, it, expect, afterEach, vi } from 'vitest';

import { createAnthropicCompatProxy, type ResponseObserverCtx } from '@cindy/anthropic-compat-proxy';

const upstreamRequest = vi.hoisted(() => vi.fn());
vi.mock('node:https', async importOriginal => ({
  ...await importOriginal<typeof import('node:https')>(),
  request: upstreamRequest,
}));

const logMock = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../logger-adapter.js', () => ({
  createMakerLogger: () => ({
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: logMock.warn, error: vi.fn(),
    child: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: logMock.warn, error: vi.fn() }),
  }),
  desktopMakerLogger: {
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: logMock.warn, error: vi.fn(),
    child: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: logMock.warn, error: vi.fn() }),
  },
}));

import {
  createProviderUpstreamErrorObserver,
  reportProviderUpstreamError,
  setProviderUpstreamErrorBroadcaster,
  setProviderUpstreamHealthCapture,
  setProviderUpstreamSuccessObserver,
  type ProviderUpstreamErrorEvent,
} from '../provider-upstream-error-observer.js';

afterEach(() => {
  setProviderUpstreamErrorBroadcaster(() => {});
  setProviderUpstreamHealthCapture(() => undefined);
  setProviderUpstreamSuccessObserver(() => undefined);
});

function ctx(over: Partial<ResponseObserverCtx> = {}): ResponseObserverCtx {
  return {
    reqId: 1,
    method: 'POST',
    url: '/v1/messages',
    upstreamBase: 'https://relay.example',
    status: 401,
    requestHeaders: { 'x-claude-code-session-id': 'sdk-1' },
    responseHeaders: {},
    requestBody: Buffer.alloc(0),
    ...over,
  };
}

function drive(observer: ReturnType<typeof createProviderUpstreamErrorObserver>, c: ResponseObserverCtx, body: Buffer): boolean {
  const sink = observer(c);
  if (!sink) return false;
  sink.onData?.(body);
  sink.onEnd?.();
  return true;
}

describe('createProviderUpstreamErrorObserver', () => {
  it('observes completed text only for a verified direct Responses request', () => {
    let completed = 0;
    setProviderUpstreamSuccessObserver((session, id, agent, response) =>
      session === 'direct' && id === 'key' && agent === 'codex' && response.outboundHeaders?.authorization === 'Bearer FAKE'
        ? () => { completed++; } : undefined);
    const observer = createProviderUpstreamErrorObserver({
      agent: 'codex', resolveUserProviderId: () => 'key', resolveUserSessionId: headers => headers.session ?? null,
    });
    const response = ctx({ status: 200, url: '/v1/responses', requestHeaders: { session: 'direct' },
      outboundHeaders: { authorization: 'Bearer FAKE' }, responseHeaders: { 'content-type': 'text/event-stream' } });
    const text = 'data: {"type":"response.output_text.delta","delta":"Hello"}\n\n';
    const done = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
    const sink = observer(response);
    expect(completed).toBe(0);
    sink?.onEnd?.();
    drive(observer, response, Buffer.from(done));
    drive(observer, response, Buffer.from(text));
    drive(observer, { ...response, requestHeaders: { session: 'group' } }, Buffer.from(text + done));
    expect(completed).toBe(0);
    const stream = observer(response);
    stream?.onData?.(Buffer.from(text + done.slice(0, 20)));
    expect(completed).toBe(0);
    stream?.onData?.(Buffer.from(done.slice(20)));
    expect(completed).toBe(1);
  });

  it('records Pi account health from authenticated upstream error responses', () => {
    const observed: unknown[] = [];
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster(event => events.push(event));
    setProviderUpstreamHealthCapture((id, agent, upstream, authorization) =>
      id === 'test-key' && agent === 'pi' && upstream === 'https://api.openai.com/v1'
        && authorization === 'Bearer fixture'
        ? async (result, retryAt) => { observed.push({ ...result, retryAt }); } : undefined);
    const observer = createProviderUpstreamErrorObserver({
      agent: 'pi', healthOnly: true, resolveUserProviderId: () => 'test-key', now: () => 1000,
    });
    const input = { status: 429, upstreamBase: 'https://api.openai.com/v1',
      outboundHeaders: { authorization: 'Bearer fixture' } };
    expect(drive(observer, ctx({ ...input, outboundHeaders: {} }), Buffer.from('{}'))).toBe(false);
    drive(observer, ctx(input), Buffer.from('{"error":{"code":"credit_balance_exhausted"}}'));
    drive(observer, ctx({ ...input, responseHeaders: { 'retry-after': '7' } }), Buffer.from('{"error":{"code":"rate_limit_exceeded"}}'));
    drive(observer, ctx({ ...input, status: 529 }), Buffer.from('{"error":{"code":"overloaded"}}'));
    expect(observed).toEqual([
      { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted', retryAt: undefined },
      { ok: false, code: 'RATE_LIMITED', retryAt: 8000 },
      { ok: false, code: 'RATE_LIMITED', retryAt: 121_000 },
    ]);
    expect(events).toEqual([]);
  });

  it('broadcasts Unknown name field rejections as WIRE_INCOMPATIBLE', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'my-relay',
    });
    drive(observer, ctx({ status: 400 }), Buffer.from(JSON.stringify({ error: {
      message: 'Invalid JSON payload received. Unknown name "messages": Cannot find field.',
    } })));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      status: 400, code: 'WIRE_INCOMPATIBLE', retryable: false,
    });
  });

  it('status < 400 → null sink（不 tee）', () => {
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'my-relay',
    });
    expect(observer(ctx({ status: 200 }))).toBeNull();
  });

  it('反解不到 user 供应商 → null sink（内置来源流量不广播）', () => {
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => null,
    });
    expect(observer(ctx({ status: 401 }))).toBeNull();
  });

  it('401 → 广播 AUTH_INVALID 结构化事件', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'my-relay',
      resolveUserProviderName: () => '测试网关',
    });
    drive(
      observer,
      ctx({ status: 401 }),
      Buffer.from('{"error":{"type":"authentication_error"},"Received API Key":"creds-live-123456789"}'),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      agent: 'claude-code',
      providerId: 'my-relay',
      providerName: '测试网关',
      code: 'AUTH_INVALID',
      retryable: false,
      status: 401,
      errorType: 'authentication_error',
      reqId: 1,
    });
    expect(events[0]?.detail).not.toContain('creds-live-123456789');
  });

  it('400 中转层路由拒绝 → 透传 errorType（agent_router_api_error）与 reqId（#2333）', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'ag-claude',
    });
    drive(
      observer,
      ctx({ status: 400, reqId: 714 }),
      Buffer.from('{"error":{"type":"agent_router_api_error","message":"content-blocked"}}'),
    );
    expect(events[0]).toMatchObject({
      status: 400,
      errorType: 'agent_router_api_error',
      reqId: 714,
      code: 'UNKNOWN',
    });
  });

  it('非 JSON 错误体 → errorType 缺省（不因解析失败丢事件）', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'my-relay',
    });
    drive(observer, ctx({ status: 400 }), Buffer.from('Bad Gateway'));
    expect(events[0]?.errorType).toBeUndefined();
    expect(events[0]?.status).toBe(400);
  });

  it('截断到一半的 JSON 错误体 → errorType 缺省（body 截断不致命）', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'my-relay',
    });
    drive(observer, ctx({ status: 400 }), Buffer.from('{"error":{"type":"invalid_request_error"'));
    expect(events[0]?.errorType).toBeUndefined();
  });

  it('errorType 走 fail-closed 白名单：未知 / 凭证形 / 非惯例形态一律缺省', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    let t = 1_000;
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'my-relay',
      now: () => t,
    });
    const credShapes = [
      ['sk', 'live', '1234567890abcdef'].join('-'),
      ['sk', 'live', '1234567890abcdef'].join('_'),
      ['pk', 'test', '1234567890abcdef'].join('.'),
      ['ak', 'live', '1234567890abcdef'].join('_'),
      ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'),
      'bearer_abc123',
    ];
    const badTypes = [...credShapes, 'unknown_new_error_type', 'agent.router_api_error', 'a'.repeat(80), 'has space'];
    for (const bad of badTypes) {
      drive(observer, ctx({ status: 400 }), Buffer.from(JSON.stringify({ error: { type: bad } })));
      t += 31_000;
    }
    drive(
      observer,
      ctx({ status: 400 }),
      Buffer.from('{"error":{"type":"agent_router_api_error"}}'),
    );
    expect(events.map((e) => e.errorType)).toEqual([
      ...Array.from({ length: 10 }, () => undefined),
      'agent_router_api_error',
    ]);
  });

  it('同 (sessionId, providerId, code) 30s 内节流；不同会话 / 不同 code / 不同 provider 不互相压制', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    let t = 1_000;
    const observer = createProviderUpstreamErrorObserver({
      agent: 'codex',
      resolveSessionId: (h) => h['x-session'] ?? null,
      resolveUserProviderId: (h) => h['x-provider'] ?? null,
      now: () => t,
    });
    const c = (provider: string, status: number, session?: string) =>
      ctx({ status, requestHeaders: { 'x-provider': provider, ...(session ? { 'x-session': session } : {}) } });

    drive(observer, c('p1', 401, 'bg-session'), Buffer.from(''));
    t += 1_000;
    drive(observer, c('p1', 401, 'bg-session'), Buffer.from(''));
    t += 1_000;
    drive(observer, c('p1', 401, 'fg-session'), Buffer.from(''));
    t += 1_000;
    drive(observer, c('p1', 429, 'bg-session'), Buffer.from(''));
    drive(observer, c('p2', 401, 'bg-session'), Buffer.from(''));
    t += 31_000;
    drive(observer, c('p1', 401, 'bg-session'), Buffer.from(''));

    expect(events.map((e) => `${e.sessionId ?? ''}:${e.providerId}:${e.code}`)).toEqual([
      'bg-session:p1:AUTH_INVALID',
      'fg-session:p1:AUTH_INVALID',
      'bg-session:p1:RATE_LIMITED',
      'bg-session:p2:AUTH_INVALID',
      'bg-session:p1:AUTH_INVALID',
    ]);
  });

  it('resolveSessionId 优先归属事件会话，缺省时回退到 resolveUserSessionId', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));

    const explicitObserver = createProviderUpstreamErrorObserver({
      agent: 'codex',
      resolveSessionId: () => 'parent-session',
      resolveUserSessionId: () => null,
      resolveUserProviderId: () => 'byok-openai',
    });
    drive(explicitObserver, ctx({ status: 401 }), Buffer.from(''));

    const fallbackObserver = createProviderUpstreamErrorObserver({
      agent: 'codex',
      resolveUserSessionId: () => 'direct-session',
      resolveUserProviderId: () => 'byok-openai',
    });
    drive(fallbackObserver, ctx({ status: 401 }), Buffer.from(''));

    expect(events.map((e) => e.sessionId)).toEqual(['parent-session', 'direct-session']);
  });

  it('529 与 429 分桶节流：同一会话 30s 内先 529 后 429 时不压制 429', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    let t = 1_000;
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveSessionId: () => 'fg-session',
      resolveUserProviderId: () => 'p1',
      now: () => t,
    });

    drive(observer, ctx({ status: 529 }), Buffer.from('{"error":{"type":"overloaded_error"}}'));
    t += 1_000;
    drive(observer, ctx({ status: 529 }), Buffer.from('{"error":{"type":"overloaded_error"}}'));
    t += 1_000;
    drive(observer, ctx({ status: 429 }), Buffer.from('{"error":{"type":"rate_limit_error"}}'));
    t += 1_000;
    drive(observer, ctx({ status: 429 }), Buffer.from('{"error":{"type":"rate_limit_error"}}'));

    expect(events.map((e) => `${e.status}:${e.code}`)).toEqual([
      '529:RATE_LIMITED',
      '429:RATE_LIMITED',
    ]);
  });

  it('count_tokens 404 → null sink（上游未实现辅助端点，不弹「检查基础 URL」误报）', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'kimi-moonshot',
    });
    expect(observer(ctx({ status: 404, url: '/v1/messages/count_tokens?beta=true' }))).toBeNull();
    expect(observer(ctx({ status: 404, url: '/v1/messages/count_tokens' }))).toBeNull();
    expect(events).toHaveLength(0);
    drive(observer, ctx({ status: 401, url: '/v1/messages/count_tokens?beta=true' }), Buffer.from(''));
    expect(events.map((e) => e.code)).toEqual(['AUTH_INVALID']);
    drive(observer, ctx({ status: 404, url: '/v1/messages?beta=true' }), Buffer.from('{"error":"url.not_found"}'));
    expect(events.map((e) => e.code)).toEqual(['AUTH_INVALID', 'ENDPOINT_NOT_FOUND']);
  });

  it('gzip 错误体按 content-encoding 解压后分类（400 模型不存在 → MODEL_NOT_FOUND）', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'my-relay',
    });
    const gz = gzipSync(Buffer.from('{"error":{"message":"model: glm-x not found"}}'));
    drive(observer, ctx({ status: 400, responseHeaders: { 'content-encoding': 'gzip' } }), gz);
    expect(events[0]?.code).toBe('MODEL_NOT_FOUND');
  });
});

describe('reportProviderUpstreamError (localHandler 桥接路径)', () => {
  it('提取 errorType；无 reqId（桥接绕开 compat-proxy 转发层，与 observer 一致）', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    reportProviderUpstreamError({
      agent: 'codex',
      providerId: 'ag-claude',
      providerName: 'ag-Claude',
      status: 400,
      bodyText: '{"error":{"type":"agent_router_api_error","message":"content-blocked"}}',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      agent: 'codex',
      providerId: 'ag-claude',
      providerName: 'ag-Claude',
      status: 400,
      code: 'UNKNOWN',
      errorType: 'agent_router_api_error',
    });
    expect(events[0]?.reqId).toBeUndefined();
  });

  it('接受 responses-chat bridge 解包后的 streamed error（{type} 无 error 包装）', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    reportProviderUpstreamError({
      agent: 'codex',
      providerId: 'my-relay',
      status: 502,
      bodyText: '{"type":"upstream_error","message":"boom","status":502}',
    });
    expect(events[0]?.errorType).toBe('upstream_error');
    expect(events[0]?.status).toBe(502);
  });

  it('同 (agent, sessionId, providerId, code) 30s 内节流；不同会话不互相压制并透传 sessionId', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    let t = 1_000;
    reportProviderUpstreamError({
      agent: 'codex',
      providerId: 'p1',
      sessionId: 'bg-session',
      status: 400,
      bodyText: '{"error":{"type":"api_error"}}',
      now: () => t,
    });
    t += 1_000;
    reportProviderUpstreamError({
      agent: 'codex',
      providerId: 'p1',
      sessionId: 'bg-session',
      status: 400,
      bodyText: '{"error":{"type":"timeout_error"}}',
      now: () => t,
    });
    t += 1_000;
    reportProviderUpstreamError({
      agent: 'codex',
      providerId: 'p1',
      sessionId: 'fg-session',
      status: 400,
      bodyText: '{"error":{"type":"invalid_request_error"}}',
      now: () => t,
    });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ sessionId: 'bg-session', errorType: 'api_error' });
    expect(events[1]).toMatchObject({ sessionId: 'fg-session', errorType: 'invalid_request_error' });
  });

  it('桥接路径 529 不压制同一会话 30s 内的 429', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    let t = 1_000;
    reportProviderUpstreamError({
      agent: 'codex',
      providerId: 'p-529-429',
      sessionId: 'fg-session',
      status: 529,
      bodyText: '{"error":{"type":"overloaded_error"}}',
      now: () => t,
    });
    t += 1_000;
    reportProviderUpstreamError({
      agent: 'codex',
      providerId: 'p-529-429',
      sessionId: 'fg-session',
      status: 429,
      bodyText: '{"error":{"type":"rate_limit_error"}}',
      now: () => t,
    });
    expect(events.map((e) => `${e.status}:${e.code}`)).toEqual([
      '529:RATE_LIMITED',
      '429:RATE_LIMITED',
    ]);
  });
});

describe('createProviderUpstreamErrorObserver — upstream error diagnostic hook', () => {
  it('reports every rejected request to the diagnostic hook even when the broadcast is throttled', () => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((e) => events.push(e));
    const diagnostics: Array<{
      reqId: number;
      providerId: string;
      code: string;
      status: number;
      originator: string | undefined;
    }> = [];
    const observer = createProviderUpstreamErrorObserver({
      agent: 'codex',
      resolveUserProviderId: () => 'byok-openai-codex',
      onUpstreamError: ({ ctx, providerId, classification }) => {
        diagnostics.push({
          reqId: ctx.reqId,
          providerId,
          code: classification.code,
          status: ctx.status,
          originator: ctx.outboundHeaders?.originator,
        });
      },
    });
    const response = ctx({
      reqId: 42,
      status: 422,
      url: '/v1/responses',
      requestHeaders: {},
      outboundHeaders: { authorization: 'Bearer FAKE' },
    });
    const body = Buffer.from('{"error":{"message":"This account only allows Codex official clients"}}');
    expect(drive(observer, response, body)).toBe(true);
    expect(drive(observer, response, body)).toBe(true);
    expect(diagnostics).toEqual([
      {
        reqId: 42,
        providerId: 'byok-openai-codex',
        code: 'PROVIDER_CLIENT_ADMISSION_REJECTED',
        status: 422,
        originator: undefined,
      },
      {
        reqId: 42,
        providerId: 'byok-openai-codex',
        code: 'PROVIDER_CLIENT_ADMISSION_REJECTED',
        status: 422,
        originator: undefined,
      },
    ]);
    expect(events).toHaveLength(1);
  });
});
describe('Zhipu 1113 quota notice', () => {
  const zhipu = 'https://open.bigmodel.cn/api/anthropic';
  const quota = '{"error":{"code":"1113","message":"fixture"}}';

  it.each([
    [zhipu, 429, quota, 'QUOTA_EXCEEDED'],
    [zhipu, 429, '{"error":{"code":1113}}', 'QUOTA_EXCEEDED'],
    ['https://open.bigmodel.cn:443/api/coding/paas/v4', 429, quota, 'QUOTA_EXCEEDED'],
    [zhipu, 429, '{"error":{"code":"1302"}}', 'RATE_LIMITED'],
    [zhipu, 429, '{"error":{}}', 'RATE_LIMITED'],
    [zhipu, 429, '{"code":"1113"}', 'RATE_LIMITED'],
    [zhipu, 429, 'null', 'RATE_LIMITED'],
    [zhipu, 429, 'not json', 'RATE_LIMITED'],
    [zhipu, 529, quota, 'RATE_LIMITED'],
    ['', 429, quota, 'RATE_LIMITED'],
    ['local-handler', 429, quota, 'RATE_LIMITED'],
    ['http://open.bigmodel.cn/api/anthropic', 429, quota, 'RATE_LIMITED'],
    ['https://open.bigmodel.cn:8443/api/anthropic', 429, quota, 'RATE_LIMITED'],
    ['https://open.bigmodel.cn.example.org/api/anthropic', 429, quota, 'RATE_LIMITED'],
    ['https://relay.example/open.bigmodel.cn', 429, quota, 'RATE_LIMITED'],
    ['https://api.z.ai/api/anthropic', 429, quota, 'RATE_LIMITED'],
  ] as const)('classifies the notice from %s with HTTP %s and body %s', (upstreamBase, status, body, code) => {
    const events: ProviderUpstreamErrorEvent[] = [];
    const health: unknown[] = [];
    setProviderUpstreamErrorBroadcaster((event) => events.push(event));
    setProviderUpstreamHealthCapture(() => async (result, retryAt) => { health.push({ ...result, retryAt }); });
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code', resolveUserProviderId: () => 'fixture', now: () => 1000,
    });

    drive(observer, ctx({ upstreamBase, status, responseHeaders: { 'retry-after': '7' } }), Buffer.from(body));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ status, code, retryable: code === 'RATE_LIMITED' });
    expect(health).toEqual([{ ok: false, code: 'RATE_LIMITED', retryAt: 8000 }]);
  });
});

describe('Zhipu 1113 bridge report', () => {
  const zhipu = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';

  it.each([
    [zhipu, '1113', 'QUOTA_EXCEEDED'],
    [zhipu, '1302', 'RATE_LIMITED'],
    [undefined, '1113', 'RATE_LIMITED'],
    ['http://open.bigmodel.cn/api', '1113', 'RATE_LIMITED'],
    ['https://open.bigmodel.cn.example.org/api', '1113', 'RATE_LIMITED'],
  ] as const)('reports %s with business code %s as %s', (upstreamUrl, business, code) => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster((event) => events.push(event));

    reportProviderUpstreamError({
      agent: 'codex', providerId: `bridge-${business}-${upstreamUrl}`, status: 429,
      bodyText: JSON.stringify({ error: { code: business } }), upstreamUrl,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ code, retryable: code === 'RATE_LIMITED' });
    expect(events[0]).not.toHaveProperty('upstreamUrl');
  });
});

describe('provider upstream failure diagnostic', () => {
  const privateMarkers = [
    'fixture-private-key',
    'private-body-marker',
    'private-session-marker',
    '/api/anthropic',
    '/v1/messages',
    'relay.example',
  ];

  it.each([
    {
      name: 'Zhipu quota error',
      upstreamBase: 'https://open.bigmodel.cn/api/anthropic',
      url: '/v1/messages?beta=true',
      status: 429,
      body: '{"error":{"code":"1113","message":"private-body-marker"}}',
      code: 'QUOTA_EXCEEDED',
      reason: 'ZHIPU_QUOTA_1113',
    },
    {
      name: 'Zhipu ordinary rate limit',
      upstreamBase: 'https://open.bigmodel.cn/api/anthropic',
      url: '/v1/messages?beta=true',
      status: 429,
      body: '{"error":{"code":"1302","message":"private-body-marker"}}',
      code: 'RATE_LIMITED',
      reason: 'RATE_LIMITED',
    },
    {
      name: 'custom relay authentication failure',
      upstreamBase: 'https://relay.example/v1',
      url: '/v1/messages',
      status: 401,
      body: '{"error":{"message":"private-body-marker"}}',
      code: 'AUTH_INVALID',
      reason: 'AUTH_INVALID',
    },
  ])('logs only fixed stage and reason codes for $name', ({ upstreamBase, url, status, body, code, reason }) => {
    const events: ProviderUpstreamErrorEvent[] = [];
    setProviderUpstreamErrorBroadcaster(event => events.push(event));
    logMock.warn.mockClear();
    const observer = createProviderUpstreamErrorObserver({
      agent: 'claude-code',
      resolveUserProviderId: () => 'fixture',
      now: () => 1000,
    });

    drive(observer, ctx({
      upstreamBase,
      url,
      status,
      requestHeaders: { 'x-claude-code-session-id': 'private-session-marker' },
      outboundHeaders: { authorization: 'Bearer fixture-private-key', 'x-api-key': 'fixture-private-key' },
    }), Buffer.from(body));

    expect(logMock.warn).toHaveBeenCalledTimes(1);
    const [message, payload] = logMock.warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe('provider upstream failure');
    expect(payload).toEqual({ stage: 'upstream-response', reason });
    expect(Object.keys(payload).sort()).toEqual(['reason', 'stage']);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ code, status });
    const logged = JSON.stringify(logMock.warn.mock.calls);
    for (const marker of privateMarkers) expect(logged).not.toContain(marker);
  });

  it.each([
    ['1113', 'ZHIPU_QUOTA_1113'],
    ['1302', 'RATE_LIMITED'],
  ])('logs only fixed stage and reason codes for bridge reports with business code %s', (business, reason) => {
    logMock.warn.mockClear();
    reportProviderUpstreamError({
      agent: 'codex',
      providerId: 'fixture',
      sessionId: 'private-session-marker',
      status: 429,
      bodyText: JSON.stringify({ error: { code: business, message: 'private-body-marker' } }),
      upstreamUrl: 'https://open.bigmodel.cn/api/anthropic',
      now: () => 1000,
    });

    expect(logMock.warn).toHaveBeenCalledTimes(1);
    const [message, payload] = logMock.warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe('provider upstream failure');
    expect(payload).toEqual({ stage: 'upstream-response', reason });
    expect(Object.keys(payload).sort()).toEqual(['reason', 'stage']);
    const logged = JSON.stringify(logMock.warn.mock.calls);
    for (const marker of privateMarkers) expect(logged).not.toContain(marker);
  });

  it('distinguishes Zhipu 1113 from 1302 when proxy non-2xx logs are identical', async () => {
    const proxyWarnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const code = body.includes('quota-marker') ? '1113' : '1302';
        response.writeHead(429, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { code, message: 'private-body-marker' } }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture address');
    upstreamRequest.mockImplementation((options: RequestOptions, callback: (res: IncomingMessage) => void) =>
      request({ ...options, hostname: '127.0.0.1', port: address.port, agent: false, protocol: 'http:' }, callback),
    );
    const proxy = await createAnthropicCompatProxy({
      upstream: 'https://open.bigmodel.cn/api/anthropic',
      responseObserver: createProviderUpstreamErrorObserver({
        agent: 'claude-code',
        resolveUserProviderId: () => 'fixture',
        now: (() => {
          let time = 1000;
          return () => (time += 31_000);
        })(),
      }),
      logger: {
        warn: (message: string, fields?: Record<string, unknown>) => {
          proxyWarnings.push({ message, fields: fields ?? {} });
        },
      },
    });
    try {
      logMock.warn.mockClear();
      for (const marker of ['quota-marker', 'rate-marker']) {
        const response = await fetch(`${proxy.url}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'private-session-marker' },
          body: JSON.stringify({ model: 'glm-5.4', messages: [{ role: 'user', content: marker }] }),
          signal: AbortSignal.timeout(5_000),
        });
        expect(response.status).toBe(429);
        await response.text();
      }
      expect(upstreamRequest).toHaveBeenCalledTimes(2);
      for (const [options] of upstreamRequest.mock.calls) {
        expect(options).toMatchObject({ hostname: 'open.bigmodel.cn', path: '/api/anthropic/v1/messages' });
      }
      const non2xx = proxyWarnings
        .filter(entry => entry.message === 'anthropic passthrough upstream response rejected')
        .map(entry => entry.fields);
      expect(non2xx).toHaveLength(2);
      expect(non2xx[0]).toEqual(non2xx[1]);
      expect(non2xx[0]).toEqual({ status: 429, reason: 'unknown' });
      const proxyLogged = JSON.stringify(proxyWarnings);
      expect(proxyLogged).not.toContain('1113');
      expect(proxyLogged).not.toContain('1302');
      expect(proxyLogged).not.toContain('private-body-marker');
      expect(proxyLogged).not.toContain('private-session-marker');
      expect(proxyLogged).not.toContain('quota-marker');
      expect(proxyLogged).not.toContain('rate-marker');
      expect(logMock.warn).toHaveBeenCalledTimes(2);
      expect(logMock.warn.mock.calls).toEqual([
        ['provider upstream failure', { stage: 'upstream-response', reason: 'ZHIPU_QUOTA_1113' }],
        ['provider upstream failure', { stage: 'upstream-response', reason: 'RATE_LIMITED' }],
      ]);
    } finally {
      upstreamRequest.mockReset();
      await proxy.dispose();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
