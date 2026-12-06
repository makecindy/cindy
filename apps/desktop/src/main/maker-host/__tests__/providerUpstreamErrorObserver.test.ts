/**
 * provider-upstream-error-observer 单测：
 *   - 成功响应 / 非 user 供应商流量 → null sink（成功路径零开销，规则 10）；
 *   - 4xx 错误体 tee → 分类 → 经注入 broadcaster 广播结构化事件；
 *   - 同 (providerId, code) 30s 节流；不同 code / 不同 provider 不互相压制；
 *   - gzip 错误体按 content-encoding 解压后再分类；
 *   - count_tokens 404 静默（上游未实现的良性缺失，如 Moonshot /anthropic），非 404 照常广播。
 */

import { gzipSync } from 'node:zlib';

import { describe, it, expect, afterEach } from 'vitest';

import type { ResponseObserverCtx } from '@cindy/anthropic-compat-proxy';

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

/** 驱动一次完整观察：建 sink → 喂 body → end。返回 sink 是否存在。 */
function drive(observer: ReturnType<typeof createProviderUpstreamErrorObserver>, c: ResponseObserverCtx, body: Buffer): boolean {
  const sink = observer(c);
  if (!sink) return false;
  sink.onData?.(body);
  sink.onEnd?.();
  return true;
}

describe('createProviderUpstreamErrorObserver', () => {
  // Real response observer, fake upstream frames. HTTP/header-only, empty,
  // interrupted and failed streams cannot prove direct recovery.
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

  // Unit through the response observer. Billing and rate failures on the same
  // connection must be delivered independently of UI notification throttling.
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

  // #9470: unit, production observer and broadcaster. Existing 4xx coverage did
  // not exercise JSON-escaped Unknown name messages; no socket or account used.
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
      // #2333：errorType 与本地代理 reqId 进入事件契约（诊断详情用），不属日志上传。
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
    // 每轮推进时钟 > 30s 节流窗，保证每条都被广播。
    // 凭证前缀守卫：动态拼接，避免安全门把测试占位符误判为真实凭证。
    const credShapes = [
      ['sk', 'live', '1234567890abcdef'].join('-'),
      ['sk', 'live', '1234567890abcdef'].join('_'),
      ['pk', 'test', '1234567890abcdef'].join('.'),
      ['ak', 'live', '1234567890abcdef'].join('_'),
      ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'),
      'bearer_abc123',
    ];
    // 未知 / 非白名单形态（含点分 —— 不在已知枚举内，fail-closed 省略）。
    const badTypes = [...credShapes, 'unknown_new_error_type', 'agent.router_api_error', 'a'.repeat(80), 'has space'];
    for (const bad of badTypes) {
      drive(observer, ctx({ status: 400 }), Buffer.from(JSON.stringify({ error: { type: bad } })));
      t += 31_000;
    }
    // 白名单内的合法类型应保留。
    drive(
      observer,
      ctx({ status: 400 }),
      Buffer.from('{"error":{"type":"agent_router_api_error"}}'),
    );
    // 10 个 bad（6 凭证 + 4 非白名单）全部省略，最后一个合法值保留。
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
    drive(observer, c('p1', 401, 'bg-session'), Buffer.from('')); // 同会话节流
    t += 1_000;
    drive(observer, c('p1', 401, 'fg-session'), Buffer.from('')); // 不同会话（前台）不被后台会话压制
    t += 1_000;
    drive(observer, c('p1', 429, 'bg-session'), Buffer.from('')); // 不同 code → 放行
    drive(observer, c('p2', 401, 'bg-session'), Buffer.from('')); // 不同 provider → 放行
    t += 31_000;
    drive(observer, c('p1', 401, 'bg-session'), Buffer.from('')); // 窗口过 → 放行

    expect(events.map((e) => `${e.sessionId ?? ''}:${e.providerId}:${e.code}`)).toEqual([
      'bg-session:p1:AUTH_INVALID',
      'fg-session:p1:AUTH_INVALID',
      'bg-session:p1:RATE_LIMITED',
      'bg-session:p2:AUTH_INVALID',
      'bg-session:p1:AUTH_INVALID',
    ]);
  });

  // Unit through createProviderUpstreamErrorObserver. Codex separates resolveUserSessionId
  // (null for subagent turns) from resolveSessionId (still attributes errors to the parent session).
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

  // Unit through createProviderUpstreamErrorObserver. HTTP 529 and 429 both classify
  // as RATE_LIMITED, but renderer suppresses retryable 5xx (529); 529 must not starve 429.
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
    drive(observer, ctx({ status: 529 }), Buffer.from('{"error":{"type":"overloaded_error"}}')); // 同桶节流
    t += 1_000;
    drive(observer, ctx({ status: 429 }), Buffer.from('{"error":{"type":"rate_limit_error"}}')); // 非 5xx 桶放行
    t += 1_000;
    drive(observer, ctx({ status: 429 }), Buffer.from('{"error":{"type":"rate_limit_error"}}')); // 同桶节流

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
    // Moonshot /anthropic 实测形态：CLI 带 ?beta=true 的 count_tokens 打到未实现端点回 404。
    expect(observer(ctx({ status: 404, url: '/v1/messages/count_tokens?beta=true' }))).toBeNull();
    expect(observer(ctx({ status: 404, url: '/v1/messages/count_tokens' }))).toBeNull();
    expect(events).toHaveLength(0);
    // 同路径非 404（如 401）仍是真信号 → 照常广播。
    drive(observer, ctx({ status: 401, url: '/v1/messages/count_tokens?beta=true' }), Buffer.from(''));
    expect(events.map((e) => e.code)).toEqual(['AUTH_INVALID']);
    // 主链路 /v1/messages 的 404 仍照常广播（真·端点配置问题不能被吞掉）。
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
      // bridge 在 SSE 200 流内把 event.error 解包后 JSON.stringify 传给回调。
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

  // Unit through reportProviderUpstreamError. Keeps bridge 529 from starving a 429 toast.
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
