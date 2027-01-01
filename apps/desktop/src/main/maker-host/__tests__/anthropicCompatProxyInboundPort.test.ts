import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAnthropicCompatProxy,
  type ResponseObserver,
  type RoutingDecision,
  type RoutingTransform,
} from '@cindy/anthropic-compat-proxy';
import type { ServerResponse } from 'node:http';

const captured = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>()),
  createAnthropicCompatProxy: vi.fn(async (options: Record<string, unknown>) => {
    captured.push(options);
    return { url: 'http://127.0.0.1:1', dispose: async () => {} };
  }),
}));

import { createAnthropicCompatProxyHost, type AnthropicCompatProxyHostPorts } from '../anthropicCompatProxyHostCore.js';
import {
  getClaudeSessionBackgroundActivity,
  noteClaudeSessionTurnState,
  resetClaudeBackgroundActivityForTests,
  setClaudeBackgroundActivityBroadcaster,
} from '../claude-session-background-activity.js';
import { forgetClaudeSessionRoute } from '../claude-session-route-registry.js';
import {
  claudeSubagentUsageBridge,
  createClaudeSubagentUsageRequestTransform,
  createClaudeSubagentUsageResponseObserver,
} from '../claude-subagent-usage-bridge.js';
import { clearUsagePricing, registerClaudeRequestStartedAt } from '../model-usage-pricing.js';

const requestSizeController: ReturnType<AnthropicCompatProxyHostPorts['createRequestSizeController']> = { control: async () => null };

const ports = (): AnthropicCompatProxyHostPorts => ({
  createRequestSizeController: () => requestSizeController,
  createAttachmentRecovery: () => null,
  outboundFetch: async () => new Response(null),
  isOpenAiSubscriptionProviderId: () => false,
  createPiWebSocketRequestPreparer: () => async () => null,
  resolvePiWebSocketUpstream: () => null,
  piWebSocketTransforms: () => [],
  isClaudeSubscriptionProviderId: () => false,
  isXaiSubscriptionProviderId: () => false,
  getPiNativeSubscriptionHandler: () => async () => {},
  getResponsesBridgeHandler: () => null,
  subscriptionRequestAllowsFast: () => false,
  withSubscriptionFastRequestPolicy: (decision: unknown) => decision,
  resolveDesktopOutboundProxy: async () => null,
  claudeUpstreamEndpoint: () => 'http://127.0.0.1:2',
  readSilentEncryptedRetrySettings: () => ({ enabled: false }),
} as unknown as AnthropicCompatProxyHostPorts);

describe('the optional inbound check port', () => {
  it('is absent from the proxy options unless given, and changes nothing else', async () => {
    await createAnthropicCompatProxyHost(ports()).ensureAnthropicCompatProxyReady();
    const gate = () => null;
    await createAnthropicCompatProxyHost({ ...ports(), authorizeInbound: gate }).ensureAnthropicCompatProxyReady();
    const [without, withGate] = captured;
    expect(without).toBeDefined();
    expect(without!.requestSizeController).toBe(requestSizeController);
    expect('authorizeInbound' in without!).toBe(false);
    expect(withGate!.authorizeInbound).toBe(gate);
    expect(Object.keys(withGate!).filter(key => key !== 'authorizeInbound')).toEqual(Object.keys(without!));
  });
});

it('binds Claude payload scope to the current host session mapping', async () => {
  const eligible: Array<() => boolean> = [];
  const policy: NonNullable<AnthropicCompatProxyHostPorts['withRuntimeModelRequestPolicy']> = (decision, identity) => {
    expect(identity).toMatchObject({ agentKind: 'cc', sessionId: 'main' });
    eligible.push(identity.companionEligible!);
    return Promise.resolve(decision);
  };
  const proxy = createAnthropicCompatProxyHost({ ...ports(), withRuntimeModelRequestPolicy: policy });
  let sessionId: string | null = 'main';
  proxy.setClaudeProxySessionIdResolver(sdkId => sdkId === 'registered-sdk' ? sessionId : null);
  const route = proxy.createModelRoutingTransform();
  const request = { model: 'claude-sonnet', messages: [{ role: 'user', content: 'body' }] };
  const send = (sdkId: string) => route(request, {
    reqId: 1, method: 'POST', url: '/v1/messages', headers: { 'x-claude-code-session-id': sdkId },
  });
  await send('unregistered-sdk');
  expect(eligible).toHaveLength(0);
  await send('registered-sdk');
  expect(eligible).toHaveLength(1);
  expect(eligible[0]!()).toBe(true);
  sessionId = null;
  expect(eligible[0]!()).toBe(false);
});

describe('Claude model switch background activity', () => {
  const sessionId = 'session-switch';
  const attribution = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.358; cc_entrypoint=cli; cch=00000;' };
  const part = { type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } };
  const probe = {
    model: 'claude-opus-4-6',
    max_tokens: 1,
    system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }],
    messages: [{ role: 'user', content: [part] }],
    metadata: { user_id: 'fixture' },
  };
  let proxy: ReturnType<typeof createAnthropicCompatProxyHost>;
  let reqId: number;

  beforeEach(async () => {
    vi.useFakeTimers();
    reqId = 0;
    proxy = createAnthropicCompatProxyHost(ports());
    proxy.setClaudeProxySessionIdResolver(id => id === 'sdk-switch' ? sessionId : null);
    await proxy.ensureAnthropicCompatProxyReady();
    noteClaudeSessionTurnState(sessionId, true);
    noteClaudeSessionTurnState(sessionId, false);
    vi.advanceTimersByTime(3_000);
  });

  afterEach(async () => {
    await proxy.disposeAnthropicCompatProxy();
    forgetClaudeSessionRoute(sessionId);
    clearUsagePricing(sessionId);
    resetClaudeBackgroundActivityForTests();
    vi.useRealTimers();
  });

  async function route(body: unknown, extraHeaders: Record<string, string> = {}, url = '/v1/messages?beta=true') {
    const options = captured.at(-1) as { routingTransform: RoutingTransform; responseObserver: ResponseObserver };
    const headers = { 'x-claude-code-session-id': 'sdk-switch', ...extraHeaders };
    const ctx = { reqId: ++reqId, method: 'POST', url, headers };
    await options.routingTransform(body, ctx);
    return () => options.responseObserver({
      reqId: ctx.reqId, method: ctx.method, url, upstreamBase: 'https://up', status: 200,
      requestHeaders: headers, responseHeaders: { 'content-type': 'text/event-stream' },
      requestBody: Buffer.from(JSON.stringify(body)),
    });
  }

  it('keeps the probe quiet through response, data, completion and retry errors while recording dispatch', async () => {
    const broadcast = vi.fn();
    setClaudeBackgroundActivityBroadcaster(broadcast);
    const resolveStartedAt = registerClaudeRequestStartedAt(sessionId);
    const startedAt = Date.now();
    const respond = await route(probe);
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(false);
    const sink = respond();
    vi.advanceTimersByTime(6_000);
    sink?.onData?.(Buffer.from('data: {"type":"message_start","message":{"id":"msg-switch"}}\n\n'));
    vi.advanceTimersByTime(6_000);
    sink?.onEnd?.();
    expect(resolveStartedAt('msg-switch')).toBe(startedAt);
    const retry = respond();
    vi.advanceTimersByTime(6_000);
    retry?.onError?.(new Error('interrupted'));
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('keeps a switch probe with CLI attribution quiet on request and response', async () => {
    const respond = await route({ ...probe, system: [attribution, ...probe.system] });
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(false);
    respond()?.onEnd?.();
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(false);
  });

  it('neither clears nor extends real work on the same session', async () => {
    const respond = await route({ ...probe, max_tokens: 128000 });
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(true);
    vi.advanceTimersByTime(10_000);
    const probeResponse = await route(probe);
    probeResponse()?.onEnd?.();
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(true);
    vi.advanceTimersByTime(20_100);
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(false);
    respond()?.onEnd?.();
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(true);
  });

  it('still excludes count_tokens on both paths', async () => {
    const respond = await route({ messages: probe.messages }, {}, '/v1/messages/count_tokens?beta=true');
    respond()?.onEnd?.();
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(false);
  });

  it.each<{ name: string; body: unknown; headers?: Record<string, string> }>([
    { name: 'plain Hi', body: { ...probe, messages: [{ role: 'user', content: 'Hi' }] } },
    { name: 'uncached Hi', body: { ...probe, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] } },
    { name: 'other text', body: { ...probe, messages: [{ role: 'user', content: [{ ...part, text: 'Go' }] }] } },
    { name: 'extra history', body: { ...probe, messages: [...probe.messages, ...probe.messages] } },
    { name: 'custom system', body: { ...probe, system: [{ type: 'text', text: 'You are Claude Code' }] } },
    { name: 'extra system instruction', body: { ...probe, system: [{ type: 'text', text: 'Go' }, ...probe.system] } },
    { name: 'subagent attribution', body: {
      ...probe, system: [{ ...attribution, text: attribution.text + ' cc_is_subagent=true;' }, ...probe.system],
    } },
    { name: 'tools', body: { ...probe, tools: [{ name: 'run', input_schema: { type: 'object' } }] } },
    { name: 'stream', body: { ...probe, stream: true } },
    { name: 'subagent', body: probe, headers: { 'x-claude-code-agent-id': 'agent' } },
    { name: 'missing user id', body: { ...probe, metadata: {} } },
    { name: 'unknown body', body: null },
  ])('keeps background activity for $name', async ({ body, headers }) => {
    await route(body, headers);
    expect(getClaudeSessionBackgroundActivity(sessionId)).toBe(true);
  });
});

describe('proxy startup and launch endpoint', () => {
  const handle = () => ({ url: 'http://127.0.0.1:12345', dispose: vi.fn(async () => {}) });
  type Handle = Awaited<ReturnType<typeof createAnthropicCompatProxy>>;

  it('waits for one in-flight creation before materializing either launch endpoint', async () => {
    let complete!: (value: Handle) => void;
    const create = vi.mocked(createAnthropicCompatProxy);
    create.mockClear();
    create.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const proxy = createAnthropicCompatProxyHost(ports());
    let settled = false;
    const first = proxy.ensureAnthropicCompatProxyReady();
    const second = proxy.resolveClaudeAgentEndpoint().then(url => { settled = true; return url; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(proxy.isAnthropicCompatProxyHandleReady()).toBe(false);
    const listener = handle();
    complete(listener as Handle);
    await first;
    expect(await second).toBe(listener.url);
    expect(create).toHaveBeenCalledOnce();
    await proxy.disposeAnthropicCompatProxy();
    expect(listener.dispose).toHaveBeenCalledOnce();
  });

  it('rejects the launch after failure and recovers on the next explicit attempt', async () => {
    const create = vi.mocked(createAnthropicCompatProxy);
    create.mockRejectedValueOnce(new Error('EADDRINUSE fixture'));
    const proxy = createAnthropicCompatProxyHost(ports());
    await expect(proxy.resolveClaudeAgentEndpoint()).rejects.toThrow('Local model proxy is not ready');
    expect(proxy.isAnthropicCompatProxyHandleReady()).toBe(false);
    const listener = handle();
    create.mockResolvedValueOnce(listener as Handle);
    expect(await proxy.resolveClaudeAgentEndpoint()).toBe(listener.url);
    await proxy.disposeAnthropicCompatProxy();
  });

  it('disposes a late listener and lets a new ensure wait for shutdown before recovering', async () => {
    let complete!: (value: Handle) => void;
    const create = vi.mocked(createAnthropicCompatProxy);
    create.mockClear();
    create.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const proxy = createAnthropicCompatProxyHost(ports());
    const start = proxy.ensureAnthropicCompatProxyReady();
    await Promise.resolve();
    const stop = proxy.disposeAnthropicCompatProxy();
    const next = handle();
    create.mockResolvedValueOnce(next as Handle);
    const recovered = proxy.resolveClaudeAgentEndpoint();
    const late = handle();
    complete(late as Handle);
    await Promise.all([start, stop]);
    expect(await recovered).toBe(next.url);
    expect(late.dispose).toHaveBeenCalledOnce();
    expect(next.dispose).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(2);
    await proxy.disposeAnthropicCompatProxy();
  });
});

describe('Claude request dispatch timestamps across local bridge and subagent hooks', () => {
  it('observes post-hook dispatch timestamps on localResponseObserver for localHandler bridges', async () => {
    vi.useFakeTimers();
    const preHookMs = Date.parse('2026-12-21T17:59:58+08:00');
    const postHookMs = Date.parse('2026-12-21T18:00:03+08:00');
    vi.setSystemTime(preHookMs);
    try {
      captured.length = 0;
      const proxy = createAnthropicCompatProxyHost({
        ...ports(),
        withSubscriptionFastRequestPolicy: () => ({
          localHandler: async () => {},
        }),
        withRuntimeModelRequestPolicy: (decision) => {
          const inner = decision?.localHandler;
          if (!inner) return decision;
          return {
            ...decision,
            localHandler: async (args) => {
              vi.setSystemTime(postHookMs);
              await inner(args);
            },
          };
        },
      });
      proxy.setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-local-bridge' ? 'session-local-bridge' : null));
      await proxy.ensureAnthropicCompatProxyReady();
      const options = captured.at(-1) as {
        routingTransform: (body: unknown, ctx: { reqId: number; method: string; url: string; headers: Record<string, string> }) => Promise<RoutingDecision | null> | RoutingDecision | null;
        localResponseObserver: ResponseObserver;
      };
      const headers = { 'x-claude-code-session-id': 'sdk-local-bridge' };
      const reqCtx = { reqId: 41, method: 'POST', url: '/v1/messages', headers };
      const body = { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] };
      const decision = await options.routingTransform(body, reqCtx);
      expect(decision?.localHandler).toBeTypeOf('function');
      await decision!.localHandler!({
        rawBody: Buffer.from(JSON.stringify(body)),
        parsedBody: body,
        ctx: reqCtx,
        res: {} as ServerResponse,
      });
      const resolveStartedAt = registerClaudeRequestStartedAt('session-local-bridge');
      const sink = options.localResponseObserver({
        reqId: 41,
        method: 'POST',
        url: '/v1/messages',
        upstreamBase: 'local-handler',
        status: 200,
        requestHeaders: headers,
        responseHeaders: { 'content-type': 'text/event-stream' },
        requestBody: Buffer.from(JSON.stringify(body)),
      });
      sink?.onData?.(Buffer.from(
        `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg-local-bridge', model: 'deepseek-chat' } })}\n\n`,
      ));
      sink?.onEnd?.();
      expect(resolveStartedAt('msg-local-bridge')).toBe(postHookMs);
      await proxy.disposeAnthropicCompatProxy();
    } finally {
      clearUsagePricing('session-local-bridge');
      vi.useRealTimers();
    }
  });

  it('stamps post-hook dispatch time onto Claude subagent bridge receipts after transformRequestBody', async () => {
    vi.useFakeTimers();
    const reservationMs = Date.parse('2026-12-21T17:59:58+08:00');
    const postHookMs = Date.parse('2026-12-21T18:00:04+08:00');
    vi.setSystemTime(reservationMs);
    try {
      claudeSubagentUsageBridge.clear();
      claudeSubagentUsageBridge.registerTask({
        taskId: 'agent-hook',
        parentToolUseId: 'tool-hook',
        prompt: 'Inspect boundary',
        model: 'deepseek-chat',
      });
      const proxy = createAnthropicCompatProxyHost({
        ...ports(),
        withRuntimeModelRequestPolicy: (decision) => ({
          ...(decision ?? {}),
          transformRequestBody: async (raw) => {
            vi.setSystemTime(postHookMs);
            return { body: raw };
          },
        }),
      });
      proxy.setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-subagent-hook' ? 'session-subagent-hook' : null));
      const route = proxy.createModelRoutingTransform();
      const headers = {
        'x-claude-code-session-id': 'sdk-subagent-hook',
        'x-claude-code-agent-id': 'agent-hook',
      };
      const reqCtx = { reqId: 52, method: 'POST', url: '/v1/messages', headers };
      const body = { model: 'deepseek-chat', messages: [{ role: 'user', content: 'Inspect boundary' }] };
      const decision = await route(body, reqCtx);
      createClaudeSubagentUsageRequestTransform(claudeSubagentUsageBridge)(body, reqCtx);
      expect(decision?.transformRequestBody).toBeTypeOf('function');
      await decision!.transformRequestBody!(Buffer.from(JSON.stringify(body)), reqCtx);
      const sink = createClaudeSubagentUsageResponseObserver(claudeSubagentUsageBridge)({
        reqId: 52,
        method: 'POST',
        url: '/v1/messages',
        upstreamBase: 'https://api.deepseek.com',
        status: 200,
        requestHeaders: headers,
        responseHeaders: { 'content-type': 'text/event-stream' },
        requestBody: Buffer.from(JSON.stringify(body)),
      });
      sink?.onData?.(Buffer.from([
        {
          type: 'message_start',
          message: {
            id: 'msg-subagent-hook',
            model: 'deepseek-chat',
            usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        },
        { type: 'message_delta', usage: { output_tokens: 20 } },
        { type: 'message_stop' },
      ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
      sink?.onEnd?.();
      const segment = claudeSubagentUsageBridge.getTaskUsage('agent-hook', 'sdk-subagent-hook')?.billing?.segments[0];
      expect(segment?.requestedAt).toBe(postHookMs);
    } finally {
      claudeSubagentUsageBridge.clear();
      clearUsagePricing('session-subagent-hook');
      vi.useRealTimers();
    }
  });

  it('refreshes both main and subagent dispatch timestamps on revalidateBeforeDispatch recovery retries', async () => {
    vi.useFakeTimers();
    const firstAttemptMs = Date.parse('2026-12-21T11:59:58+08:00');
    const retryAttemptMs = Date.parse('2026-12-21T12:00:05+08:00');
    vi.setSystemTime(firstAttemptMs);
    try {
      captured.length = 0;
      claudeSubagentUsageBridge.clear();
      claudeSubagentUsageBridge.registerTask({
        taskId: 'agent-retry',
        parentToolUseId: 'tool-retry',
        prompt: 'Retry across boundary',
        model: 'deepseek-chat',
      });
      const proxy = createAnthropicCompatProxyHost(ports());
      proxy.setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-retry' ? 'session-retry' : null));
      await proxy.ensureAnthropicCompatProxyReady();
      const options = captured.at(-1) as {
        routingTransform: (body: unknown, ctx: { reqId: number; method: string; url: string; headers: Record<string, string> }) => Promise<RoutingDecision | null> | RoutingDecision | null;
        revalidateBeforeDispatch: (decision: RoutingDecision | null, ctx: { reqId: number; method: string; url: string; headers: Record<string, string> }) => RoutingDecision | null;
        responseObserver: ResponseObserver;
      };
      const headers = {
        'x-claude-code-session-id': 'sdk-retry',
        'x-claude-code-agent-id': 'agent-retry',
      };
      const reqCtx = { reqId: 63, method: 'POST', url: '/v1/messages', headers };
      const body = { model: 'deepseek-chat', messages: [{ role: 'user', content: 'Retry across boundary' }] };
      const decision = await options.routingTransform(body, reqCtx);
      createClaudeSubagentUsageRequestTransform(claudeSubagentUsageBridge)(body, reqCtx);
      expect(options.revalidateBeforeDispatch(decision, reqCtx)).toBeNull();
      const resolveStartedAt = registerClaudeRequestStartedAt('session-retry');

      options.responseObserver({
        reqId: 63,
        method: 'POST',
        url: '/v1/messages',
        upstreamBase: 'https://api.deepseek.com',
        status: 400,
        requestHeaders: headers,
        responseHeaders: { 'content-type': 'application/json' },
        requestBody: Buffer.from(JSON.stringify(body)),
      });

      vi.setSystemTime(retryAttemptMs);
      expect(options.revalidateBeforeDispatch(decision, reqCtx)).toBeNull();

      const sink = options.responseObserver({
        reqId: 63,
        method: 'POST',
        url: '/v1/messages',
        upstreamBase: 'https://api.deepseek.com',
        status: 200,
        requestHeaders: headers,
        responseHeaders: { 'content-type': 'text/event-stream' },
        requestBody: Buffer.from(JSON.stringify(body)),
      });
      sink?.onData?.(Buffer.from([
        {
          type: 'message_start',
          message: {
            id: 'msg-retry-ok',
            model: 'deepseek-chat',
            usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        },
        { type: 'message_delta', usage: { output_tokens: 20 } },
        { type: 'message_stop' },
      ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
      sink?.onEnd?.();

      expect(resolveStartedAt('msg-retry-ok')).toBe(retryAttemptMs);
      const segment = claudeSubagentUsageBridge.getTaskUsage('agent-retry', 'sdk-retry')?.billing?.segments[0];
      expect(segment?.requestedAt).toBe(retryAttemptMs);
      await proxy.disposeAnthropicCompatProxy();
    } finally {
      claudeSubagentUsageBridge.clear();
      clearUsagePricing('session-retry');
      vi.useRealTimers();
    }
  });
});

it('honors reasoningOverride omit on a custom Claude Code openai-chat model matched by providerModelRecord', async () => {
  const { buildUserProvider } = await import('@cindy/model-providers');
  const { setCustomProviders, setLocalCatalogOverrides } = await import('../active-catalog.js');
  const { EMPTY_MODEL_CATALOG_OVERRIDES, sanitizeModelCatalogOverrides } = await import('../model-plane/localCatalogOverrides.js');
  const { setCustomProviderKeyReader } = await import('../provider-route.js');
  const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
  const { setSessionEffort } = await import('../session-effort-store.js');
  const { Writable } = await import('node:stream');
  const provider = buildUserProvider({
    id: 'custom-cerebras-cc',
    name: 'Custom Cerebras CC',
    runtimes: {
      'claude-code': {
        baseUrl: 'https://api.cerebras.ai/v1',
        wireProtocol: 'openai-chat',
        requestPath: '/chat/completions',
        models: [{ id: 'gpt-oss-120b', name: 'gpt-oss-120b' }],
      },
    },
  });
  let outbound: Record<string, unknown> | undefined;
  const hostPorts: AnthropicCompatProxyHostPorts = {
    ...ports(),
    outboundFetch: async (_url, init) => {
      outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        'data: {"id":"chat-1","model":"gpt-oss-120b","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n' +
        'data: {"id":"chat-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n' +
        'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  };
  setCustomProviders([provider]);
  setLocalCatalogOverrides(sanitizeModelCatalogOverrides({
    version: 1,
    patches: {
      [`${encodeURIComponent(provider.id)}:gpt-oss-120b`]: {
        perAgent: { 'claude-code': { reasoningOverride: 'omit' } },
      },
    },
  }).overrides);
  setCustomProviderKeyReader(() => 'fixture-key');
  setSessionProvider('session-cerebras-cc-omit', provider.id);
  setSessionEffort('session-cerebras-cc-omit', 'high');
  const proxy = createAnthropicCompatProxyHost(hostPorts);
  proxy.setClaudeProxySessionIdResolver(sdkId => sdkId === 'sdk-cc-omit' ? 'session-cerebras-cc-omit' : null);
  try {
    await proxy.ensureAnthropicCompatProxyReady();
    const body = { model: 'gpt-oss-120b', stream: true, max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] };
    const ctx = { reqId: 901, method: 'POST', url: '/v1/messages', headers: { 'x-claude-code-session-id': 'sdk-cc-omit' } };
    const decision = await proxy.createModelRoutingTransform()(body, ctx);
    if (!decision?.localHandler) throw new Error('expected Claude provider bridge handler');
    const chunks: string[] = [];
    const res = Object.assign(new Writable({
      write(chunk, _encoding, callback) { chunks.push(chunk.toString('utf8')); callback(); },
    }), {
      headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      setHeader() { return this; },
    });
    await decision.localHandler({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: res as never });
    expect(chunks.join('')).toContain('message_stop');
    expect(outbound).toBeDefined();
    for (const field of ['reasoning_effort', 'reasoning', 'thinking', 'enable_thinking', 'think', 'chat_template_kwargs']) {
      expect(outbound).not.toHaveProperty(field);
    }
  } finally {
    await proxy.disposeAnthropicCompatProxy();
    setSessionEffort('session-cerebras-cc-omit', null);
    clearSessionProvider('session-cerebras-cc-omit');
    setCustomProviderKeyReader(() => null);
    setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
    setCustomProviders([]);
  }
});

it('preserves reasoning_content replay without thinking fields for DeepSeek omit on a custom Claude Code requestPath route', async () => {
  const { buildUserProvider } = await import('@cindy/model-providers');
  const { setCustomProviders, setLocalCatalogOverrides } = await import('../active-catalog.js');
  const { EMPTY_MODEL_CATALOG_OVERRIDES, sanitizeModelCatalogOverrides } = await import('../model-plane/localCatalogOverrides.js');
  const { setCustomProviderKeyReader } = await import('../provider-route.js');
  const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
  const { setSessionEffort } = await import('../session-effort-store.js');
  const { Writable } = await import('node:stream');
  const provider = buildUserProvider({
    id: 'custom-deepseek-cc',
    name: 'Custom DeepSeek CC',
    runtimes: {
      'claude-code': {
        baseUrl: 'https://api.deepseek.com',
        wireProtocol: 'openai-chat',
        requestPath: '/chat/completions',
        models: [{ id: 'deepseek-flash', name: 'deepseek-flash' }],
      },
    },
  });
  let outbound: Record<string, unknown> | undefined;
  const hostPorts: AnthropicCompatProxyHostPorts = {
    ...ports(),
    outboundFetch: async (_url, init) => {
      outbound = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        'data: {"id":"chat-ds-1","model":"deepseek-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n' +
        'data: {"id":"chat-ds-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n' +
        'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  };
  setCustomProviders([provider]);
  setLocalCatalogOverrides(sanitizeModelCatalogOverrides({
    version: 1,
    patches: {
      [`${encodeURIComponent(provider.id)}:deepseek-flash`]: {
        perAgent: { 'claude-code': { reasoningOverride: 'omit' } },
      },
    },
  }).overrides);
  setCustomProviderKeyReader(() => 'fixture-key');
  setSessionProvider('session-deepseek-cc-omit', provider.id);
  setSessionEffort('session-deepseek-cc-omit', 'high');
  const proxy = createAnthropicCompatProxyHost(hostPorts);
  proxy.setClaudeProxySessionIdResolver(sdkId => sdkId === 'sdk-ds-omit' ? 'session-deepseek-cc-omit' : null);
  try {
    await proxy.ensureAnthropicCompatProxyReady();
    const body = {
      model: 'deepseek-flash',
      stream: true,
      max_tokens: 1024,
      messages: [
        { role: 'user', content: 'run tool' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a.txt' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      ],
    };
    const ctx = { reqId: 902, method: 'POST', url: '/v1/messages', headers: { 'x-claude-code-session-id': 'sdk-ds-omit' } };
    const decision = await proxy.createModelRoutingTransform()(body, ctx);
    if (!decision?.localHandler) throw new Error('expected Claude provider bridge handler');
    const chunks: string[] = [];
    const res = Object.assign(new Writable({
      write(chunk, _encoding, callback) { chunks.push(chunk.toString('utf8')); callback(); },
    }), {
      headersSent: false,
      writeHead() { this.headersSent = true; return this; },
      setHeader() { return this; },
    });
    await decision.localHandler({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: res as never });
    expect(chunks.join('')).toContain('message_stop');
    expect(outbound).toBeDefined();
    for (const field of ['reasoning_effort', 'reasoning', 'thinking', 'enable_thinking', 'think', 'chat_template_kwargs']) {
      expect(outbound).not.toHaveProperty(field);
    }
    const messages = outbound!.messages as Array<Record<string, unknown>>;
    const toolTurn = messages.find(message => message.role === 'assistant' && Array.isArray(message.tool_calls));
    expect(toolTurn).toBeDefined();
    expect(toolTurn).toHaveProperty('reasoning_content', '');
  } finally {
    await proxy.disposeAnthropicCompatProxy();
    setSessionEffort('session-deepseek-cc-omit', null);
    clearSessionProvider('session-deepseek-cc-omit');
    setCustomProviderKeyReader(() => null);
    setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
    setCustomProviders([]);
  }
});
