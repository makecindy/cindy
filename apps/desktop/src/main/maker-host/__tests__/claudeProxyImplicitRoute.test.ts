import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

const outbound = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('../outbound-fetch.desktop.js', () => ({ outboundFetch: outbound }));

vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));

vi.mock('../logger-adapter', () => ({
  createMakerLogger: () => ({
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
    child: vi.fn(function self() { return { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: self }; }),
  }),
  desktopMakerLogger: {
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
    child: vi.fn(() => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
  },
}));
vi.mock('../runtime-configs', () => ({
  claudeUpstreamEndpoint: () => 'https://gateway.example.com',
}));
vi.mock('../silent-encrypted-retry-store', () => ({
  readSilentEncryptedRetrySettings: () => ({ enabled: false }),
}));
vi.mock('../claude-fast-mode-log', () => ({
  createClaudeFastModeRequestTransform: () => () => null,
  createClaudeFastModeResponseObserver: () => () => undefined,
}));

import {
  createModelRoutingTransform,
  setClaudeProxyGatewayKeyReader,
  setClaudeProxySessionIdResolver,
  trackClaudeRequestSession,
} from '../anthropic-compat-proxy-host';
import {
  setCustomProviderKeyReader,
  setPendingCredentialSwitchReader,
  setProviderOAuthTokenReader,
  setOAuthTokenReader,
  setProviderViewsReader,
} from '../provider-route';
import { getActiveCatalog, setCustomProviders } from '../active-catalog';
import * as providerRoute from '../provider-route';
import { BUNDLED_CATALOG, buildRegistry, buildUserProvider, mergeDiscoveredRuntimeModels, parseModelsListResponse, providerPresetOAuth, PROVIDER_MODEL_CATALOG, type CustomProviderConfig } from '@cindy/model-providers';
import { clearSessionProvider, setSessionProvider } from '../session-provider-store';
import { buildPiNativeProvidersFromConfigs } from '../pi-native-catalog';
import { registerPiProxySession } from '../pi-proxy-session-auth';
import { withCopilotAutoModel } from '../copilot-account-url.js';
import { bindPoolExecutionRoute } from '../../subscription-accounts/session.js';
import {
  readClaudeSessionRoute,
  resetClaudeSessionRouteRegistryForTest,
} from '../claude-session-route-registry';

const ZHIPU_UPSTREAM = 'https://open.bigmodel.example/api/anthropic';

function ctxWith(headers: Record<string, string>, url = '/v1/messages') {
  return { reqId: 1, method: 'POST', url, headers } as never;
}

function installZhipuProvider(): void {
  setCustomProviders([
    buildUserProvider({
      id: 'zhipu-plan',
      name: 'Zhipu Plan',
      runtimes: {
        'claude-code': {
          baseUrl: ZHIPU_UPSTREAM,
          wireProtocol: 'anthropic-messages',
          models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
        },
      },
    }),
  ]);
  setCustomProviderKeyReader(() => 'glm-user-key');
  setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), { 'zhipu-plan': true }));
}

describe('cc routingTransform — ①.5 隐式来源路由 (智谱 glm-5.3 裸 id 事故回归)', () => {
  let transform: ReturnType<typeof createModelRoutingTransform>;

  beforeEach(() => {
    resetClaudeSessionRouteRegistryForTest();
    setClaudeProxyGatewayKeyReader(() => 'sk-gw');
    setClaudeProxySessionIdResolver(() => null);
    setPendingCredentialSwitchReader(() => undefined);
    setProviderOAuthTokenReader(() => null);
    clearSessionProvider('sess-race');
    installZhipuProvider();
    transform = createModelRoutingTransform();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setCustomProviders([]);
    setCustomProviderKeyReader(() => null);
    setOAuthTokenReader(() => null);
    outbound.mockReset();
    setProviderViewsReader(async () => []);
    clearSessionProvider('sess-race');
    resetClaudeSessionRouteRegistryForTest();
  });

  it.each([false, true])('routes saved Pi Copilot Auto and fixed models (pooled = %s)', async pooled => {
    const session = 'fixture-copilot-auto';
    const upstream = 'https://api.business.githubcopilot.com';
    const catalog = { data: [{ id: 'fixture-copilot-fixed', auto: true,
      capabilities: { type: 'chat', limits: { max_context_window_tokens: 32_000, max_output_tokens: 4096 } },
      supported_endpoints: ['/responses'] }] };
    const models = withCopilotAutoModel(parseModelsListResponse(catalog, upstream + '/models')!, catalog);
    const config: CustomProviderConfig = {
      id: session, name: 'Copilot', auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
      runtimes: { pi: { baseUrl: upstream, catalogPresetId: 'github-copilot', wireProtocol: 'openai-chat',
        models: mergeDiscoveredRuntimeModels([], models) } },
    };
    const provider = buildUserProvider(config);
    setCustomProviders([provider]);
    setOAuthTokenReader(() => 'fixture-account');
    const selected = pooled ? 'fixture-pool' : provider.id;
    setSessionProvider(session, selected);
    const unregister = registerPiProxySession(session, 'fixture-secret', () => provider.id);
    const unbind = pooled ? bindPoolExecutionRoute(session, {
      providerId: selected, connectionId: provider.id, assertCurrent() {},
      logicalModel: wireModel => wireModel, captureTurnRejection: () => undefined,
    }) : undefined;
    try {
      const loopback = 'http://127.0.0.1:12345';
      const { providers } = buildPiNativeProvidersFromConfigs([config], () => null, undefined, undefined,
        { ...BUNDLED_CATALOG, providers: [provider] }, loopback);
      expect(providers[0].models.find(model => model.id === 'auto')).toMatchObject({
        api: 'openai-responses', baseUrl: loopback, contextWindow: 32_000, maxTokens: 4096,
      });
      const ctx = ctxWith({ 'x-cindy-pi-session-id': session, 'x-cindy-pi-session-token': 'fixture-secret',
        'x-cindy-pi-provider-id': provider.id }, '/responses');
      const decision = await transform({ model: 'auto', input: 'hello' }, ctx);
      expect(decision?.localHandler).toBeTypeOf('function');
      const fixed = await transform({ model: 'fixture-copilot-fixed', input: 'hello' }, ctx);
      expect(fixed?.localHandler).toBeUndefined();
      expect(fixed?.upstreamOverride).toBe(upstream);
      expect(outbound).not.toHaveBeenCalled();
      expect(decision?.dispatchGenerationValid?.()).toBe(true);
      const finish = providerRoute.beginProviderRouteMutation(provider.id);
      finish.commit();
      finish();
      expect(decision?.dispatchGenerationValid?.()).toBe(false);
    } finally {
      unbind?.();
      unregister();
      clearSessionProvider(session);
    }
  });

  it.each(['openai-chat', 'openai-responses', 'google-generative-ai'] as const)('selects the Claude translation handler for a saved %s connection', wireProtocol => {
    setCustomProviders([buildUserProvider({ id: 'zhipu-plan', name: 'Fixture', runtimes: {
      'claude-code': { baseUrl: 'https://supplier.example/v1', wireProtocol, models: [{ id: 'model', name: 'Model' }] },
    } })]);
    setClaudeProxySessionIdResolver(() => 'sess-race');
    setSessionProvider('sess-race', 'zhipu-plan');
    const decision = transform({ model: 'model' }, ctxWith({ 'x-claude-code-session-id': 'sdk-race' }));
    return Promise.resolve(decision).then(route => expect(route?.localHandler).toBeTypeOf('function'));
  });

  it.each([
    { configured: 'claude-opus-5-5', sent: 'claude-opus-5-5[1m]', upstream: 'claude-opus-5-5' },
    { configured: 'claude-opus-5-5[1m]', sent: 'claude-opus-5-5[1m]', upstream: 'claude-opus-5-5[1m]' },
    { configured: 'claude-opus-5-5', sent: 'claude-haiku-5-5', upstream: 'claude-haiku-5-5' },
  ])('forwards $sent to a custom Anthropic upstream configured as $configured as $upstream', async ({ configured, sent, upstream }) => {
    setCustomProviders([buildUserProvider({ id: 'zhipu-plan', name: 'Fixture', runtimes: {
      'claude-code': { baseUrl: ZHIPU_UPSTREAM, wireProtocol: 'anthropic-messages', models: [{ id: configured, name: 'Opus' }] },
    } })]);
    setClaudeProxySessionIdResolver(() => 'sess-race');
    setSessionProvider('sess-race', 'zhipu-plan');
    const body = { model: sent, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
    const route = await transform(body, ctxWith({ 'x-claude-code-session-id': 'sdk-race' }));
    expect(route?.upstreamOverride).toBe(ZHIPU_UPSTREAM);
    const raw = Buffer.from(JSON.stringify(body));
    const forwarded = route?.transformRequestBody ? (await route.transformRequestBody(raw, ctxWith({}))).body : raw;
    expect(JSON.parse(forwarded.toString('utf8'))).toEqual({ ...body, model: upstream });
  });

  it('routes a 1M request for a model with its own endpoint to that endpoint, with the bare ID', async () => {
    const MODEL_UPSTREAM = 'https://model-endpoint.example/v1/messages';
    setCustomProviders([buildUserProvider({ id: 'zhipu-plan', name: 'Fixture', runtimes: {
      'claude-code': { baseUrl: ZHIPU_UPSTREAM, wireProtocol: 'anthropic-messages', models: [
        { id: 'claude-opus-5-5', name: 'Opus', route: { baseUrl: MODEL_UPSTREAM, wireProtocol: 'anthropic-messages' } },
      ] },
    } })]);
    setClaudeProxySessionIdResolver(() => 'sess-race');
    setSessionProvider('sess-race', 'zhipu-plan');
    const body = { model: 'claude-opus-5-5[1m]', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
    const route = await transform(body, ctxWith({ 'x-claude-code-session-id': 'sdk-race' }));
    expect(route?.upstreamOverride).toBe(MODEL_UPSTREAM);
    const forwarded = await route!.transformRequestBody!(Buffer.from(JSON.stringify(body)), ctxWith({}));
    expect(JSON.parse(forwarded.body.toString('utf8'))).toEqual({ ...body, model: 'claude-opus-5-5' });
  });

  it('routes an unbound 1M request for a model with its own endpoint to that endpoint, with the bare ID', async () => {
    const MODEL_UPSTREAM = 'https://model-endpoint.example/v1/messages';
    setCustomProviders([buildUserProvider({ id: 'zhipu-plan', name: 'Fixture', runtimes: {
      'claude-code': { baseUrl: ZHIPU_UPSTREAM, wireProtocol: 'anthropic-messages', models: [
        { id: 'glm-5.3', name: 'GLM', route: { baseUrl: MODEL_UPSTREAM, wireProtocol: 'anthropic-messages' } },
      ] },
    } })]);
    setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), { 'zhipu-plan': true }));
    const body = { model: 'glm-5.3[1m]', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
    const route = await transform(body, ctxWith({ 'x-api-key': 'sk-gw' }));
    expect(route?.upstreamOverride).toBe(MODEL_UPSTREAM);
    const forwarded = await route!.transformRequestBody!(Buffer.from(JSON.stringify(body)), ctxWith({}));
    expect(JSON.parse(forwarded.body.toString('utf8'))).toEqual({ ...body, model: 'glm-5.3' });
  });

  it('bridges a 1M request for an OpenAI-protocol model to the Claude translation handler', async () => {
    setCustomProviders([buildUserProvider({ id: 'zhipu-plan', name: 'Fixture', runtimes: {
      'claude-code': { baseUrl: ZHIPU_UPSTREAM, wireProtocol: 'anthropic-messages', models: [
        { id: 'claude-opus-5-5', name: 'Opus', route: { baseUrl: 'https://chat.example/v1', wireProtocol: 'openai-chat' } },
      ] },
    } })]);
    setClaudeProxySessionIdResolver(() => 'sess-race');
    setSessionProvider('sess-race', 'zhipu-plan');
    const route = await transform({ model: 'claude-opus-5-5[1m]' }, ctxWith({ 'x-claude-code-session-id': 'sdk-race' }));
    expect(route?.localHandler).toBeTypeOf('function');
  });

  it('keeps the literal model ID when routing a Pi request', async () => {
    const PI_MODEL_UPSTREAM = 'https://pi-model.example/v1';
    setCustomProviders([buildUserProvider({ id: 'zhipu-plan', name: 'Fixture', runtimes: {
      'claude-code': { baseUrl: ZHIPU_UPSTREAM, wireProtocol: 'anthropic-messages', models: [{ id: 'foo', name: 'Foo' }] },
      pi: { baseUrl: 'https://pi-provider.example/v1', wireProtocol: 'openai-chat', models: [
        { id: 'foo[1m]', name: 'Foo', route: { baseUrl: PI_MODEL_UPSTREAM, wireProtocol: 'anthropic-messages' } },
      ] },
    } })]);
    setSessionProvider('pi-sess', 'zhipu-plan');
    const dispose = registerPiProxySession('pi-sess', 'pi-secret', () => 'zhipu-plan');
    try {
      const route = await transform({ model: 'foo[1m]' }, ctxWith({
        'x-cindy-pi-session-id': 'pi-sess',
        'x-cindy-pi-session-token': 'pi-secret',
        'x-cindy-pi-provider-id': 'zhipu-plan',
      }));
      expect(route?.upstreamOverride).toBe(PI_MODEL_UPSTREAM);
    } finally {
      dispose();
      clearSessionProvider('pi-sess');
    }
  });

  it.each(['claude-code', 'pi-session', 'pi-token'] as const)('fills official inference headers on the %s forward path', async entry => {
    const pi = entry !== 'claude-code';
    const agent = pi ? 'pi' : 'claude-code';
    const chat = entry === 'pi-token';
    const id = chat ? 'future-chat-only' : 'future-messages-only';
    const path = chat ? '/chat/completions' : '/v1/messages';
    const api = chat ? 'openai-completions' : 'anthropic-messages';
    const providerId = 'copilot-account';
    const session = 'sess-race';
    const dispose = registerPiProxySession(session, 'fixture-secret', () => providerId);
    try {
      for (const baseUrl of ['https://api.business.githubcopilot.com.example.org', 'https://api.business.githubcopilot.com']) {
        const official = baseUrl === 'https://api.business.githubcopilot.com';
        const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse(
          { data: [{ id, supported_endpoints: [path] }] }, baseUrl + '/models',
        )!);
        const config: CustomProviderConfig = { id: providerId, name: 'Copilot',
          auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
          runtimes: { [agent]: { baseUrl, catalogPresetId: 'github-copilot', wireProtocol: 'openai-responses',
            headers: { 'eDiTor-Version': 'my-editor' }, models: official ? models : models.map(m => ({ ...m, api })) } },
        };
        const provider = buildUserProvider(config);
        setCustomProviders([provider]);
        if (pi) {
          const loopback = 'http://127.0.0.1:12345';
          const spec = buildPiNativeProvidersFromConfigs([config], () => null, undefined, undefined,
            { ...BUNDLED_CATALOG, providers: [provider] }, loopback).providers[0];
          expect(spec.models[0]).toMatchObject({ api, baseUrl: loopback });
        }
        setOAuthTokenReader(() => 'fixture-token');
        setClaudeProxySessionIdResolver(() => session);
        if (entry !== 'pi-token') setSessionProvider(session, providerId);
        const ctx = ctxWith(pi ? { 'x-cindy-pi-session-id': session, 'x-cindy-pi-session-token': 'fixture-secret',
          'x-cindy-pi-provider-id': providerId } : { 'x-claude-code-session-id': 'sdk-race' }, path);
        const route = await transform({ model: id, messages: [] }, ctx);
        expect(route?.upstreamOverride).toBe(baseUrl);
        const headers = new Headers(route?.headerOverride);
        expect(headers.get('editor-version')).toBe('my-editor');
        const defaults = PROVIDER_MODEL_CATALOG.providers['github-copilot'][0].execution.pi.headers!;
        for (const [name, value] of Object.entries(defaults)) {
          if (name.toLowerCase() !== 'editor-version') expect(headers.get(name)).toBe(official ? value : null);
        }
      }
    } finally {
      dispose();
      clearSessionProvider(session);
    }
  });

  it.each(['github-copilot', 'cloudflare-ai-gateway'])('keeps %s native authentication for Claude Messages routes', async sourceId => {
    const row = PROVIDER_MODEL_CATALOG.providers[sourceId].find(row => row.execution.pi.api === 'anthropic-messages')!;
    const baseUrl = row.upstream.replace('{CLOUDFLARE_ACCOUNT_ID}', 'fixture-account').replace('{CLOUDFLARE_GATEWAY_ID}', 'fixture-gateway');
    setCustomProviders([buildUserProvider({ id: 'zhipu-plan', name: 'Fixture', runtimes: {
      'claude-code': { baseUrl, catalogPresetId: sourceId, wireProtocol: 'anthropic-messages', models: [{ id: row.id, name: row.name, api: 'anthropic-messages' }] },
    } })]);
    setClaudeProxySessionIdResolver(() => 'sess-race');
    setSessionProvider('sess-race', 'zhipu-plan');
    const route = await transform({ model: row.id }, ctxWith({ 'x-claude-code-session-id': 'sdk-race' }));
    expect(route?.localHandler).toBeTypeOf('function');
  });

  it.each([false, true])('fills Copilot inference headers on Pi routes (session selected=%s)', async selected => {
    const id = 'copilot-test';
    const upstream = 'https://api.business.githubcopilot.com';
    setCustomProviders([buildUserProvider({ id, name: 'Copilot',
      auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
      runtimes: { pi: { baseUrl: upstream, catalogPresetId: 'github-copilot',
        wireProtocol: 'openai-chat', models: [{ id: 'unlisted', name: 'Unlisted' }] } },
    })]);
    setOAuthTokenReader(() => 'fixture-token');
    if (selected) setSessionProvider('sess-race', id);
    const dispose = registerPiProxySession('sess-race', 'pi-secret', () => id);
    try {
      for (const url of ['/chat/completions', '/v1/messages', '/responses', '/v1/messages/count_tokens']) {
        const decision = await transform({ model: 'unlisted' }, { reqId: 1, method: 'POST', url,
          headers: { 'x-cindy-pi-session-id': 'sess-race', 'x-cindy-pi-session-token': 'pi-secret',
            'x-cindy-pi-provider-id': id, 'editor-version': 'user-editor' } });
        expect(decision?.upstreamOverride).toBe(upstream);
        const headers = new Headers(decision?.headerOverride);
        expect(headers.has('editor-version')).toBe(false);
        expect(headers.get('copilot-integration-id')).toBe(url.endsWith('count_tokens') ? null : 'vscode-chat');
        expect(decision?.localHandler).toBeUndefined();
        expect(decision?.pathOverride ?? url).toBe(url);
      }
    } finally { dispose(); }
  });

  it.each(['individual', 'business', 'enterprise'])('sends Copilot %s requests with native headers to the assigned host', async account => {
    const row = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(row => row.execution.pi.api === 'anthropic-messages')!;
    const token = `fixture-token;proxy-ep=proxy.${account}.githubcopilot.com;`;
    setCustomProviders([buildUserProvider({ id: 'copilot-account', name: 'Copilot',
      auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
      runtimes: { 'claude-code': { baseUrl: row.upstream, catalogPresetId: 'github-copilot',
        wireProtocol: 'anthropic-messages', models: [{ id: row.id, name: row.name, api: 'anthropic-messages' }] } },
    })]);
    setOAuthTokenReader(() => token);
    setClaudeProxySessionIdResolver(() => 'sess-race');
    setSessionProvider('sess-race', 'copilot-account');
    const body = { model: row.id, stream: true, max_tokens: 2048,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] };
    const ctx = ctxWith({ 'x-claude-code-session-id': 'sdk-race' });
    const route = await transform(body, ctx);
    expect(route?.upstreamOverride).toBe(`https://api.${account}.githubcopilot.com`);
    expect(route?.localHandler).toBeTypeOf('function');
    let sent: Request | undefined;
    outbound.mockImplementation(async (url, init) => {
      sent = new Request(url, init);
      const events = [
        { type: 'message_start', message: { id: 'fixture-reply', type: 'message', role: 'assistant', model: row.id, content: [], usage: { input_tokens: 2, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ];
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } });
    });
    const server = createServer((_req, res) => {
      void Promise.resolve(route!.localHandler!({ parsedBody: body, rawBody: Buffer.from(JSON.stringify(body)), ctx, res }))
        .catch(() => { res.statusCode = 500; res.end(); });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/messages`);
      expect(await response.text()).toContain('Hello');
      const target = new URL(sent!.url);
      expect(target.origin + target.pathname).toBe(`https://api.${account}.githubcopilot.com/v1/messages`);
      expect(sent?.headers.get('authorization')).toBe(`Bearer ${token}`);
      expect(sent?.headers.get('x-api-key')).toBeNull();
      expect(sent?.headers.get('x-initiator')).toBe('user');
      expect(sent?.headers.get('copilot-vision-request')).toBe('true');
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('implicit Google connection uses the native serializer before session binding', async () => {
    setCustomProviders([buildUserProvider({
      id: 'google-direct', name: 'Google',
      runtimes: { 'claude-code': {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        wireProtocol: 'google-generative-ai',
        models: [{ id: 'gemini-2.5-flash', name: 'Gemini' }],
      } },
    })]);
    setCustomProviderKeyReader(() => 'goog-key');
    setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), { 'google-direct': true }));
    const decision = await Promise.resolve(
      transform({ model: 'gemini-2.5-flash' }, ctxWith({ 'x-api-key': 'sk-gw' })),
    );
    expect(decision?.localHandler).toBeTypeOf('function');
  });

  it('无会话头的裸 glm-5.3 → 路由到用户智谱上游并换用户 key,不再透传默认网关', async () => {
    const decision = await Promise.resolve(
      transform({ model: 'glm-5.3' }, ctxWith({ 'x-api-key': 'sk-gw' })),
    );
    expect(decision).toMatchObject({
      upstreamOverride: ZHIPU_UPSTREAM,
      headerOverride: {
        'x-api-key': 'glm-user-key',
        authorization: 'Bearer glm-user-key',
      },
    });
  });

  it('会话已反解但 provider 绑定未落(启动竞态)→ 同样走 ①.5 用户上游', async () => {
    setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-race' ? 'sess-race' : null));
    const decision = await Promise.resolve(
      transform(
        { model: 'glm-5.3' },
        ctxWith({ 'x-claude-code-session-id': 'sdk-race', 'x-api-key': 'sk-gw' }),
      ),
    );
    expect(decision).toMatchObject({
      upstreamOverride: ZHIPU_UPSTREAM,
      headerOverride: { 'x-api-key': 'glm-user-key' },
    });
  });

  it('同一裸 model 有多个已连接来源时拒绝请求,不外发默认网关或写计费路由', async () => {
    const provider = (id: string, baseUrl: string) => buildUserProvider({
      id,
      name: id,
      runtimes: {
        'claude-code': {
          baseUrl,
          wireProtocol: 'anthropic-messages',
          models: [{ id: 'shared-model', name: 'Shared Model' }],
        },
      },
    });
    setCustomProviders([
      provider('provider-a', 'https://a.example/v1'),
      provider('provider-b', 'https://b.example/v1'),
    ]);
    setCustomProviderKeyReader((id) => `${id}-key`);
    setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), {
      'provider-a': true,
      'provider-b': true,
    }));
    setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-race' ? 'sess-race' : null));

    const decision = await Promise.resolve(
      transform(
        { model: 'shared-model' },
        ctxWith({ 'x-claude-code-session-id': 'sdk-race', 'x-api-key': 'sk-gw' }),
      ),
    );

    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end } } as never);
    expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({
      'retry-after': '1',
    }));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'provider_route_ambiguous' },
    });
    expect(readClaudeSessionRoute('sess-race')).toBeNull();
  });

  it('网关命名空间 id(z-ai/glm-5.3)不受 ①.5 影响,保持默认 passthrough', async () => {
    const decision = await Promise.resolve(
      transform({ model: 'z-ai/glm-5.3' }, ctxWith({ 'x-api-key': 'sk-gw' })),
    );
    expect(decision).toBeNull();
  });

  it('anthropic wire 模型(claude-*)保持 ② 段默认路径 (#886 语义)', async () => {
    const decision = await Promise.resolve(
      transform({ model: 'claude-haiku-4-5' }, ctxWith({ 'x-api-key': 'sk-gw' })),
    );
    expect(decision).toBeNull();
  });

  it.each(['missing-provider', 'missing-runtime'] as const)(
    'bound custom provider fails closed while %s, then recovers on the next request (#3631)',
    async (missing) => {
      setClaudeProxySessionIdResolver(() => 'sess-race');
      setSessionProvider('sess-race', 'zhipu-plan');
      const headers = { 'x-claude-code-session-id': 'sdk-race', 'x-api-key': 'sk-gw' };
      setCustomProviders(missing === 'missing-provider' ? [] : [buildUserProvider({
        id: 'zhipu-plan', name: 'Zhipu Plan', runtimes: {},
      })]);
      const decision = await transform({ model: 'claude-opus-5' }, ctxWith(headers));
      const writeHead = vi.fn();
      const end = vi.fn();
      await decision?.localHandler?.({ res: { writeHead, end } } as never);
      expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({ 'retry-after': '1' }));
      expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
        error: { code: 'provider_route_unavailable' },
      });
      expect(readClaudeSessionRoute('sess-race')).toBeNull();

      installZhipuProvider();
      const retry = await transform({ model: 'claude-opus-5' }, ctxWith(headers));
      expect(retry).toMatchObject({ upstreamOverride: ZHIPU_UPSTREAM });
    },
  );

  it('refuses a request from a closed task instead of picking a provider by model name', async () => {
    const send = (sdkSessionId: string) => transform({ model: 'glm-5.3' }, ctxWith({ 'x-claude-code-session-id': sdkSessionId, 'x-api-key': 'sk-gw' }));
    const refusal = async (sdkSessionId: string) => {
      const writeHead = vi.fn();
      const end = vi.fn();
      await (await send(sdkSessionId))?.localHandler?.({ res: { writeHead, end } } as never);
      return [writeHead.mock.calls[0]?.[0], end.mock.calls[0] && JSON.parse(end.mock.calls[0][0]).error.code];
    };
    const first = trackClaudeRequestSession('sdk-closed');
    const second = trackClaudeRequestSession('sdk-closed');
    first();
    first();
    expect(await send('sdk-closed')).toMatchObject({ upstreamOverride: ZHIPU_UPSTREAM });
    second();
    expect(await refusal('sdk-closed')).toEqual([403, 'task_closed']);
    expect(await send('sdk-started-by-a-script')).toMatchObject({ upstreamOverride: ZHIPU_UPSTREAM });

    const reopened = trackClaudeRequestSession('sdk-closed');
    expect(await send('sdk-closed')).toMatchObject({ upstreamOverride: ZHIPU_UPSTREAM });
    reopened();
    setSessionProvider('sess-race', 'zhipu-plan');
    setClaudeProxySessionIdResolver(() => 'sess-race');
    expect(await send('sdk-closed')).toMatchObject({ upstreamOverride: ZHIPU_UPSTREAM });
  });

  it('keeps refusing closed tasks however many close, and forgets them once their process is long gone', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const refused = async (sdkSessionId: string) => Boolean((await transform({ model: 'glm-5.3' },
      ctxWith({ 'x-claude-code-session-id': sdkSessionId, 'x-api-key': 'sk-gw' })))?.localHandler);
    for (let i = 0; i < 3_000; i++) trackClaudeRequestSession(`sdk-many-${i}`)();
    expect(await refused('sdk-many-0')).toBe(true);
    now.mockReturnValue(start + 10 * 60_000);
    trackClaudeRequestSession('sdk-later')();
    expect(await refused('sdk-many-0')).toBe(false);
    expect(await refused('sdk-later')).toBe(true);
  });

  it('session resolver failure is not an unbound request and cannot borrow gateway credentials (#3631)', async () => {
    setClaudeProxySessionIdResolver(() => { throw new Error('session lookup unavailable'); });
    const decision = await transform({ model: 'claude-opus-5' }, ctxWith({
      'x-claude-code-session-id': 'sdk-race', 'x-api-key': 'sk-gw',
    }));
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end } } as never);
    expect(writeHead).toHaveBeenCalledWith(503, expect.any(Object));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'routing_temporarily_unavailable' },
    });
  });

  it.each(['async-null', 'sync-throw', 'async-reject'] as const)(
    'an explicit custom route cannot fall through on %s (#3631)',
    async (failure) => {
      setClaudeProxySessionIdResolver(() => 'sess-race');
      setSessionProvider('sess-race', 'zhipu-plan');
      vi.spyOn(providerRoute, 'resolveSessionRouteDecision').mockImplementation(() => {
        if (failure === 'async-null') return Promise.resolve(null);
        if (failure === 'async-reject') return Promise.reject(new Error('route unavailable'));
        throw new Error('route unavailable');
      });
      const decision = await transform({ model: 'claude-opus-5' }, ctxWith({
        'x-claude-code-session-id': 'sdk-race', 'x-api-key': 'sk-gw',
      }));
      const writeHead = vi.fn();
      const end = vi.fn();
      await decision?.localHandler?.({ res: { writeHead, end } } as never);
      expect(writeHead).toHaveBeenCalledWith(503, expect.any(Object));
      expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
        error: { code: failure === 'async-null' ? 'provider_route_unavailable' : 'routing_temporarily_unavailable' },
      });
      expect(decision?.upstreamOverride).toBeUndefined();
      expect(decision?.headerOverride).toBeUndefined();
    },
  );

  it('目录外未知模型 → ①.5 解析落空,回落 ② 段默认(与修复前一致)', async () => {
    const decision = await Promise.resolve(
      transform({ model: 'who-knows-9' }, ctxWith({ 'x-api-key': 'sk-gw' })),
    );
    expect(decision).toBeNull();
  });

  it('未绑定会话的默认 passthrough 仍记 gateway 计费路由(② 段行为保留)', async () => {
    setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-race' ? 'sess-race' : null));
    await Promise.resolve(
      transform(
        { model: 'z-ai/glm-5.3' },
        ctxWith({ 'x-claude-code-session-id': 'sdk-race', 'x-api-key': 'sk-gw' }),
      ),
    );
    expect(readClaudeSessionRoute('sess-race')).toBe('gateway');
  });
});
