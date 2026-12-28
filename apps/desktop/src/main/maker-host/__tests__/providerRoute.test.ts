import { createServer } from 'node:http';
import { createAnthropicCompatProxy } from '@cindy/anthropic-compat-proxy';
import { loadCatalogWithSource, type ModelRegistry } from '@cindy/model-providers';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setLocalCatalogOverrides } from '../active-catalog.js';
import { EMPTY_MODEL_CATALOG_OVERRIDES } from '../model-plane/localCatalogOverrides.js';
import { configureSessionModelInterfaceStorage, sessionModelInterface } from '../session-model-interface.js';
import { afterEach, describe, it, expect, vi } from 'vitest';

const { mockGetAppCapabilities } = vi.hoisted(() => ({
  mockGetAppCapabilities: vi.fn(() => ({ canUseCindyGateway: true })),
}));

vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: mockGetAppCapabilities,
}));

import {
  BUNDLED_CATALOG,
  buildRegistry,
  buildUserProvider,
  type AgentKind,
  type RoutingDescriptor,
} from '@cindy/model-providers';

import {
  beginProviderRouteMutation,
  buildLocalHandlerHeaders,
  buildRouteDecision,
  getProviderRouteCredentialRevision,
  getSessionRoutingDescriptor,
  needsClaudeMidConversationSystemFallback,
  resolveProviderRouteById,
  resolveProviderRouteDecision,
  resolveSessionRoute,
  resolveCodexLocalAuthPolicy,
  captureCodexLocalAuthPolicy,
  resolveSessionRouteDecision,
  resolveFrozenProviderRouteDecision,
  resolveImplicitLocalBridgeRoute,
  resolveConnectedDefaultProviderIdForModel,
  inferProviderIdForModel,
  isUserProviderSession,
  setCustomProviderKeyReader,
  setCustomProviderHeaderReader,
  setOAuthTokenReader,
  setPendingCredentialSwitchReader,
  setProviderOAuthTokenReader,
  setProviderViewsReader,
  resolveImplicitProviderOAuthRouteDecision,
  providerRoutingForModel,
  sessionProviderRoutingForModel,
  rewriteImplicitModelIdForRoute,
  rewriteSessionModelIdForRoute,
} from '../provider-route.js';
import {
  getActiveCatalog,
  setAnthropicDiscoveredModels,
  setCustomProviders,
  setDiscoveredCodexModels,
  setManagedProviders,
  setXdGatewayModels,
} from '../active-catalog.js';
import { setSessionProvider, clearSessionProvider } from '../session-provider-store.js';
import { migrateManagedOllamaProvider } from '../../local-model-runtime/managedOllamaProvider.js';
import { ANTHROPIC_DIRECT_UPSTREAM } from '../claude-gateway-config.js';
import { buildByokProvider } from '../../model-access/byokProvider.js';

const CODEX_OAUTH_UPSTREAM = 'https://chatgpt.com/backend-api/codex';

describe('provider application attribution', () => {
  it.each([
    ['https://openrouter.ai/api/v1', 'X-OpenRouter-Title'],
    ['https://ai-gateway.vercel.sh/v1', 'X-Title'],
    ['https://router.requesty.ai/v1', 'X-Title'],
    ['https://router.eu.requesty.ai/v1', 'X-Title'],
  ])('attributes all harness routes to Cindy at %s', (upstream, title) => {
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const routing: RoutingDescriptor = { upstream, authStrategy: 'api-key-header' };
      expect(buildRouteDecision(routing, null, agent, 'fixture-key')?.headerOverride).toMatchObject({
        'HTTP-Referer': 'https://cindy.app', [title]: 'Cindy',
        authorization: 'Bearer fixture-key',
      });
      expect(routing.headerOverride).toBeUndefined();
      expect(buildLocalHandlerHeaders({ providerId: 'fixture', providerSource: 'user', routing,
        apiKey: 'fixture-key', oauthToken: null }, agent).headers).toMatchObject({ 'HTTP-Referer': 'https://cindy.app', [title]: 'Cindy' });
    }
  });

  it('preserves explicit mixed-case and legacy attribution, and header deletion', () => {
    const headers = { 'http-referer': 'https://custom.example', 'x-TITLE': '', 'x-extra': 'value' };
    const routing: RoutingDescriptor = { upstream: 'https://openrouter.ai/api/v1', authStrategy: 'oauth-token', headerOverride: headers };
    const sent = buildRouteDecision(routing, null, 'pi', null, 'fixture-token')!.headerOverride!;
    expect(sent).toMatchObject(headers);
    expect(sent['X-OpenRouter-Title']).toBeUndefined();
    expect(sent['HTTP-Referer']).toBeUndefined();
    const deleted = buildRouteDecision({ ...routing, headerOverride: {}, headerDelete: ['http-referer', 'x-title'] }, null, 'pi')!;
    expect(deleted.headerOverride).not.toHaveProperty('HTTP-Referer');
    expect(deleted.headerOverride).not.toHaveProperty('X-OpenRouter-Title');
  });

  it.each(['https://openrouter.ai.example/api/v1', 'http://openrouter.ai/api/v1',
    'https://openrouter.ai:8443/api/v1', 'https://api.anthropic.com', 'http://127.0.0.1:1234/v1'])
  ('leaves unrelated or custom endpoint %s unchanged', upstream => {
    expect(buildRouteDecision({ upstream, authStrategy: 'api-key-header' }, null, 'codex', 'fixture-key')?.headerOverride)
      .toEqual({ authorization: 'Bearer fixture-key' });
  });
});

function descriptor(providerId: string, agent: AgentKind) {
  const p = BUNDLED_CATALOG.providers.find((x) => x.id === providerId);
  if (!p) throw new Error(`missing provider ${providerId}`);
  const routing = p.routing[agent];
  if (!routing) throw new Error(`provider ${providerId} has no ${agent} routing`);
  return routing;
}

const KEY = 'sk-test-gateway-key';
const CODEX_ACCOUNT_HEADER_DELETE = [
  'chatgpt-account-id',
  'openai-beta',
  'originator',
  'session_id',
];

afterEach(() => {
  mockGetAppCapabilities.mockReturnValue({ canUseCindyGateway: true });
  setProviderOAuthTokenReader(() => null);
  setOAuthTokenReader(() => null);
  setPendingCredentialSwitchReader(() => undefined);
  clearSessionProvider('s-xai');
  clearSessionProvider('s-xai-rewrite');
  clearSessionProvider('s-anthropic-codex');
  clearSessionProvider('s-xd-model-wire');
  setXdGatewayModels([]);
  setAnthropicDiscoveredModels([]);
  setProviderViewsReader(async () => []);
  setCustomProviderHeaderReader(() => null);
});

describe('Codex local auth policy', () => {
  it('uses the actual custom route even without image generation capabilities', async () => {
    setCustomProviders([buildUserProvider({
      id: 'plain-key', name: 'Plain API',
      runtimes: { codex: { baseUrl: 'https://example.invalid/v1', wireProtocol: 'openai-responses', models: [{ id: 'plain-model', name: 'Plain' }] } },
    })]);
    try {
      expect(await resolveCodexLocalAuthPolicy('plain-key', 'plain-model')).toBe('isolated');
      expect(await resolveCodexLocalAuthPolicy(undefined, 'plain-model')).toBe('isolated');
      expect(await resolveCodexLocalAuthPolicy('missing-provider', 'plain-model')).toBe('legacy-shared');
    } finally {
      setCustomProviders([]);
    }
  });

  it('waits through nested route mutations before selecting an API key policy', async () => {
    setCustomProviders([buildUserProvider({
      id: 'pending-key', name: 'Pending API',
      runtimes: { codex: { baseUrl: 'https://example.invalid/v1', wireProtocol: 'openai-responses', models: [{ id: 'pending-model', name: 'Pending' }] } },
    })]);
    const finish = beginProviderRouteMutation('pending-key');
    const nested = beginProviderRouteMutation('pending-key');
    let settled = false;
    const policy = resolveCodexLocalAuthPolicy('pending-key', 'pending-model').then((value) => { settled = true; return value; });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish.commit();
    finish();
    await Promise.resolve();
    expect(settled).toBe(false);
    nested();
    await expect(policy).resolves.toBe('isolated');
  });

  it('invalidates a captured selection when a Desktop mutation starts, even without a core guard', async () => {
    const before = await captureCodexLocalAuthPolicy('pending-key', 'pending-model');
    expect(before.isCurrent()).toBe(true);
    const finish = beginProviderRouteMutation('pending-key');
    try {
      expect(before.isCurrent()).toBe(false);
      const abort = new AbortController();
      const pending = captureCodexLocalAuthPolicy('pending-key', 'pending-model', abort.signal);
      abort.abort(new Error('fixture cancelled'));
      await expect(pending).rejects.toThrow('fixture cancelled');
    } finally { finish(); }
    expect(before.isCurrent()).toBe(false);
    expect((await captureCodexLocalAuthPolicy('pending-key', 'pending-model')).isCurrent()).toBe(true);
  });

  it('isolates gateway routes while retaining official and third-party OAuth compatibility', async () => {
    expect(await resolveCodexLocalAuthPolicy('openai', 'gpt-5.4')).toBe('legacy-shared');
    expect(await resolveCodexLocalAuthPolicy('xd', 'gpt-5.4')).toBe('isolated');
    expect(await resolveCodexLocalAuthPolicy('xai', 'xai/grok-4.3')).toBe('legacy-shared');
  });
});

describe('Codex per-model custom-tool capability', () => {
  it('disables custom Responses tools for custom routes without a per-model override', () => {
    const provider = buildUserProvider({ id: 'responses-default', name: 'Responses default', runtimes: { codex: {
      baseUrl: 'https://provider.example/v1', wireProtocol: 'openai-responses', models: [
        { id: 'responses-default-model', name: 'Responses default model' },
      ],
    } } });
    delete provider.routing.codex!.supportsResponsesCustomTools;

    expect(providerRoutingForModel(provider, 'codex', 'responses-default-model'))
      .toMatchObject({ supportsResponsesCustomTools: false });
  });

  it.each([
    { capability: undefined, authStrategy: 'oauth-token', source: 'user', expected: false },
    { capability: true, authStrategy: 'api-key-header', source: 'user', expected: true },
    { capability: false, authStrategy: 'api-key-header', source: 'user', expected: false },
    { capability: undefined, authStrategy: 'oauth-passthrough', source: 'user', expected: undefined },
    { capability: undefined, authStrategy: 'api-key-header', source: 'builtin', expected: undefined },
  ] as const)('keeps $source / $authStrategy / $capability scoped to the effective protocol', ({ capability, authStrategy, source, expected }) => {
    const provider = buildUserProvider({ id: 'protocol-override', name: 'Protocol override', runtimes: { codex: {
      baseUrl: 'https://provider.example/v1', wireProtocol: 'openai-chat', models: [
        { id: 'responses', name: 'Responses', route: { baseUrl: 'https://provider.example/v1', wireProtocol: 'openai-responses' } },
        { id: 'chat', name: 'Chat' },
      ],
    } } });
    provider.source = source;
    provider.routing.codex!.authStrategy = authStrategy;
    provider.routing.codex!.supportsResponsesCustomTools = capability;
    expect(providerRoutingForModel(provider, 'codex', 'responses')?.supportsResponsesCustomTools).toBe(expected);
    expect(providerRoutingForModel(provider, 'codex', 'chat')?.supportsResponsesCustomTools).toBe(capability);
    expect(provider.routing.codex!.supportsResponsesCustomTools).toBe(capability);
  });
});

describe('Pi per-model protocol routing', () => {
  const provider = buildUserProvider({
    id: 'pi-overrides',
    name: 'Pi Overrides',
    runtimes: {
      pi: {
        baseUrl: 'https://pi.example.com/v1',
        wireProtocol: 'openai-chat',
        models: [
          {
            id: 'messages',
            name: 'Messages',
            piApi: 'anthropic-messages',
            route: {
              baseUrl: 'https://pi.example.com/anthropic',
              wireProtocol: 'anthropic-messages',
            },
          },
          { id: 'google', name: 'Google', piApi: 'google-generative-ai' },
        ],
      },
    },
  });

  it('blocks a stored OpenAI search selection at dispatch while retaining ordinary Responses routes', () => {
    const runtime = { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses' as const,
      models: ['gpt-5-search-api', 'gpt-6.2-sol'].map(id => ({ id, name: id })) };
    const account = buildUserProvider({ id: 'test-search', name: 'OpenAI', runtimes: { codex: runtime, pi: runtime } });
    for (const agent of ['codex', 'pi'] as const) {
      expect(() => providerRoutingForModel(account, agent, 'gpt-5-search-api')).toThrow('MODEL_INTERFACE_UNAVAILABLE');
      expect(providerRoutingForModel(account, agent, 'gpt-6.2-sol')?.upstream).toBe(runtime.baseUrl);
    }
  });

  it('uses the model override before the provider default', () => {
    expect(providerRoutingForModel(provider, 'pi', 'messages')).toMatchObject({
      upstream: 'https://pi.example.com/anthropic',
      wireProtocol: 'anthropic-messages',
    });
  });

  it('fails closed for a native protocol unsupported by the HTTP bridge', () => {
    expect(providerRoutingForModel(provider, 'pi', 'google')).toBeNull();
  });

  it('inherits model requestPath only when the route matches the final Pi protocol', () => {
    const legacy = buildUserProvider({
      id: 'pi-legacy-paths',
      name: 'Pi Legacy Paths',
      runtimes: {
        pi: {
          baseUrl: 'https://pi.example.com/v1',
          wireProtocol: 'openai-chat',
          models: [
            {
              id: 'stale-path',
              name: 'Stale Path',
              piApi: 'openai-responses',
              route: {
                baseUrl: 'https://pi.example.com/messages',
                wireProtocol: 'anthropic-messages',
                requestPath: '/v1/messages',
              },
            },
            {
              id: 'matching-path',
              name: 'Matching Path',
              piApi: 'openai-responses',
              route: {
                baseUrl: 'https://pi.example.com/responses',
                wireProtocol: 'openai-responses',
                requestPath: '/tenant/responses',
              },
            },
          ],
        },
      },
    });

    expect(providerRoutingForModel(legacy, 'pi', 'stale-path')).toMatchObject({
      upstream: 'https://pi.example.com/v1',
      wireProtocol: 'openai-responses',
    });
    expect(providerRoutingForModel(legacy, 'pi', 'stale-path')).not.toHaveProperty('requestPath');
    expect(providerRoutingForModel(legacy, 'pi', 'matching-path')).toMatchObject({
      upstream: 'https://pi.example.com/responses',
      wireProtocol: 'openai-responses',
      requestPath: '/tenant/responses',
    });
  });
});

describe('implicit local bridge resume routing', () => {
  it('uses the same connected default for account selection and an implicit Codex bridge', async () => {
    setCustomProviders(['account-a', 'account-b'].map(id => buildUserProvider({
      id, name: id, auth: { method: 'apiKey' }, runtimes: { codex: {
        baseUrl: `https://${id}.example.test/v1`, wireProtocol: 'openai-chat',
        models: [{ id: 'shared-custom-model', name: 'Shared Custom Model' }],
      } },
    })));
    setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), { 'account-a': true, 'account-b': true }, {}));
    try {
      expect(inferProviderIdForModel('shared-custom-model', 'codex')).toBeNull();
      await expect(resolveConnectedDefaultProviderIdForModel('shared-custom-model', 'codex')).resolves.toBe('account-a');
      expect((await resolveImplicitLocalBridgeRoute('shared-custom-model', 'codex'))?.providerId).toBe('account-a');
    } finally { setCustomProviders([]); }
  });
  it('never resolves a Codex session to the Claude subscription, even for a retired Claude model', async () => {
    setAnthropicDiscoveredModels([
      {
        id: 'claude-retired-live',
        name: 'Claude Retired Live',
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        status: 'retired',
      },
    ]);
    setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), { anthropic: true }, {}));

    await expect(
      resolveImplicitLocalBridgeRoute('claude-retired-live', 'codex'),
    ).resolves.toBeNull();
  });
});

describe('Claude mid-conversation system fallback routing', () => {
  const model = 'deepseek/deepseek-v4.1-flash';

  it.each([
    ['https://api.commandcode.ai/provider/v1', 'anthropic-messages', undefined, true],
    ['https://api.commandcode.ai/provider', 'anthropic-messages', '/v1/other', false],
    ['https://api.commandcode.ai/provider', 'openai-chat', undefined, false],
    ['https://api.commandcode.ai.example.test/provider', 'anthropic-messages', undefined, false],
  ] as const)('matches only the native Messages route at %s (%s, %s)', async (baseUrl, wireProtocol, requestPath, expected) => {
    const provider = buildUserProvider({
      id: 'renamed-connection', name: 'Renamed connection', auth: { method: 'apiKey' },
      runtimes: { 'claude-code': { baseUrl, wireProtocol, requestPath, models: [{ id: model, name: model }] } },
    });
    setCustomProviders([provider]);
    try {
      expect(await needsClaudeMidConversationSystemFallback({ providerId: provider.id, wireModel: model })).toBe(expected);
    } finally {
      setCustomProviders([]);
    }
  });

  it('uses the connected implicit Messages route, but not an ambiguous source', async () => {
    const providers = [
      ['command-fixture', 'https://api.commandcode.ai/provider'],
      ['other-fixture', 'https://other.example.test'],
    ].map(([id, baseUrl]) => buildUserProvider({
      id, name: id, auth: { method: 'apiKey' },
      runtimes: { 'claude-code': { baseUrl, models: [{ id: model, name: model }] } },
    }));
    setCustomProviders(providers);
    try {
      setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), { 'command-fixture': true }, {}));
      expect(await needsClaudeMidConversationSystemFallback({ wireModel: model })).toBe(true);
      setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), { 'command-fixture': true, 'other-fixture': true }, {}));
      expect(await needsClaudeMidConversationSystemFallback({ wireModel: model })).toBe(false);
    } finally {
      setCustomProviders([]);
    }
  });
});

describe('local mode Cindy gateway gate', () => {
  it('does not route explicit or implicit XD traffic when the capability is disabled', () => {
    mockGetAppCapabilities.mockReturnValue({ canUseCindyGateway: false });
    setSessionProvider('s-local-xd', 'xd');
    setXdGatewayModels([{ id: 'gpt-local-gate', agents: ['codex'] }]);

    expect(resolveSessionRouteDecision('s-local-xd', 'codex', KEY)).toBeNull();
    expect(inferProviderIdForModel('gpt-local-gate', 'codex')).toBeNull();

    clearSessionProvider('s-local-xd');
  });
});

describe('claude-code: buildRouteDecision no-break 基线', () => {
  it('Anthropic(oauth-passthrough) == 直连 api.anthropic.com 分支', () => {
    const fromCatalog = buildRouteDecision(
      descriptor('anthropic', 'claude-code'),
      KEY,
      'claude-code',
    );
    expect(fromCatalog).toEqual({ upstreamOverride: ANTHROPIC_DIRECT_UPSTREAM });
  });

  it('XD(gateway-key) == 换网关 key(x-api-key+authorization),不删 anthropic-beta(fast 经网关透传)', () => {
    const fromCatalog = buildRouteDecision(descriptor('xd', 'claude-code'), KEY, 'claude-code');
    expect(fromCatalog).toEqual({
      headerOverride: { 'x-api-key': KEY, authorization: `Bearer ${KEY}` },
    });
  });

  it('XD 无网关 key → null(passthrough)', () => {
    expect(buildRouteDecision(descriptor('xd', 'claude-code'), null, 'claude-code')).toBeNull();
  });
});

describe('codex: buildRouteDecision no-break 基线', () => {
  it('OpenAI(oauth-passthrough) == 直连 ChatGPT 后端分支', () => {
    const fromCatalog = buildRouteDecision(descriptor('openai', 'codex'), KEY, 'codex');
    expect(fromCatalog).toEqual({ upstreamOverride: CODEX_OAUTH_UPSTREAM });
  });

  it('XD(gateway-key) == 仅换 authorization Bearer 网关 key 分支(无 x-api-key/无 headerDelete)', () => {
    const fromCatalog = buildRouteDecision(descriptor('xd', 'codex'), KEY, 'codex');
    expect(fromCatalog).toEqual({ headerOverride: { authorization: `Bearer ${KEY}` } });
  });

  it('XD 无网关 key → null(passthrough)', () => {
    expect(buildRouteDecision(descriptor('xd', 'codex'), null, 'codex')).toBeNull();
  });

  it('xAI(provider-oauth-header) → 直连 api.x.ai + 覆盖 authorization + 删除 ChatGPT 专属头', () => {
    const fromCatalog = buildRouteDecision(
      descriptor('xai', 'codex'),
      KEY,
      'codex',
      null,
      'xai-token',
    );
    expect(fromCatalog).toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
      headerOverride: { authorization: 'Bearer xai-token' },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
    });
  });

  it('xAI 无 token → 哑 token 覆盖 authorization,不透传 OpenAI bearer', () => {
    const fromCatalog = buildRouteDecision(descriptor('xai', 'codex'), KEY, 'codex');
    expect(fromCatalog).toEqual(
      expect.objectContaining({
        upstreamOverride: 'https://api.x.ai/v1',
        headerOverride: { authorization: 'Bearer xdt-missing-provider-oauth-token' },
      }),
    );
  });

  it('Claude 订阅没有 Codex 路由(订阅只归内置 Claude Code CLI)', () => {
    const anthropic = getActiveCatalog().providers.find((provider) => provider.id === 'anthropic');
    expect(anthropic?.routing.codex).toBeUndefined();
    expect(anthropic?.routing.pi).toBeUndefined();
  });
});

describe('pi: provider-aware Anthropic wire routing', () => {
  afterEach(() => {
    clearSessionProvider('s-pi');
    setProviderOAuthTokenReader(() => null);
  });

  it('XD uses both Anthropic auth headers so the Pi client never leaks its placeholder', () => {
    expect(buildRouteDecision(descriptor('xd', 'pi'), KEY, 'pi')).toEqual({
      headerOverride: { 'x-api-key': KEY, authorization: `Bearer ${KEY}` },
    });
  });

  it.each(['anthropic-messages', 'openai-chat', 'openai-responses'] as const)(
    'removes the Pi placeholder API key when injecting generic OAuth over %s',
    (wireProtocol) => {
      const decision = buildRouteDecision({
        upstream: 'https://api.kimi.com/coding',
        authStrategy: 'oauth-token',
        wireProtocol,
        headerDelete: ['x-test-private'],
      }, null, 'pi', null, 'test-kimi-oauth-token');
      expect(decision).toMatchObject({
        upstreamOverride: 'https://api.kimi.com/coding',
        headerOverride: { authorization: 'Bearer test-kimi-oauth-token' },
        headerDelete: ['x-test-private', 'x-api-key'],
      });
    },
  );

  it('Pi 会话选 Claude 订阅 → 无路由(不注入 host OAuth,调用方本地拒绝)', async () => {
    setSessionProvider('s-pi', 'anthropic');
    const tokenReader = vi.fn(() => Promise.resolve('claude-live-token'));
    setProviderOAuthTokenReader(tokenReader);
    await expect(
      Promise.resolve(resolveSessionRouteDecision('s-pi', 'pi', KEY, 'claude-opus-5')),
    ).resolves.toBeNull();
    expect(tokenReader).not.toHaveBeenCalled();
  });
});

describe('resolveSessionRouteDecision (per-session 选择 → 路由;no-break fallback)', () => {
  it('未显式选供应商 → null(调用方回落 spawn-aware 默认路由,行为不变)', () => {
    clearSessionProvider('s-none');
    expect(resolveSessionRouteDecision('s-none', 'claude-code', KEY)).toBeNull();
  });

  it('cc 会话选 Anthropic → 直连 api.anthropic.com', () => {
    setSessionProvider('s-a', 'anthropic');
    expect(resolveSessionRouteDecision('s-a', 'claude-code', KEY)).toEqual({
      upstreamOverride: ANTHROPIC_DIRECT_UPSTREAM,
    });
  });

  it('cc 会话选 XD → 网关换 key(x-api-key+authorization),不删 anthropic-beta(fast 经网关透传)', () => {
    setSessionProvider('s-x', 'xd');
    expect(resolveSessionRouteDecision('s-x', 'claude-code', KEY)).toEqual({
      headerOverride: { 'x-api-key': KEY, authorization: `Bearer ${KEY}` },
    });
  });

  it('codex 会话选 XD → 仅换 authorization Bearer', () => {
    setSessionProvider('s-xc', 'xd');
    expect(resolveSessionRouteDecision('s-xc', 'codex', KEY)).toEqual({
      headerOverride: { authorization: `Bearer ${KEY}` },
    });
  });

  it('codex 会话选 XD:不根据模型归属切换到 Anthropic Messages', async () => {
    setXdGatewayModels([
      { id: 'gpt-native', agents: ['claude-code', 'codex'] },
      { id: 'claude-bridge', agents: ['claude-code'] },
    ]);
    setSessionProvider('s-xd-model-wire', 'xd');

    expect(getSessionRoutingDescriptor('s-xd-model-wire', 'codex', 'gpt-native')).toMatchObject({
      authStrategy: 'gateway-key',
    });
    expect(
      getSessionRoutingDescriptor('s-xd-model-wire', 'codex', 'gpt-native')?.wireProtocol,
    ).toBeUndefined();

    expect(
      getSessionRoutingDescriptor('s-xd-model-wire', 'codex', 'claude-bridge[1m]'),
    ).toMatchObject({
      authStrategy: 'gateway-key',
    });
    expect(
      getSessionRoutingDescriptor('s-xd-model-wire', 'codex', 'claude-bridge[1m]')?.wireProtocol,
    ).toBeUndefined();
    await expect(
      resolveSessionRoute('s-xd-model-wire', 'codex', 'claude-bridge[1m]'),
    ).resolves.toMatchObject({
      providerId: 'xd',
      providerSource: 'builtin',
      routing: {
        authStrategy: 'gateway-key',
      },
    });
  });

  it('codex 会话选 xAI → 异步读取 xAI OAuth token 并路由到 api.x.ai', async () => {
    setSessionProvider('s-xai', 'xai');
    setProviderOAuthTokenReader((providerId, agent) =>
      providerId === 'xai' && agent === 'codex' ? Promise.resolve('xai-live-token') : null,
    );
    await expect(
      Promise.resolve(resolveSessionRouteDecision('s-xai', 'codex', KEY)),
    ).resolves.toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
      headerOverride: { authorization: 'Bearer xai-live-token' },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
    });
    clearSessionProvider('s-xai');
    setProviderOAuthTokenReader(() => null);
  });

  it('codex 隐式来源 + xAI model → 按唯一来源推断 provider OAuth 路由', async () => {
    setProviderOAuthTokenReader((providerId, agent) =>
      providerId === 'xai' && agent === 'codex' ? Promise.resolve('xai-live-token') : null,
    );
    setXdGatewayModels([{ id: 'gpt-5.4', agents: ['codex'] }]);
    setDiscoveredCodexModels([
      { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 272_000, efforts: [], defaultEffort: null },
    ]);
    expect(inferProviderIdForModel('xai/grok-4.3', 'codex')).toBe('xai');
    expect(inferProviderIdForModel('gpt-5.4', 'codex')).toBeNull();
    setDiscoveredCodexModels([]);
    await expect(
      Promise.resolve(resolveImplicitProviderOAuthRouteDecision('xai/grok-4.3', 'codex', KEY)),
    ).resolves.toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
      headerOverride: { authorization: 'Bearer xai-live-token' },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
    });
    setProviderOAuthTokenReader(() => null);
  });

  it('codex 会话选 Claude 订阅 → 无本地桥路由,也不读 Claude.ai token', async () => {
    setSessionProvider('s-anthropic-codex', 'anthropic');
    const tokenReader = vi.fn(() => Promise.resolve('claude-subscription-token'));
    setProviderOAuthTokenReader(tokenReader);
    await expect(resolveSessionRoute('s-anthropic-codex', 'codex', 'claude-opus-5')).resolves.toBeNull();
    expect(tokenReader).not.toHaveBeenCalled();
    setProviderOAuthTokenReader(() => null);
  });

  it('按 catalog modelIdRewrite 剥 xAI 内部前缀', () => {
    setSessionProvider('s-xai-rewrite', 'xai');
    expect(
      rewriteSessionModelIdForRoute('s-xai-rewrite', 'codex', {
        model: 'xai/grok-4.3',
        input: [],
      }),
    ).toEqual({
      model: 'grok-4.3',
      input: [],
    });
    clearSessionProvider('s-xai-rewrite');
  });

  it('隐式 xAI model 也按 catalog modelIdRewrite 剥内部前缀', () => {
    expect(
      rewriteImplicitModelIdForRoute('codex', {
        model: 'xai/grok-4.3',
        input: [],
      }),
    ).toEqual({
      model: 'grok-4.3',
      input: [],
    });
  });
});

describe('resolveSessionRouteDecision — modelPrefixes 服务范围门(issue #886)', () => {
  afterEach(() => {
    clearSessionProvider('s-scope');
    setProviderOAuthTokenReader(() => null);
  });

  it('cc 会话选 xAI + claude-* 辅助请求(权限 auto 分类器等)→ null,回落默认路由', () => {
    setSessionProvider('s-scope', 'xai');
    expect(
      resolveSessionRouteDecision('s-scope', 'claude-code', KEY, 'claude-haiku-4-5-20251001'),
    ).toBeNull();
  });

  it('cc 会话选 xAI + 自家前缀模型 → 正常路由到 api.x.ai', () => {
    setSessionProvider('s-scope', 'xai');
    expect(resolveSessionRouteDecision('s-scope', 'claude-code', KEY, 'xai/grok-4.3')).toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
    });
  });

  it('cc 会话选 xAI + 无 wireModel(控制面请求)→ 不受范围限制,正常路由', () => {
    setSessionProvider('s-scope', 'xai');
    expect(resolveSessionRouteDecision('s-scope', 'claude-code', KEY)).toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
    });
  });

  it('cc 会话选 OpenAI(ChatGPT 订阅直连)同样只捕获 chatgpt/ 前缀', () => {
    setSessionProvider('s-scope', 'openai');
    expect(
      resolveSessionRouteDecision('s-scope', 'claude-code', KEY, 'claude-haiku-4-5-20251001'),
    ).toBeNull();
    expect(resolveSessionRouteDecision('s-scope', 'claude-code', KEY, 'chatgpt/gpt-5.5')).toEqual({
      upstreamOverride: CODEX_OAUTH_UPSTREAM,
    });
  });

  it('codex 会话选 xAI + 非 xai/ 模型 → null(不把别家模型送到 api.x.ai)', async () => {
    setSessionProvider('s-scope', 'xai');
    setProviderOAuthTokenReader(() => Promise.resolve('xai-live-token'));
    expect(resolveSessionRouteDecision('s-scope', 'codex', KEY, 'gpt-5.5')).toBeNull();
    await expect(
      Promise.resolve(resolveSessionRouteDecision('s-scope', 'codex', KEY, 'xai/grok-4.3')),
    ).resolves.toEqual(expect.objectContaining({ upstreamOverride: 'https://api.x.ai/v1' }));
  });

  it('xAI 会话的裸 grok-4.6 仍算自家模型,不回落默认网关', async () => {
    setSessionProvider('s-scope', 'xai');
    setProviderOAuthTokenReader(() => Promise.resolve('xai-live-token'));
    expect(resolveSessionRouteDecision('s-scope', 'claude-code', KEY, 'grok-4.6')).toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
    });
    await expect(Promise.resolve(
      resolveSessionRouteDecision('s-scope', 'codex', KEY, 'grok-4.6'),
    )).resolves.toEqual(expect.objectContaining({ upstreamOverride: 'https://api.x.ai/v1' }));
  });

  it('pending 目标在旧 Provider scope 外时仍先 fail closed', () => {
    setSessionProvider('s-scope', 'xai');
    setPendingCredentialSwitchReader(() => ({
      model: 'gpt-5.6-sol',
      providerId: 'openai',
    }));

    expect(resolveSessionRouteDecision('s-scope', 'codex', KEY, 'gpt-5.6-sol')).toEqual({
      localHandler: expect.any(Function),
    });
  });

  it('未声明 modelPrefixes 的供应商(XD/Anthropic/自定义)不受门限制 —— no-break', () => {
    setSessionProvider('s-scope', 'xd');
    expect(
      resolveSessionRouteDecision('s-scope', 'claude-code', KEY, 'claude-haiku-4-5-20251001'),
    ).toEqual({
      headerOverride: { 'x-api-key': KEY, authorization: `Bearer ${KEY}` },
    });
    setSessionProvider('s-scope', 'anthropic');
    expect(
      resolveSessionRouteDecision('s-scope', 'claude-code', KEY, 'claude-haiku-4-5-20251001'),
    ).toEqual({
      upstreamOverride: ANTHROPIC_DIRECT_UPSTREAM,
    });
  });
});

describe('api-key-header (自定义供应商 buildRouteDecision)', () => {
  const routing = (headers?: Record<string, string>): RoutingDescriptor => ({
    upstream: 'https://api.myprovider.com/v1',
    authStrategy: 'api-key-header',
    ...(headers ? { headerOverride: headers } : {}),
  });

  it('cc: 注入 x-api-key + authorization(覆盖 oauth-spawn 泄漏的订阅 Bearer) + upstreamOverride', () => {
    expect(buildRouteDecision(routing(), KEY, 'claude-code', 'sk-custom')).toEqual({
      headerOverride: { 'x-api-key': 'sk-custom', authorization: 'Bearer sk-custom' },
      upstreamOverride: 'https://api.myprovider.com/v1',
    });
  });

  it('codex: 注入 authorization Bearer + upstreamOverride', () => {
    expect(buildRouteDecision(routing(), KEY, 'codex', 'sk-custom')).toEqual({
      headerOverride: { authorization: 'Bearer sk-custom' },
      upstreamOverride: 'https://api.myprovider.com/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('叠加用户自定义 headers；无 key 时用哑值覆盖 CLI 凭证', () => {
    expect(buildRouteDecision(routing({ 'X-Org': 'acme' }), KEY, 'codex', null)).toEqual({
      headerOverride: {
        'X-Org': 'acme',
        authorization: 'Bearer cindy-missing-custom-provider-api-key',
      },
      upstreamOverride: 'https://api.myprovider.com/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('无 safeStorage key 时保留旧版 header-only 凭证', () => {
    expect(
      buildRouteDecision(
        routing({ Authorization: 'Bearer legacy', 'X-Tenant': 'tenant-a' }),
        KEY,
        'codex',
        null,
      ),
    ).toEqual({
      headerOverride: { authorization: 'Bearer legacy', 'X-Tenant': 'tenant-a' },
      upstreamOverride: 'https://api.myprovider.com/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('legacy 只含 x-api-key 时仍覆盖 Codex Authorization', () => {
    expect(buildRouteDecision(routing({ 'X-API-Key': 'legacy-key' }), KEY, 'codex', null)).toEqual({
      headerOverride: {
        'x-api-key': 'legacy-key',
        authorization: 'Bearer cindy-missing-custom-provider-api-key',
      },
      upstreamOverride: 'https://api.myprovider.com/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('legacy 只含 Authorization 时仍覆盖 Claude x-api-key', () => {
    expect(
      buildRouteDecision(routing({ Authorization: 'Bearer legacy' }), KEY, 'claude-code', null),
    ).toEqual({
      headerOverride: {
        authorization: 'Bearer legacy',
        'x-api-key': 'cindy-missing-custom-provider-api-key',
      },
      upstreamOverride: 'https://api.myprovider.com/v1',
    });
  });

  it('safeStorage key 始终覆盖复制配置里残留的鉴权头', () => {
    expect(
      buildRouteDecision(
        routing({
          Authorization: 'Bearer stale',
          'X-API-Key': 'stale',
          'X-Tenant': 'tenant-a',
        }),
        KEY,
        'codex',
        'sk-current',
      ),
    ).toEqual({
      headerOverride: {
        'X-Tenant': 'tenant-a',
        authorization: 'Bearer sk-current',
      },
      upstreamOverride: 'https://api.myprovider.com/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('缺少 safeStorage 与 legacy key 时用哑值覆盖 CLI 凭证并删除 Codex 账号头', () => {
    expect(buildRouteDecision(routing({ 'X-Tenant': 'tenant-a' }), KEY, 'codex', null)).toEqual({
      headerOverride: {
        'X-Tenant': 'tenant-a',
        authorization: 'Bearer cindy-missing-custom-provider-api-key',
      },
      upstreamOverride: 'https://api.myprovider.com/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('本地 Chat bridge 在缺 key 时保留 legacy 凭证，否则注入哑值', () => {
    const baseRoute = {
      providerId: 'legacy',
      providerSource: 'user' as const,
      routing: routing({ 'X-Tenant': 'tenant-a' }),
      apiKey: null,
      oauthToken: null,
    };
    expect(buildLocalHandlerHeaders(baseRoute, 'codex')).toMatchObject({
      headers: {
        'X-Tenant': 'tenant-a',
        authorization: 'Bearer cindy-missing-custom-provider-api-key',
      },
    });
    expect(
      buildLocalHandlerHeaders(
        {
          ...baseRoute,
          routing: routing({
            Authorization: 'Bearer legacy',
            'X-Tenant': 'tenant-a',
          }),
        },
        'codex',
      ),
    ).toMatchObject({
      headers: {
        authorization: 'Bearer legacy',
        'X-Tenant': 'tenant-a',
      },
    });
  });
});

describe('none (无鉴权自定义代理 buildRouteDecision)', () => {
  const routing: RoutingDescriptor = {
    upstream: 'http://127.0.0.1:4000/v1',
    authStrategy: 'none',
    headerOverride: { 'X-Proxy-Tenant': 'local' },
  };

  it('cc 固定路由本机代理并删除 Claude CLI 自带的认证头', () => {
    expect(buildRouteDecision(routing, KEY, 'claude-code', null)).toEqual({
      upstreamOverride: 'http://127.0.0.1:4000/v1',
      headerOverride: { 'X-Proxy-Tenant': 'local' },
      headerDelete: ['authorization', 'x-api-key'],
    });
  });

  it('codex 额外删除 ChatGPT 账号元数据，避免订阅身份泄漏', () => {
    expect(buildRouteDecision(routing, KEY, 'codex', null)).toEqual({
      upstreamOverride: 'http://127.0.0.1:4000/v1',
      headerOverride: { 'X-Proxy-Tenant': 'local' },
      headerDelete: [
        'authorization',
        'x-api-key',
        'chatgpt-account-id',
        'openai-beta',
        'originator',
        'session_id',
      ],
    });
  });

  it('无鉴权透明路由不保留自定义 headers 里的凭证', () => {
    expect(
      buildRouteDecision(
        {
          ...routing,
          headerOverride: {
            Authorization: 'Bearer must-not-leak',
            'X-API-Key': 'must-not-leak',
            'X-Proxy-Tenant': 'local',
          },
        },
        KEY,
        'codex',
        null,
      ),
    ).toMatchObject({
      headerOverride: { 'X-Proxy-Tenant': 'local' },
    });
  });

  it('disabled 的历史远程无鉴权路由直接 fail closed', async () => {
    const decision = buildRouteDecision(
      {
        upstream: 'https://remote.example/v1',
        authStrategy: 'none',
        disabled: true,
      },
      KEY,
      'codex',
      null,
    );
    expect(decision).toEqual({ localHandler: expect.any(Function) });

    const end = vi.fn();
    await decision!.localHandler!({
      rawBody: Buffer.from('{}'),
      parsedBody: { model: 'legacy-model' },
      ctx: {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: {},
      },
      res: { writeHead: vi.fn(), end } as never,
    });
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: {
        message:
          'The selected provider is disabled; update its endpoint or authentication settings before retrying.',
      },
    });
  });

  it('本地 Chat 桥保留显式非空自定义 Codex 头并仍剥掉鉴权头与未配置账号头', () => {
    const result = buildLocalHandlerHeaders(
      {
        providerId: 'local',
        providerSource: 'user',
        routing: {
          ...routing,
          headerOverride: {
            Authorization: 'Bearer must-not-leak',
            'X-API-Key': 'must-not-leak',
            'ChatGPT-Account-ID': 'acct',
            'X-Proxy-Tenant': 'local',
          },
        },
        apiKey: null,
        oauthToken: null,
      },
      'codex',
    );
    expect(result.headers).toEqual({
      'ChatGPT-Account-ID': 'acct',
      'X-Proxy-Tenant': 'local',
    });
    expect(result.headerDelete).toEqual([
      'authorization',
      'x-api-key',
      'openai-beta',
      'originator',
      'session_id',
    ]);
  });

  it('无鉴权 Codex 路由允许显式非空自定义 Codex 头并仍剥掉空值、未配置账号头和凭证', () => {
    const decision = buildRouteDecision(
      {
        ...routing,
        headerOverride: {
          Authorization: 'Bearer must-not-leak',
          'X-API-Key': 'must-not-leak',
          Originator: 'codex_cli_rs',
          'OpenAI-Beta': '   ',
          'X-Proxy-Tenant': 'local',
        },
      },
      KEY,
      'codex',
      null,
    );
    expect(decision).toEqual({
      upstreamOverride: 'http://127.0.0.1:4000/v1',
      headerOverride: {
        Originator: 'codex_cli_rs',
        'OpenAI-Beta': '   ',
        'X-Proxy-Tenant': 'local',
      },
      headerDelete: [
        'authorization',
        'x-api-key',
        'chatgpt-account-id',
        'openai-beta',
        'session_id',
      ],
    });
  });
});

describe('Codex 自定义请求头覆盖 CODEX_ACCOUNT_HEADERS 边界', () => {
  it('api-key-header 显式非空配置覆盖对应 Codex 账号头（含大小写变体），未配置与空白值仍删除', () => {
    const routing: RoutingDescriptor = {
      upstream: 'https://relay.example.invalid/v1',
      authStrategy: 'api-key-header',
      headerOverride: {
        Originator: 'codex_cli_rs',
        'OpenAI-Beta': 'responses=custom',
        Session_ID: '   ',
        'User-Agent': 'codex_cli_rs/0.118.0',
      },
    };
    const decision = buildRouteDecision(routing, KEY, 'codex', 'sk-custom');
    expect(decision).toEqual({
      upstreamOverride: 'https://relay.example.invalid/v1',
      headerOverride: {
        Originator: 'codex_cli_rs',
        'OpenAI-Beta': 'responses=custom',
        Session_ID: '   ',
        'User-Agent': 'codex_cli_rs/0.118.0',
        authorization: 'Bearer sk-custom',
      },
      headerDelete: ['chatgpt-account-id', 'session_id'],
    });
  });

  it('api-key-header 存在大小写重复键时按最后值生效，末值为空仍删除', () => {
    const decision = buildRouteDecision(
      {
        upstream: 'https://relay.example.invalid/v1',
        authStrategy: 'api-key-header',
        headerOverride: {
          originator: 'codex_cli_rs',
          Originator: '  ',
        },
      },
      KEY,
      'codex',
      'sk-custom',
    );
    expect(decision?.headerDelete).toEqual(CODEX_ACCOUNT_HEADER_DELETE);
  });

  it('routing 显式声明的 headerDelete 仍优先于自定义 headerOverride', () => {
    const decision = buildRouteDecision(
      {
        upstream: 'https://relay.example.invalid/v1',
        authStrategy: 'api-key-header',
        headerDelete: ['originator'],
        headerOverride: {
          Originator: 'codex_cli_rs',
        },
      },
      KEY,
      'codex',
      'sk-custom',
    );
    expect(decision?.headerDelete).toEqual([
      'originator',
      'chatgpt-account-id',
      'openai-beta',
      'session_id',
    ]);
  });

  it('oauth-token 允许显式非空自定义 Codex 头，仍隔离未配置账号头与凭证头', () => {
    const decision = buildRouteDecision(
      {
        upstream: 'https://oauth-relay.example.invalid/v1',
        authStrategy: 'oauth-token',
        headerOverride: {
          Authorization: 'Bearer stale',
          Originator: 'codex_cli_rs',
          session_id: '',
        },
      },
      KEY,
      'codex',
      null,
      'oauth-live-token',
    );
    expect(decision).toEqual({
      upstreamOverride: 'https://oauth-relay.example.invalid/v1',
      headerOverride: {
        Originator: 'codex_cli_rs',
        session_id: '',
        authorization: 'Bearer oauth-live-token',
      },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'session_id'],
    });
  });

  it('buildLocalHandlerHeaders 保留个人自定义 Codex 头、剥除空白值，并保留企业 BYOK originator', () => {
    const personal = buildLocalHandlerHeaders(
      {
        providerId: 'personal-bridge',
        providerSource: 'user',
        routing: {
          upstream: 'https://relay.example.invalid/v1',
          authStrategy: 'api-key-header',
          wireProtocol: 'openai-chat',
          headerOverride: {
            Originator: 'codex_cli_rs',
            'User-Agent': 'codex_cli_rs/0.118.0',
            'OpenAI-Beta': '   ',
          },
        },
        apiKey: 'sk-bridge',
        oauthToken: null,
      },
      'codex',
    );
    expect(personal).toEqual({
      headers: {
        Originator: 'codex_cli_rs',
        'User-Agent': 'codex_cli_rs/0.118.0',
        authorization: 'Bearer sk-bridge',
      },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'session_id'],
    });

    const byok = buildLocalHandlerHeaders(
      {
        providerId: 'enterprise-bridge',
        providerSource: 'organization',
        routing: {
          upstream: 'https://gateway.example.invalid/v1',
          authStrategy: 'api-key-header',
          wireProtocol: 'openai-chat',
          forceCindyCodexOriginator: true,
        },
        apiKey: 'sk-byok',
        oauthToken: null,
      },
      'codex',
    );
    expect(byok).toEqual({
      headers: {
        authorization: 'Bearer sk-byok',
        originator: 'cindy',
      },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'session_id'],
    });

    const oauth = buildLocalHandlerHeaders(
      {
        providerId: 'oauth-bridge',
        providerSource: 'user',
        routing: {
          upstream: 'https://oauth-relay.example.invalid/v1',
          authStrategy: 'oauth-token',
          wireProtocol: 'openai-chat',
          headerOverride: {
            originator: 'stale-lower',
            Originator: 'codex_cli_rs',
          },
        },
        apiKey: null,
        oauthToken: 'oauth-live-token',
      },
      'codex',
    );
    expect(oauth).toEqual({
      headers: {
        Originator: 'codex_cli_rs',
        authorization: 'Bearer oauth-live-token',
      },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'session_id'],
    });

    const noneDup = buildLocalHandlerHeaders(
      {
        providerId: 'none-bridge',
        providerSource: 'user',
        routing: {
          upstream: 'http://127.0.0.1:4000/v1',
          authStrategy: 'none',
          wireProtocol: 'openai-chat',
          headerOverride: {
            originator: 'stale-lower',
            Originator: 'codex_cli_rs',
            'x-tenant': 'a',
            'X-Tenant': 'b',
          },
        },
        apiKey: null,
        oauthToken: null,
      },
      'codex',
    );
    expect(noneDup).toEqual({
      headers: {
        Originator: 'codex_cli_rs',
        'X-Tenant': 'b',
      },
      headerDelete: ['authorization', 'x-api-key', 'chatgpt-account-id', 'openai-beta', 'session_id'],
    });
  });

  it('企业 BYOK 即使 routing.headerOverride 含混合大小写 Originator 仍强制单一 originator=cindy', () => {
    const decision = buildRouteDecision(
      {
        upstream: 'https://gateway.example.invalid/v1',
        authStrategy: 'api-key-header',
        forceCindyCodexOriginator: true,
        headerOverride: {
          Originator: 'codex_cli_rs',
        },
      },
      null,
      'codex',
      'sk-byok',
    );
    expect(decision).toEqual({
      upstreamOverride: 'https://gateway.example.invalid/v1',
      headerOverride: {
        authorization: 'Bearer sk-byok',
        originator: 'cindy',
      },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'session_id'],
    });
  });
});

describe('resolveSessionRouteDecision — 自定义供应商(resolve 时注入 key)', () => {
  it('routes independent Claude accounts with their own bearer and removes the CLI API key', async () => {
    setCustomProviders(['anthropic-a', 'anthropic-b'].map(id => buildUserProvider({
      id, name: 'Claude subscription', auth: { method: 'oauth', native: 'claude' },
      runtimes: { 'claude-code': { baseUrl: ANTHROPIC_DIRECT_UPSTREAM, models: [] } },
    })));
    const readToken = vi.fn(async (id: string) => `test-token-${id}`);
    setProviderOAuthTokenReader(readToken);
    for (const id of ['anthropic-a', 'anthropic-b', 'anthropic-a']) {
      setSessionProvider('s-user', id);
      expect(await resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'claude-opus-4-6')).toEqual({
        upstreamOverride: ANTHROPIC_DIRECT_UPSTREAM,
        headerOverride: { authorization: `Bearer test-token-${id}` },
        headerDelete: ['x-api-key'],
      });
      expect(readToken).toHaveBeenLastCalledWith(id, 'claude-code');
    }
    setProviderOAuthTokenReader(() => null);
    expect(await resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'claude-opus-4-6')).toMatchObject({
      upstreamOverride: ANTHROPIC_DIRECT_UPSTREAM,
      headerOverride: { authorization: 'Bearer xdt-missing-provider-oauth-token' },
      headerDelete: ['x-api-key'],
    });
  });

  it('routes A → B → A by connection id despite identical provider and model names', () => {
    setCustomProviders(['account-a', 'account-b'].map(id => buildUserProvider({
      id, name: 'Same provider', runtimes: { codex: {
        baseUrl: `https://${id}.example/v1`,
        models: [{ id: 'same-model', name: 'Same model' }],
      } },
    })));
    setCustomProviderKeyReader(id => `test-key-${id}`);
    for (const id of ['account-a', 'account-b', 'account-a']) {
      setSessionProvider('s-user', id);
      expect(resolveSessionRouteDecision('s-user', 'codex', KEY, 'same-model')).toEqual({
        upstreamOverride: `https://${id}.example/v1`,
        headerOverride: { authorization: `Bearer test-key-${id}` },
        headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
      });
    }
  });
  afterEach(() => {
    setCustomProviders([]);
    setCustomProviderKeyReader(() => null);
    setProviderOAuthTokenReader(() => null);
    clearSessionProvider('s-user');
  });

  it('user provider: 读注入 key + 路由到 baseUrl；isUserProviderSession=true', () => {
    setCustomProviders([
      buildUserProvider({
        id: 'openrouter',
        name: 'OpenRouter',
        runtimes: {
          codex: {
            baseUrl: 'https://openrouter.ai/api/v1',
            models: [{ id: 'meta/llama-4', name: 'Llama 4' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader((id, agent) =>
      id === 'openrouter' && agent === 'codex' ? 'sk-or-123' : null,
    );
    setSessionProvider('s-user', 'openrouter');

    expect(isUserProviderSession('s-user')).toBe(true);
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY)).toEqual({
      headerOverride: { authorization: 'Bearer sk-or-123',
        'HTTP-Referer': 'https://cindy.app', 'X-OpenRouter-Title': 'Cindy',
      },
      upstreamOverride: 'https://openrouter.ai/api/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('同一 GLM key 下普通模型走 V4 Chat，glm-5.3 走 V1 Responses', () => {
    setCustomProviders([
      buildUserProvider({
        id: 'zhipu-plan',
        name: 'Zhipu Plan',
        runtimes: {
          codex: {
            baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
            wireProtocol: 'openai-chat',
            requestPath: '/chat/completions',
            models: [
              { id: 'glm-5.2', name: 'GLM-5.2' },
              {
                id: 'glm-5.3',
                name: 'GLM-5.3',
                route: {
                  baseUrl: 'https://open.bigmodel.cn/api/v1',
                  wireProtocol: 'openai-responses',
                },
              },
            ],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'glm-key');
    setSessionProvider('s-user', 'zhipu-plan');

    expect(getSessionRoutingDescriptor('s-user', 'codex', 'glm-5.2')).toMatchObject({
      upstream: 'https://open.bigmodel.cn/api/coding/paas/v4',
      wireProtocol: 'openai-chat',
      requestPath: '/chat/completions',
    });
    expect(getSessionRoutingDescriptor('s-user', 'codex', 'glm-5.3')).toEqual(
      expect.objectContaining({
        upstream: 'https://open.bigmodel.cn/api/v1',
        wireProtocol: 'openai-responses',
        authStrategy: 'api-key-header',
      }),
    );
    expect(getSessionRoutingDescriptor('s-user', 'codex', 'glm-5.3')).not.toHaveProperty(
      'requestPath',
    );
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY, 'glm-5.3')).toEqual({
      headerOverride: { authorization: 'Bearer glm-key' },
      upstreamOverride: 'https://open.bigmodel.cn/api/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('routes a legacy custom xai row independently from the built-in SuperGrok source', () => {
    setCustomProviders([
      buildUserProvider({
        id: 'xai',
        name: 'Private xAI-compatible endpoint',
        runtimes: {
          codex: {
            baseUrl: 'https://private-xai.example/v1',
            models: [{ id: 'private-grok', name: 'Private Grok' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader((id, agent) =>
      id === 'xai' && agent === 'codex' ? 'legacy-custom-key' : null,
    );
    setSessionProvider('s-user', 'custom:xai');

    expect(getActiveCatalog().providers.some((provider) => provider.id === 'xai')).toBe(true);
    expect(getActiveCatalog().providers.some((provider) => provider.id === 'custom:xai')).toBe(
      true,
    );
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY)).toEqual({
      headerOverride: { authorization: 'Bearer legacy-custom-key' },
      upstreamOverride: 'https://private-xai.example/v1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('跨供应商切换 pending 时不把目标模型发给旧供应商', async () => {
    setCustomProviders([
      buildUserProvider({
        id: 'provider-a',
        name: 'Provider A',
        runtimes: {
          'claude-code': {
            baseUrl: 'https://provider-a.example/v1',
            models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
          },
        },
      }),
      buildUserProvider({
        id: 'provider-b',
        name: 'Provider B',
        runtimes: {
          'claude-code': {
            baseUrl: 'https://provider-b.example/v1',
            models: [{ id: 'anthropic/gpt-5.6-sol', name: 'GPT 5.6 Sol' }],
          },
        },
      }),
    ]);
    const readKey = vi.fn(() => 'custom-key');
    setCustomProviderKeyReader(readKey);
    setSessionProvider('s-user', 'provider-a');
    setPendingCredentialSwitchReader((sessionId) =>
      sessionId === 's-user'
        ? { model: 'anthropic/gpt-5.6-sol', providerId: 'provider-b' }
        : undefined,
    );

    const decision = await Promise.resolve(
      resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'anthropic/gpt-5.6-sol'),
    );
    expect(decision).toEqual({ localHandler: expect.any(Function) });
    expect(
      resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'anthropic/gpt-5.6-sol[1m]'),
    ).toEqual({ localHandler: expect.any(Function) });
    expect(readKey).not.toHaveBeenCalled();

    const writeHead = vi.fn();
    const end = vi.fn();
    await decision!.localHandler!({
      rawBody: Buffer.from('{}'),
      parsedBody: { model: 'anthropic/gpt-5.6-sol' },
      ctx: { reqId: 1, method: 'POST', url: '/v1/messages', headers: {} },
      res: { writeHead, end } as never,
    });
    expect(writeHead).toHaveBeenCalledWith(503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': '1',
    });
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: {
        type: 'provider_switch_pending',
        code: 'provider_switch_pending',
      },
    });

    setPendingCredentialSwitchReader(() => ({
      model: 'deepseek-v4-flash',
      providerId: 'provider-b',
    }));
    expect(resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'deepseek-v4-flash')).toEqual({
      localHandler: expect.any(Function),
    });
    expect(readKey).not.toHaveBeenCalled();
  });

  it('pending 只拦目标模型，保留旧 turn 与自定义供应商 universal 路由', () => {
    setCustomProviders([
      buildUserProvider({
        id: 'provider-a',
        name: 'Provider A',
        runtimes: {
          'claude-code': {
            baseUrl: 'https://provider-a.example/v1',
            models: [{ id: 'old-model', name: 'Old Model' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'custom-key');
    setSessionProvider('s-user', 'provider-a');
    setPendingCredentialSwitchReader(() => ({ model: 'new-model', providerId: 'provider-b' }));

    expect(resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'old-model')).toMatchObject({
      upstreamOverride: 'https://provider-a.example/v1',
    });
    setPendingCredentialSwitchReader(() => ({
      model: 'old-model',
      providerId: 'provider-b',
      previousModel: 'old-model',
    }));
    expect(resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'old-model')).toMatchObject({
      upstreamOverride: 'https://provider-a.example/v1',
    });
    setPendingCredentialSwitchReader(() => undefined);
    expect(
      resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'unknown-model'),
    ).toMatchObject({
      upstreamOverride: 'https://provider-a.example/v1',
    });
  });

  it('implicit 旧路由也拦截 pending 目标，但允许同模型旧 turn 收尾', () => {
    clearSessionProvider('s-user');
    setPendingCredentialSwitchReader(() => ({
      model: 'new-model',
      providerId: 'provider-b',
      previousModel: 'old-model',
    }));
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY, 'new-model')).toEqual({
      localHandler: expect.any(Function),
    });

    setPendingCredentialSwitchReader(() => ({
      model: 'shared-model',
      providerId: 'provider-b',
      previousModel: 'shared-model',
    }));
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY, 'shared-model')).toBeNull();
  });

  it('同供应商 pending 也拦目标模型，但无 model 的控制面请求不受影响', () => {
    setCustomProviders([
      buildUserProvider({
        id: 'provider-a',
        name: 'Provider A',
        runtimes: {
          'claude-code': {
            baseUrl: 'https://provider-a.example/v1',
            models: [{ id: 'new-model', name: 'New Model' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'custom-key');
    setSessionProvider('s-user', 'provider-a');
    setPendingCredentialSwitchReader(() => ({ model: 'new-model', providerId: 'provider-a' }));

    expect(resolveSessionRouteDecision('s-user', 'claude-code', KEY, 'new-model')).toEqual({
      localHandler: expect.any(Function),
    });
    setPendingCredentialSwitchReader(() => ({ model: 'new-model', providerId: 'provider-b' }));
    expect(resolveSessionRouteDecision('s-user', 'claude-code', KEY)).toMatchObject({
      upstreamOverride: 'https://provider-a.example/v1',
    });

    clearSessionProvider('s-user');
    setPendingCredentialSwitchReader(() => ({
      model: 'codex/gpt-5.5',
      providerId: null,
      previousModel: 'gpt-5.5',
    }));
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY, 'codex/gpt-5.5')).toEqual({
      localHandler: expect.any(Function),
    });
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY, 'gpt-5.5')).toBeNull();
  });
  it('blocks new routes while endpoint and key switch as one logical mutation', async () => {
    setCustomProviders([
      buildUserProvider({
        id: 'openrouter',
        name: 'OpenRouter',
        runtimes: {
          codex: {
            baseUrl: 'https://old.example/v1',
            models: [{ id: 'custom-model', name: 'Custom Model' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'old-key');
    setSessionProvider('s-user', 'openrouter');
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY)).toMatchObject({
      upstreamOverride: 'https://old.example/v1',
      headerOverride: { authorization: 'Bearer old-key' },
    });

    const finishMutation = beginProviderRouteMutation('openrouter');
    try {
      setCustomProviderKeyReader(() => 'new-key');
      const decision = await Promise.resolve(resolveSessionRouteDecision('s-user', 'codex', KEY));
      expect(decision).toEqual({ localHandler: expect.any(Function) });
      const writeHead = vi.fn();
      const end = vi.fn();
      await decision!.localHandler!({
        rawBody: Buffer.from('{}'),
        parsedBody: { model: 'custom-model' },
        ctx: { reqId: 1, method: 'POST', url: '/responses', headers: {} },
        res: { writeHead, end } as never,
      });
      expect(writeHead).toHaveBeenCalledWith(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '1',
      });
      expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
        error: {
          type: 'provider_route_updating',
          code: 'provider_route_updating',
        },
      });
    } finally {
      finishMutation();
    }

    setCustomProviders([
      buildUserProvider({
        id: 'openrouter',
        name: 'OpenRouter',
        runtimes: {
          codex: {
            baseUrl: 'https://new.example/v1',
            models: [{ id: 'custom-model', name: 'Custom Model' }],
          },
        },
      }),
    ]);
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY)).toMatchObject({
      upstreamOverride: 'https://new.example/v1',
      headerOverride: { authorization: 'Bearer new-key' },
    });
  });

  it('keeps frozen image routes and credentials on one generation and closes async read races', async () => {
    const providerId = 'image-route-generation';
    const makeProvider = (baseUrl: string) =>
      buildUserProvider({
        id: providerId,
        name: 'Image Route Generation',
        runtimes: {
          codex: {
            baseUrl,
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            models: [{ id: 'image-chat', name: 'Image Chat' }],
          },
        },
      });
    const oldProvider = makeProvider('https://old-images.example/v1');
    setCustomProviders([oldProvider]);
    setCustomProviderKeyReader(() => 'old-key');
    const oldRevision = getProviderRouteCredentialRevision(providerId);
    const oldRouting = oldProvider.routing.codex!;
    await expect(
      resolveFrozenProviderRouteDecision(providerId, oldRouting, oldRevision, 'codex', KEY),
    ).resolves.toMatchObject({
      decision: {
        upstreamOverride: 'https://old-images.example/v1',
        headerOverride: { authorization: 'Bearer old-key' },
      },
    });

    const finishMutation = beginProviderRouteMutation(providerId);
    setCustomProviders([makeProvider('https://new-images.example/v1')]);
    setCustomProviderKeyReader(() => 'new-key');
    await expect(
      resolveFrozenProviderRouteDecision(providerId, oldRouting, oldRevision, 'codex', KEY),
    ).resolves.toBeNull();
    finishMutation.commit();
    finishMutation();

    await expect(
      resolveFrozenProviderRouteDecision(providerId, oldRouting, oldRevision, 'codex', KEY),
    ).resolves.toBeNull();
    const newRevision = getProviderRouteCredentialRevision(providerId);
    const newProvider = makeProvider('https://new-images.example/v1');
    await expect(
      resolveFrozenProviderRouteDecision(
        providerId,
        newProvider.routing.codex!,
        newRevision,
        'codex',
        KEY,
      ),
    ).resolves.toMatchObject({
      decision: {
        upstreamOverride: 'https://new-images.example/v1',
        headerOverride: { authorization: 'Bearer new-key' },
      },
    });

    let finishTokenRead!: (token: string) => void;
    setProviderOAuthTokenReader(
      () =>
        new Promise<string>((resolve) => {
          finishTokenRead = resolve;
        }),
    );
    const asyncRouting = {
      ...newProvider.routing.codex!,
      authStrategy: 'provider-oauth-header' as const,
    };
    const pending = resolveFrozenProviderRouteDecision(
      providerId,
      asyncRouting,
      newRevision,
      'codex',
      KEY,
    );
    await vi.waitFor(() => expect(finishTokenRead).toBeTypeOf('function'));
    const finishTokenMutation = beginProviderRouteMutation(providerId);
    finishTokenMutation.commit();
    finishTokenMutation();
    finishTokenRead('new-oauth-token');
    await expect(pending).resolves.toBeNull();

    setCustomProviders([]);
    const finishDelete = beginProviderRouteMutation(providerId);
    finishDelete.commit();
    finishDelete();
    setCustomProviders([oldProvider]);
    const finishRecreate = beginProviderRouteMutation(providerId);
    finishRecreate.commit();
    finishRecreate();
    expect(getProviderRouteCredentialRevision(providerId)).not.toBe(newRevision);
    await expect(
      resolveFrozenProviderRouteDecision(providerId, oldRouting, oldRevision, 'codex', KEY),
    ).resolves.toBeNull();
  });

  it('reads custom headers at request time and rejects a stale frozen route after header mutation', async () => {
    const providerId = 'image-header-generation';
    const makeProvider = (header: string) =>
      buildUserProvider({
        id: providerId,
        name: 'Image Header Generation',
        runtimes: {
          codex: {
            baseUrl: 'https://header-images.example/v1',
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            headers: { Authorization: header, 'x-vendor-token': header },
            models: [{ id: 'image-chat', name: 'Image Chat' }],
          },
        },
      });
    const oldProvider = makeProvider('Bearer old-header-secret');
    setCustomProviders([oldProvider]);
    setCustomProviderKeyReader(() => null);
    setCustomProviderHeaderReader(() => ({
      Authorization: 'Bearer old-header-secret',
      'x-vendor-token': 'old-header-secret',
    }));
    const oldRevision = getProviderRouteCredentialRevision(providerId);
    const frozenRouting = { ...oldProvider.routing.codex! };
    delete frozenRouting.headerOverride;

    const oldDecision = await resolveFrozenProviderRouteDecision(
      providerId,
      frozenRouting,
      oldRevision,
      'codex',
      KEY,
    );
    expect(oldDecision).toMatchObject({
      decision: {
        headerOverride: {
          authorization: 'Bearer old-header-secret',
          'x-vendor-token': 'old-header-secret',
        },
      },
    });
    expect(oldDecision?.routing).not.toHaveProperty('headerOverride');
    expect(oldDecision?.decision?.dispatchGenerationValid?.()).toBe(true);

    const finishMutation = beginProviderRouteMutation(providerId);
    expect(oldDecision?.decision?.dispatchGenerationValid?.()).toBe(false);
    setCustomProviders([makeProvider('Bearer new-header-secret')]);
    setCustomProviderHeaderReader(() => ({
      Authorization: 'Bearer new-header-secret',
      'x-vendor-token': 'new-header-secret',
    }));
    await expect(
      resolveFrozenProviderRouteDecision(
        providerId,
        frozenRouting,
        oldRevision,
        'codex',
        KEY,
      ),
    ).resolves.toBeNull();
    finishMutation.commit();
    finishMutation();

    await expect(
      resolveFrozenProviderRouteDecision(
        providerId,
        frozenRouting,
        oldRevision,
        'codex',
        KEY,
      ),
    ).resolves.toBeNull();
    const newProvider = makeProvider('Bearer new-header-secret');
    const newFrozenRouting = { ...newProvider.routing.codex! };
    delete newFrozenRouting.headerOverride;
    const newDecision = await resolveFrozenProviderRouteDecision(
      providerId,
      newFrozenRouting,
      getProviderRouteCredentialRevision(providerId),
      'codex',
      KEY,
    );
    expect(newDecision).toMatchObject({
      decision: {
        headerOverride: {
          authorization: 'Bearer new-header-secret',
          'x-vendor-token': 'new-header-secret',
        },
      },
    });
    expect(newDecision?.routing).not.toHaveProperty('headerOverride');
  });

  it.each(['organization', 'personal'] as const)(
    'forces Cindy Codex originator only for BYOK: %s',
    (source) => {
      const providerId = 'originator-test';
      const endpoint = 'https://gateway.example.invalid/v1';
      const provider = source === 'organization'
        ? buildByokProvider({
            provider: {
              id: providerId, name: 'Enterprise', connectionRevision: 1,
              models: [{
                id: 'custom-model', agents: ['codex'], currency: 'CNY',
                perAgent: { codex: { wireProtocol: 'openai-responses' } },
              }],
            },
            credential: {
              providerId, connectionRevision: 1, status: 'ready', endpoint,
              apiKey: KEY,
            },
          })
        : buildUserProvider({
            id: providerId, name: 'Personal', auth: { method: 'apiKey' },
            runtimes: { codex: {
              baseUrl: endpoint, wireProtocol: 'openai-responses',
              models: [{ id: 'custom-model', name: 'Custom Model' }],
            } },
          });
      const routing = provider.routing.codex!;
      const decision = buildRouteDecision(routing, null, 'codex', KEY)!;
      expect(decision.headerOverride?.originator).toBe(source === 'organization' ? 'cindy' : undefined);
      expect(decision.headerDelete).toEqual(expect.arrayContaining([
        'chatgpt-account-id', 'openai-beta', 'session_id',
      ]));
      expect(decision.headerDelete?.includes('originator')).toBe(source === 'personal');
    },
  );

  it('does not inject stale personal headers into organization-managed routes', async () => {
    const providerId = 'byok-header-isolation';
    const routing: RoutingDescriptor = {
      upstream: 'https://gateway.example.invalid/v1',
      authStrategy: 'api-key-header',
      wireProtocol: 'openai-responses',
    };
    setManagedProviders([{
      id: providerId, name: 'Enterprise', source: 'organization',
      auth: { method: 'managed' }, access: { kind: 'managed' }, agents: ['codex'],
      models: { codex: [] }, routing: { codex: routing },
    }]);
    setCustomProviderKeyReader(() => 'managed-member-key');
    setCustomProviderHeaderReader(() => ({
      Authorization: 'Bearer stale-personal-key',
      'x-personal-tenant': 'must-not-leak',
    }));

    try {
      const resolved = await resolveFrozenProviderRouteDecision(
        providerId,
        routing,
        getProviderRouteCredentialRevision(providerId),
        'codex',
        KEY,
      );
      expect(resolved?.decision).toMatchObject({
        upstreamOverride: 'https://gateway.example.invalid/v1',
        headerOverride: { authorization: 'Bearer managed-member-key' },
      });
      expect(resolved?.decision?.headerOverride).not.toHaveProperty('x-personal-tenant');
    } finally {
      setManagedProviders([]);
      setCustomProviderKeyReader(() => null);
      setCustomProviderHeaderReader(() => null);
    }
  });

  it('精确请求路径只覆盖带 model 的推理请求，不改写无 body 的控制面请求', () => {
    setCustomProviders([
      buildUserProvider({
        id: 'exact-path',
        name: 'Exact Path',
        runtimes: {
          codex: {
            baseUrl: 'https://gateway.example/api',
            requestPath: '/tenant/acme/infer?stream=1',
            models: [{ id: 'custom-model', name: 'Custom Model' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'sk-exact');
    setSessionProvider('s-user', 'exact-path');

    expect(resolveSessionRouteDecision('s-user', 'codex', KEY, 'custom-model')).toEqual({
      headerOverride: { authorization: 'Bearer sk-exact' },
      upstreamOverride: 'https://gateway.example/api',
      pathOverride: '/tenant/acme/infer?stream=1',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY)).toEqual({
      headerOverride: { authorization: 'Bearer sk-exact' },
      upstreamOverride: 'https://gateway.example/api',
      headerDelete: CODEX_ACCOUNT_HEADER_DELETE,
    });
  });

  it('disabled runtime 返回本地错误，不允许 proxy 回落到默认供应商', async () => {
    const disabled = buildUserProvider({
      id: 'legacy-remote',
      name: 'Legacy Remote',
      runtimes: {
        codex: {
          baseUrl: 'https://remote.example/v1',
          models: [{ id: 'legacy-model', name: 'Legacy Model' }],
        },
      },
      auth: { method: 'none' },
    });
    expect(disabled.routing.codex?.disabled).toBe(true);
    setCustomProviders([disabled]);
    setSessionProvider('s-user', 'legacy-remote');

    const decision = await Promise.resolve(
      resolveSessionRouteDecision('s-user', 'codex', KEY, 'legacy-model'),
    );
    expect(decision).toEqual({ localHandler: expect.any(Function) });

    const writeHead = vi.fn();
    const end = vi.fn();
    await decision!.localHandler!({
      rawBody: Buffer.from('{}'),
      parsedBody: { model: 'legacy-model' },
      ctx: {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: {},
      },
      res: { writeHead, end } as never,
    });
    expect(writeHead).toHaveBeenCalledWith(503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: {
        type: 'provider_route_disabled',
        code: 'provider_route_disabled',
      },
    });
  });

  it('catalog refresh 形态:旧 Responses 行迁完后 Codex 选 Chat 桥', () => {
    const migrated = migrateManagedOllamaProvider({
      id: 'cindy-local-ollama',
      name: 'Ollama',
      auth: { method: 'none' },
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'qwen3.8:27b-mxfp8', name: 'Qwen3.8' }],
        },
        'claude-code': {
          baseUrl: 'http://127.0.0.1:11434',
          wireProtocol: 'anthropic-messages',
          models: [{ id: 'qwen3.8:27b-mxfp8', name: 'Qwen3.8' }],
        },
        codex: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          wireProtocol: 'openai-responses',
          models: [{ id: 'qwen3.8:27b-mxfp8', name: 'Qwen3.8' }],
        },
      },
    });
    expect(migrated).not.toBeNull();
    setCustomProviders([buildUserProvider(migrated!)]);
    setSessionProvider('s-user', 'cindy-local-ollama');
    const routing = getSessionRoutingDescriptor('s-user', 'codex', 'qwen3.8:27b-mxfp8');
    expect(routing?.wireProtocol).toBe('openai-chat');
    expect(routing?.upstream).toBe('http://127.0.0.1:11434/v1');
  });

  it('managed Ollama: Codex 打本机 11434 并剥掉订阅凭证', () => {
    setCustomProviders([
      buildUserProvider({
        id: 'cindy-local-ollama',
        name: 'Ollama',
        auth: { method: 'none' },
        runtimes: {
          pi: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'qwen3.8:27b-mxfp8', name: 'Qwen3.8' }],
          },
          'claude-code': {
            baseUrl: 'http://127.0.0.1:11434',
            wireProtocol: 'anthropic-messages',
            models: [{ id: 'qwen3.8:27b-mxfp8', name: 'Qwen3.8' }],
          },
          codex: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'qwen3.8:27b-mxfp8', name: 'Qwen3.8' }],
          },
        },
      }),
    ]);
    setSessionProvider('s-user', 'cindy-local-ollama');

    expect(isUserProviderSession('s-user')).toBe(true);
    expect(
      getSessionRoutingDescriptor('s-user', 'codex', 'qwen3.8:27b-mxfp8')?.wireProtocol,
    ).toBe('openai-chat');
    expect(resolveSessionRouteDecision('s-user', 'codex', KEY, 'qwen3.8:27b-mxfp8')).toEqual({
      upstreamOverride: 'http://127.0.0.1:11434/v1',
      headerDelete: ['authorization', 'x-api-key', ...CODEX_ACCOUNT_HEADER_DELETE],
    });
  });

  it('内置供应商 isUserProviderSession=false', () => {
    setSessionProvider('s-user', 'xd');
    expect(isUserProviderSession('s-user')).toBe(false);
  });
});

describe('task interface snapshot', () => {
  it('pins across restart and refuses retired profiles without falling back', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'cindy-interface-'));
    const registry = structuredClone(BUNDLED_CATALOG.modelRegistry!);
    const config = { id: 'snapshot-kimi', name: 'Kimi', runtimes: { codex: {
      catalogPresetId: 'moonshot-kimi-code', baseUrl: 'https://api.kimi.com/coding/v1',
      wireProtocol: 'openai-chat' as const, models: [{ id: 'k3.1-pro', name: 'Kimi' }],
    } } };
    try {
      configureSessionModelInterfaceStorage(() => directory);
      const initial = buildUserProvider(config, { modelRegistry: registry }).models.codex![0];
      const first = sessionModelInterface('task', config.id, 'codex', initial, registry)!;
      expect(first.api).toBe('openai-responses');
      expect(providerRoutingForModel(buildUserProvider(config, { modelRegistry: registry }), 'codex', 'k3.1-pro'))
        .toMatchObject({ wireProtocol: 'openai-responses', supportsResponsesCustomTools: false });
      expect(first.defaults).toMatchObject({ contextWindow: 262144, maxOutputTokens: 262144 });
      registry.models.flatMap(e => e.routes).find(r => r.providerId === 'moonshot-kimi-code' && r.modelId === 'k3.1-pro')!.preferredInterfaces!.codex = ['moonshot-kimi-code-openai-completions'];
      const next = buildUserProvider(config, { modelRegistry: registry }).models.codex![0];
      configureSessionModelInterfaceStorage(() => directory);
      const readPin = (sessionId: string) => sessionModelInterface(
        sessionId, config.id, 'codex', next, registry, undefined, { pinnedOnly: true });
      expect(readPin('task')).toEqual(first);
      expect(readPin('new-task')).toBeUndefined();
      expect(sessionModelInterface('task', config.id, 'codex', next, registry)).toEqual(first);
      const refreshed = buildUserProvider(config, { modelRegistry: registry });
      expect(sessionProviderRoutingForModel('task', refreshed, 'codex', 'k3.1-pro'))
        .toMatchObject({ wireProtocol: 'openai-responses', supportsResponsesCustomTools: false });
      expect(sessionProviderRoutingForModel('new-task', refreshed, 'codex', 'k3.1-pro'))
        .toMatchObject({ wireProtocol: 'openai-chat' });
      expect(sessionModelInterface('new-task', config.id, 'codex', next, registry)?.api).toBe('openai-completions');
      for (const value of [false, true]) {
        setLocalCatalogOverrides({ ...EMPTY_MODEL_CATALOG_OVERRIDES, patches: {
          'snapshot-kimi:k3.1-pro': { perAgent: { codex: { supportsImageInput: value } } },
        } });
        configureSessionModelInterfaceStorage(() => directory);
        const edited = sessionModelInterface('task', config.id, 'codex', next, registry)!;
        expect(edited.defaults.supportsImageInput).toBe(value);
        expect(readPin('task')).toEqual(edited);
        expect(edited.route).toEqual(first.route);
        expect(edited.api).toBe(first.api);
      }
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      expect(sessionModelInterface('task', config.id, 'codex', next, registry)).toEqual(first);
      registry.interfaceProfiles!.find(p => p.id === first.profileId)!.retired = true;
      expect(() => sessionModelInterface('task', config.id, 'codex', next, registry)).toThrow('MODEL_INTERFACE_RETIRED');
    } finally {
      setLocalCatalogOverrides(EMPTY_MODEL_CATALOG_OVERRIDES);
      configureSessionModelInterfaceStorage(() => null);
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

it('dispatches a newly delivered model through all three existing HTTP interfaces', async () => {
  let delivered: unknown;
  const received: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = [];
  const upstream = createServer(async (req, res) => {
    if (req.url?.startsWith('/api/model-catalog/catalog')) {
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(delivered)); return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    received.push({ url: req.url!, body: JSON.parse(Buffer.concat(chunks).toString()), auth: req.headers.authorization });
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  let decision: ReturnType<typeof buildRouteDecision>;
  const proxy = await createAnthropicCompatProxy({ upstream: base, routingTransform: () => decision });
  try {
    for (const [index, api] of ['anthropic-messages', 'openai-responses', 'openai-completions'].entries()) {
      const wire = api === 'openai-completions' ? 'openai-chat' : api;
      const requestPath = ['/v1/messages', '/responses', '/chat/completions'][index];
      const modelId = `future-model-${index}`;
      const registry: ModelRegistry = { schemaVersion: 6, updatedAt: `2099-01-0${index + 1}T00:00:00.000Z`,
        interfaceProfiles: ['anthropic-messages', 'openai-responses', 'openai-completions'].map((api, i) => ({ id: `fixture-api-${i}`, providerId: 'fixture', api, baseUrl: base, inputBaseUrls: [base], requestPath: ['/v1/messages', '/responses', '/chat/completions'][i] })),
        models: [{ id: modelId, name: 'Future', routes: [{ providerId: 'fixture', modelId, agents: ['codex'],
          defaults: { contextWindow: 32768, maxOutputTokens: 1024 }, interfaces: [{ profileId: `fixture-api-${index}`, wireModelId: `wire-${index}` }], preferredInterfaces: { codex: [`fixture-api-${index}`] } }] }],
      };
      delivered = { version: '2', providers: BUNDLED_CATALOG.providers, modelRegistry: registry };
      const loaded = await loadCatalogWithSource({ baseUrl: base }, { fetchText: async url => (await fetch(url)).text() });
      expect(loaded.source).toBe('remote');
      const provider = buildUserProvider({ id: 'http-account', name: 'HTTP', runtimes: { codex: {
        catalogPresetId: 'fixture', baseUrl: base, wireProtocol: 'openai-chat', models: [{ id: modelId, name: 'Future' }],
      } } }, { modelRegistry: loaded.catalog.modelRegistry });
      const routing = providerRoutingForModel(provider, 'codex', modelId)!;
      expect(routing.wireProtocol).toBe(wire);
      decision = buildRouteDecision(routing, null, 'codex', 'fixture-key');
      decision = { ...decision!, pathOverride: routing.requestPath };
      const response = await fetch(`${proxy.url}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: modelId, stream: false }) });
      expect(await response.json()).toEqual({ ok: true });
      expect(received.at(-1)).toMatchObject({ url: requestPath, body: { model: `wire-${index}` }, auth: 'Bearer fixture-key' });
    }
  } finally {
    await proxy.dispose();
    upstream.closeAllConnections();
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
  }
});

describe('unreadable custom provider headers routing isolation', () => {
  it('blocks route decisions and model inference when headerOverrideState is unknown while keeping healthy peers routable', async () => {
    const broken = buildUserProvider({
      id: 'broken-headers-provider',
      name: 'Broken Headers',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://broken.example.invalid/v1',
          wireProtocol: 'anthropic-messages',
          headersState: 'unknown',
          models: [{ id: 'shared-model', name: 'Shared Model' }],
        },
        codex: {
          baseUrl: 'https://broken.example.invalid/v1',
          wireProtocol: 'openai-chat',
          headersState: 'unknown',
          models: [{ id: 'shared-codex-model', name: 'Shared Codex Model' }],
        },
      },
    });
    const healthy = buildUserProvider({
      id: 'healthy-headers-provider',
      name: 'Healthy Headers',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://healthy.example.invalid/v1',
          wireProtocol: 'anthropic-messages',
          headers: { 'X-Tenant': 'acme' },
          headersState: 'configured',
          models: [{ id: 'shared-model', name: 'Shared Model' }],
        },
        codex: {
          baseUrl: 'https://healthy.example.invalid/v1',
          wireProtocol: 'openai-chat',
          headers: { 'X-Tenant': 'acme' },
          headersState: 'configured',
          models: [{ id: 'shared-codex-model', name: 'Shared Codex Model' }],
        },
      },
    });
    setCustomProviders([broken, healthy]);
    setCustomProviderKeyReader(() => 'invalid-readable-key');
    setSessionProvider('session-broken-headers', broken.id);
    try {
      expect(buildRouteDecision(broken.routing['claude-code']!, null, 'claude-code', 'invalid-readable-key')).toBeNull();
      expect(
        buildRouteDecision(
          { upstream: 'https://broken.example.invalid/v1', authStrategy: 'none', headerOverrideState: 'unknown' },
          null,
          'claude-code',
          null,
        ),
      ).toBeNull();

      const brokenDecision = await resolveProviderRouteDecision(broken.id, 'claude-code', null, 'shared-model');
      expect(brokenDecision?.decision ?? null).toBeNull();
      expect(await resolveSessionRouteDecision('session-broken-headers', 'claude-code', null, 'shared-model')).toBeNull();
      expect(await resolveProviderRouteById(broken.id, 'codex', 'shared-codex-model')).toBeNull();
      expect(await resolveSessionRoute('session-broken-headers', 'codex', 'shared-codex-model')).toBeNull();

      expect(inferProviderIdForModel('shared-model', 'claude-code')).toBe(healthy.id);
      const healthyDecision = await resolveProviderRouteDecision(healthy.id, 'claude-code', null, 'shared-model');
      expect(healthyDecision?.decision?.headerOverride).toMatchObject({
        'x-api-key': 'invalid-readable-key',
        'X-Tenant': 'acme',
      });
    } finally {
      clearSessionProvider('session-broken-headers');
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
    }
  });
});
